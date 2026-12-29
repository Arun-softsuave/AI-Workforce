/**
 * 3.9 Shared Brain (M11): `aiw brain shared setup|status|sync|search|read <project>`.
 * setup: backend (server | git | local) and its URL, the API key read HIDDEN and kept only in the OS vault (keyRef), the
 * sources (Teams Personal MCP endpoint + chats chosen from the list the MCP returns, Slack channel ids), and the
 * one-time git-share answer. Everything can also be given as flags for scripted setups.
 */
import { v39On, getProject, upsertProject, loadProjects, type ProjectBrain } from "../../core/config.js";
import { setSecret, type SecretName } from "../../core/secrets.js";
import { backendFor, keyRefFor, cfSecretRefFor } from "./backend.js";
import { syncProject } from "./index.js";
import { brainStatus } from "./controls.js";
import { formatNotes } from "./reader.js";
import { mcpSession, parseChatList, isReadTool } from "./sources/toolPolicy.js";
import { teamsHeaders, TEAMS_SIGN_IN } from "./sources/teamsMcp.js";

export interface SetupIo {
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
  say(text: string): void;
}

const list = (v: unknown) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : undefined);

/** 3.10.2: the first list after a sign-in can take a service 40 s and more (it loads every chat); 10 s cut it off. */
export const LIST_TIMEOUT_MS = 90_000;

/** List the user's chats through the MCP's list/search tool (read-only by name). */
export async function listTeamsChats(url: string, f: typeof fetch = fetch): Promise<{ id: string; title: string }[]> {
  // 3.9.7: signed in like the reader (before, every listing was refused by a server that needs a sign-in)
  let s: Awaited<ReturnType<typeof mcpSession>>;
  try { s = await mcpSession(url, await teamsHeaders(url), f, LIST_TIMEOUT_MS); }
  catch (e: any) { throw e?.status === 401 || e?.status === 403 ? Object.assign(new Error(TEAMS_SIGN_IN), { signIn: true }) : e; }
  const tools = (await s.listTools()).filter(isReadTool);
  const tool = tools.find((t) => /list.*chat|chats|get.*chats|conversations/i.test(t)) ?? tools.find((t) => /list/i.test(t));
  if (!tool) return [];
  return parseChatList(await s.callTool(tool, s.params(tool).includes("limit") ? { limit: 100 } : {}));
}

/** The chat picker (setup and `aiw chats add`): list the chats the MCP returns, the user types the numbers to read. */
export async function pickTeamsChats(url: string, io: SetupIo, current: string[], f: typeof fetch = fetch): Promise<string[]> {
  try {
    const chats = await listTeamsChats(url, f);
    if (!chats.length) { io.say("The Teams MCP returned no chats – sign in to it first, or give chat ids with --teams-chats."); return current; }
    io.say(chats.slice(0, 50).map((c, i) => `${i + 1}. ${c.title} (${c.id})`).join("\n"));
    const ans = (await io.ask("Numbers of the chats to read, comma-separated (Enter keeps the current choice): ")).trim();
    return ans ? ans.split(",").map((x) => chats[Number(x.trim()) - 1]?.id).filter((x): x is string => !!x) : current;
  } catch (e: any) { io.say(`Could not list chats (${String(e?.message ?? e).slice(0, 120)}) – give chat ids with --teams-chats.`); return current; }
}

export async function sharedSetup(projectId: string, flags: Record<string, unknown>, io: SetupIo, f: typeof fetch = fetch): Promise<{ ok: boolean; brain?: ProjectBrain; message: string }> {
  if (!v39On("brainSetup")) return { ok: false, message: "Shared brain setup is switched off (workflow.v39.brainSetup)." };
  const p = getProject(projectId);
  if (!p) return { ok: false, message: `No project ${projectId}.` };
  const cur = p.brain ?? { backend: "local" as const, teamsChats: [], slackChannels: [] };
  const pick = async (flag: string, q: string, dflt = ""): Promise<string> => {
    if (typeof flags[flag] === "string") return String(flags[flag]);
    if (flags.yes) return dflt;
    return ((await io.ask(`${q}${dflt ? ` [${dflt}]` : ""}: `)).trim() || dflt);
  };
  const backendRaw = (await pick("backend", "Where should the team's notes live – server, git or local", cur.backend)).toLowerCase();
  const backend = (["server", "git", "local"].includes(backendRaw) ? backendRaw : "local") as ProjectBrain["backend"];
  let url = cur.url;
  if (backend !== "local") url = await pick("url", backend === "server" ? "Memory server URL (https://…)" : "Shared private git repository URL", cur.url ?? "");
  if (backend !== "local" && !url) return { ok: false, message: "A URL is needed for the server and git backends." };
  if (backend === "server" && url && !/^https?:\/\//i.test(url)) return { ok: false, message: "The server URL must start with https:// (or http:// for a local test)." };
  let keyRef = cur.keyRef;
  if (backend === "server" && !flags["no-key"]) {
    const key = (await io.askHidden("API key from `aiw-memory-server invite <you>` (input is hidden; Enter keeps the saved one): ")).trim();
    if (key) { keyRef = keyRefFor(projectId); setSecret(keyRef as SecretName, key); }
    if (!keyRef) return { ok: false, message: "The server backend needs an API key." };
  }
  // optional Cloudflare Access service token (only when the server sits behind Cloudflare Access)
  let cfAccessClientId = backend === "server" ? cur.cfAccessClientId : undefined;
  let cfAccessSecretRef = backend === "server" ? cur.cfAccessSecretRef : undefined;
  if (backend === "server") {
    const id = (await pick("cf-access-client-id", "Cloudflare Access service token Client ID (empty = not behind Access)", cur.cfAccessClientId ?? "")).trim();
    cfAccessClientId = id || undefined;
    if (!cfAccessClientId) cfAccessSecretRef = undefined;
    else if (!flags.yes) {
      const sec = (await io.askHidden("Cloudflare Access service token Client Secret (input is hidden; Enter keeps the saved one): ")).trim();
      if (sec) { cfAccessSecretRef = cfSecretRefFor(projectId); setSecret(cfAccessSecretRef as SecretName, sec); }
    }
    if (cfAccessClientId && !cfAccessSecretRef) return { ok: false, message: "A Cloudflare Access Client ID needs its Client Secret too." };
  }
  // sources
  const teamsMcpUrl = (await pick("teams-mcp-url", "Teams Personal MCP URL (empty = no Teams source)", cur.teamsMcpUrl ?? "")) || undefined;
  let teamsChats = list(flags["teams-chats"]) ?? cur.teamsChats ?? [];
  if (teamsMcpUrl && !list(flags["teams-chats"]) && !flags.yes) teamsChats = await pickTeamsChats(teamsMcpUrl, io, teamsChats, f);
  const slackChannels = list(flags["slack-channels"]) ?? (flags.yes ? cur.slackChannels ?? [] : list(await io.ask(`Slack channel ids to read, comma-separated [${(cur.slackChannels ?? []).join(",")}]: `)) ?? cur.slackChannels ?? []);
  const gs = typeof flags["git-share"] === "string" ? String(flags["git-share"]).toLowerCase() : flags.yes ? "" : (await io.ask("Share confirmed code knowledge in .claude/aiw/ with ticket PRs (changes .gitignore)? yes/no/later: ")).trim().toLowerCase();
  // 3.9.2: a hand-made setup is an override – auto-connect (GitHub sign-in) leaves it alone from now on
  const brain: ProjectBrain = { backend, manual: true, ...(backend === "server" ? { auth: "key" as const } : {}), ...(url && backend !== "local" ? { url } : {}), ...(keyRef ? { keyRef } : {}),
    ...(cfAccessClientId ? { cfAccessClientId } : {}), ...(cfAccessSecretRef ? { cfAccessSecretRef } : {}), teamsChats, slackChannels,
    ...(cur.chatsPaused ? { chatsPaused: true } : {}),
    ...(teamsMcpUrl ? { teamsMcpUrl } : {}), ...(gs === "yes" || gs === "y" ? { gitShare: true } : gs === "no" || gs === "n" ? { gitShare: false } : typeof cur.gitShare === "boolean" ? { gitShare: cur.gitShare } : {}) };
  upsertProject({ ...p, brain });
  if (brain.gitShare === true) { const GL = await import("./gitLayer.js"); GL.setGitShare(projectId, true); }
  const h = await backendFor(projectId, brain).health();
  if (h.ok) await syncProject(projectId).catch(() => {});
  return { ok: true, brain, message: `Shared brain for ${projectId}: ${backend}${url ? ` (${url})` : ""} – ${h.ok ? `reachable, ${h.notes ?? 0} notes` : `NOT reachable yet (${h.error ?? "?"}) – notes wait in the outbox`}. Sources: ${[teamsChats.length ? `Teams ${teamsChats.length} chat(s)` : "", slackChannels.length ? `Slack ${slackChannels.length} channel(s)` : "", "transcripts", "ticket retrospectives"].filter(Boolean).join(", ")}.` };
}

/** The other sub-commands; returns the text to print. */
export async function sharedCommand(verb: string, projectId: string | undefined, rest: string[]): Promise<string> {
  if (verb === "status") {
    const st = await brainStatus(projectId ? [projectId] : undefined);
    // 3.9.2: projects that did not auto-connect, with the reason
    const { autoStatus, isAutoConnected } = await import("./autoConnect.js");
    const notConnected = loadProjects().filter((p) => (!projectId || p.id === projectId) && !isAutoConnected(p.brain))
      .map((p) => `${p.id}: not on the team server – ${autoStatus(p.id)?.reason ?? "not tried yet (the service connects it at start and on the brain timer)"}`);
    if (!st.length) return [...notConnected, "No project has a shared brain yet – connect GitHub, or run: aiw brain shared setup <project>"].join("\n");
    return st.map((s) => [`${s.project}: ${s.backend}${s.url ? ` ${s.url}` : ""}${s.space && s.space !== s.project ? ` space ${s.space}` : ""}${s.auth ? ` (${s.auth === "github" ? "GitHub sign-in" : "invite key"})` : ""} – ${s.health.ok ? "reachable" : `unreachable (${s.health.error ?? "?"})`}`,
      `  notes cached ${s.cached}, outbox ${s.outbox}, last 24 h: ${s.stats.fresh} new, ${s.stats.updated} updated, ${s.stats.open} open, ${s.stats.wrong} wrong`,
      `  sources: ${s.sources.map((x) => `${x.id} ${x.enabled ? (x.down ? "DOWN" : x.ok === false ? "failed" : "on") : "off"}`).join(", ")}`,
      `  git share: ${s.gitShare === undefined ? (s.backend === "server" ? "off (the team server shares the knowledge)" : "not asked yet") : s.gitShare ? "yes" : "no"}`,
      ...(autoStatus(s.project)?.ok ? [`  ${autoStatus(s.project)!.reason}`] : []),
      ...(s.migrated ? [`  local knowledge uploaded: ${s.migrated}`] : []),
      ...(s.byKind && Object.keys(s.byKind).length ? [`  notes by kind: ${Object.entries(s.byKind).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`] : [])].join("\n")).concat(notConnected).join("\n\n");
  }
  // 3.9.3 (G4): upload the existing local knowledge once (backup copy first; idempotent)
  if (verb === "migrate") {
    const P = await import("./project.js");
    const list = projectId ? [await P.migrateProject(projectId, { force: rest.includes("--force") })] : await P.migrateAll();
    return list.map((m) => m.skipped ? `${m.project}: skipped – ${m.skipped}`
      : `${m.project}: ${m.sent ? `${m.sent} item(s) uploaded` : `${m.queued} batch(es) waiting in the outbox (${m.error ?? "server unreachable"})`} – ${Object.entries(m.byKind).map(([k, v]) => `${k} ${v}`).join(", ") || "nothing local"}${m.backup ? `; backup ${m.backup}` : ""}`).join("\n")
      || "Every project with a shared brain is migrated already.";
  }
  if (!projectId) return `Usage: aiw brain shared ${verb} <project>`;
  // 3.9.4: --full fetches the whole space again (repairs a cache that missed notes) and regenerates the local views
  if (verb === "sync" && rest.includes("--full")) { const { resetCacheSince } = await import("./cache.js"); resetCacheSince(projectId); }
  if (verb === "sync") { const r = await syncProject(projectId); return r.ok ? `Synced ${projectId}: ${r.sent} outbox batch(es) sent, ${r.changed} note(s) changed, ${r.total} cached.${r.readOnly ? ` You can read this brain but not add to it (no push access): ${r.left} batch(es) of yours wait on this computer.` : ""}` : `Sync failed: ${r.error} – ${r.left} batch(es) stay in the outbox.`; }
  if (verb === "search") { const q = rest.join(" "); if (!q) return "Usage: aiw brain shared search <project> <words>"; const n = await (await import("./knowledge.js")).searchTeam(projectId, q, 10); return n.length ? formatNotes(n) : "Nothing found."; }
  if (verb === "read") { const { runReader } = await import("./reader.js"); return (await runReader(projectId)).map((r) => `${r.source}: ${r.status}${r.detail ? ` – ${r.detail}` : ""}`).join("\n") || "No sources are set up."; }
  return "Usage: aiw brain shared setup|status|sync|search|read|migrate <project>";
}
