import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
process.env.AIW_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aiw3102c-"));
const { teamsSource, nothingNew } = await import("../brain/shared/sources/teamsMcp.js");
const { runReader } = await import("../brain/shared/reader.js");
const { getCursor, setCursor } = await import("../brain/shared/sources/types.js");
const { setRunner } = await import("../agents/runner.js");
const { upsertProject, normaliseProject } = await import("../core/config.js");

const A = "19:a@thread.v2", B = "19:b@thread.v2", T0 = "2026-01-10T10:00:00.000Z";
type Msg = { id: string; time?: string; text: string };
async function service(chats: Record<string, Msg[]>, o: { props?: string[]; raw?: string; fail?: boolean; hideSince?: boolean } = {}) {
  const calls: any[] = [];
  const srv = http.createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const m = JSON.parse(raw || "{}"); if (m.id === undefined) { res.writeHead(202); return res.end(); }
    const ok = (result: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })); };
    if (m.method === "tools/list") return ok({ tools: [{ name: "x_get_messages", inputSchema: { properties: Object.fromEntries((o.props ?? ["conversationId", "limit", "since"]).map((k) => [k, {}])) } }, { name: "x_send_message", inputSchema: { properties: {} } }] });
    if (m.method === "tools/call") {
      const a = m.params.arguments; calls.push(m.params);
      if (o.fail) return ok({ isError: true, content: [{ type: "text", text: "Too many requests" }] });
      const all = (chats[a.conversationId] ?? []).filter((x) => !a.since || (!o.hideSince && Date.parse(x.time!) > Date.parse(a.since)));
      return ok({ content: [{ type: "text", text: o.raw ?? JSON.stringify(all.slice(0, a.limit)) }] });
    }
    return ok({});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { calls, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
const old = { id: "1", time: "2026-01-10T09:00:00.000Z", text: "old" }, fresh = { id: "2", time: "2026-01-10T11:00:00.000Z", text: "we decided 5" };

test("3.10.2: 'nothing new' needs proof for every chosen chat; any doubt means Claude reads", async () => {
  const say = async (chats: Record<string, Msg[]>, ids: string[], o = {}) => { const s = await service(chats, o); try { return await nothingNew(s.url, {}, ids, T0); } finally { await s.close(); } };
  assert.equal(await say({ [A]: [old], [B]: [old] }, [A, B]), true);
  assert.equal(await say({ [A]: [old], [B]: [fresh, old] }, [A, B]), false, "one chat has news");
  assert.equal(await say({ [A]: [fresh, old] }, [A], { hideSince: true }), false, "an empty 'since' answer alone is no proof");
  assert.equal(await say({ [A]: [] }, [A]), false, "an empty chat is no proof (it may not be loaded)");
  assert.equal(await say({ [A]: [{ id: "1", text: "no time" }] }, [A]), false);
  assert.equal(await say({ [A]: [old] }, [A], { fail: true }), false);
  assert.equal(await say({ [A]: [old] }, [A], { raw: "3 messages" }), false);
  assert.equal(await say({ [A]: [old] }, [A], { props: ["conversationId", "limit"] }), false, "a service without a time filter");
  assert.equal(await nothingNew("http://127.0.0.1:9/mcp", {}, [A], T0), false);
});

test("3.10.2: a quiet chat starts no model and moves the bookmark; a new message starts it once", { timeout: 60_000 }, async () => {
  const chats: Record<string, Msg[]> = { [A]: [old] }; const s = await service(chats); let runs = 0;
  upsertProject(normaliseProject({ id: "pq", local: { path: process.env.AIW_HOME! }, roles: ["fullstack-developer"], brain: { backend: "local", teamsChats: [A], slackChannels: [], teamsMcpUrl: s.url } } as any));
  setRunner({ run: async () => { runs++; return { ok: true, text: "", tokensIn: 0, tokensOut: 0, costUsd: 0, model: "m", data: { notes: [] } }; } } as any);
  const read = async () => (await runReader("pq", { holder: "me" })).find((r) => r.source === "teams")!;
  try {
    setCursor("pq", "teams", T0, true, "");
    assert.equal((await read()).status, "empty"); assert.equal(runs, 0); assert.ok(getCursor("pq", "teams")! > T0);
    assert.ok(s.calls.every((c) => c.name === "x_get_messages" && c.arguments.conversationId === A), "only the chosen chat, only reading");
    setCursor("pq", "teams", T0, true, ""); chats[A] = [fresh, old];
    assert.equal((await read()).status, "ok"); assert.equal(runs, 1);
    process.env.AIW_V39_OFF = "brainTeamsPeek"; setCursor("pq", "teams", T0, true, ""); chats[A] = [old];
    assert.ok((await teamsSource.listNew("pq", T0)).mcp, "switched off: as before");
  } finally { delete process.env.AIW_V39_OFF; setRunner(undefined); await s.close(); }
});
