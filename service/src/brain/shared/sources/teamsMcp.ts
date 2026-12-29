/**
 * 3.9 Shared Brain (M4): the user's Teams chats through the Teams Personal MCP (signed in as the user). The endpoint is
 * set per project at setup (brain.teamsMcpUrl, or workflow.v39.teamsMcpUrl for all projects) – never hard-coded.
 *  - Tool names are DISCOVERED (tools/list) and split by name: read/list/search/get allowed; send/post/reply/delete/
 *    update denied. If listing fails, the session gets the server and the guard checks every call by name.
 *  - Only the chats in brain.teamsChats can be read: the PreToolUse guard refuses any other chat argument.
 */
import { getSecret, type SecretName } from "../../../core/secrets.js";
import { loadSettings } from "../../../core/config.js";
import { brainOf } from "../backend.js";
import { discoverTools, splitTools, readGuard } from "./toolPolicy.js";
import type { SourceAdapter } from "./types.js";

export const TEAMS_SERVER = "brain_teams";

export function teamsMcpUrl(projectId: string): string | undefined {
  const b = brainOf(projectId);
  if (b.teamsMcpUrl) return b.teamsMcpUrl;
  try { const v = (loadSettings().workflow as any)?.v39?.teamsMcpUrl; return v ? String(v) : undefined; } catch { return undefined; }
}

/** Optional bearer token for the MCP (OS vault brain.teamsMcp.token); the MCP's own sign-in is used when absent. */
function headers(): Record<string, string> {
  const t = getSecret("brain.teamsMcp.token" as SecretName);
  return t ? { authorization: `Bearer ${t}` } : {};
}

let discover: typeof discoverTools = discoverTools;
/** For tests: replace tool discovery. */
export function setTeamsDiscovery(f?: typeof discoverTools): void { discover = f ?? discoverTools; }

export const teamsSource: SourceAdapter = {
  id: "teams", kind: "teams",
  enabled: (projectId) => !brainOf(projectId).chatsPaused && (brainOf(projectId).teamsChats ?? []).length > 0 && !!teamsMcpUrl(projectId),
  async listNew(projectId, since) {
    const url = teamsMcpUrl(projectId)!;
    const chats = brainOf(projectId).teamsChats ?? [];
    const h = headers();
    const names = await discover(url, h);
    const full = (n: string) => `mcp__${TEAMS_SERVER}__${n}`;
    const split = names ? splitTools(names.map(full)) : undefined;
    const sinceIso = since || new Date(Date.now() - 3 * 86400_000).toISOString();
    const now = new Date().toISOString();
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
        instructions: `Read the messages posted between ${sinceIso} and ${now} in ONLY these Teams chats: ${chats.map((c) => `"${c}"`).join(", ")}. Use only the ${TEAMS_SERVER} read/search tools, and pass the chat in every call (chatId) – calls across all chats are refused. Never send, reply or react. Each note's source_ref is "<chat>/<message id>" with the chat exactly as listed above (notes from any other chat are dropped).`,
        refsWithin: chats,
      },
    };
  },
};
