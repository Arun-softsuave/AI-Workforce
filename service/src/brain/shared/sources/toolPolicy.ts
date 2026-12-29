/**
 * 3.9 Shared Brain (M4/M5): which MCP tools a reader may call – decided by CODE, by name, after asking the server which
 * tools it has (tools/list). Read/list/search/get tools are allowed; anything that sends, posts, replies, deletes or
 * changes is denied, and the deny list wins. When the server cannot be listed, the session gets the whole server and
 * the same rule runs in the PreToolUse guard for every call.
 */

const ALLOW = /(^|[_\-.\s]|[a-z](?=[A-Z]))(read|list|search|get|find|fetch|query|history|lookup|view)|^(read|list|search|get|find|fetch|query|lookup|view)/i;
const DENY = /(send|post|reply|delete|remove|update|edit|create|write|upload|forward|share|react|mark|set|add|invite|leave|join|pin|archive|patch|put|move|rename)/i;

/** Is this tool name a read-only one? (deny wins over allow) */
export function isReadTool(name: string): boolean {
  const bare = name.startsWith("mcp__") ? name.split("__").slice(2).join("__") : name;
  if (DENY.test(bare)) return false;
  return ALLOW.test(bare);
}

export function splitTools(names: string[]): { allow: string[]; deny: string[] } {
  const allow: string[] = [], deny: string[] = [];
  for (const n of names) (isReadTool(n) ? allow : deny).push(n);
  return { allow, deny };
}

/** Chat / channel arguments in a tool call (any key that names a chat, conversation, thread or channel). */
const CHAT_KEY = /^(chat|chats|chatid|chat_id|chatids|conversation|conversationid|conversation_id|thread|threadid|thread_id|channel|channelid|channel_id|channels|room|roomid|room_id)$/i;

export function chatArgs(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  // 3.9.7: at any depth – a gateway tool takes the real arguments nested ({action, args: {conversationId}})
  const walk = (o: unknown, depth: number): void => {
    if (depth > 6 || !o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (!Array.isArray(o) && CHAT_KEY.test(k.replace(/[-\s]/g, "")) && (typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x !== "object")))) out.push(...(Array.isArray(v) ? v.map(String) : [v]));
      else walk(v, depth + 1);
    }
  };
  walk(input, 0);
  return out;
}

/**
 * The guard for one session: refuses non-read tools, any call that names a chat that was not chosen, and (3.9.1) any
 * call that names NO chat – a search or list across all chats returns messages and titles of chats that were not
 * chosen. Every call must be scoped to a chosen chat through a chat argument (chatId / chat / conversationId …).
 */
export function readGuard(server: string, chosen: string[]): (tool: string, input: Record<string, unknown>) => string | undefined {
  const ok = new Set(chosen.map((c) => c.trim().toLowerCase()).filter(Boolean));
  return (tool, input) => {
    if (!tool.startsWith(`mcp__${server}__`)) return undefined;              // not this source's tool
    if (!isReadTool(tool)) return `Refused: ${tool} is not a read-only tool (the brain reader never sends or changes anything).`;
    // 3.9.7: a tool that runs other actions by name is refused – its inner call could reach any chat; the named tools do the same
    if (/(^|_)(query|run|execute|call|invoke|do)$/i.test(tool) || ["action", "code", "tool"].some((k) => k in (input ?? {}))) return `Refused: ${tool} runs other actions – use the named read tools with the chat's id.`;
    const chats = chatArgs(input);
    if (!chats.length) return `Refused: ${tool} must be limited to one of the chosen chats (${[...ok].join(", ") || "none"}) – pass it as chatId (or chat / conversationId). Searches and lists across all chats are not allowed.`;
    const bad = chats.filter((c) => !ok.has(c.trim().toLowerCase()));
    if (bad.length) {
      return `Refused: chat ${bad.join(", ")} is not one of the chosen chats for this project (${[...ok].join(", ") || "none"}).`;
    }
    return undefined;
  };
}

/**
 * Ask an MCP server (streamable HTTP, JSON-RPC) for its tool names: initialize → notifications/initialized → tools/list.
 * Returns undefined when it can't be listed (no sign-in, offline) – callers then fall back to the guard.
 */
export async function discoverTools(url: string, headers: Record<string, string> = {}, f: typeof fetch = fetch, timeoutMs = 10_000): Promise<string[] | undefined> {
  try { const s = await mcpSession(url, headers, f, timeoutMs); const names = await s.listTools(); return names.length ? names : undefined; } catch { return undefined; }
}

/**
 * A minimal MCP client over streamable HTTP. callTool refuses any tool that is not read-only by name (isReadTool) –
 * used at setup to list the user's chats, never to send.
 */
export async function mcpSession(url: string, headers: Record<string, string> = {}, f: typeof fetch = fetch, timeoutMs = 10_000): Promise<{ listTools(): Promise<string[]>; params(tool: string): string[]; callTool(name: string, args: Record<string, unknown>): Promise<string> }> {
  let session: string | undefined;
  const shapes = new Map<string, string[]>();
  let nextId = 1;
  const rpc = async (body: any): Promise<any> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await f(url, { method: "POST", signal: ctrl.signal, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body) });
      session = r.headers.get("mcp-session-id") ?? session;
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
      if (body.id === undefined) return undefined;
      if (r.status === 202) return undefined;
      const text = await r.text();
      if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
        for (const line of text.split(/\r?\n/)) if (line.startsWith("data:")) { try { const j = JSON.parse(line.slice(5).trim()); if (j.id === body.id) return j; } catch { /* next */ } }
        return undefined;
      }
      return JSON.parse(text);
    } finally { clearTimeout(t); }
  };
  const init = await rpc({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aiw-brain-reader", version: "1.0.0" } } });
  if (init?.error) throw new Error(String(init.error.message ?? "initialize failed"));
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});
  return {
    async listTools() {
      const names: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const r = await rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: cursor ? { cursor } : {} });
        for (const t of r?.result?.tools ?? []) if (t?.name) { names.push(String(t.name)); shapes.set(String(t.name), Object.keys(t.inputSchema?.properties ?? {})); }
        cursor = r?.result?.nextCursor;
        if (!cursor) break;
      }
      return names;
    },
    params: (tool: string) => shapes.get(tool) ?? [],
    async callTool(name: string, args: Record<string, unknown>) {
      if (!isReadTool(name)) throw new Error(`refused: ${name} is not a read-only tool`);
      const r = await rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
      if (r?.error) throw new Error(String(r.error.message ?? "tool call failed"));
      const text = (r?.result?.content ?? []).map((c: any) => (c?.type === "text" ? String(c.text) : "")).join("\n");
      if (r?.result?.isError) throw new Error(text.slice(0, 300) || `${name} failed`);
      return text;
    },
  };
}

/** Pick chat names/ids out of a list-chats tool's text (JSON array/object or "title (id)" lines). */
export function parseChatList(text: string): { id: string; title: string }[] {
  const out: { id: string; title: string }[] = [];
  const add = (id: unknown, title: unknown) => { const i = String(id ?? "").trim(); if (i && !out.some((x) => x.id === i)) out.push({ id: i, title: String(title ?? i).trim() || i }); };
  try {
    // a server may add a line of its own after the data
    let j: any;
    try { j = JSON.parse(text); } catch { j = JSON.parse(text.slice(0, Math.max(text.lastIndexOf("]"), text.lastIndexOf("}")) + 1)); }
    const arr = Array.isArray(j) ? j : (j.chats ?? j.items ?? j.value ?? j.results ?? []);
    for (const c of arr) add(c.id ?? c.chatId ?? c.conversationId, c.title ?? c.topic ?? c.name ?? c.displayName);
    if (out.length) return out;
  } catch { /* not JSON */ }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:[-*\d.)]+\s*)?(.+?)\s*[([]\s*((?:19:|48:|\d{2}:)[^)\]\s]+)\s*[)\]]/.exec(line);
    if (m) add(m[2], m[1]);
  }
  return out;
}
