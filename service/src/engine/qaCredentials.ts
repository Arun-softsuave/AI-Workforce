import type { ProjectConfig } from "../core/config.js";
import { loadProjects } from "../core/config.js";
import { getSecret, setSecret } from "../core/secrets.js";
import { getMeta, setMeta, delMeta, audit } from "../core/db.js";
import { listTasks } from "./tasks.js";
import { backendOf } from "./localStack.js";
import { profileOf } from "./testProfile.js";

/**
 * Test logins sent in the Teams chat (19 Nov: "if it asks in Teams for a login, the team sends it there – use it").
 * When the plugin asks for a login (live local app, PR screenshots), the reply may hold:
 *   - `SET NAME=value` / `NAME=value` lines – the backend's local test settings (e.g. fresh AWS session keys for Cognito)
 *   - a demo account: an email, `password: …` and optionally `authenticator secret: …` (MFA answered automatically)
 *   - `qa token <access token> [refresh token]` – a signed-in session
 * The values go straight into the Windows credential vault (the same place `aiw qa env / account / token` use). They
 * never reach a model, a rule, the Conductor or a log: the chat history keeps only the names (notify/chatLog.ts).
 * Waiting work (a frontend PR that needs its screenshots) is resumed.
 */

export interface QaCredentials {
  env: Record<string, string>;
  account?: { email?: string; password?: string; totp?: string };
  token?: { access: string; refresh?: string };
}

const ENV_LINE = /^\s*(?:[Ss][Ee][Tt]\s+|export\s+)?([A-Z][A-Z0-9_]{2,})\s*=\s*("?)(\S+?)\2\s*$/;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/;
const PASSWORD = /\b(?:password|passwd|pwd)\s*[:=]\s*(\S+)/i;
const TOTP = /\b(?:totp|mfa|2fa|otp|authenticator)(?:\s+(?:secret|key|seed|code))?\s*[:=]\s*([A-Z2-7][A-Z2-7 ]{14,}[A-Z2-7]=*)/i;
const TOKEN = /^\s*qa\s+token\s+(\S{20,})(?:\s+(\S{20,}))?/i;

/** The credentials in a message, or undefined when it holds none of the recognised forms. */
export function parseQaCredentials(text: string): QaCredentials | undefined {
  const t = String(text ?? "").replace(/\r/g, "");
  const out: QaCredentials = { env: {} };
  const tok = TOKEN.exec(t);
  if (tok) out.token = { access: tok[1], refresh: tok[2] };
  for (const line of t.split("\n")) {
    const m = ENV_LINE.exec(line);
    if (m) out.env[m[1]] = m[3];
  }
  const pw = PASSWORD.exec(t)?.[1];
  const email = EMAIL.exec(t.replace(/[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/g, " "))?.[0];
  const code = TOTP.exec(t)?.[1]?.replace(/\s+/g, "").toUpperCase();
  if (pw || code || (email && pw)) out.account = { ...(email ? { email } : {}), ...(pw ? { password: pw } : {}), ...(code ? { totp: code } : {}) };
  return Object.keys(out.env).length || out.account || out.token ? out : undefined;
}

/** The frontend that asked for a login (or the only one with a live backend). */
function askingFrontend(): ProjectConfig | undefined {
  const all = loadProjects();
  const asked = getMeta("qa.token.asked");
  const hit = asked ? all.find((p) => p.id === asked) : undefined;
  if (hit) return hit;
  const fronts = all.filter((p) => ["frontend"].includes(profileOf(p).role) || !!backendOf(p));
  return fronts.length === 1 ? fronts[0] : fronts.find((p) => !!backendOf(p));
}

/** Work paused because the live local app had no login: it continues now. */
async function resumeWaitingForLogin(): Promise<string[]> {
  const { resumeTask } = await import("./engine.js");
  const refs: string[] = [];
  // waiting for a login, or a capture that failed (20 Nov: KAN-58's failed with a 500 from the local backend while the
  // keys had expired) – fresh keys may be exactly what it needed
  for (const t of listTasks({ states: ["PAUSED"] })) {
    if (!["qa-login", "screenshots"].includes(t.data?.blocked?.reason)) continue;
    const target = t.data.leadId ? t.data.leadId : t.id;
    try { resumeTask(target); } catch { /* already moving */ }
    try { resumeTask(t.id); } catch { /* resumed with its lead */ }
    refs.push(t.source_ref ?? t.id);
  }
  for (const t of listTasks({ states: ["PAUSED"] })) {
    if (t.playbook === "dev-lead" && /test login|screenshots/i.test(t.error ?? "")) { try { resumeTask(t.id); } catch { /* fine */ } }
  }
  // open frontend PRs whose description has no real screenshots yet (raised before a login existed): taken now
  try { const { queueMissingPrScreenshots } = await import("./screenshots.js"); refs.push(...queueMissingPrScreenshots("test credentials arrived").map((r) => `${r} (screenshots for its open PR)`)); } catch { /* best effort */ }
  return refs;
}

/**
 * A Teams message with test credentials: saved, the waiting work resumed, and a reply that names only what was saved.
 * Undefined when the message holds no recognised credentials (it is then handled as before).
 */
export async function takeQaCredentials(text: string, who: string): Promise<string | undefined> {
  const c = parseQaCredentials(text);
  if (!c) return undefined;
  const frontend = askingFrontend();
  if (!frontend) return undefined;
  const backend = backendOf(frontend);
  const saved: string[] = [];
  if (Object.keys(c.env).length) {
    const target = backend ?? frontend;
    let cur: Record<string, string> = {};
    try { cur = JSON.parse(getSecret(`qa.${target.id}.env`) ?? "{}"); } catch { /* none yet */ }
    setSecret(`qa.${target.id}.env`, JSON.stringify({ ...cur, ...c.env }));
    saved.push(`${Object.keys(c.env).join(", ")} → ${target.id}'s local test settings`);
    // 21 Nov: when the keys arrived and when they expire (if the message says) – the next key check tests the new ones
    const { noteKeysReceived } = await import("./cloudKeys.js");
    noteKeysReceived(target, c.env, text);
  }
  if (c.account) {
    const email = c.account.email ?? getSecret(`qa.${frontend.id}.email`) ?? undefined;
    if (c.account.email) setSecret(`qa.${frontend.id}.email`, c.account.email);
    if (c.account.password) setSecret(`qa.${frontend.id}.password`, c.account.password);
    if (c.account.totp) setSecret(`qa.${frontend.id}.totp`, c.account.totp);
    saved.push(`the test account${email ? ` ${email}` : ""}${c.account.password ? " with its password" : ""}${c.account.totp ? " and authenticator secret (MFA is answered automatically)" : ""}`);
  }
  if (c.token) {
    const { saveSession } = await import("./qaSession.js");
    saveSession(frontend.id, c.token.access, c.token.refresh);
    saved.push(`a signed-in session${c.token.refresh ? " (renewed automatically)" : ""}`);
  }
  // a fresh login may be asked for again once this one stops working (e.g. AWS session keys expire after some hours)
  delMeta(`qa.login.asked:${frontend.id}`);
  setMeta(`qa.login.received:${frontend.id}`, new Date().toISOString());
  audit(`user:${who}`, "qa.credentials_saved", undefined, { frontend: frontend.id, env: Object.keys(c.env), account: !!c.account, token: !!c.token });
  const hasLogin = !!(getSecret(`qa.${frontend.id}.session`) || (getSecret(`qa.${frontend.id}.email`) && getSecret(`qa.${frontend.id}.password`)));
  const resumed = await resumeWaitingForLogin();
  const lines = [
    `🔑 Saved for testing on this computer (Windows credential vault – values are not shown or kept in this chat's log):`,
    ...saved.map((s) => `- ${s}`),
    resumed.length ? `▶️ Continuing ${resumed.join(", ")} – I'll take the screenshots with this login.` : "I'll use it for the live local app and the PR screenshots from now on.",
  ];
  if (!hasLogin) lines.push(`I create my own test account for ${frontend.id} with these keys (a qa-demo-…@example.com address, its password and MFA) – nothing else is needed from you.`);
  return lines.join("\n");
}
