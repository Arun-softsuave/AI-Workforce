/**
 * 3.9 Shared Brain (M4): the user's Teams chats through the Teams Personal MCP (signed in as the user). The endpoint is
 * set per project at setup (brain.teamsMcpUrl, or workflow.v39.teamsMcpUrl for all projects) – never hard-coded.
 *  - Tool names are DISCOVERED (tools/list) and split by name: read/list/search/get allowed; send/post/reply/delete/
 *    update denied. If listing fails, the session gets the server and the guard checks every call by name.
 *  - Only the chats in brain.teamsChats can be read: the PreToolUse guard refuses any other chat argument.
 */
import { createHash } from "node:crypto";
import { getSecret, type SecretName } from "../../../core/secrets.js";
import { loadSettings, pluginDefaults, v39On } from "../../../core/config.js";
import { mcpAccessToken, type McpService } from "../../../connectors/mcpOAuth.js";
import { brainOf } from "../backend.js";
import { chatArgs, isReadTool, mcpSession, splitTools, readGuard } from "./toolPolicy.js";
import type { SourceAdapter } from "./types.js";

export const TEAMS_SERVER = "brain_teams";

/** The endpoint: the project's own, else the user's setting, else the plugin's defaults.json (3.9.7). */
export function teamsMcpUrl(projectId?: string): string | undefined {
  const own = projectId ? brainOf(projectId).teamsMcpUrl : undefined;
  if (own) return own;
  let v: unknown;
  try { v = (loadSettings().workflow as any)?.v39?.teamsMcpUrl; } catch { /* no settings */ }
  v ??= pluginDefaults().workflow?.v39?.teamsMcpUrl;
  return typeof v === "string" && /^https?:\/\//i.test(v.trim()) ? v.trim() : undefined;
}

/** 3.9.7: the browser sign-in for one endpoint (tokens encrypted on this computer; another endpoint has its own). */
export const teamsLoginService = (url: string): McpService =>
  ({ id: "teams-chats", label: "Microsoft Teams (your chats)", url, store: `teams-chats-${createHash("sha256").update(url).digest("hex").slice(0, 10)}`, grants: ["authorization_code"] });

/** The one place that signs requests to the Teams MCP: a token kept by hand (OS vault), else the browser sign-in. */
export async function teamsHeaders(url: string): Promise<Record<string, string>> {
  const t = getSecret("brain.teamsMcp.token" as SecretName) ?? (v39On("brainTeamsLogin") ? await mcpAccessToken(teamsLoginService(url)) : undefined);
  return t ? { authorization: `Bearer ${t}` } : {};
}

export const TEAMS_SIGN_IN = "Teams needs a sign-in to read your chats: aiw chats login (or /aiw-chats)";
type Discover = (url: string, headers: Record<string, string>) => Promise<string[] | undefined>;
/** Its tools – or an error: a source that cannot be reached must never look like "no new messages". */
const askTools: Discover = async (url, h) => {
  try { const names = await (await mcpSession(url, h)).listTools(); return names.length ? names : undefined; }
  catch (e: any) {
    if (e?.status === 401 || e?.status === 403) throw Object.assign(new Error(TEAMS_SIGN_IN), { signIn: true });
    throw new Error(`the Teams chat service could not be reached (${String(e?.message ?? e).slice(0, 120)})`);
  }
};
let discover: Discover = askTools;
/** For tests: replace tool discovery. */
export function setTeamsDiscovery(f?: Discover): void { discover = f ?? askTools; }

/** The time a message was posted, whatever the service calls it (undefined: not given or not a date). */
const postedAt = (m: any): number | undefined => {
  for (const k of ["time", "timestamp", "createdDateTime", "created_at", "createdAt", "sentAt", "date"]) { const v = Date.parse(String(m?.[k] ?? "")); if (!Number.isNaN(v)) return v; }
  return undefined;
};
const messagesOf = (text: string): any[] | undefined => {
  try { const j = JSON.parse(text); const a = Array.isArray(j) ? j : j?.messages ?? j?.items ?? j?.value; return Array.isArray(a) ? a : undefined; } catch { return undefined; }
};

/**
 * 3.10.2: is it PROVEN that no chosen chat has a message newer than `sinceIso`? Asked without a model, so a quiet chat
 * costs nothing. Proof per chat: its newest messages all carry a time and none is newer, and asking for newer ones gives
 * an empty list. Anything else (another shape, an error, no fitting tool) is "not proven": the session reads as before.
 */
export async function nothingNew(url: string, headers: Record<string, string>, chats: string[], sinceIso: string): Promise<boolean> {
  try {
    const since = Date.parse(sinceIso);
    if (!chats.length || Number.isNaN(since)) return false;
    const s = await mcpSession(url, headers, fetch, 90_000);
    const tool = (await s.listTools()).filter(isReadTool).find((t) => /(get|list|read|fetch)[_-]?(chat[_-]?)?messages$/i.test(t));
    const p = tool ? s.params(tool) : [];
    const chatKey = p.find((k) => chatArgs({ [k]: "x" }).length), sinceKey = p.find((k) => /^(since|after|from_?time|start_?time)$/i.test(k));
    if (!tool || !chatKey || !sinceKey) return false;
    const limit = p.includes("limit") ? { limit: 5 } : {};
    for (const chat of chats) {
      const newest = messagesOf(await s.callTool(tool, { [chatKey]: chat, ...limit }));
      if (!newest?.length || !newest.every((m) => (postedAt(m) ?? Infinity) <= since)) return false;
      const later = messagesOf(await s.callTool(tool, { [chatKey]: chat, [sinceKey]: sinceIso, ...limit }));
      if (!later || later.some((m) => (postedAt(m) ?? Infinity) > since)) return false;
    }
    return true;
  } catch { return false; }
}

export const teamsSource: SourceAdapter = {
  id: "teams", kind: "teams",
  enabled: (projectId) => !brainOf(projectId).chatsPaused && (brainOf(projectId).teamsChats ?? []).length > 0 && !!teamsMcpUrl(projectId),
  async listNew(projectId, since) {
    const url = teamsMcpUrl(projectId)!;
    const chats = brainOf(projectId).teamsChats ?? [];
    const h = await teamsHeaders(url);
    const names = await discover(url, h);
    const full = (n: string) => `mcp__${TEAMS_SERVER}__${n}`;
    const split = names ? splitTools(names.map(full)) : undefined;
    const sinceIso = since || new Date(Date.now() - 3 * 86400_000).toISOString();
    const now = new Date().toISOString();
    if (v39On("brainTeamsPeek") && names && await nothingNew(url, h, chats, sinceIso)) return { items: [], cursor: now };
    return {
      items: [],
      cursor: now,
      mcp: {
        server: TEAMS_SERVER,
        config: { type: "http", url, ...(Object.keys(h).length ? { headers: h } : {}) },
        // listed: exactly the read tools; not listed: the server, with every call checked by name in the guard
        allow: split ? split.allow : [`mcp__${TEAMS_SERVER}`],
        deny: split ? split.deny : [],
        guard: readGuard(TEAMS_SERVER, chats),
        instructions: `Read the messages posted between ${sinceIso} and ${now} in ONLY these Teams chats: ${chats.map((c) => `"${c}"`).join(", ")}. Use only the ${TEAMS_SERVER} read/search tools, and pass the chat's id in every call – calls across all chats are refused. Tools return the newest messages first and only a limited number: when a call returns as many as its limit, ask again with a higher limit or for the messages before the oldest one you got, until you reached the start of that time. Never send, reply or react. Each note's source_ref is "<chat>/<message id>" with the chat exactly as listed above (notes from any other chat are dropped).`,
        refsWithin: chats,
        check: async () => { await discover(url, h); },
      },
    };
  },
};
