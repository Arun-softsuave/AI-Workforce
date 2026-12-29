/**
 * AIW 3.9.6: the read-only brain viewer (/brain, /api/brain/view/*, aiw brain view). Behavioural: a fake memory server, the
 * real sync, the real API server and CLI, and the page's own renderer run with a tiny document. Generic fixtures only.
 */
import "./helpers.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { saveSettings, upsertProject, normaliseProject, loadProjects, removeProject, DEFAULT_SETTINGS, V39_BRAIN_KEYS } from "../core/config.js";
import { writeRuntime } from "../core/runtime.js";
import { mergeIntoCache } from "../brain/shared/cache.js";
import { syncProject } from "../brain/shared/index.js";
import { setGithubTokenProvider } from "../brain/shared/backend.js";
import * as Knowledge from "../brain/shared/knowledge.js";
import { startApiServer } from "../api/server.js";
import { main } from "../cli/main.js";
import type { Note } from "../brain/shared/notes.js";

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });
setGithubTokenProvider(() => "test-login");

const SPACE = "acme__shop-api";
const note = (id: string, o: Partial<Note> = {}): Note => ({ id, project: SPACE, kind: "fact", status: "active", source: "ticket", source_ref: "SHOP-1", said_by: "bob", said_at: "2026-01-01T10:00:00.000Z",
  subject: "", claim: `Claim of ${id}`, body: "", conflicts_with: [], seen_in: [], tags: [], updated_at: "2026-01-01T10:00:00.000Z", ...o });
const NOTES = [
  note("login-otp", { kind: "decision", subject: "login", claim: "Log in with an email code", body: "> **Decision** · bob · 2026-01-01\n\nLog in with an email code. See [[login]] and [[session-hours]]." }),
  note("session-hours", { claim: "Sessions last 12 hours", body: "Sessions last 12 hours, see [[login]] and [[no-such-note]]." }),
  note("old-login", { kind: "decision", status: "replaced", replaced_by: "login-otp", claim: "Log in with a password" }),
  note(`${SPACE}--login`, { kind: "hub", subject: "login", claim: "login", body: "- [[login-otp]]\n- [[session-hours]]" }),
  note("pending-1-0", { claim: "Saved but not sent" }),
];

const addProject = (id: string, repo: string, brain: Record<string, unknown>, group?: string) =>
  upsertProject(normaliseProject({ id, group, jira: { site: "x", keys: [id.toUpperCase()] }, github: { repo, baseBranch: "main" }, local: { path: "." }, roles: ["fullstack-developer"], brain }));
const shared = (url: string) => ({ backend: "server", url, auth: "github", space: SPACE });

async function run(...argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...x: unknown[]) => { lines.push(x.map(String).join(" ")); };
  try { return { code: await main(argv), text: lines.join("\n") }; } finally { console.log = orig; }
}

beforeEach(() => {
  delete process.env.AIW_V39_OFF;
  for (const p of loadProjects()) removeProject(p.id);
  addProject("shop-api", "acme/shop-api", shared("http://127.0.0.1:9"), "acme-shop");
  addProject("shop-web", "acme/shop-web", shared("http://127.0.0.1:9"), "acme-shop");
  addProject("tools", "acme/tools", { backend: "local" });
  mergeIntoCache("shop-api", NOTES);
});

test("3.9.6: repositories of one group are one brain with the group's name; another project has its own", () => {
  const s = Knowledge.viewSpaces();
  assert.deepEqual(s.map((x) => [x.space, x.name, x.projects]), [[SPACE, "Acme Shop", ["shop-api", "shop-web"]], ["tools", "Tools", ["tools"]]]);
  assert.equal(s[0].notes, NOTES.length);
  for (const ref of ["shop-web", "acme-shop", SPACE, "SHOP-API"]) assert.equal(Knowledge.findSpace(ref)?.space, SPACE, ref);
  assert.equal(Knowledge.findSpace("nope"), undefined);
});

test("3.9.6: the graph joins notes by id and by hub name, once per pair; a note knows its links and backlinks", () => {
  const g = Knowledge.viewGraph(SPACE)!;
  const pairs = g.edges.map((e) => [e.from, e.to].sort().join(" ")).sort();
  assert.deepEqual(pairs, [`${SPACE}--login login-otp`, `${SPACE}--login session-hours`, "login-otp session-hours"]);
  assert.equal(g.nodes.find((n) => n.id === "pending-1-0")!.pending, true);
  assert.ok(!("body" in g.nodes[0]), "bodies load per note");
  const n = Knowledge.viewNote(SPACE, "session-hours")!;
  assert.deepEqual(n.backlinks.map((x) => x.id).sort(), [`${SPACE}--login`, "login-otp"].sort());
  assert.deepEqual(n.targets, { login: `${SPACE}--login` }, "an unknown link has no target");
  assert.ok(!Knowledge.viewNote(SPACE, "login-otp")!.body.startsWith(">"), "the header line is shown as details, not twice");
  assert.equal(Knowledge.viewNote(SPACE, "old-login")!.replacedBy?.id, "login-otp");
});

test("3.9.6: names people can read: hubs without their prefix, a statement with a list by its first line", async () => {
  const { titleOf } = await import("../brain/shared/view.js");
  assert.equal(titleOf(note("h", { kind: "hub", subject: "topic-session-hours" })), "Session Hours");
  assert.equal(titleOf(note("h", { kind: "hub", subject: "SHOP-12" })), "SHOP-12");
  assert.equal(titleOf(note("a", { claim: "These problems were found today:\n- one\n- two" })), "These problems were found today");
});

test("3.9.6: search finds current notes, and replaced ones when asked", () => {
  assert.deepEqual(Knowledge.viewSearch(SPACE, "password")!.map((n) => n.id), []);
  assert.deepEqual(Knowledge.viewSearch(SPACE, "password", { status: "all" })!.map((n) => n.id), ["old-login"]);
  assert.deepEqual(Knowledge.viewSearch(SPACE, "sessions", { kind: "fact" })!.map((n) => n.id), ["session-hours"]);
});

test("3.9.6: looking at notes does not count them as used in a ticket brief", () => {
  Knowledge.takeUsed("shop-api"); Knowledge.takeUsed("shop-web");
  Knowledge.viewGraph(SPACE); Knowledge.viewNote(SPACE, "login-otp"); Knowledge.viewSearch(SPACE, "login");
  assert.deepEqual([...Knowledge.takeUsed("shop-api"), ...Knowledge.takeUsed("shop-web")], []);
});

test("3.9.6: the page and its data need the sign-in of this computer; unknown brains and notes are 404", async () => {
  const token = "tok-396";
  const { server, port } = await startApiServer(0, token);
  try {
    const base = `http://127.0.0.1:${port}`;
    const get = (p: string, headers: Record<string, string> = {}) => fetch(base + p, { headers, redirect: "manual" });
    assert.equal((await get("/brain")).status, 401);
    const first = await get(`/brain?t=${token}`);
    assert.equal(first.status, 302);
    assert.equal(first.headers.get("location"), "/brain", "the token leaves the address and the page stays");
    const page = await get("/brain", { cookie: `aiw_session=${token}` });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /script-src 'self'/);
    const wrongHost = await new Promise<number>((ok, no) => http.get({ port, host: "127.0.0.1", path: "/brain", headers: { host: "evil.example", cookie: `aiw_session=${token}` } }, (r) => { r.resume(); ok(r.statusCode!); }).on("error", no));
    assert.equal(wrongHost, 403);
    for (const f of ["brain.js", "brain-md.js", "brain-graph.js", "brain.css"]) assert.equal((await get(`/web/${f}`)).status, 200, f);

    assert.equal((await get("/api/brain/view/spaces")).status, 401);
    const auth = { "x-aiw-token": token };
    assert.equal(((await (await get("/api/brain/view/spaces", auth)).json()) as any).spaces.length, 2);
    assert.equal(((await (await get(`/api/brain/view/graph?space=${SPACE}`, auth)).json()) as any).nodes.length, NOTES.length);
    assert.equal(((await (await get(`/api/brain/view/search?space=${SPACE}&q=sessions`, auth)).json()) as any).notes[0].id, "session-hours");
    assert.equal((await get("/api/brain/view/graph?space=other", auth)).status, 404);
    assert.equal((await get(`/api/brain/view/note?space=${SPACE}&id=nope`, auth)).status, 404);

    process.env.AIW_V39_OFF = "brainView";
    assert.equal((await get("/brain", { cookie: `aiw_session=${token}` })).status, 403);
    assert.equal((await get("/api/brain/view/spaces", auth)).status, 403);
    assert.match(await (await get("/", { cookie: `aiw_session=${token}` })).text(), /href="\/brain" hidden/);
  } finally { await new Promise((r) => server.close(r)); }
});

test("3.9.6: server down -> the last copy is still shown; access removed (403) -> the notes are hidden until it is back", async () => {
  let status = 200;
  const srv = http.createServer((_q, r) => { r.writeHead(status, { "content-type": "application/json" }); r.end(JSON.stringify(status === 200 ? { now: new Date().toISOString(), notes: [], removed: [] } : { error: "no" })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  addProject("shop-api", "acme/shop-api", shared(url), "acme-shop");
  addProject("shop-web", "acme/shop-web", shared(url), "acme-shop");
  const state = () => Knowledge.findSpace(SPACE)!.state;
  try {
    assert.equal((await syncProject("shop-api")).ok, true);
    assert.equal(state(), "online");
    status = 503;
    assert.equal((await syncProject("shop-api")).ok, false);
    assert.equal(state(), "offline");
    assert.ok(Knowledge.viewGraph(SPACE)!.nodes.length > 0);
    status = 403;
    await syncProject("shop-api");
    assert.equal(state(), "denied");
    assert.deepEqual(Knowledge.viewGraph(SPACE), { nodes: [], edges: [] });
    assert.equal(Knowledge.viewNote(SPACE, "login-otp"), undefined);
    assert.deepEqual(Knowledge.viewSearch(SPACE, "login"), []);
    status = 503;                                              // an outage after the refusal does not give the notes back
    await syncProject("shop-api");
    assert.equal(state(), "denied");
    status = 200;
    await syncProject("shop-api");
    assert.equal(state(), "online");
    assert.ok(Knowledge.viewGraph(SPACE)!.nodes.length > 0);
  } finally { await new Promise((r) => srv.close(r)); }
});

test("3.9.6: aiw brain view names the brain and its address, never the token; the switch turns it off", async () => {
  assert.ok(V39_BRAIN_KEYS.includes("brainView"));
  writeRuntime({ pid: process.pid, port: 45678, token: "very-private-token", startedAt: new Date().toISOString() } as any);
  const r = await run("brain", "view", "shop-web", "--no-open");
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Acme Shop \(shop-api \+ shop-web\)/);
  assert.ok(r.text.includes(`http://127.0.0.1:45678/brain#${SPACE}`));
  assert.ok(!r.text.includes("very-private-token"));
  assert.ok(!(await run("brain", "view", "--no-open", "--json")).text.includes("very-private-token"));
  assert.equal((await run("brain", "view", "nope", "--no-open")).code, 1);
  process.env.AIW_V39_OFF = "brainView";
  const off = await run("brain", "view", "--no-open");
  assert.equal(off.code, 1);
  assert.match(off.text, /switched off/);
});

// ------------------------------------------------------------------ the page's renderer
class El { kids: any[] = []; attrs: Record<string, string> = {}; className = ""; constructor(public tag: string) {}
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  appendChild(c: any) { this.kids.push(...(c.tag === "#frag" ? c.kids : [c])); return c; }
  get text(): string { return this.kids.map((k) => (typeof k === "string" ? k : k.text)).join(""); }
  all(): El[] { return this.kids.filter((k) => k instanceof El).flatMap((k: El) => [k, ...k.all()]); } }
const doc = { createDocumentFragment: () => new El("#frag"), createElement: (t: string) => new El(t), createTextNode: (s: string) => s };
const ctx: any = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "brain-md.js"), "utf8"), ctx);
const html = (md: string): El => ctx.AIWMarkdown.render(ctx.AIWMarkdown.parse(md), doc, (t: string) => (t === "login" ? { href: "#x/login", title: "Login" } : null));

test("3.9.6: hostile note text stays text; only http(s) addresses become links", () => {
  const evil = `<script>alert(1)</script> <img src=x onerror=alert(1)>\n\n[tap](javascript:alert(1)) [data](data:text/html,x)`;
  const e = html(evil);
  assert.deepEqual([...new Set(e.all().map((x) => x.tag))], ["p"]);
  for (const s of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "javascript:alert(1)"]) assert.ok(e.text.includes(s), s);
  const a = html("[docs](https://example.test/a) and https://example.test/b").all().filter((x) => x.tag === "a");
  assert.deepEqual(a.map((x) => x.attrs.href), ["https://example.test/a", "https://example.test/b"]);
  assert.ok(a.every((x) => x.attrs.rel === "noopener noreferrer"));
});

test("3.9.6: headings, nested lists, tables, code and note links are readable; long odd input ends", () => {
  const e = html("# Title\n\n- one\n  - two\n- three\n\n1. a\n2. b\n\n| A | B |\n|---|---|\n| 1 | [[login]] |\n\n```\nx < y\n```\n\n[[gone]] **bold**");
  const tags = e.all().map((x) => x.tag);
  for (const t of ["h2", "ul", "ol", "li", "table", "th", "td", "pre", "strong"]) assert.ok(tags.includes(t), t);
  assert.equal(e.all().filter((x) => x.tag === "ul").length, 2, "the inner list is inside");
  assert.deepEqual(e.all().filter((x) => x.className === "wl").map((x) => [x.attrs.href, x.text]), [["#x/login", "Login"]]);
  assert.equal(e.all().find((x) => x.className === "wl gone")!.text, "gone");
  const t0 = Date.now();
  html(`${"[[".repeat(20000)}\n${"*a ".repeat(20000)}\n${"- ".repeat(5000)}`);
  assert.ok(Date.now() - t0 < 3000, "no runaway parsing");
});
