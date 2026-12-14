import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ProjectConfig } from "../core/config.js";
import { paths, ensureDir } from "../core/paths.js";
import { logger } from "../core/log.js";
import { audit } from "../core/db.js";
import { truncate } from "../core/util.js";
import type { Stack } from "./localStack.js";

/**
 * 3.3 (C2): signed in WITHOUT the sign-in – for screenshots of a change that has nothing to do with signing in.
 *
 * The real sign-in needs the cloud's identity service (AWS Cognito…), so cloud keys, an MFA code and a user the fresh
 * database knows; any of them failing stopped KAN-127's screenshots for two hours although the ticket was about finance
 * screens. Instead, the plugin's OWN local backend (its own copy, its own temporary database) makes the test users itself
 * with the backend's own code, and issues their sessions exactly as a successful login would.
 *
 *  - The script that does it is written ONCE per repository by an agent that reads the backend's code (any language),
 *    saved in <AIW_HOME>/projects/<backend>/local-session.json and reused with no AI; it is written again only when it
 *    stops working (e.g. the user model changed).
 *  - Every session is VERIFIED with the backend's own "who am I" answer before it is used.
 *  - Only ever against the plugin's own stack: its folder under the plugin's worktrees and a temporary database the
 *    plugin made. Never the .env database, never a shared server. Nothing in the app's code changes.
 *  - The pictures say so: "signed in with a local session – the sign-in screen is not part of this change".
 */

export interface SessionScript { lang: "python" | "node"; script: string; roles: string[]; notes?: string; at: string; tries?: number }
export interface LocalSession { role: string; email: string; access: string; refresh?: string; cookies?: { name: string; value: string }[]; me?: any }

const SESSION_FILE = "local-session.json";
const scriptFile = (backendId: string) => path.join(paths.projectDir(backendId), SESSION_FILE);

export function readSessionScript(backendId: string): SessionScript | undefined {
  try { const s = JSON.parse(fs.readFileSync(scriptFile(backendId), "utf8")); return s?.script && s?.lang ? s : undefined; } catch { return undefined; }
}
function saveSessionScript(backendId: string, s: SessionScript): void {
  ensureDir(paths.projectDir(backendId));
  fs.writeFileSync(scriptFile(backendId), JSON.stringify(s, null, 2));
}
export function forgetSessionScript(backendId: string): void { try { fs.rmSync(scriptFile(backendId), { force: true }); } catch { /* none */ } }

/** The plugin's own stack with its own temporary database – the only place a local session is ever made. */
export function isPluginStack(stack: Pick<Stack, "dir" | "tempDb" | "origin">): boolean {
  if (!stack.tempDb || !stack.dir) return false;
  const home = path.resolve(paths.worktrees()).toLowerCase();
  const inHome = path.resolve(stack.dir).toLowerCase().startsWith(home);
  let local = false;
  try { local = /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(new URL(stack.origin).hostname); } catch { /* not a url */ }
  return inHome && local;
}

/** The JSON a session script prints (its last JSON line). Exported for tests. */
export function parseSessionOutput(out: string): { access?: string; refresh?: string; cookies?: { name: string; value: string }[]; error?: string } | undefined {
  const lines = String(out ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("{") && l.endsWith("}"));
  for (const l of lines.reverse()) { try { const j = JSON.parse(l); if (j && (j.access || j.error)) return j; } catch { /* next */ } }
  return undefined;
}

/** Run the saved script for one role against the plugin's stack; the session, or why not. */
export function runSessionScript(s: SessionScript, stack: Stack, role: string, email: string, python?: string): { access: string; refresh?: string; cookies?: { name: string; value: string }[] } | { error: string } {
  if (!isPluginStack(stack)) return { error: "a local session is only made on the plugin's own local backend with its temporary database" };
  const dir = ensureDir(path.join(stack.dir!, ".aiw-session"));
  const file = path.join(dir, s.lang === "python" ? "make_session.py" : "make_session.mjs");
  fs.writeFileSync(file, s.script);
  const cmd = s.lang === "python" ? (python ?? "python") : process.execPath;
  const env = { ...process.env, ...(stack.env ?? {}), AIW_ROLE: role, AIW_EMAIL: email, AIW_GROUP: "qa-demo", ...(s.lang === "python" ? { PYTHONPATH: stack.dir! } : {}) };
  const r = spawnSync(cmd, [file], { cwd: stack.dir!, env, encoding: "utf8", timeout: 120_000, windowsHide: true });
  const parsed = parseSessionOutput(`${r.stdout ?? ""}`);
  if (parsed?.access) return { access: parsed.access, refresh: parsed.refresh, cookies: parsed.cookies };
  const err = parsed?.error ?? (r.stderr || r.stdout || `exit ${r.status}`).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ");
  return { error: truncate(err.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[token]"), 400) };
}

/** Who the backend says the session is ("who am I"), or undefined. Same probes the frontend cookies use. */
export async function whoAmI(api: string, access: string): Promise<any | undefined> {
  for (const p of ["/users/me", "/auth/me", "/me", "/user", "/account/me", "/profile"]) {
    try {
      const r = await fetch(`${api}${p}`, { headers: { Authorization: `Bearer ${access}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (r.ok) { const j: any = await r.json(); const me = j?.data ?? j?.user ?? j; if (me && typeof me === "object") return me; }
    } catch { /* next */ }
  }
  return undefined;
}

/** The role names a "who am I" answer carries (role, roles[], memberships[].roles…), lower-case. */
export function rolesOf(me: any): string[] {
  const out = new Set<string>();
  const add = (v: any) => { if (typeof v === "string" && v) out.add(v.toLowerCase()); else if (Array.isArray(v)) v.forEach(add); else if (v && typeof v === "object") add(v.name ?? v.role ?? v.key); };
  const walk = (o: any, depth: number) => {
    if (!o || typeof o !== "object" || depth > 3) return;
    for (const [k, v] of Object.entries(o)) {
      if (/^(role|roles|user_role|effective_roles|seat_roles)$/i.test(k)) add(v);
      else if (v && typeof v === "object") walk(v, depth + 1);
    }
  };
  walk(me, 0);
  return [...out];
}

export const SESSION_WRITER_SYSTEM = [
  "3.5.2 – roles in layers: many apps store more than one layer (an account type plus finer roles or permissions in other tables, e.g. staff roles, seat roles, feature grants). The session for a role must hold EVERY layer the pages of that role check, so its screens show their content and not an access-denied or not-found page – e.g. an admin session also gets every staff role / permission an admin can hold. If the code has an 'all roles' helper or a data migration that grants them, mirror it.",
  "You write ONE small script that a test tool runs against a LOCAL copy of this backend with an empty TEMPORARY database, to get signed-in sessions for screenshots – without the sign-in screen, the cloud identity service or MFA.",
  "Read the backend's own code first: how users, organizations / teams and their roles are stored, how a successful login issues its session (the function that makes the access / refresh token or session cookie), and how the repository's own tests create signed-in users (fixtures, factories, conftest). Reuse those functions – do not re-implement token signing or password hashing.",
  "The script reads AIW_ROLE (one of the role names you list), AIW_EMAIL and AIW_GROUP from the environment. It creates (or finds, if it exists) the user with that email, approved and active, in the organization / team named AIW_GROUP with that role (creating the organization and an owner if the role needs one), using the database the backend's own settings point at (the environment already holds them). Then it issues a session for that user exactly as a successful login does.",
  "It prints ONE JSON line on stdout: {\"access\": \"<access token>\", \"refresh\": \"<refresh token or omit>\", \"cookies\": [{\"name\": \"...\", \"value\": \"...\"}] (omit if none)} – or {\"error\": \"<why>\"} on failure. Nothing else on stdout (logs to stderr).",
  "Names, emails and organization names are clearly test data (start with qa-demo). Never touch any other data. Never call an external service. Never print a password or a secret other than the session itself.",
  "Write the script to the path you are given (and nothing else). Then report: the language (python or node), the role names the script accepts (exactly as the app names them), and anything a user of the script must know.",
].join("\n");

const WRITER_SCHEMA = {
  type: "object", additionalProperties: false, required: ["lang", "roles"],
  properties: { lang: { type: "string", enum: ["python", "node"] }, roles: { type: "array", items: { type: "string" } }, notes: { type: "string" } },
};

/**
 * Sessions for the given roles on the plugin's stack: the saved script, else one written now (once per repository) and
 * verified. Roles the script doesn't know fall back to its first role. Undefined values mean "no local session" (the
 * caller uses the real sign-in or says why).
 */
export async function localSessions(backend: ProjectConfig, stack: Stack, api: string, wanted: string[], python?: string,
  opts: { rolesChanged?: string[] } = {}): Promise<{ sessions: LocalSession[]; roles: string[] } | { error: string }> {
  if (!isPluginStack(stack)) return { error: "no temporary database of the plugin's own (a local session is never made on the .env or a shared database)" };
  // 3.5.2 (L37): the commit under test changes how roles are stored – the saved script predates that (its admin had no
  // staff role, so every admin page said "no staff role yet"): a script for THIS commit is written and used once, and
  // the saved one is kept for the other branches
  const forThisCommit = !!opts.rolesChanged?.length;
  let s = forThisCommit ? undefined : readSessionScript(backend.id);
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let fresh = false;
    if (!s) {
      const w = await writeSessionScript(backend, stack, lastError, forThisCommit ? `The commit under test changes how roles are stored (${opts.rolesChanged!.slice(0, 8).join(", ")}): read those files and make each role's session hold the new layers too.` : "");
      if ("error" in w) return w;
      s = w; fresh = true;
    }
    const roles = pickRoles(wanted, s.roles);
    const out: LocalSession[] = [];
    let failed = "";
    for (const role of roles) {
      const email = `qa-demo-${role.toLowerCase().replace(/[^a-z0-9]+/g, "-")}@example.com`;
      const r = runSessionScript(s, stack, role, email, python);
      if ("error" in r) { failed = `the session script failed for ${role}: ${r.error}`; break; }
      const me = await whoAmI(api, r.access);
      if (!me) { failed = `the backend did not accept the session made for ${role} (no "who am I" answer)`; break; }
      out.push({ role, email, ...r, me });
    }
    if (!failed) {
      // saved only once it worked and its sessions were verified – then reused with no AI
      if (fresh && !forThisCommit) saveSessionScript(backend.id, s);
      audit("service", "screenshots.local_session", undefined, { backend: backend.id, roles });
      return { sessions: out, roles: s.roles };
    }
    // a saved script that stopped working (the app changed): written again once, with the error
    logger.warn("local session failed", { backend: backend.id, error: failed });
    lastError = failed;
    if (!forThisCommit) forgetSessionScript(backend.id);
    s = undefined;
  }
  return { error: lastError || "no local session could be made" };
}

/**
 * 3.5.2 (L37): the changed files of the commit under test that define how roles / permissions are stored (models,
 * migrations, authorization modules) – a session script written before them does not know their layers.
 */
export function roleStorageFiles(files: string[]): string[] {
  return files.filter((f) => !/(^|\/)(tests?|__tests__|e2e|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/i.test(f)
    && /(role|permission|rbac|grant)/i.test(f.split("/").pop() ?? "")
    && /(^|\/)(models?|entities|migrations?|alembic|versions|authz|auth|permissions?|schema|db)\//i.test(f));
}

/** The wanted roles the script knows (by name, case-insensitive; "owner" ≈ "org owner"…), else its first role. */
export function pickRoles(wanted: string[], known: string[]): string[] {
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const out: string[] = [];
  for (const w of wanted) {
    const hit = known.find((k) => norm(k) === norm(w)) ?? known.find((k) => norm(k).includes(norm(w)) || norm(w).includes(norm(k)));
    if (hit && !out.includes(hit)) out.push(hit);
  }
  // nothing asked for: every role the script knows (a few seconds each) – the capture then signs in as whichever it needs
  if (!wanted.length) return known.slice(0, 8);
  return out.length ? out : known.slice(0, 1);
}

async function writeSessionScript(backend: ProjectConfig, stack: Stack, lastError: string, note = ""): Promise<SessionScript | { error: string }> {
  const { getRunner } = await import("../agents/runner.js");
  const rel = ".aiw-session/make_session.(py|mjs)";
  ensureDir(path.join(stack.dir!, ".aiw-session"));
  const r = await getRunner().run({
    agent: "session-writer", tier: "medium", system: SESSION_WRITER_SYSTEM, cwd: stack.dir!,
    tools: ["Read", "Grep", "Glob", "Write"], allow: ["Read", "Grep", "Glob", "Write"], maxTurns: 40, schema: WRITER_SCHEMA,
    prompt: [
      `Backend repository: ${backend.id} (this folder is its code at the commit under test).`,
      `Write the script to ${rel} – make_session.py for a Python backend, make_session.mjs for a Node backend.`,
      note,
      lastError ? `The previous script failed: ${lastError}\nFix the cause.` : "",
    ].filter(Boolean).join("\n\n"),
  } as any);
  if (!r.ok || !r.data) return { error: `writing the local session script failed${r.error ? `: ${truncate(r.error, 200)}` : ""}` };
  const lang = r.data.lang === "node" ? "node" : "python";
  const file = path.join(stack.dir!, ".aiw-session", lang === "python" ? "make_session.py" : "make_session.mjs");
  if (!fs.existsSync(file)) return { error: "the local session script was not written" };
  const roles = (Array.isArray(r.data.roles) ? r.data.roles : []).map(String).filter(Boolean);
  if (!roles.length) return { error: "the local session script names no roles" };
  return { lang, script: fs.readFileSync(file, "utf8"), roles, notes: r.data.notes, at: new Date().toISOString() };
}
