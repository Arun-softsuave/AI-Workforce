/**
 * AIW 3.9.7: every new user finds the right brain, and Teams chats can really be read.
 * "New user" tests: the REAL memory server, a fake GitHub, and for every person an own process with an own home folder –
 * the way it was broken before (frontend first, frontend only, read-only) was invisible on a computer already connected.
 */
import "./helpers.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

process.env.AIW_NO_BROWSER = "1";
process.env.AIW_OAUTH_PORT = String(47700 + Math.floor(Math.random() * 90));
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEMSRV = path.resolve(DIST, "..", "..", "memory-server", "src", "cli.js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aiw397-"));

type Access = Record<string, "push" | "pull">;
const BOTH: Access = { "acme/shop-api": "push", "acme/shop-web": "push" };
const PEOPLE: Record<string, Access> = { ann: BOTH, bob: BOTH, cat: BOTH, dan: BOTH, rita: { "acme/shop-api": "pull", "acme/shop-web": "pull" }, eve: { "eve/toy": "push" } };
let ghDown = false;
let gh: http.Server, ghUrl = "";
const servers: ChildProcess[] = [];

before(async () => {
  gh = http.createServer((req, res) => {
    const json = (s: number, b: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (ghDown) return json(502, {});
    const who = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!PEOPLE[who]) return json(401, {});
    if (req.url === "/user") return json(200, { login: who });
    const repo = /^\/repos\/(.+)$/.exec(req.url ?? "")?.[1] ?? "";
    const p = PEOPLE[who][repo];
    return p ? json(200, { id: [...repo].reduce((a, c) => a * 31 + c.charCodeAt(0) | 0, 7) >>> 0, full_name: repo, private: true, permissions: { pull: true, push: p === "push" } }) : json(404, {});
  });
  await new Promise<void>((r) => gh.listen(0, "127.0.0.1", () => r()));
  ghUrl = `http://127.0.0.1:${(gh.address() as AddressInfo).port}`;
});
after(async () => {
  for (const s of servers) s.kill();
  await new Promise<void>((r) => gh.close(() => r()));
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }); } catch { /* our own temp folder; Windows may hold a file */ }
});

let n = 0;
interface Brain { url: string; vault: string; proc: ChildProcess; spaces: () => any }
async function brain(vault = path.join(TMP, `vault${n++}`), port?: number): Promise<Brain> {
  port ??= await new Promise<number>((r) => { const s = http.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
  const proc = spawn(process.execPath, [MEMSRV, "serve", "--vault", vault, "--port", String(port), "--no-watch"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GITHUB_API_URL: ghUrl } });
  servers.push(proc);
  await new Promise<void>((ok, no) => { proc.stdout!.on("data", (d) => /listening/.test(String(d)) && ok()); proc.on("exit", () => no(new Error("memory server exited"))); });
  return { url: `http://127.0.0.1:${port}`, vault, proc, spaces: () => JSON.parse(fs.readFileSync(path.join(vault, ".spaces.json"), "utf8")) };
}

const clones = new Map<string, string>();
function clone(repo: string): string {
  if (!clones.has(repo)) {
    const d = path.join(TMP, `clone-${clones.size}`);
    execFileSync("git", ["init", "-q", d], { windowsHide: true });
    execFileSync("git", ["-C", d, "remote", "add", "origin", `https://github.com/${repo}.git`], { windowsHide: true });
    clones.set(repo, d);
  }
  return clones.get(repo)!;
}

/** One person's computer: an own process and home folder; `code` may use add(), sync(), save(), read() and the modules. */
async function person(name: string, b: Brain | { url: string }, code: string, home = path.join(TMP, `home-${name}-${n++}`)): Promise<any> {
  const m = (f: string) => JSON.stringify(new URL(`file:///${path.join(DIST, f).replace(/\\/g, "/")}`).href);
  const clonesOf = Object.fromEntries(["acme/shop-api", "acme/shop-web", "eve/toy"].map((r) => [r, clone(r)]));
  const src = `
    const C = await import(${m("core/config.js")}), A = await import(${m("brain/shared/autoConnect.js")}), B = await import(${m("brain/shared/backend.js")});
    const I = await import(${m("brain/shared/index.js")}), K = await import(${m("brain/shared/cache.js")}), O = await import(${m("brain/shared/outbox.js")}), S = await import(${m("brain/shared/setup.js")});
    const clones = ${JSON.stringify(clonesOf)};
    if (!C.loadProjects().length) C.saveSettings({ ...structuredClone(C.DEFAULT_SETTINGS), notifications: { ...C.DEFAULT_SETTINGS.notifications, primary: "inbox", fallback: [] }, workflow: { ...C.DEFAULT_SETTINGS.workflow, v39: { brainUrl: ${JSON.stringify(b.url)} } } });
    B.setGithubTokenProvider(() => ${JSON.stringify(name)});
    const put = (id, repo, group) => C.upsertProject(C.normaliseProject({ id, group, local: { path: clones[repo] }, roles: ["fullstack-developer"] }));
    const add = async (id, repo, group) => { put(id, repo, group); return A.autoConnect(id); };
    const sync = (id) => I.syncProject(id);
    const save = (id, claim) => I.saveTeamNotes(id, [{ project: id, kind: "decision", subject: claim, claim, source: "ticket" }]);
    const read = (id) => K.cacheNotes(id).filter((x) => x.kind !== "hub").map((x) => x.claim).sort();
    const space = (id) => B.spaceOf(id);
    const out = await (async () => { ${code} })();
    process.stdout.write("\\n@@" + JSON.stringify(out ?? null) + "@@\\n", () => process.exit(0));`;
  return new Promise((ok, no) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", src], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AIW_HOME: home, AIW_SECRETS: "memory", AIW_PLUGIN_DEFAULTS: "0" } });
    let o = "", e = "";
    p.stdout.on("data", (d) => { o += d; }); p.stderr.on("data", (d) => { e += d; });
    p.on("exit", () => { const x = /@@(.*)@@/s.exec(o); if (x) ok(JSON.parse(x[1])); else no(new Error(`${name}: ${e.slice(-1500) || o}`)); });
  });
}

test("new users: frontend only, backend only, both in either order, grouped or not – all get the project's one brain", { timeout: 120_000 }, async () => {
  const b = await brain();
  const ann = await person("ann", b, `const r = await add("api", "acme/shop-api", "shop"); await add("web", "acme/shop-web", "shop"); await save("api", "Login uses OTP"); return [r.reason, space("api"), space("web")];`);
  assert.match(ann[0], /a new one was created/);
  const see = (p: string) => `${p} await Promise.all(C.loadProjects().map((x) => sync(x.id))); return C.loadProjects().map((x) => [space(x.id), read(x.id)]);`;
  const all = await Promise.all([
    person("bob", b, see(`await add("fe", "acme/shop-web");`)),
    person("bob", b, see(`await add("be", "acme/shop-api");`)),
    person("cat", b, see(`await add("fe", "acme/shop-web", "g"); await add("be", "acme/shop-api", "g");`)),
    person("cat", b, see(`await add("be", "acme/shop-api", "g"); await add("fe", "acme/shop-web", "g");`)),
    person("dan", b, see(`await add("fe", "acme/shop-web"); await add("be", "acme/shop-api");`)),
  ]);
  for (const who of all) for (const [sp, notes] of who) { assert.equal(sp, "acme__shop-api"); assert.deepEqual(notes, ["Login uses OTP"]); }
  // another project is separate, and its owner sees nothing of this one
  const eve = await person("eve", b, `const r = await add("toy", "eve/toy"); const no = await add("x", "acme/shop-web"); return [r.space, no.ok, no.reason, space("x")];`);
  assert.equal(eve[0], "eve__toy"); assert.equal(eve[1], false); assert.match(eve[2], /cannot open any of these repositories/); assert.equal(eve[3], "x");
  assert.deepEqual(Object.keys(b.spaces().spaces).sort(), ["acme__shop-api", "eve__toy"]);
});

test("a read-only person joins, reads, is told once, and a refused save does not stop new notes", { timeout: 90_000 }, async () => {
  const b = await brain();
  const early = await person("rita", b, `return add("fe", "acme/shop-web");`);
  assert.equal(early.ok, false); assert.match(early.reason, /no shared brain for this project yet/);
  await person("ann", b, `await add("api", "acme/shop-api"); await add("web", "acme/shop-web", "x"); await save("api", "First note");`);
  const home = path.join(TMP, "home-rita-fixed");
  const r1 = await person("rita", b, `const r = await add("be", "acme/shop-api"); await sync("be"); const s = await save("be", "Rita's own note");
    const st = await S.sharedCommand("status", "be", []); return [r.ok, r.reason, s.saved, s.queued, read("be"), st];`, home);
  assert.equal(r1[0], true); assert.match(r1[1], /joined the project's existing brain.*read only/);
  assert.equal(r1[2], false); assert.equal(r1[3], 1); assert.deepEqual(r1[4], ["First note", "Rita's own note"]);
  assert.match(r1[5], /reachable[\s\S]*joined the project's existing brain/);
  await person("ann", b, `await add("api", "acme/shop-api"); await save("api", "Second note");`);
  const r2 = await person("rita", b, `const a = await sync("be"), c = await sync("be"); const { getMeta } = await import(${JSON.stringify(new URL("../core/db.js", import.meta.url).href)}); return [a, c, read("be"), O.outboxSize("be"), !!getMeta("brain.down.be.read-only"), !!getMeta("brain.down.be.server")];`, home);
  assert.equal(r2[0].ok, true); assert.equal(r2[0].readOnly, true);
  assert.deepEqual(r2[2], ["First note", "Rita's own note", "Second note"]);
  assert.equal(r2[3], 1, "the own note is kept"); assert.equal(r2[4], true); assert.equal(r2[5], false, "read-only is not reported as an outage");
  // access given later: the note goes out by itself
  PEOPLE.rita["acme/shop-api"] = "push";
  try {
    const again = await brain(b.vault);                          // a fresh server: no cached permission
    const r3 = await person("rita", again, `C.upsertProject({ ...C.getProject("be"), brain: { ...C.getProject("be").brain, url: ${JSON.stringify(again.url)} } }); const s = await sync("be"); return [s.sent, O.outboxSize("be")];`, home);
    assert.deepEqual(r3, [1, 0]);
  } finally { PEOPLE.rita["acme/shop-api"] = "pull"; }
});

test("server or GitHub down: nothing is created; notes made meanwhile arrive once it is back", { timeout: 90_000 }, async () => {
  const b = await brain();
  const port = Number(new URL(b.url).port), home = path.join(TMP, "home-bob-offline");
  ghDown = true;
  let r: any;
  try { r = await person("bob", b, `return add("fe", "acme/shop-web");`, home); } finally { ghDown = false; }
  assert.equal(r.ok, false); assert.match(r.reason, /could not decide.*nothing was created/);
  assert.ok(!fs.existsSync(path.join(b.vault, ".spaces.json")));
  b.proc.kill(); await new Promise((x) => b.proc.once("exit", x));
  const off = await person("bob", b, `const r = await A.autoConnect("fe"); const s = await save("fe", "Written before joining"); return [r.ok, s.saved, space("fe")];`, home);
  assert.deepEqual(off, [false, true, "fe"]);
  const back = await brain(b.vault, port);
  await person("ann", back, `await add("api", "acme/shop-api", "s"); await add("web", "acme/shop-web", "s");`);
  const on = await person("bob", back, `const r = await A.autoConnectAll(); await sync("fe"); return [r.fe.reason, space("fe"), read("fe")];`, home);
  assert.match(on[0], /1 earlier note\(s\) from this computer sent/);
  assert.equal(on[1], "acme__shop-api"); assert.deepEqual(on[2], ["Written before joining"]);
  const ann = await person("ann", back, `await add("api", "acme/shop-api"); await sync("api"); return read("api");`);
  assert.deepEqual(ann, ["Written before joining"]);
});

test("a person already in a wrong, separate brain is moved, with the notes of both; waiting notes come along", { timeout: 90_000 }, async () => {
  const b = await brain(), home = path.join(TMP, "home-bob-wrong");
  await person("ann", b, `await add("api", "acme/shop-api"); await save("api", "From the backend");`);
  const bob = await person("bob", b, `await add("fe", "acme/shop-web"); await save("fe", "From the frontend"); O.queueSave("fe", [{ project: "fe", kind: "fact", subject: "waiting", claim: "Was waiting", source: "ticket" }]); return space("fe");`, home);
  assert.equal(bob, "acme__shop-web", "nobody has said yet that they are one project");
  await person("cat", b, `await add("fe", "acme/shop-web", "g"); await add("be", "acme/shop-api", "g");`);
  assert.deepEqual(Object.keys(b.spaces().spaces), ["acme__shop-api"]);
  const moved = await person("bob", b, `const due = A.recheckDue(); await A.autoConnectAll({ recheck: true }); await sync("fe"); return [due, A.recheckDue(), space("fe"), read("fe"), C.getProject("fe").brain.teamsChats];`, home);
  assert.deepEqual(moved, [true, false, "acme__shop-api", ["From the backend", "From the frontend", "Was waiting"], []]);
  // a failed check changes nothing for someone who is connected
  b.proc.kill(); await new Promise((x) => b.proc.once("exit", x));
  const still = await person("bob", b, `const r = await A.autoConnectAll({ recheck: true }); return [r.fe.ok, space("fe"), read("fe").length];`, home);
  assert.deepEqual(still, [true, "acme__shop-api", 3]);
});

// ------------------------------------------------------------------ Teams chats

/** A stand-in that behaves like the real service: 401 without a sign-in, no renewal token, no expiry time, a gateway tool. */
async function fakeTeams() {
  const st = { registered: [] as any[], issued: "", signIns: 0, listFails: false, calls: [] as any[] };
  let challenge = "";
  const srv = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, u = new URL(req.url ?? "/", base);
    const json = (s: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(JSON.stringify(b)); };
    let raw = ""; for await (const c of req) raw += c;
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["teams"] });
    if (u.pathname === "/.well-known/oauth-authorization-server") return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["teams"] });
    if (u.pathname === "/register") { const b = JSON.parse(raw); st.registered.push(b); return json(201, { client_id: "c1", redirect_uris: b.redirect_uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }); }
    if (u.pathname === "/authorize") { challenge = u.searchParams.get("code_challenge")!; const back = new URL(u.searchParams.get("redirect_uri")!); back.searchParams.set("code", "k"); back.searchParams.set("iss", base); if (u.searchParams.get("state")) back.searchParams.set("state", u.searchParams.get("state")!); res.writeHead(302, { location: back.toString() }); return res.end(); }
    if (u.pathname === "/token") { const f = new URLSearchParams(raw); if (f.get("grant_type") !== "authorization_code" || crypto.createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") !== challenge) return json(400, { error: "invalid_grant" }); st.issued = `key-${++st.signIns}`; return json(200, { access_token: st.issued, token_type: "Bearer", scope: "teams" }); }
    if (u.pathname !== "/mcp") return json(404, {});
    if (req.method !== "POST") return json(405, {});
    if (!st.issued || req.headers.authorization !== `Bearer ${st.issued}`) return json(401, { error: "sign in" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="teams"` });
    const m = JSON.parse(raw);
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    const ok = (result: unknown) => json(200, { jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } });
    if (m.method === "tools/list") return ok({ tools: ["teams_list_chats", "teams_get_messages", "teams_query", "teams_send_message"].map((name) => ({ name, inputSchema: { type: "object", properties: name === "teams_list_chats" ? { limit: {} } : { conversationId: {} } } })) });
    if (m.method === "tools/call") { st.calls.push(m.params); return st.listFails ? ok({ isError: true, content: [{ type: "text", text: "Too many requests (19:x)" }] }) : ok({ content: [{ type: "text", text: JSON.stringify([{ id: "19:team@thread.v2", title: "Shop team" }, { id: "19:other@thread.v2", title: "Lunch" }], null, 2) }, { type: "text", text: "Tip: refresh the connector." }] }); }
    return ok({});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { st, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }) };
}

test("Teams: sign in, list, read, sign-in ends → told once and nothing skipped, sign in again → reading continues where it stopped", { timeout: 60_000 }, async () => {
  const T = await import("../brain/shared/sources/teamsMcp.js");
  const M = await import("../connectors/mcpOAuth.js");
  const { listTeamsChats } = await import("../brain/shared/setup.js");
  const { runReader } = await import("../brain/shared/reader.js");
  const { getCursor } = await import("../brain/shared/sources/types.js");
  const { isDown } = await import("../brain/shared/index.js");
  const { setRunner } = await import("../agents/runner.js");
  const { upsertProject, normaliseProject, saveSettings, DEFAULT_SETTINGS, removeProject } = await import("../core/config.js");
  const { db } = await import("../core/db.js");
  const t = await fakeTeams();
  saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "inbox", fallback: [] } });
  upsertProject(normaliseProject({ id: "tp", local: { path: TMP }, roles: ["fullstack-developer"], brain: { backend: "local", teamsChats: ["19:team@thread.v2"], slackChannels: [], teamsMcpUrl: t.url } }));
  const svc = T.teamsLoginService(t.url);
  const signIn = () => M.mcpLogin(svc, async (u) => { await fetch(u); });
  let during: (() => void) | undefined, sessions = 0, unread: string[] = [];
  const seen: string[] = [];
  setRunner({ run: async (req: any) => { sessions++; seen.push(req.prompt); assert.equal(req.mcp.servers[T.TEAMS_SERVER].headers.authorization, `Bearer ${t.st.issued}`); during?.(); return { ok: true, text: "", tokensIn: 0, tokensOut: 0, costUsd: 0, model: "m", data: { notes: [], unread_chats: unread } } as any; } });
  const teams = async () => (await runReader("tp", { holder: "me" })).find((r) => r.source === "teams")!;
  const alerts = () => (db().prepare("SELECT count(*) AS n FROM sqlite_master").get() as any).n && isDown("tp", "teams-sign-in");
  try {
    // not signed in: clear words, no session started, no bookmark
    await assert.rejects(listTeamsChats(t.url), /needs a sign-in/);
    assert.equal((await teams()).status, "failed"); assert.equal(sessions, 0); assert.equal(getCursor("tp", "teams"), undefined);
    const firstAlert = alerts(); assert.ok(firstAlert);
    assert.equal((await teams()).status, "failed"); assert.equal(alerts(), firstAlert, "told once");

    await signIn();
    assert.deepEqual(t.st.registered[0].grant_types, ["authorization_code"], "asks only for what the service supports");
    assert.deepEqual(await listTeamsChats(t.url), [{ id: "19:team@thread.v2", title: "Shop team" }, { id: "19:other@thread.v2", title: "Lunch" }]);
    assert.deepEqual(t.st.calls.at(-1), { name: "teams_list_chats", arguments: { limit: 100 } });
    t.st.listFails = true; await assert.rejects(listTeamsChats(t.url), /Too many requests/, "an error is not a chat list"); t.st.listFails = false;

    assert.equal((await teams()).status, "ok"); assert.equal(sessions, 1); assert.equal(alerts(), undefined);
    const at = getCursor("tp", "teams")!; assert.ok(at);
    // the sign-in is ended by the service: before a run …
    t.st.issued = "";
    assert.equal((await teams()).status, "failed"); assert.equal(sessions, 1); assert.equal(getCursor("tp", "teams"), at);
    // … and in the middle of a session: its "nothing new" is not believed
    await signIn();
    during = () => { t.st.issued = ""; };
    assert.equal((await teams()).status, "failed"); assert.equal(getCursor("tp", "teams"), at);
    during = undefined; await signIn();
    // a chat it could not read completely is read again
    unread = ["19:team@thread.v2"]; assert.equal((await teams()).status, "failed"); assert.equal(getCursor("tp", "teams"), at);
    unread = []; assert.equal((await teams()).status, "ok");
    assert.ok(seen.at(-1)!.includes(`between ${at} and`), "continues where it stopped");
    assert.notEqual(getCursor("tp", "teams"), at);

    // only the chosen chat, also through a gateway tool that hides the real chat one level down
    const g = (await T.teamsSource.listNew("tp", at)).mcp!.guard, q = `mcp__${T.TEAMS_SERVER}__teams_`;
    assert.equal(g(q + "get_messages", { conversationId: "19:team@thread.v2" }), undefined);
    assert.match(g(q + "get_messages", { conversationId: "19:other@thread.v2" })!, /not one of the chosen/);
    assert.match(g(q + "query", { conversationId: "19:team@thread.v2", action: "get_messages", args: { conversationId: "19:other@thread.v2" } })!, /runs other actions/);
    assert.match(g(q + "get_messages", { conversationId: "19:team@thread.v2", options: { conversationId: "19:other@thread.v2" } })!, /not one of the chosen/);

    process.env.AIW_V39_OFF = "brainTeamsLogin";
    try { assert.deepEqual(await T.teamsHeaders(t.url), {}); } finally { delete process.env.AIW_V39_OFF; }
  } finally { setRunner(undefined); removeProject("tp"); M.forgetMcpLogin(svc); await t.close(); }
});

test("Teams service unreachable: a failure, never 'nothing new'; Slack says why a channel cannot be read; switches exist", async () => {
  const T = await import("../brain/shared/sources/teamsMcp.js");
  const { upsertProject, normaliseProject, removeProject, V39_BRAIN_KEYS, v39On } = await import("../core/config.js");
  upsertProject(normaliseProject({ id: "tq", local: { path: TMP }, roles: ["fullstack-developer"], brain: { backend: "local", teamsChats: ["19:a"], slackChannels: [], teamsMcpUrl: "http://127.0.0.1:1/mcp" } }));
  try { await assert.rejects(T.teamsSource.listNew("tq", undefined), /could not be reached/); } finally { removeProject("tq"); }
  const { slackProblem, setSlackFetch } = await import("../brain/shared/sources/slack.js");
  const { setSecret, deleteSecret } = await import("../core/secrets.js");
  assert.match((await slackProblem("C1"))!, /not connected yet/);
  setSecret("slack.botToken", "xoxb-test");
  let body: any = { ok: false, error: "not_in_channel" };
  setSlackFetch((async () => ({ json: async () => body })) as any);
  try { assert.match((await slackProblem("C1"))!, /invite it there/); body = { ok: true, messages: [] }; assert.equal(await slackProblem("C1"), undefined); }
  finally { setSlackFetch(); deleteSecret("slack.botToken"); }
  for (const k of ["brainJoin", "brainTeamsLogin"] as const) { assert.ok(V39_BRAIN_KEYS.includes(k)); assert.equal(v39On(k), true); }
});

test("3.10.2: the chat list is given time – a service that needs 40 s for its first list is not cut off", async () => {
  const { listTeamsChats, LIST_TIMEOUT_MS } = await import("../brain/shared/setup.js");
  assert.ok(LIST_TIMEOUT_MS >= 60_000);
  const waits: number[] = []; const real = globalThis.setTimeout;
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => { waits.push(ms ?? 0); return real(fn, ms, ...a); };
  try {
    const f = (async (_u: any, o: any) => { const b = JSON.parse(o.body); const result = b.method === "tools/list" ? { tools: [{ name: "list_chats", inputSchema: { properties: {} } }] } : b.method === "tools/call" ? { content: [{ type: "text", text: '[{"id":"19:a@thread.v2","title":"A"}]' }] } : {};
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch;
    assert.equal((await listTeamsChats("http://127.0.0.1:9/mcp", f)).length, 1);
  } finally { globalThis.setTimeout = real; }
  assert.ok(waits.filter((w) => w === LIST_TIMEOUT_MS).length >= 3, "every request of the list gets the longer time");
});
