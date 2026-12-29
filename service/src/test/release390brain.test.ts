/**
 * AIW 3.9 Shared Brain (M2–M11 of AIW-Shared-Brain-Plan.md): one guard test (or more) per item, each item's switch,
 * and an end-to-end test against the REAL memory server (memory-server/src/cli.js on a temp vault and a free port).
 * Generic fixtures only (no project names). Temp folders only.
 */
import "./helpers.js";
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { v39On, v39Num, V39_BRAIN_KEYS, saveSettings, upsertProject, normaliseProject, getProject, DEFAULT_SETTINGS } from "../core/config.js";
import { getSecret } from "../core/secrets.js";
import { db } from "../core/db.js";
import { paths } from "../core/paths.js";
import * as N from "../brain/shared/notes.js";
import { VaultStore } from "../brain/shared/vault.js";
import { LocalBackend, GitBackend, ServerBackend, setBackendFactory, resetBackends, keyRefFor, type BrainBackend } from "../brain/shared/backend.js";
import { saveTeamNotes, syncProject, brainSearch, brainStats, alertDown, upAgain } from "../brain/shared/index.js";
import { readOutbox, queueSave, replayOutbox } from "../brain/shared/outbox.js";
import { readCache, searchCache, mergeIntoCache } from "../brain/shared/cache.js";
import { teamBlock, TEAM_HEADING } from "../brain/shared/brief.js";
import { isReadTool, splitTools, readGuard, chatArgs, parseChatList } from "../brain/shared/sources/toolPolicy.js";
import { getCursor, setCursor, cursorRows } from "../brain/shared/sources/types.js";
import { teamsSource, setTeamsDiscovery, TEAMS_SERVER } from "../brain/shared/sources/teamsMcp.js";
import { slackSource, slackRead, setSlackFetch } from "../brain/shared/sources/slack.js";
import { cleanTranscript, chunkText, addTranscript, transcriptSource } from "../brain/shared/sources/transcript.js";
import { runReader, readerCandidates, routeProject, readAllProjects, BRAIN_SEARCH_TOOL, READER_SCHEMA } from "../brain/shared/reader.js";
import { uploadTranscript } from "../brain/shared/upload.js";
import * as GL from "../brain/shared/gitLayer.js";
import { brainCommand, checkupLine, brainStatus } from "../brain/shared/controls.js";
import { sharedSetup, sharedCommand } from "../brain/shared/setup.js";
import { setRunner, mcpGuardHooks, type AgentRequest } from "../agents/runner.js";
import { leadToolNames, leadToolHandlers, type LeadHolder } from "../agents/tools/leadTools.js";
import { applyRetro, RETRO_AGENT } from "../engine/retro.js";
import { createTask, updateTask } from "../engine/tasks.js";
import { buildCheckup } from "../notify/checkup.js";
import { pauseAll, resumeAll } from "../engine/engine.js";
import { dashboardHtml } from "../api/dashboard.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..", "..", "src");
const ROOT = path.resolve(HERE, "..", "..", "..");
const MEMSRV = path.join(ROOT, "memory-server", "src");

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aiw39brain-"));   // every folder this file makes is under here
after(() => { resetBackends(); setBackendFactory(); setRunner(undefined); });
// 3.9.3: background shared-brain writes never leak into the next test (helpers.ts keeps them off; brain tests turn them on)
afterEach(async () => { const { flushShared } = await import("../brain/shared/hook.js"); await flushShared(); });
const sharingOn = () => { delete process.env.AIW_SHARE_OFF; };

const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
function repo(name: string): string {
  const d = path.join(TMP, name); fs.mkdirSync(d, { recursive: true });
  g(d, "init", "-q"); fs.writeFileSync(path.join(d, "README.md"), "# x\n"); g(d, "add", "-A"); g(d, "commit", "-q", "-m", "init");
  return d;
}
const repoA = repo("repoA");
const repoB = repo("repoB");
upsertProject(normaliseProject({ id: "pb1", jira: { site: "x", keys: ["PB"] }, github: { repo: "acme/one", baseBranch: "main" }, local: { path: repoA }, roles: ["fullstack-developer"], brain: { backend: "local" } }));
upsertProject(normaliseProject({ id: "pb2", jira: { site: "x", keys: ["QX"] }, github: { repo: "acme/two", baseBranch: "main" }, local: { path: repoB }, roles: ["fullstack-developer"], brain: { backend: "local" } }));

const cand = (o: Partial<N.Candidate>): N.Candidate => ({ project: "pb1", kind: "decision", source: "teams", said_by: "bob", said_at: "2026-01-01T10:00:00Z", claim: "x", ...o });
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");
const freshLocal = (pid: string, name: string) => new LocalBackend(pid, path.join(TMP, name), true);

// ------------------------------------------------------------------ switches

test("brain switches: one v39 key per item M2, M4–M11, all on by default, AIW_V39_OFF turns one off", () => {
  assert.deepEqual(V39_BRAIN_KEYS.slice(0, 10), ["brainClient", "brainTickets", "brainSources", "brainReader", "brainTimer", "brainUpload", "brainGit", "brainControls", "brainSetup", "brainAutoConnect"]);
  for (const k of V39_BRAIN_KEYS) assert.equal(v39On(k), true, k);
  process.env.AIW_V39_OFF = "brainReader,brainGit";
  try { assert.equal(v39On("brainReader"), false); assert.equal(v39On("brainGit"), false); assert.equal(v39On("brainClient"), true); }
  finally { delete process.env.AIW_V39_OFF; }
  assert.equal(v39Num("brainReadMin", 20), 20);
});

// ------------------------------------------------------------------ M2 / M3

test("M2 notes: serialize/parse round trip, dedupe key, secret scan, validation", () => {
  const n = { id: "a-1", project: "pb1", kind: "decision", status: "active", source: "teams", source_ref: "m1", said_by: "bob", said_at: "2026-01-01T10:00:00.000Z", subject: "login", claim: "Use OTP", body: "Use OTP [[b-2]]", seen_in: [], conflicts_with: [], tags: ["auth"] } as any;
  const back = N.parse(N.serialize(n))!;
  assert.equal(back.claim, "Use OTP"); assert.deepEqual(back.tags, ["auth"]); assert.deepEqual(N.links(back.body), ["b-2"]);
  assert.equal(N.dedupeKey({ subject: "Login Method", claim: "use OTP!" }), N.dedupeKey({ subject: "login method", claim: "Use otp" }));
  assert.equal(N.hasSecret({ claim: "the key is ghp_abcdefghijklmnopqrstuvwxyz123456" }), true);
  assert.equal(N.hasSecret({ claim: "we ship on friday" }), false);
  assert.equal(N.validateCandidate({ project: "pb1", kind: "nope", claim: "x" }).error, "bad kind");
  assert.equal(N.validateCandidate({ project: "../x", kind: "fact", claim: "x" }).error, "bad project");
});

test("M2/M3 local backend: the server's save logic – skip + seen_in, replace with links, open conflict, secret dropped", async () => {
  const be = freshLocal("pb1", "m3-vault");
  const a = await be.save([cand({ subject: "login method", claim: "Use email OTP for login" })]);
  assert.equal(a.results[0].action, "created"); assert.match(String(a.commit), /^[0-9a-f]{40}$/);
  const id = a.results[0].id!;
  const dup = await be.save([cand({ subject: "Login method", claim: "use email OTP for login!", source_ref: "msg-2" })]);
  assert.deepEqual([dup.results[0].action, dup.results[0].id], ["skipped", id]);
  assert.deepEqual((await be.get(id))!.seen_in, ["msg-2"]);
  const rep = await be.save([cand({ subject: "login method", claim: "Use SMS OTP for login", said_at: "2026-01-05T10:00:00Z" })]);
  assert.equal(rep.results[0].action, "replaced");
  const old = (await be.get(id))!;
  assert.equal(old.status, "replaced"); assert.equal(old.replaced_by, rep.results[0].id); assert.match(old.body, /Replaced by \[\[/);
  const op = await be.save([cand({ subject: "login method", claim: "Use passkeys", said_by: "carol", said_at: "2026-01-05T15:00:00Z" })]);
  assert.equal(op.results[0].action, "open");
  assert.equal((await be.get(rep.results[0].id!))!.status, "open");
  const sec = await be.save([cand({ subject: "db", claim: "password: hunter2hunter2" }), cand({ kind: "bogus" as any })]);
  assert.deepEqual(sec.results.map((r) => r.action), ["dropped", "rejected"]); assert.equal(sec.droppedSecrets, 1);
  assert.equal((await be.search({ q: "passkeys" }))[0].status, "open");
});

test("M3 parity: the ported save logic gives the same actions as the memory server's Store on the same input", async () => {
  const { Store } = await import(pathToFileURL(path.join(MEMSRV, "store.js")).href);
  const srv = new Store({ vault: path.join(TMP, "parity-srv") }); await srv.init();
  const mine = new VaultStore({ vault: path.join(TMP, "parity-mine") }); await mine.init();
  const seq = [
    [cand({ subject: "deploy day", claim: "Deploy on Fridays" })],
    [cand({ subject: "deploy day", claim: "deploy on fridays", source_ref: "x2" })],
    [cand({ subject: "deploy day", claim: "Deploy on Thursdays", said_at: "2026-02-01T10:00:00Z" })],
    [cand({ subject: "deploy day", claim: "Deploy on Mondays", said_by: "dana", said_at: "2026-02-01T12:00:00Z" })],
    [cand({ claim: "token: abcdefghijkl" }), cand({ kind: "open", subject: "", claim: "Who owns billing?" })],
  ];
  for (const s of seq) {
    const a = await srv.save(structuredClone(s), "u"); const b = await mine.save(structuredClone(s), "u");
    assert.deepEqual(b.results.map((r: any) => r.action), a.results.map((r: any) => r.action));
  }
  const st = (x: any) => [...x.notes.values()].map((n: any) => `${n.claim}|${n.status}`).sort();
  assert.deepEqual(st(mine), st(srv));
});

test("M2 git backend: two computers share one private repo (pull before, push after) and the lock stops the second", async () => {
  const remote = path.join(TMP, "shared.git"); fs.mkdirSync(remote); g(remote, "init", "-q", "--bare");
  const A = new GitBackend("pb1", remote, path.join(TMP, "git-A"));
  const B = new GitBackend("pb1", remote, path.join(TMP, "git-B"));
  const r = await A.save([cand({ subject: "api style", claim: "REST, not GraphQL" })]);
  assert.equal(r.results[0].action, "created");
  const seen = await B.search({ q: "graphql" });
  assert.equal(seen[0]?.claim, "REST, not GraphQL");
  assert.equal((await A.lock.acquire("teams", "host-a")).ok, true);
  const second = await B.lock.acquire("teams", "host-b");
  assert.equal(second.ok, false); assert.equal(second.holder, "host-a");
  await A.lock.release("teams", "host-a");
  assert.equal((await B.lock.acquire("teams", "host-b")).ok, true);
});

test("M2 client: off switch, secrets dropped before sending, outbox when the backend fails, replay when it is back, cache search", async () => {
  process.env.AIW_V39_OFF = "brainClient";
  try { assert.equal((await saveTeamNotes("pb1", [cand({ claim: "x" })])).off, true); } finally { delete process.env.AIW_V39_OFF; }
  let up = false;
  const inner = freshLocal("pb2", "client-vault");
  const flaky: BrainBackend = { ...inner, kind: "local", health: () => inner.health(), search: (o) => inner.search(o), get: (i) => inner.get(i), markWrong: (...a) => inner.markWrong(...a), lock: inner.lock, undo: (c) => inner.undo(c),
    save: async (c) => { if (!up) throw new Error("ECONNREFUSED"); return inner.save(c); }, changes: async (s) => { if (!up) throw new Error("ECONNREFUSED"); return inner.changes(s); } };
  const r = await saveTeamNotes("pb2", [cand({ project: "pb2", subject: "pager", claim: "Ops pager rota is weekly" }), cand({ project: "pb2", claim: "api_key=sk-abcdefghijklmnopqrstu" })], flaky);
  assert.equal(r.saved, false); assert.equal(r.droppedSecrets, 1); assert.equal(readOutbox("pb2").length, 1);
  assert.equal(searchCache("pb2", "pager rota")[0]?.claim, "Ops pager rota is weekly", "pending note visible locally");
  up = true;
  const s = await syncProject("pb2", flaky);
  assert.equal(s.ok, true); assert.equal(s.sent, 1); assert.equal(readOutbox("pb2").length, 0);
  const c = readCache("pb2");
  assert.ok(Object.values(c.notes).some((n) => n.claim === "Ops pager rota is weekly" && !n.id.startsWith("pending-")));
  assert.ok(!Object.keys(c.notes).some((id) => id.startsWith("pending-")));
  assert.equal(brainStats("pb2").fresh >= 1, true);
});

// ------------------------------------------------------------------ M8

test("M8 brief: 'What the team decided' from the cache, open notes labelled, held to the budget; off switch → nothing", () => {
  const now = new Date().toISOString();
  const mk = (id: string, claim: string, status: any, subject = "refund") => ({ id, project: "pb1", kind: "decision", status, source: "teams", source_ref: "m", said_by: "eve", said_at: now, subject, claim, body: claim, seen_in: [], conflicts_with: [], tags: [], created_at: now, updated_at: now } as any);
  mergeIntoCache("pb1", [mk("r1", "Refund window is 30 days", "active"), mk("r2", "Refund needs manager approval above 500", "open"), mk("r3", "Unrelated lunch plan", "active", "lunch")]);
  const b = teamBlock("pb1", "Add refund window validation to the refund form");
  assert.ok(b.startsWith(TEAM_HEADING));
  assert.match(b, /Refund window is 30 days/); assert.match(b, /manager approval above 500 \(not agreed\)/); assert.doesNotMatch(b, /lunch/);
  const tiny = teamBlock("pb1", "refund window", 40);
  assert.ok(tiny.length < b.length && tiny.split("\n").filter((l) => l.startsWith("- ") && !l.includes("more:")).length <= 1);
  process.env.AIW_V39_OFF = "brainTickets";
  try { assert.equal(teamBlock("pb1", "refund"), ""); assert.ok(!leadToolNames().some((n) => n.endsWith("__brain_search"))); }
  finally { delete process.env.AIW_V39_OFF; }
  assert.ok(leadToolNames().some((n) => n.endsWith("__brain_search")));
  const lead = fs.readFileSync(path.join(SRC, "engine", "steps", "claudeLead.ts"), "utf8");
  // (3.9.4: through the knowledge gateway – K.teamText wraps teamBlock)
  assert.ok(lead.indexOf("K.teamText(pr.id") > lead.indexOf("handbookBlock(pr.local.path"), "teamBlock comes after handbookBlock");
});

test("M8 brain_search lead tool, the ask ladder checks it, the retro saves team facts (source ticket)", async () => {
  const t = createTask({ projectId: "pb1", source: "jira", sourceId: "PB-7", sourceRef: "PB-7", title: "Refund form", kind: "assigned", data: {} });
  updateTask(t.id, { playbook: "dev-claude" } as any);
  const holder: LeadHolder = { outcome: undefined } as any;
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder });
  assert.match(text(await h.brain_search({ q: "refund window" })), /Refund window is 30 days/);
  assert.match(text(await h.brain_search({ q: "zzz-nothing" })), /Nothing in the team's notes/);
  const ask = fs.readFileSync(path.join(ROOT, "lead-kit", "skills", "aiw-ask", "SKILL.md"), "utf8");
  assert.match(ask, /brain_search/);
  assert.ok((RETRO_AGENT.schema as any).properties.teamFacts);
  const be = freshLocal("pb1", "retro-vault");
  setBackendFactory(() => be);
  try {
    const r = await applyRetro({ id: t.id, project_id: "pb1", source_ref: "PB-7" }, { lessons: [], rules: [], projectAnswers: [], skillFeedback: [], teamFacts: [{ claim: "Refunds over 500 need a manager", subject: "refund approval", kind: "decision" }] }, ["pb1"]);
    assert.equal(r.teamFacts, 1);
    const n = (await be.search({ q: "manager" }))[0];
    assert.equal(n.source, "ticket"); assert.equal(n.source_ref, "ticket:PB-7");
  } finally { setBackendFactory(); }
});

// ------------------------------------------------------------------ M4

test("M4 sources: cursors in brain_cursors; read tools allowed by name, send/post/reply/delete/update denied", () => {
  setCursor("pb1", "slack", "c1", true, "ok");
  assert.equal(getCursor("pb1", "slack"), "c1");
  setCursor("pb1", "slack", undefined, false, "down");
  assert.equal(getCursor("pb1", "slack"), "c1", "a failed run keeps the cursor");
  assert.equal(cursorRows("pb1").find((r) => r.source === "slack")?.last_ok, 0);
  for (const n of ["list_chats", "get_messages", "search_messages", "readMessages", "chat_history", "getChatMembers"]) assert.equal(isReadTool(`mcp__x__${n}`), true, n);
  for (const n of ["send_message", "post_message", "reply_to_message", "delete_message", "update_message", "mark_as_read", "react", "listAndSend"]) assert.equal(isReadTool(`mcp__x__${n}`), false, n);
  assert.deepEqual(splitTools(["a__b__send_message", "list_chats"]).allow, ["list_chats"]);
  assert.deepEqual(chatArgs({ chatId: "19:a", limit: 5, channels: ["C1"] }), ["19:a", "C1"]);
  assert.deepEqual(parseChatList(JSON.stringify([{ id: "19:aa", title: "Team" }])), [{ id: "19:aa", title: "Team" }]);
});

test("M4 Teams MCP source: discovered tools split by name, only chosen chats pass the guard, fallback guards every call", async () => {
  const p = getProject("pb1")!;
  upsertProject({ ...p, brain: { ...p.brain!, teamsChats: ["19:chosen"], teamsMcpUrl: "https://mcp.example.test/mcp" } });
  setTeamsDiscovery(async () => ["list_chats", "get_messages", "send_message", "delete_message", "search_messages"]);
  try {
    assert.equal(teamsSource.enabled("pb1"), true);
    const b = await teamsSource.listNew("pb1", undefined);
    assert.deepEqual(b.mcp!.allow.sort(), [`mcp__${TEAMS_SERVER}__get_messages`, `mcp__${TEAMS_SERVER}__list_chats`, `mcp__${TEAMS_SERVER}__search_messages`]);
    assert.ok(b.mcp!.deny.includes(`mcp__${TEAMS_SERVER}__send_message`));
    assert.equal(b.mcp!.guard(`mcp__${TEAMS_SERVER}__get_messages`, { chatId: "19:chosen" }), undefined);
    assert.match(b.mcp!.guard(`mcp__${TEAMS_SERVER}__get_messages`, { chatId: "19:other" })!, /not one of the chosen chats/);
    assert.match(b.mcp!.guard(`mcp__${TEAMS_SERVER}__send_message`, { chatId: "19:chosen" })!, /not a read-only tool/);
    setTeamsDiscovery(async () => undefined);
    const fb = await teamsSource.listNew("pb1", undefined);
    assert.deepEqual(fb.mcp!.allow, [`mcp__${TEAMS_SERVER}`]);
    assert.match(fb.mcp!.guard(`mcp__${TEAMS_SERVER}__send_message`, {})!, /not a read-only tool/);
    const hooks: any = mcpGuardHooks(fb.mcp!.guard);
    const out = await hooks.PreToolUse[0].hooks[0]({ tool_name: `mcp__${TEAMS_SERVER}__post_message`, tool_input: {} });
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.doesNotMatch(fs.readFileSync(path.join(SRC, "brain", "shared", "sources", "teamsMcp.ts"), "utf8"), /https:\/\/teams-mcp\./, "the endpoint is a setting, not hard-coded");
  } finally { setTeamsDiscovery(); upsertProject(p); }
});

test("M4 Slack source: only read methods can be called, only the chosen channels are read", async () => {
  await assert.rejects(slackRead("chat.postMessage", {}, fetch, "xoxb-test"), /not a read method/);
  const p = getProject("pb2")!;
  upsertProject({ ...p, brain: { ...p.brain!, slackChannels: ["C1"] } });
  const calls: string[] = [];
  setSlackFetch((async (u: any) => { calls.push(String(u)); const url = new URL(String(u));
    const body = url.pathname.endsWith("conversations.history") ? { ok: true, messages: [{ type: "message", user: "U1", text: "We agreed: weekly releases", ts: "1767000000.0001" }] } : { ok: true, user: { real_name: "Ann" } };
    return { json: async () => body } as any; }) as any);
  process.env.AIW_SECRETS = "memory";
  const { setSecret } = await import("../core/secrets.js"); setSecret("slack.botToken", "xoxb-test-token");
  try {
    const b = await slackSource.listNew("pb2", undefined);
    assert.equal(b.items.length, 1); assert.equal(b.items[0].said_by, "Ann");
    assert.ok(calls.every((c) => /conversations\.history|users\.info/.test(c)) && calls.some((c) => c.includes("channel=C1")));
    assert.equal(JSON.parse(b.cursor).C1, "1767000000.0001");
  } finally { setSlackFetch(); upsertProject(p); }
});

test("M4 transcript source: VTT/SRT timings cleaned, split into chunks, read once in order", async () => {
  const vtt = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.000\n<v Ann>We ship the export on Friday</v>\n\n2\n00:00:04,000 --> 00:00:05,000\nBob: agreed";
  assert.equal(cleanTranscript(vtt), "Ann: We ship the export on Friday\n\nBob: agreed");
  assert.equal(chunkText("a\nb\nc", 3).length, 2);
  const r = addTranscript("pb1", "call.vtt", vtt);
  assert.equal(r.chunks, 1);
  assert.throws(() => addTranscript("pb1", "x.pdf", "x"), /unsupported/);
  const b = await transcriptSource.listNew("pb1", undefined);
  assert.ok(b.items.some((i) => /export on Friday/.test(i.text)));
  assert.equal((await transcriptSource.listNew("pb1", b.cursor)).items.length, 0);
});

// ------------------------------------------------------------------ M5

test("M5 reader: lock first (held → skip), only brain_search + read tools, JSON validated, secrets dropped, other project's key routed there, saved without confirmation", async () => {
  const p = getProject("pb1")!;
  upsertProject({ ...p, brain: { ...p.brain!, teamsChats: ["19:chosen"], teamsMcpUrl: "https://mcp.example.test/mcp" } });
  setTeamsDiscovery(async () => ["list_chats", "get_messages", "send_message"]);
  const bes = new Map<string, BrainBackend>([["pb1", freshLocal("pb1", "reader-pb1")], ["pb2", freshLocal("pb2", "reader-pb2")]]);
  setBackendFactory((pid) => bes.get(pid)!);
  const reqs: AgentRequest[] = [];
  setRunner({ run: async (req) => { reqs.push(req); return { ok: true, text: "", tokensIn: 0, tokensOut: 0, costUsd: 0, model: "m", data: { notes: [
    { claim: "Checkout uses Stripe elements", subject: "checkout payments", kind: "decision", said_by: "Ann", said_at: "2026-03-01T10:00:00Z", source_ref: "19:chosen/msg-1" },
    { claim: "QX-12 must ship before the audit", subject: "audit deadline", kind: "date", said_by: "Bob", said_at: "2026-03-01T11:00:00Z", source_ref: "19:chosen/msg-2" },
    { claim: "the token: abcdefghijkl1234", subject: "creds", kind: "fact", said_by: "Bob", said_at: "2026-03-01T11:00:00Z", source_ref: "19:chosen/msg-3" },
    { claim: "", subject: "x", kind: "decision", said_by: "", said_at: "", source_ref: "" },
  ] } }; } });
  try {
    const runs = await runReader("pb1", { holder: "me" });
    const teams = runs.find((r) => r.source === "teams")!;
    assert.equal(teams.status, "ok");
    const tReq = reqs.find((r) => r.prompt.includes("source teams"))!;
    assert.ok(tReq.mcp!.allow.includes(BRAIN_SEARCH_TOOL));
    assert.ok(!tReq.mcp!.allow.some((n) => /send/.test(n)), "the reader's allowed tools exclude send");
    assert.ok(tReq.mcp!.deny!.some((n) => /send_message/.test(n)));
    assert.deepEqual(tReq.schema, READER_SCHEMA);
    assert.equal((await bes.get("pb1")!.search({ q: "stripe" }))[0]?.source, "teams");
    assert.equal((await bes.get("pb2")!.search({ q: "audit" }))[0]?.claim, "QX-12 must ship before the audit", "routed to the project that owns QX");
    assert.equal((await bes.get("pb1")!.search({ q: "creds" })).length, 0, "secret dropped");
    // a teammate's AIW holds the lock → this one skips and never starts a session
    reqs.length = 0;
    await bes.get("pb1")!.lock.acquire("teams", "teammate");
    const again = await runReader("pb1", { holder: "me" });
    assert.equal(again.find((r) => r.source === "teams")!.status, "locked");
    assert.ok(!reqs.some((r) => r.prompt.includes("source teams")));
    await bes.get("pb1")!.lock.release("teams", "teammate");
    process.env.AIW_V39_OFF = "brainReader";
    try { assert.equal((await runReader("pb1"))[0].status, "skipped"); } finally { delete process.env.AIW_V39_OFF; }
    assert.equal(routeProject("pb1", "PB-3 and nothing else"), "pb1");
    assert.equal(readerCandidates("pb1", "teams", { notes: [{ claim: "a", subject: "s", kind: "weird" }] }).dropped, 1);
    const skill = fs.readFileSync(path.join(ROOT, "lead-kit", "skills", "aiw-brain-reader", "SKILL.md"), "utf8");
    for (const w of ["decision", "chit-chat", "brain_search", "notes", "said_by", "source_ref"]) assert.match(skill, new RegExp(w));
  } finally { setRunner(undefined); setBackendFactory(); setTeamsDiscovery(); upsertProject(p); }
});

// ------------------------------------------------------------------ M6

test("M6 timer: registered in the service loop at workflow.v39.brainReadMin (default 20); skipped while paused / switched off", async () => {
  const d = fs.readFileSync(path.join(SRC, "daemon", "agentd.ts"), "utf8");
  assert.match(d, /registerTimer\("Brain reader", v39Num\("brainReadMin", 20/);
  assert.match(d, /brainReaderTick\(now, lastBrain\)/);   // the tick itself is driven for real in the 3.9.1 (6) test
  let ran = 0;
  setRunner({ run: async () => { ran++; return { ok: true, text: "", tokensIn: 0, tokensOut: 0, costUsd: 0, model: "m", data: { notes: [] } }; } });
  try {
    pauseAll();
    assert.deepEqual(await readAllProjects(), []);
    resumeAll();
    process.env.AIW_V39_OFF = "brainTimer";
    try { assert.deepEqual(await readAllProjects(), []); } finally { delete process.env.AIW_V39_OFF; }
    assert.equal(ran, 0);
  } finally { resumeAll(); setRunner(undefined); }
});

// ------------------------------------------------------------------ M7

test("M7 transcript upload: API route, inputs row, chunks queued; bad type / off switch refused; dashboard box; Teams 'transcript for <project>'", async () => {
  const r = uploadTranscript({ project: "pb2", name: "standup.srt", text: "1\n00:00:01,000 --> 00:00:02,000\nAnn: QX-9 is blocked by the vendor" });
  assert.equal(r.ok, true); assert.equal(r.chunks, 1);
  const row = db().prepare("SELECT * FROM inputs WHERE kind='transcript' AND name='standup.srt'").get() as any;
  assert.ok(row && fs.existsSync(row.path));
  assert.throws(() => uploadTranscript({ project: "pb2", name: "x.pdf", text: "x" }), /use \.txt/);
  assert.throws(() => uploadTranscript({ project: "nope", name: "x.txt", text: "x" }), /unknown project/);
  process.env.AIW_V39_OFF = "brainUpload";
  try { assert.throws(() => uploadTranscript({ project: "pb2", name: "x.txt", text: "x" }), /switched off/); } finally { delete process.env.AIW_V39_OFF; }
  assert.match(fs.readFileSync(path.join(SRC, "api", "server.ts"), "utf8"), /"POST", \/\^\\\/api\\\/brain\\\/transcript\$\//);
  const html = dashboardHtml("tok");
  assert.match(html, /Upload transcript/); assert.match(html, /\/api\/brain\/transcript/);
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
  assert.doesNotThrow(() => new Function(script), "the dashboard script parses");
  const { transcriptFromTeams } = await import("../intake/teamsCommands.js");
  const reply = await transcriptFromTeams({ readAttachment: async () => ({ bytes: new TextEncoder().encode("Ann: we freeze on the 20th") }) }, "chat", { id: "m9", text: "transcript for pb2", attachments: [{ index: 0, kind: "file", name: "call.txt" }] } as any, "pb2", "me");
  assert.match(reply, /call\.txt: 1 part\(s\) queued/);
});

// ------------------------------------------------------------------ M9

test("M9 git layer: nothing without the yes; asked once; .gitignore changed only after yes; export, import, commit on the PR branch", async () => {
  const pid = "pb1";
  const { addFact, setFactStatus, activeFacts } = await import("../brain/handbook.js");
  addFact(repoA, "architecture", "Orders service owns the order state machine", "PB-1", "verified");
  addFact(repoA, "standards", "Unverified idea", "PB-1", "unverified");
  fs.writeFileSync(path.join(repoA, ".gitignore"), ".claude/\n");
  assert.equal(GL.exportGitLayer(pid, repoA, { structure: ["x"], rules: [], facts: [] }), undefined, "no answer yet → nothing written");
  assert.equal(await GL.askGitShareOnce(pid), true);
  assert.equal(await GL.askGitShareOnce(pid), false, "never asked again");
  assert.equal(fs.readFileSync(path.join(repoA, ".gitignore"), "utf8"), ".claude/\n", ".gitignore untouched before yes");
  assert.match((await brainCommand(`brain share yes ${pid}`))!, /won't ask again/);
  assert.equal(GL.gitShareOf(pid), true);
  assert.match(fs.readFileSync(path.join(repoA, ".gitignore"), "utf8"), /!\.claude\/aiw\//);
  const content = await GL.layerContent(pid);
  assert.ok(content.structure.includes("Orders service owns the order state machine"));
  assert.ok(!Object.values(content).flat().includes("Unverified idea"), "only confirmed facts are shared");
  // the ticket worktree: a branch; the layer is committed there (only those files)
  g(repoA, "add", "-A"); g(repoA, "commit", "-q", "-m", "gitignore");
  g(repoA, "checkout", "-q", "-b", "feature/PB-9");
  fs.writeFileSync(path.join(repoA, "untouched.txt"), "not mine");
  const c = await GL.commitGitLayer(pid, repoA, "PB-9");
  assert.ok(c && c.from !== c.to);
  const files = g(repoA, "show", "--name-only", "--format=", "HEAD").split("\n");
  assert.ok(files.every((f) => f.startsWith(".claude/aiw/")), files.join(","));
  assert.match(g(repoA, "log", "-1", "--format=%s"), /PB-9/);
  assert.equal(g(repoA, "status", "--porcelain"), "?? untouched.txt");
  // a teammate's layer is imported into the local Handbook
  fs.mkdirSync(path.join(repoB, ".claude", "aiw"), { recursive: true });
  fs.writeFileSync(path.join(repoB, ".claude", "aiw", "rules.md"), "---\naiw: shared-code-knowledge\n---\n\n# Rules\n\n- Money is stored in integer cents\n");
  assert.equal(GL.importGitLayer("pb2"), 1);
  assert.ok(activeFacts(repoB).some((f) => f.text === "Money is stored in integer cents" && f.status === "verified"));
  assert.equal(GL.importGitLayer("pb2"), 0, "unchanged files are not re-imported");
  const steps = fs.readFileSync(path.join(SRC, "engine", "steps.ts"), "utf8");
  assert.ok(steps.indexOf("gitLayerOnPrBranch(ctx, ctx.project.id, wt)") < steps.indexOf("G.pushBranch(wt, repo, ctx.task.branch!"), "committed before the push of the PR branch");
  process.env.AIW_V39_OFF = "brainGit";
  try { assert.equal(GL.exportGitLayer(pid, repoA, content), undefined); } finally { delete process.env.AIW_V39_OFF; }
  void setFactStatus;
});

// ------------------------------------------------------------------ M10

test("M10 controls: brain wrong / show / undo last in Teams, one alert per outage, check-up line, dashboard status", async () => {
  const be = freshLocal("pb2", "controls-vault");
  setBackendFactory(() => be);
  try {
    const s = await saveTeamNotes("pb2", [cand({ project: "pb2", subject: "staging url", claim: "Staging lives on the blue cluster" })], be);
    assert.equal(s.saved, true);
    assert.match((await brainCommand("brain show staging for pb2"))!, /blue cluster/);
    assert.match((await brainCommand("brain wrong blue cluster for pb2"))!, /Marked wrong/);
    assert.equal((await be.search({ q: "blue", status: "wrong" })).length, 1);
    await saveTeamNotes("pb2", [cand({ project: "pb2", subject: "freeze", claim: "Code freeze starts Monday" })], be);
    assert.match((await brainCommand("brain undo last for pb2"))!, /Undone/);
    assert.equal((await be.search({ q: "freeze" })).length, 0);
    assert.equal(await brainCommand("hello"), undefined);
    upAgain("pb2", "server");
    assert.equal(await alertDown("pb2", "server", "ECONNREFUSED"), true);
    assert.equal(await alertDown("pb2", "server", "ECONNREFUSED"), false, "one alert per outage");
    upAgain("pb2", "server");
    const line = checkupLine();
    assert.match(line, /^🧠 Brain: \d+ new, \d+ updated, \d+ open/);
    assert.ok(buildCheckup().body.includes(line));
    const st = await brainStatus(["pb2"]);
    assert.equal(st[0].wrong.length >= 1, true); assert.ok(st[0].sources.some((x) => x.id === "teams"));
    process.env.AIW_V39_OFF = "brainControls";
    try { assert.equal(checkupLine(), ""); assert.match((await brainCommand("brain show x"))!, /switched off/); } finally { delete process.env.AIW_V39_OFF; }
  } finally { setBackendFactory(); }
});

// ------------------------------------------------------------------ M11

test("M11 setup: URL + hidden key into the OS vault (never YAML), chats chosen, status; onboarding skill has the optional step", async () => {
  const asked: string[] = [];
  const io = { ask: async (q: string) => { asked.push(q); return ""; }, askHidden: async () => "aiwm_test_key_123", say: () => {} };
  const r = await sharedSetup("pb2", { backend: "server", url: "http://127.0.0.1:9", "teams-mcp-url": "", "teams-chats": "19:a,19:b", "slack-channels": "C9", "git-share": "no" }, io);
  assert.equal(r.ok, true, r.message);
  const b = getProject("pb2")!.brain!;
  assert.deepEqual([b.backend, b.url, b.keyRef, b.teamsChats, b.slackChannels, b.gitShare], ["server", "http://127.0.0.1:9", keyRefFor("pb2"), ["19:a", "19:b"], ["C9"], false]);
  assert.equal(getSecret(keyRefFor("pb2")), "aiwm_test_key_123");
  assert.doesNotMatch(fs.readFileSync(paths.projects(), "utf8"), /aiwm_test_key_123/);
  assert.match(r.message, /NOT reachable/);
  assert.match(await sharedCommand("status", "pb2", []), /pb2: server/);
  process.env.AIW_V39_OFF = "brainSetup";
  try { assert.equal((await sharedSetup("pb2", {}, io)).ok, false); } finally { delete process.env.AIW_V39_OFF; }
  const onb = fs.readFileSync(path.join(ROOT, "skills", "aiw-onboarding", "SKILL.md"), "utf8");
  assert.match(onb, /\*\*Shared brain\*\* – automatic/); assert.match(onb, /aiw brain shared status/);
  assert.match(fs.readFileSync(path.join(SRC, "cli", "main.ts"), "utf8"), /sub === "shared"/);
  upsertProject({ ...getProject("pb2")!, brain: { backend: "local", teamsChats: [], slackChannels: [] } });
});

test("3.9.0 Cloudflare Access: optional service token – id in settings, secret only in the vault, both headers sent when set", async () => {
  const http = await import("node:http");
  const seen: Record<string, string | string[] | undefined>[] = [];
  const srv = http.createServer((req, res) => { seen.push(req.headers); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, notes: 0 })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  try {
    const hidden = ["aiwm_cf_key_1", "cf_secret_value_9"];
    const io = { ask: async () => "", askHidden: async () => hidden.shift() ?? "", say: () => {} };
    const r = await sharedSetup("pb2", { backend: "server", url: `http://127.0.0.1:${port}`, "cf-access-client-id": "abc.access", "teams-mcp-url": "", "teams-chats": "", "slack-channels": "", "git-share": "no" }, io);
    assert.equal(r.ok, true, r.message);
    const b = getProject("pb2")!.brain!;
    assert.equal(b.cfAccessClientId, "abc.access");
    assert.ok(b.cfAccessSecretRef);
    assert.equal(getSecret(b.cfAccessSecretRef as any), "cf_secret_value_9");
    assert.doesNotMatch(fs.readFileSync(paths.projects(), "utf8"), /cf_secret_value_9/);
    seen.length = 0;
    resetBackends();
    const { backendFor } = await import("../brain/shared/backend.js");
    assert.equal((await backendFor("pb2").health()).ok, true);
    assert.equal(seen[0]?.["cf-access-client-id"], "abc.access");
    assert.equal(seen[0]?.["cf-access-client-secret"], "cf_secret_value_9");
    // without a token no CF headers are sent
    seen.length = 0;
    assert.equal((await new ServerBackend("pb2", `http://127.0.0.1:${port}`, () => "k").health()).ok, true);
    assert.equal(seen[0]?.["cf-access-client-id"], undefined);
    assert.match(fs.readFileSync(path.join(ROOT, "memory-server", "README.md"), "utf8"), /service token[\s\S]*cfAccessClientId/i);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    upsertProject({ ...getProject("pb2")!, brain: { backend: "local", teamsChats: [], slackChannels: [] } });
  }
});

// ------------------------------------------------------------------ end to end with the real memory server

async function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); s.on("error", rej); });
}
async function startServer(vault: string, port: number): Promise<ChildProcess> {
  const ch = spawn(process.execPath, [path.join(MEMSRV, "cli.js"), "serve", "--vault", vault, "--port", String(port)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("memory server did not start")), 20_000);
    ch.stdout!.on("data", (d) => { if (/listening/.test(String(d))) { clearTimeout(t); res(); } });
    ch.on("exit", (c) => { clearTimeout(t); rej(new Error(`memory server exited ${c}`)); });
  });
  return ch;
}
const stopServer = (ch: ChildProcess) => new Promise<void>((res) => { if (ch.exitCode !== null || ch.signalCode !== null) return res(); ch.once("exit", () => res()); ch.kill(); });

test("end to end: real memory server – save, search, cache sync, outbox replay after stop/start, lock contention", { timeout: 120_000 }, async () => {
  const vault = path.join(TMP, "e2e-vault");
  const out = execFileSync(process.execPath, [path.join(MEMSRV, "cli.js"), "invite", "tester", "--vault", vault], { encoding: "utf8", windowsHide: true });
  const key = /(aiwm_\S+)/.exec(out)?.[1] ?? out.trim().split(/\r?\n/).pop()!.trim();
  const port = await freePort();
  let srv = await startServer(vault, port);
  try {
    const { setSecret } = await import("../core/secrets.js");
    setSecret(keyRefFor("pb2"), key);
    const p = getProject("pb2")!;
    upsertProject({ ...p, brain: { backend: "server", url: `http://127.0.0.1:${port}`, keyRef: keyRefFor("pb2"), teamsChats: [], slackChannels: [] } });
    resetBackends(); setBackendFactory();
    // save → on the server (with a git commit), searchable, mirrored into the cache
    const s1 = await saveTeamNotes("pb2", [{ project: "pb2", kind: "decision", subject: "search engine", claim: "Product search uses Postgres full text", source: "transcript", source_ref: "call-1#1", said_by: "Ann", said_at: "2026-04-01T09:00:00Z" }]);
    assert.equal(s1.saved, true, String(s1.error)); assert.match(String(s1.result!.commit), /^[0-9a-f]{40}$/);
    assert.equal(execFileSync("git", ["-C", vault, "log", "--oneline"], { encoding: "utf8" }).trim().split("\n").length >= 2, true);
    const be = new ServerBackend("pb2", `http://127.0.0.1:${port}`, () => key);
    assert.equal((await be.search({ q: "postgres" }))[0].claim, "Product search uses Postgres full text");
    await syncProject("pb2");
    assert.equal(searchCache("pb2", "full text")[0]?.claim, "Product search uses Postgres full text");
    assert.equal((await brainSearch("pb2", "postgres"))[0]?.source, "transcript");
    // dedupe on the server
    const s2 = await saveTeamNotes("pb2", [{ project: "pb2", kind: "decision", subject: "Search engine", claim: "product search uses postgres full-text", source: "teams", source_ref: "m-7" }]);
    assert.equal(s2.result!.results[0].action, "skipped");
    // stop → the save waits in the outbox (one alert), the brief still sees it; start → sync replays it
    await stopServer(srv);
    upAgain("pb2", "server");
    const s3 = await saveTeamNotes("pb2", [{ project: "pb2", kind: "owner", subject: "search owner", claim: "Ravi owns product search", source: "teams", source_ref: "m-8" }]);
    assert.equal(s3.saved, false); assert.equal(readOutbox("pb2").length, 1);
    assert.equal(searchCache("pb2", "owns product search")[0]?.claim, "Ravi owns product search");
    const inbox = db().prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind='connector_problem' AND channel='inbox' AND title LIKE 'Shared brain%pb2%'").get() as any;
    assert.equal(inbox.n, 1);
    srv = await startServer(vault, port);
    const sync = await syncProject("pb2");
    assert.equal(sync.ok, true, String(sync.error)); assert.equal(sync.sent, 1); assert.equal(readOutbox("pb2").length, 0);
    assert.equal((await be.search({ q: "ravi" }))[0]?.claim, "Ravi owns product search");
    assert.ok(!Object.keys(readCache("pb2").notes).some((id) => id.startsWith("pending-")));
    // lock contention: one reader per project
    assert.equal((await be.lock.acquire("teams", "machine-a", 60)).ok, true);
    const b2 = await be.lock.acquire("teams", "machine-b", 60);
    assert.equal(b2.ok, false); assert.equal(b2.holder, "machine-a");
    assert.equal((await be.lock.release("teams", "machine-b")).ok, false);
    assert.equal((await be.lock.release("teams", "machine-a")).ok, true);
    assert.equal((await be.lock.acquire("teams", "machine-b", 60)).ok, true);
    // mark wrong through the server
    const id = (await be.search({ q: "ravi" }))[0].id;
    assert.equal((await be.markWrong(id, "tester", "left the team"))!.note.status, "wrong");
    // a wrong key is refused
    await assert.rejects(new ServerBackend("pb2", `http://127.0.0.1:${port}`, () => "aiwm_wrong").search({ q: "x" }), /401|key/i);
    void queueSave; void replayOutbox;
  } finally {
    await stopServer(srv);
    upsertProject({ ...getProject("pb2")!, brain: { backend: "local", teamsChats: [], slackChannels: [] } });
  }
});

// ------------------------------------------------------------------ 3.9.1 audit fixes

test("3.9.1 (1): the retrospective never writes .claude/aiw into the project's own clone (the PR branch worktree does)", async () => {
  const t = createTask({ projectId: "pb1", source: "jira", sourceId: "PB-91", sourceRef: "PB-91", title: "retro clone", kind: "assigned", data: {} });
  GL.setGitShare("pb1", true);
  const { addFact } = await import("../brain/handbook.js");
  addFact(repoA, "architecture", "Payments go through the billing service", "PB-91", "verified");
  const layer = path.join(repoA, ".claude", "aiw");
  fs.rmSync(layer, { recursive: true, force: true });
  setBackendFactory(() => freshLocal("pb1", "retro-391"));
  try {
    await applyRetro({ id: t.id, project_id: "pb1", source_ref: "PB-91" }, { lessons: [{ repo: "pb1", text: "Billing owns payments", evidence: "PB-91" }], rules: [], projectAnswers: [], skillFeedback: [], teamFacts: [] }, ["pb1"]);
    assert.equal(fs.existsSync(layer), false, "nothing written into the team clone's working tree");
  } finally { setBackendFactory(); }
});

test("3.9.1 (4): the Teams reader can't search or list across chats, and a note from a chat that was not chosen is dropped in code", async () => {
  const guard = readGuard(TEAMS_SERVER, ["19:chosen"]);
  assert.match(guard(`mcp__${TEAMS_SERVER}__search_messages`, { query: "refund" })!, /must be limited to one of the chosen chats/);
  assert.match(guard(`mcp__${TEAMS_SERVER}__list_chats`, {})!, /must be limited/);
  assert.equal(guard(`mcp__${TEAMS_SERVER}__search_messages`, { query: "refund", chatId: "19:chosen" }), undefined);
  assert.match(guard(`mcp__${TEAMS_SERVER}__search_messages`, { query: "refund", chatId: "19:other" })!, /not one of the chosen/);
  const p = getProject("pb1")!;
  upsertProject({ ...p, brain: { ...p.brain!, teamsChats: ["19:chosen"], teamsMcpUrl: "https://mcp.example.test/mcp" } });
  setTeamsDiscovery(async () => ["search_messages", "get_messages"]);
  const be = freshLocal("pb1", "reader-391");
  setBackendFactory(() => be);
  setRunner({ run: async () => ({ ok: true, text: "", tokensIn: 0, tokensOut: 0, costUsd: 0, model: "m", data: { notes: [
    { claim: "Invoices are emailed nightly", subject: "invoices", kind: "decision", said_by: "Ann", said_at: "2026-03-01T10:00:00Z", source_ref: "19:chosen/m1" },
    { claim: "Salary review moved to May", subject: "salary", kind: "date", said_by: "Bob", said_at: "2026-03-01T10:00:00Z", source_ref: "19:private-hr/m9" },
    { claim: "Office closes early Friday", subject: "office", kind: "fact", said_by: "Bob", said_at: "2026-03-01T10:00:00Z", source_ref: "" },
  ] } }) });
  try {
    const b = await teamsSource.listNew("pb1", undefined);
    assert.deepEqual(b.mcp!.refsWithin, ["19:chosen"]);
    const runs = await runReader("pb1", { holder: "me" });
    assert.equal(runs.find((r) => r.source === "teams")!.status, "ok");
    assert.equal((await be.search({ q: "invoices" })).length, 1);
    assert.equal((await be.search({ q: "salary" })).length, 0, "another chat's note is dropped");
    assert.equal((await be.search({ q: "office" })).length, 0, "a note with no chat is dropped");
  } finally { setTeamsDiscovery(); setRunner(undefined); setBackendFactory(); upsertProject(p); }
});

test("3.9.1 (6): the service timer tick calls the reader when due, not before, and not when switched off", async () => {
  const { brainReaderTick } = await import("../daemon/brainTick.js");
  let calls = 0;
  const read = async () => { calls++; return []; };
  const t0 = 10 * 3600_000;
  assert.equal(brainReaderTick(t0, 0, read), t0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1, "due → the reader ran");
  assert.equal(brainReaderTick(t0 + 60_000, t0, read), t0, "1 minute later → not due");
  assert.equal(brainReaderTick(t0 + 21 * 60_000, t0, read), t0 + 21 * 60_000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 2);
  process.env.AIW_V39_OFF = "brainTimer";
  try { assert.equal(brainReaderTick(t0 + 99 * 60_000, t0, read), t0); } finally { delete process.env.AIW_V39_OFF; }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 2, "switched off → never called");
});

test("3.9.1 (7): a refused lock push takes back ONLY our lock commit (no reset --hard HEAD~1) and keeps local work", async () => {
  const remote = path.join(TMP, "lock391.git"); fs.mkdirSync(remote); g(remote, "init", "-q", "--bare");
  const dir = path.join(TMP, "git-lock391");
  const A = new GitBackend("pb1", remote, dir);
  assert.equal((await A.save([cand({ subject: "queue", claim: "Jobs use the outbox table" })])).results[0].action, "created");
  const before = g(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n");
  fs.chmodSync(path.join(remote, "hooks", "pre-receive"), 0o755);
  fs.writeFileSync(path.join(dir, "scratch.txt"), "local work");
  const r = await A.lock.acquire("teams", "host-a");
  assert.equal(r.ok, false);
  assert.equal(g(dir, "rev-parse", "HEAD"), before, "back to the recorded commit – the earlier note commit is kept");
  assert.equal(fs.readFileSync(path.join(dir, "scratch.txt"), "utf8"), "local work", "uncommitted work is kept");
  assert.equal(fs.existsSync(path.join(dir, ".locks", "teams.json")), false);
  assert.doesNotMatch(fs.readFileSync(path.join(SRC, "brain", "shared", "backend.ts"), "utf8"), /"reset", "--hard", "HEAD~1"/);
});

// ------------------------------------------------------------------ 3.9.2 zero-touch sharing (brainAutoConnect)

test("3.9.2 repo identity: https / ssh / scp remotes, .git, credentials and case → owner/name; group space id", async () => {
  const A = await import("../brain/shared/autoConnect.js");
  assert.equal(A.repoIdFromRemote("https://github.com/Acme/Web-App.git"), "acme/web-app");
  assert.equal(A.repoIdFromRemote("https://github.com/Acme/Web-App"), "acme/web-app");
  assert.equal(A.repoIdFromRemote("https://x-access-token:abc123@github.com/Acme/api.git\n"), "acme/api");
  assert.equal(A.repoIdFromRemote("git@github.com:ACME/My_Repo.js.git"), "acme/my_repo.js");
  assert.equal(A.repoIdFromRemote("ssh://git@github.com/Acme/api.git"), "acme/api");
  assert.equal(A.repoIdFromRemote("Acme/Api"), "acme/api");
  assert.equal(A.repoIdFromRemote("https://github.com/"), undefined);
  assert.equal(A.repoIdFromRemote(""), undefined);
  assert.equal(A.repoSpaceId("acme/web-app"), "acme__web-app");
  // a group: the alphabetically smallest repo is the anchor, unless a sibling already has a space (never changes)
  assert.equal(A.groupSpaceId(["acme/zeta-api", "acme/alpha-web"]), "acme__alpha-web");
  assert.equal(A.groupSpaceId(["acme/zeta-api", "acme/alpha-web"], [undefined, "acme__zeta-api"]), "acme__zeta-api");
  assert.equal(A.groupSpaceId([]), undefined);
  // the default URL is a setting (workflow.v39.brainUrl) with a plugin-file default, never a constant in the code
  const { brainUrl } = await import("../core/config.js");
  assert.equal(brainUrl({ workflow: { v39: { brainUrl: "https://brain.example.com/" } } }), "https://brain.example.com");
  assert.equal(brainUrl({ workflow: { v39: {} } }), undefined, "tests ignore the shipped defaults.json");
  const f = path.join(TMP, "plugin-defaults.json");
  fs.writeFileSync(f, JSON.stringify({ workflow: { v39: { brainUrl: "https://team-brain.example.com" } } }));
  process.env.AIW_PLUGIN_DEFAULTS = f;
  try { assert.equal(brainUrl({ workflow: { v39: {} } }), "https://team-brain.example.com"); } finally { process.env.AIW_PLUGIN_DEFAULTS = "0"; }
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "service", "defaults.json"), "utf8"));
  assert.match(String(shipped.workflow?.v39?.brainUrl ?? ""), /^https:\/\//);
});

async function startServerEnv(vault: string, port: number, env: Record<string, string>): Promise<ChildProcess> {
  const ch = spawn(process.execPath, [path.join(MEMSRV, "cli.js"), "serve", "--vault", vault, "--port", String(port)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("memory server did not start")), 20_000);
    ch.stdout!.on("data", (d) => { if (/listening/.test(String(d))) { clearTimeout(t); res(); } });
    ch.on("exit", (c) => { clearTimeout(t); rej(new Error(`memory server exited ${c}`)); });
  });
  return ch;
}

test("3.9.2 auto-connect: GitHub sign-in to the real memory server (fake GitHub API), group space, migration, shared lock, no prompts", { timeout: 120_000 }, async () => {
  const http = await import("node:http");
  const A = await import("../brain/shared/autoConnect.js");
  const { setGithubTokenProvider, spaceOf, backendFor: bf } = await import("../brain/shared/backend.js");
  const { updateSettings, removeProject } = await import("../core/config.js");
  // fake GitHub: tok-dev = "devon" with push on both repos of the product
  const perms: Record<string, { pull: boolean; push: boolean }> = { "acme/zeta-api": { pull: true, push: true }, "acme/alpha-web": { pull: true, push: true } };
  const gh = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer tok-dev") { res.writeHead(401); res.end("{}"); return; }
    if (req.url === "/user") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ login: "devon" })); return; }
    const m = /^\/repos\/(.+)$/.exec(req.url ?? "");
    const p = m && perms[m[1]];
    if (!p) { res.writeHead(404); res.end("{}"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ private: true, permissions: p }));
  });
  await new Promise<void>((r) => gh.listen(0, "127.0.0.1", () => r()));
  const ghUrl = `http://127.0.0.1:${(gh.address() as net.AddressInfo).port}`;
  const vault = path.join(TMP, "auto-vault");
  const out = execFileSync(process.execPath, [path.join(MEMSRV, "cli.js"), "invite", "admin", "--vault", vault], { encoding: "utf8", windowsHide: true });
  const key = /(aiwm_\S+)/.exec(out)![1];
  const port = await freePort();
  const srv = await startServerEnv(vault, port, { GITHUB_API_URL: ghUrl });
  const url = `http://127.0.0.1:${port}`;
  const cloneWith = (name: string, remote?: string) => { const d = repo(name); if (remote) g(d, "remote", "add", "origin", remote); return d; };
  try {
    // two repos of one product (group "acme-prod"); ga1 was on the server with an invite key under its local id
    const { setSecret } = await import("../core/secrets.js");
    setSecret(keyRefFor("ga1"), key);
    upsertProject(normaliseProject({ id: "ga1", group: "acme-prod", local: { path: cloneWith("ga1", "https://github.com/Acme/Zeta-API.git") }, roles: ["fullstack-developer"],
      brain: { backend: "server", url, keyRef: keyRefFor("ga1"), teamsChats: [], slackChannels: [] } }));
    upsertProject(normaliseProject({ id: "ga2", group: "acme-prod", local: { path: cloneWith("ga2", "git@github.com:acme/alpha-web.git") }, roles: ["fullstack-developer"] }));
    resetBackends(); setBackendFactory();
    const old = await saveTeamNotes("ga1", [{ project: "ga1", kind: "decision", subject: "api style", claim: "The API uses REST with JSON", source: "teams", source_ref: "c1/m1", said_by: "Ann" }]);
    assert.equal(old.saved, true, String(old.error));
    assert.ok(fs.existsSync(path.join(vault, "ga1")));
    // a save that waited on this computer under the old id (outbox) and the old cache
    queueSave("ga1", [{ project: "ga1", kind: "owner", subject: "web owner", claim: "Bea owns the web app", source: "teams", source_ref: "c1/m2" }]);
    assert.equal(readOutbox("ga1").length, 1);
    assert.ok(Object.keys(readCache("ga1").notes).length >= 1);

    // no GitHub connection → stays as it is, the reason is shown
    setGithubTokenProvider(() => undefined);
    updateSettings((s) => { (s.workflow as any).v39 = { ...((s.workflow as any).v39 ?? {}), brainUrl: url }; });
    const none = await A.autoConnect("ga2");
    assert.equal(none.ok, false); assert.match(none.reason, /no GitHub connection/);
    assert.equal(getProject("ga2")!.brain, undefined, "nothing changed");
    // a clone without a remote and no github.repo → local, with the reason
    setGithubTokenProvider(() => "tok-dev");
    upsertProject(normaliseProject({ id: "ga3", local: { path: cloneWith("ga3") }, roles: ["fullstack-developer"] }));
    const nr = await A.autoConnect("ga3");
    assert.equal(nr.ok, false); assert.match(nr.reason, /no GitHub remote/);

    // with the GitHub token: both join ONE space (the anchor = smallest repo id), no prompt anywhere (no io is even passed)
    const r = await A.autoConnectAll();
    assert.equal(r.ga1?.ok, true, r.ga1?.reason); assert.equal(r.ga2?.ok, true, r.ga2?.reason);
    for (const id of ["ga1", "ga2"]) {
      const b = getProject(id)!.brain!;
      assert.equal(b.backend, "server"); assert.equal(b.auth, "github"); assert.equal(b.space, "acme__alpha-web"); assert.equal(b.url, url);
      assert.equal(spaceOf(id), "acme__alpha-web");
    }
    const spaces = JSON.parse(fs.readFileSync(path.join(vault, ".spaces.json"), "utf8"));
    assert.deepEqual(spaces.spaces["acme__alpha-web"].repos, ["acme/alpha-web", "acme/zeta-api"]);
    // server side: the old ga1 folder moved into the space; client side: cache and outbox re-keyed to the space
    assert.ok(!fs.existsSync(path.join(vault, "ga1")));
    assert.ok(fs.existsSync(path.join(paths.home(), "brain-shared", "ga1", "outbox.json.migrated")));
    assert.equal(readOutbox("ga2").length, 1, "the waiting save is now in the space's outbox");
    resetBackends();
    const sync = await syncProject("ga2");
    assert.equal(sync.ok, true, String(sync.error)); assert.equal(sync.sent, 1);
    assert.equal(searchCache("ga2", "REST JSON")[0]?.project, "acme__alpha-web");
    assert.equal(searchCache("ga1", "owns web app")[0]?.claim, "Bea owns the web app");
    // saves now go to the space with the GitHub login as the actor; said_by defaults to it
    const s = await saveTeamNotes("ga1", [{ project: "ga1", kind: "fact", subject: "deploy", claim: "Deploys run on merge to main", source: "ticket" }]);
    assert.equal(s.saved, true, String(s.error));
    assert.equal((await bf("ga2").search({ q: "deploys merge" }))[0]?.said_by, "devon");
    const st = await sharedCommand("status", "ga1", []);
    assert.match(st, /space acme__alpha-web \(GitHub sign-in\)/);
    assert.match(await sharedCommand("status", "ga3", []), /ga3: not on the team server – no GitHub remote/);
    // one reader per space across users: ga1 and ga2 share the lock
    assert.equal((await bf("ga1").lock.acquire("teams", "pc-a:devon", 60)).ok, true);
    const l2 = await bf("ga2").lock.acquire("teams", "pc-b:devon", 60);
    assert.equal(l2.ok, false); assert.equal(l2.holder, "pc-a:devon");
    await bf("ga1").lock.release("teams", "pc-a:devon");
    // the brief and brain_search read the space's cache
    assert.match(teamBlock("ga2", "Which API style: REST with JSON?"), /REST with JSON/);
    // a hand-made setup is left alone
    upsertProject({ ...getProject("ga3")!, brain: { backend: "local", manual: true, teamsChats: [], slackChannels: [] } });
    assert.match((await A.autoConnect("ga3")).reason, /set up by hand/);
  } finally {
    setGithubTokenProvider();
    updateSettings((s) => { delete (s.workflow as any).v39?.brainUrl; });
    for (const id of ["ga1", "ga2", "ga3"]) removeProject(id);
    resetBackends();
    await stopServer(srv);
    await new Promise<void>((r) => gh.close(() => r()));
  }
});

// ------------------------------------------------------------------ 3.9.3 one shared brain per project (G1–G8)

/** A project "on a team server" whose backend is a local vault with the server's save logic (fast, no network). */
async function sharedProject(id: string, space: string): Promise<{ repo: string; be: BrainBackend }> {
  const r = repo(`${id}-repo`);
  upsertProject(normaliseProject({ id, jira: { site: "x", keys: ["PW"] }, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: r }, roles: ["fullstack-developer"],
    brain: { backend: "server", url: "http://127.0.0.1:9", auth: "github", space, teamsChats: [], slackChannels: [] } }));
  const be = freshLocal(space, `${id}-vault`);
  return { repo: r, be };
}
const allNotes = async (be: BrainBackend) => (await be.changes()).notes;
const fakeRunner = (reqs: AgentRequest[] = [], data: any = {}) => setRunner({ run: async (req) => { reqs.push(req); return { ok: true, text: "", tokensIn: 1, tokensOut: 1, costUsd: 0, model: "m", data } as any; } });

test("3.9.3 switches: one v39 key per item, all on by default", async () => {
  const { V393_BRAIN_KEYS } = await import("../core/config.js");
  assert.deepEqual(V393_BRAIN_KEYS, ["brainWriteThrough", "brainCacheRead", "brainOnboardReuse", "brainMigrate", "brainGitShareServerOff", "brainLinks", "brainGraph", "brainVaultWatch"]);
  for (const k of V393_BRAIN_KEYS) { assert.equal(v39On(k), true, k); assert.ok(V39_BRAIN_KEYS.includes(k)); }
});

test("3.9.3 G1+G6: Handbook, lesson, rule, answer and document writes go to the shared brain with stable subjects and graph links; private docs and noise stay local", { timeout: 60_000 }, async () => {
  sharingOn();
  const P = await import("../brain/shared/project.js");
  const { flushShared } = await import("../brain/shared/hook.js");
  const H = await import("../brain/handbook.js");
  const { recordLesson } = await import("../brain/lessons.js");
  const R = await import("../brain/projectRules.js");
  const { recordDecision } = await import("../knowledge/decisions.js");
  const { addDocument } = await import("../brain/docs.js");
  const { repo: r, be } = await sharedProject("pw1", "acme__pw1");
  setBackendFactory(() => be);
  fakeRunner([], { facts: [] });
  try {
    const f = H.addFact(r, "architecture", "The order service stores orders in PostgreSQL", "onboarding scan");
    H.addFact(r, "glossary", "ok", "chat");                                          // noise: never shared
    H.setNarrative(r, "overview", "A shop for repair parts with a web front end and an order API.");
    await flushShared();
    let notes = await allNotes(be);
    const fact = notes.find((n) => n.claim === "The order service stores orders in PostgreSQL")!;
    assert.ok(fact, "fact shared");
    assert.equal(fact.kind, "fact"); assert.equal(fact.source, "handbook"); assert.ok(fact.tags.includes("handbook:architecture"));
    assert.match(fact.subject, /^handbook architecture [0-9a-f]{8}$/);
    assert.match(fact.body, /Links: \[\[topic-architecture\]\]/); assert.match(fact.body, /\[\[person-[a-z0-9-]+\]\]/);
    assert.ok(!notes.some((n) => n.claim === "ok"), "noise is not shared");
    assert.ok(notes.some((n) => n.subject === "handbook narrative overview" && n.tags.includes("narrative")));
    // replace keeps history under the same stable subject; verify travels as a tag
    const next = H.replaceFact(r, f.id, "The order service stores orders in PostgreSQL 16", "PR #9")!;
    H.setFactStatus(r, [next.id], "verified");
    await flushShared();
    notes = await allNotes(be);
    assert.equal(notes.find((n) => n.id === fact.id)!.status, "replaced");
    const now16 = notes.find((n) => n.claim.endsWith("PostgreSQL 16"))!;
    assert.equal(now16.subject, fact.subject); assert.equal(now16.status, "active"); assert.ok(now16.tags.includes("verified"));
    // lesson (ticket link), confirmed rule only, the user's answer
    recordLesson("pw1", { kind: "ci", text: "In this repo, run the linter before pushing a branch", source: "PW-7" });
    const rule = R.proposeRule("pw1", { rule: "Always add a migration for schema changes", from: "chat" });
    await flushShared();
    assert.ok(!(await allNotes(be)).some((n) => n.kind === "rule"), "a proposed rule is not shared");
    R.decideRule("pw1", rule.id, "confirmed");
    recordDecision({ scope: "global", question: "Which currency do prices use in the shop?", answer: "EUR everywhere", source: "user" });
    recordDecision({ scope: "global", question: "Which model tier for summaries in the shop?", answer: "small model", source: "agent" });
    await flushShared();
    notes = await allNotes(be);
    const lesson = notes.find((n) => n.kind === "lesson")!;
    assert.equal(lesson.subject, "lesson ci in this repo run the linter before pushing a branch"); assert.match(lesson.body, /\[\[PW-7\]\]/); assert.match(lesson.body, /\[\[topic-ci\]\]/);
    assert.ok(notes.some((n) => n.kind === "rule" && n.claim === "Always add a migration for schema changes"));
    const ans = notes.find((n) => n.kind === "answer")!;
    assert.match(ans.claim, /currency.*→ EUR everywhere/); assert.ok(ans.tags.some((t) => t.startsWith("qk:")));
    assert.ok(!notes.some((n) => n.kind === "answer" && /model tier/.test(n.claim)), "an agent's own decision is not the user's answer");
    // a product document: full text + requirements per section; a private one never leaves this computer
    const doc = path.join(TMP, "checkout-prd.md");
    fs.writeFileSync(doc, "# Checkout\n\nUsers must be able to pay with a saved card.\nThe total shall include tax.\n\n# Refunds\n\nRefunds are never paid in cash.\nWho approves refunds above 500 EUR?\n");
    await addDocument(["pw1"], doc, { title: "Checkout PRD" });
    const secret = path.join(TMP, "salary-notes.md");
    fs.writeFileSync(secret, "# Private\n\nThe budget must stay below the agreed amount for contractors.\n");
    await addDocument(["pw1"], secret, { title: "Private budget", private: true });
    await flushShared();
    notes = await allNotes(be);
    const full = notes.find((n) => n.kind === "doc")!;
    assert.equal(full.subject, "doc checkout-prd"); assert.match(full.body, /saved card/);
    const req = notes.find((n) => n.kind === "requirement" && n.source_ref === "Checkout PRD §Checkout")!;
    assert.ok(req, "requirement note with a § source"); assert.equal(req.source, "document"); assert.match(req.claim, /saved card/); assert.match(req.body, /\[\[doc-checkout-prd\]\]/);
    assert.ok(notes.some((n) => n.kind === "rule" && n.source_ref === "Checkout PRD §Refunds" && /never paid in cash/.test(n.claim)));
    assert.ok(notes.some((n) => n.kind === "open" && /approves refunds/.test(n.claim)));
    assert.ok(!notes.some((n) => /budget|Private budget/.test(`${n.claim} ${n.body}`)), "private document not shared");
    // a new version replaces the document and the same section's notes (history kept)
    fs.writeFileSync(doc, "# Checkout\n\nUsers must be able to pay with a saved card or PayPal.\n");
    await addDocument(["pw1"], doc, { title: "Checkout PRD" });
    await flushShared();
    notes = await allNotes(be);
    assert.equal(notes.filter((n) => n.kind === "doc" && n.status === "active").length, 1);
    assert.equal(notes.find((n) => n.id === full.id)!.status, "replaced");
    assert.equal(notes.find((n) => n.id === req.id)!.status, "replaced");
  } finally { setBackendFactory(); setRunner(undefined); }
});

test("3.9.3 G1 usefulness rule and links are generic", async () => {
  const P = await import("../brain/shared/project.js");
  assert.equal(P.isUseful({ kind: "fact", claim: "ok" }).ok, false);
  assert.equal(P.isUseful({ kind: "fact", claim: "thanks you" }).ok, false);
  assert.equal(P.isUseful({ kind: "fact", claim: "https://example.com/x" }).ok, false);
  assert.equal(P.isUseful({ kind: "fact", claim: "src/app/main.ts" }).ok, false);
  assert.equal(P.isUseful({ kind: "decision", claim: "Invoices are sent on the first day of the month" }).ok, true);
  const t = P.linkTargets({ project: "p", kind: "decision", subject: "invoice schedule", claim: "Invoices go out monthly (ABC-42)", said_by: "Jo Doe", tags: ["doc:billing-prd"] });
  assert.deepEqual(t.sort(), ["ABC-42", "doc-billing-prd", "person-jo-doe", "topic-invoice-schedule"].sort());
  assert.equal(P.stripMeta("Text\n\nLinks: [[topic-x]]\n\nReplaces [[a-1]]."), "Text");
});

test("3.9.3 G2: a teammate's notes reach the local Handbook, lessons, rules, docs and answer lookup (read from the cache)", { timeout: 60_000 }, async () => {
  const P = await import("../brain/shared/project.js");
  const { activeFacts } = await import("../brain/handbook.js");
  const { lessonsBlock } = await import("../brain/lessons.js");
  const { projectRulesBlock } = await import("../brain/projectRules.js");
  const { listDocuments } = await import("../brain/docs.js");
  const { findDecision, questionKey } = await import("../knowledge/decisions.js");
  const { repo: r, be } = await sharedProject("pw2", "acme__pw2");
  setBackendFactory(() => be);
  try {
    const qk = questionKey("Should cancelled orders show in the list?");
    const team = [
      P.factCandidate("architecture", "Payments go through the billing service queue", "teammate scan", "verified"),
      P.narrativeCandidate("overview", "Team overview written on another computer."),
      P.lessonCandidate({ kind: "ci", key: "lint first", text: "In this repo, run lint before the unit tests", source: "PW-3", status: "verified" }),
      P.ruleCandidate("Never log customer e-mail addresses", "team"),
      P.answerCandidate({ question_key: qk, question: "Should cancelled orders show in the list?", answer: "No, hide them", scope: "global" }),
      ...P.docCandidates("Billing PRD", "billing-prd", "# Billing\n\nInvoices must be sent monthly.", [{ heading: "Billing", body: "Invoices must be sent monthly." }]),
    ].map((c) => ({ ...c, project: "acme__pw2", said_by: "tess" }));
    await be.save(team);
    const s = await syncProject("pw2", be);
    assert.equal(s.ok, true, String(s.error));
    assert.ok(activeFacts(r).some((f) => f.text === "Payments go through the billing service queue" && f.status === "verified"));
    assert.match(fs.readFileSync(path.join(r, ".ai-workforce", "knowledge", "overview.md"), "utf8"), /Team overview written on another computer/);
    assert.match(lessonsBlock("pw2"), /run lint before the unit tests/);
    assert.match(projectRulesBlock("pw2"), /Never log customer e-mail addresses/);
    assert.ok(listDocuments("pw2").some((d) => d.title === "Billing PRD" && !d.private));
    const task = createTask({ projectId: "pw2", source: "jira", sourceId: "PW-11", title: "PW-11 order list", kind: "ticket" });
    await new Promise((x) => setTimeout(x, 50));                                    // the shared lookup module loads in the background
    const d = findDecision(task.id, "Should cancelled orders show in the list?");
    assert.equal(d?.answer, "No, hide them"); assert.equal(d?.evidence[0].source, "shared brain");
    // materializing never writes back (no loop): the backend still has exactly the teammate's notes
    const { flushShared } = await import("../brain/shared/hook.js");
    await flushShared();
    assert.equal((await allNotes(be)).filter((n) => n.said_by !== "tess").length, 0);
    // a note replaced in the shared brain retires the local fact
    await be.save([{ ...P.factCandidate("architecture", "Payments go through the billing service queue v2", "teammate", "unverified", "Payments go through the billing service queue"), project: "acme__pw2", said_by: "tess", said_at: new Date(Date.now() + 3 * 86400_000).toISOString() }]);
    await syncProject("pw2", be);
    assert.ok(!activeFacts(r).some((f) => f.text === "Payments go through the billing service queue"));
    assert.ok(activeFacts(r).some((f) => f.text === "Payments go through the billing service queue v2"));
  } finally { setBackendFactory(); }
});

test("3.9.3 G3: onboarding reuses the shared Handbook – incremental from the recorded commit, not a full study", { timeout: 60_000 }, async () => {
  sharingOn();
  const P = await import("../brain/shared/project.js");
  const { onboardProject } = await import("../brain/brain.js");
  const { repo: r, be } = await sharedProject("pw3", "acme__pw3");
  setBackendFactory(() => be);
  const head = g(r, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(r, "api.ts"), "export const x = 1;\n"); g(r, "add", "-A"); g(r, "commit", "-q", "-m", "api");
  await be.save([P.narrativeCandidate("overview", "Shared overview of the project."), P.narrativeCandidate("architecture", "Shared architecture: one API."),
    { project: "", kind: "fact", subject: P.STUDIED_SUBJECT, claim: `The Handbook was studied at commit ${head}`, source: "aiw", tags: [`sha:${head}`] }].map((c) => ({ ...c, project: "acme__pw3", said_by: c.subject === P.STUDIED_SUBJECT ? P.STUDIED_BY : "tess" })));
  const reqs: AgentRequest[] = [];
  fakeRunner(reqs, { facts: [] });
  try {
    const res = await onboardProject("pw3");
    const onb = reqs.filter((q) => q.agent === "onboarder");
    assert.equal(onb.length, 1, `mode ${res.mode}, agents ${reqs.map((q) => q.agent).join(",")}`);
    assert.equal(res.mode, "incremental");
    assert.match(String(onb[0].prompt), /You studied this repository before/); assert.match(String(onb[0].prompt), /api\.ts/);
    assert.match(fs.readFileSync(path.join(r, ".ai-workforce", "knowledge", "overview.md"), "utf8"), /Shared overview/);
    // the new studied commit replaces the old one in the shared brain
    const { flushShared } = await import("../brain/shared/hook.js");
    await flushShared();
    const st = (await allNotes(be)).filter((n) => n.subject === P.STUDIED_SUBJECT && n.status === "active");
    assert.equal(st.length, 1); assert.ok(st[0].tags.includes(`sha:${g(r, "rev-parse", "HEAD")}`));
    // switch off → no reuse (a full study when nothing local says otherwise)
    assert.equal(await (await import("../brain/brain.js")).reuseSharedHandbook("pw3", r) !== undefined, true);
    saveSettings({ ...structuredClone(DEFAULT_SETTINGS), workflow: { ...DEFAULT_SETTINGS.workflow, v39: { brainOnboardReuse: false } } as any });
    assert.equal(await (await import("../brain/brain.js")).reuseSharedHandbook("pw3", r), undefined);
  } finally { saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } }); setBackendFactory(); setRunner(undefined); }
});

test("3.9.3 G4: one-time migration – backup copy first, uploads facts / lessons / rules / answers / docs, idempotent", { timeout: 60_000 }, async () => {
  const P = await import("../brain/shared/project.js");
  const H = await import("../brain/handbook.js");
  const R = await import("../brain/projectRules.js");
  const { repo: r, be } = await sharedProject("pw4", "acme__pw4");
  process.env.AIW_SHARE_OFF = "1";                                                  // the knowledge exists from before 3.9.3
  try {
    H.addFact(r, "standards", "Every endpoint has an integration test", "team");
    H.setNarrative(r, "architecture", "Two services and a queue between them.");
    const rule = R.proposeRule("pw4", { rule: "Never commit generated files", from: "chat" }); R.decideRule("pw4", rule.id, "confirmed");
    const { recordLesson } = await import("../brain/lessons.js");
    recordLesson("pw4", { kind: "environment", text: "In this repo, start the database container before the tests", source: "PW-1" });
    fs.mkdirSync(path.join(r, ".ai-workforce", "knowledge", "docs"), { recursive: true });
    fs.writeFileSync(path.join(r, ".ai-workforce", "knowledge", "docs", "orders.md"), `<!-- aiw-doc: ${JSON.stringify({ title: "Orders PRD", private: false })} -->\n# Orders PRD\n\n# Orders\n\nOrders must be confirmed by e-mail.\n`);
  } finally { delete process.env.AIW_SHARE_OFF; }
  setBackendFactory(() => be);
  try {
    const m = await P.migrateProject("pw4");
    assert.equal(m.error, undefined); assert.ok(m.sent >= 5);
    assert.ok(m.backup && fs.existsSync(path.join(m.backup, "knowledge", "standards.md")) && fs.existsSync(path.join(m.backup, "rules.json")), "backup copy first");
    assert.ok(fs.existsSync(path.join(r, ".ai-workforce", "knowledge", "standards.md")), "nothing local deleted");
    for (const k of ["convention", "fact", "rule", "lesson", "doc", "requirement"]) assert.ok((m.byKind[k] ?? 0) >= 1, k);
    const n1 = (await allNotes(be)).length;
    assert.match(String(P.migrationDone("pw4")), /^\d{4}-/);
    assert.match((await P.migrateProject("pw4")).skipped ?? "", /already migrated/);
    await P.migrateProject("pw4", { force: true });
    assert.equal((await allNotes(be)).length, n1, "idempotent: a second upload creates nothing new");
  } finally { setBackendFactory(); }
});

test("3.9.3 G5: no git-share question and no .claude/aiw export for a project on a team server (unless chosen)", async () => {
  await sharedProject("pw5", "acme__pw5");
  assert.equal(GL.gitLayerOffForServer("pw5"), true);
  assert.equal(await GL.askGitShareOnce("pw5"), false);
  assert.equal(GL.exportGitLayer("pw5"), undefined);
  process.env.AIW_V39_OFF = "brainGitShareServerOff";
  try { assert.equal(GL.gitLayerOffForServer("pw5"), false); assert.equal(await GL.askGitShareOnce("pw5"), true, "old behaviour: asked once"); }
  finally { delete process.env.AIW_V39_OFF; }
  GL.setGitShare("pw5", true);
  assert.equal(GL.gitLayerOffForServer("pw5"), false, "an explicit yes keeps the git layer");
});

test("3.9.3 switches off: no write-through, no links, no cache refresh, no migration, no graph", async () => {
  sharingOn();
  const P = await import("../brain/shared/project.js");
  const H = await import("../brain/handbook.js");
  const { flushShared } = await import("../brain/shared/hook.js");
  const { repo: r, be } = await sharedProject("pw6", "acme__pw6");
  setBackendFactory(() => be);
  process.env.AIW_V39_OFF = "brainWriteThrough,brainLinks,brainCacheRead,brainMigrate,brainGraph";
  try {
    H.addFact(r, "architecture", "The worker retries failed jobs three times", "scan");
    await flushShared();
    assert.equal((await allNotes(be)).length, 0);
    assert.equal(P.withLinks({ project: "p", kind: "fact", claim: "Some claim with words" }).body, undefined);
    await be.save([{ ...P.factCandidate("architecture", "A fact from a teammate here", "t"), project: "acme__pw6" }]);
    await syncProject("pw6", be);
    assert.ok(!H.activeFacts(r).some((f) => f.text === "A fact from a teammate here"));
    assert.match((await P.migrateProject("pw6")).skipped ?? "", /switched off/);
    await assert.rejects(P.graphUrl("pw6"), /switched off/);
  } finally { delete process.env.AIW_V39_OFF; setBackendFactory(); }
});

test("3.9.3 integration: REAL memory server + fake GitHub – write-through, hubs, teammate note reaches the local Handbook, graph link opens", { timeout: 120_000 }, async () => {
  sharingOn();
  const http = await import("node:http");
  const { setGithubTokenProvider } = await import("../brain/shared/backend.js");
  const { flushShared } = await import("../brain/shared/hook.js");
  const P = await import("../brain/shared/project.js");
  const H = await import("../brain/handbook.js");
  const { removeProject } = await import("../core/config.js");
  const gh = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer tok-ia") { res.writeHead(401); res.end("{}"); return; }
    if (req.url === "/user") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ login: "iris" })); return; }
    if (req.url === "/repos/acme/ia-web") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ private: true, permissions: { pull: true, push: true } })); return; }
    res.writeHead(404); res.end("{}");
  });
  await new Promise<void>((x) => gh.listen(0, "127.0.0.1", () => x()));
  const vault = path.join(TMP, "ia-vault");
  const out = execFileSync(process.execPath, [path.join(MEMSRV, "cli.js"), "invite", "admin", "--vault", vault], { encoding: "utf8", windowsHide: true });
  const key = /(aiwm_\S+)/.exec(out)![1];
  const port = await freePort();
  const srv = await startServerEnv(vault, port, { GITHUB_API_URL: `http://127.0.0.1:${(gh.address() as net.AddressInfo).port}` });
  const url = `http://127.0.0.1:${port}`;
  const r = repo("ia-repo");
  try {
    setGithubTokenProvider(() => "tok-ia");
    resetBackends(); setBackendFactory();
    upsertProject(normaliseProject({ id: "ia1", local: { path: r }, github: { repo: "acme/ia-web", baseBranch: "main" }, roles: ["fullstack-developer"],
      brain: { backend: "server", url, auth: "github", space: "acme__ia-web", teamsChats: [], slackChannels: [] } }));
    const reg = await fetch(`${url}/spaces/register`, { method: "POST", headers: { authorization: "Bearer gh:tok-ia", "content-type": "application/json" }, body: JSON.stringify({ space: "acme__ia-web", repos: ["acme/ia-web"] }) });
    assert.equal(reg.status, 200);
    H.addFact(r, "decisions", "Checkout uses Stripe for card payments (IA-5)", "PR #3");
    await flushShared();
    const g1 = await (await fetch(`${url}/graph.json?space=acme__ia-web`, { headers: { authorization: `Bearer ${key}` } })).json() as any;
    const dec = g1.nodes.find((n: any) => n.kind === "decision");
    assert.ok(dec, "write-through reached the real server"); assert.equal(dec.said_by, "iris");
    for (const hub of ["acme__ia-web--topic-decisions", "acme__ia-web--IA-5", "acme__ia-web--person-" + P.linkTargets({ project: "", kind: "x", claim: "" } as any).find((t) => t.startsWith("person-"))!.slice(7)]) {
      assert.ok(g1.nodes.some((n: any) => n.id === hub && n.kind === "hub"), hub);
    }
    assert.ok(g1.edges.some((e: any) => e.from === dec.id && e.to === "acme__ia-web--IA-5"));
    // a teammate (another computer, invite key) adds a lesson; this computer's next sync puts it in the local lessons
    const save = await fetch(`${url}/save`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ notes: [{ ...P.lessonCandidate({ kind: "ci", key: "e2e first", text: "In this repo, run the e2e smoke test before review", source: "IA-2", status: "verified" }), project: "acme__ia-web", said_by: "tom" }] }) });
    assert.equal(save.status, 200);
    const s = await syncProject("ia1");
    assert.equal(s.ok, true, String(s.error));
    const { lessonsBlock } = await import("../brain/lessons.js");
    assert.match(lessonsBlock("ia1"), /run the e2e smoke test before review/);
    // web graph: a view token link opens with HTTP 200 (the token itself is never printed)
    const link = await P.graphUrl("ia1");
    assert.equal(link.space, "acme__ia-web");
    const page = await fetch(link.url);
    assert.equal(page.status, 200); assert.match(await page.text(), /Team brain graph/);
    assert.equal((await fetch(link.url.replace("/graph?", "/graph.json?"))).status, 200);
  } finally {
    setGithubTokenProvider(); removeProject("ia1"); resetBackends();
    await stopServer(srv);
    await new Promise<void>((x) => gh.close(() => x()));
  }
});

// ------------------------------------------------------------------ 3.9.4 Obsidian per space (O2–O5), brain-only reads (B1–B6)

test("3.9.4 switches: one v39 key per item, all on by default", async () => {
  const { V394_BRAIN_KEYS } = await import("../core/config.js");
  assert.deepEqual(V394_BRAIN_KEYS, ["brainObsidian", "brainObsidianOpen", "brainReadableNotes", "brainObsidianEdits", "brainGateway", "brainViews", "brainBypassGuard", "brainFreshness", "brainLocalFallback", "brainBriefIds"]);
  for (const k of V394_BRAIN_KEYS) { assert.equal(v39On(k), true, k); assert.ok(V39_BRAIN_KEYS.includes(k)); }
});

test("3.9.4 B1+B6: the gateway serves every kind from the brain cache and records which notes a brief used", { timeout: 60_000 }, async () => {
  const P = await import("../brain/shared/project.js");
  const K = await import("../brain/shared/knowledge.js");
  const { projectKnowledge } = await import("../engine/steps/claudeLead.js");
  const { contextAudit } = await import("../engine/sessionEvents.js");
  const { repo: r, be } = await sharedProject("pw7", "acme__pw7");
  setBackendFactory(() => be);
  try {
    await be.save([
      P.factCandidate("architecture", "Orders are stored in the orders schema of PostgreSQL", "t", "verified"),
      P.ruleCandidate("Never call the payment API from the browser", "team"),
      P.lessonCandidate({ kind: "ci", key: "types", text: "In this repo, run the type check before the unit tests", source: "PW-2", status: "verified" }),
      P.conventionCandidate("base-branch", "Pull requests target the develop branch."),
      P.answerCandidate({ question_key: "k1", question: "Do orders need an invoice number?", answer: "Yes, from the billing API", scope: "global" }),
      ...P.docCandidates("Orders PRD", "orders-prd", "# Orders\n\nOrders must show the delivery date.", [{ heading: "Orders", body: "Orders must show the delivery date." }]),
      { project: "", kind: "decision", subject: "orders list paging", claim: "The orders list pages by 50 rows", source: "teams" },
    ].map((c) => ({ ...c, project: "acme__pw7", said_by: "tess" })));
    await syncProject("pw7", be);
    const all = K.getKnowledge("pw7", { budget: 50_000 });
    for (const k of ["fact", "rule", "lesson", "convention", "answer", "doc", "requirement", "decision"]) assert.ok(all.some((n) => n.kind === k), k);
    assert.ok(K.getKnowledge("pw7", { kinds: ["requirement"], query: "delivery date" }).every((n) => n.kind === "requirement"));
    K.takeUsed("pw7");
    // a ticket brief: built only from the gateway; the note ids it used are recorded for aiw explain --context
    const t = createTask({ projectId: "pw7", source: "jira", sourceId: "PW-20", title: "PW-20 orders list paging", kind: "assigned", data: { description: "Show the orders list with paging" } });
    const brief = await projectKnowledge([{ project_id: "pw7", worktree: null }], t.id);
    assert.match(brief, /Orders are stored in the orders schema/);
    assert.match(brief, /run the type check before the unit tests/);
    assert.match(brief, /Brain synced \d{4}-\d\d-\d\d \d\d:\d\d/);
    const used = contextAudit(t.id).brainNotes;
    assert.equal(used.length, 1); assert.equal(used[0].project, "pw7");
    const factId = (await allNotes(be)).find((n) => n.claim.startsWith("Orders are stored"))!.id;
    assert.ok(used[0].ids.includes(factId), "the fact's brain note id is listed");
    void r;
  } finally { setBackendFactory(); }
});

test("3.9.4 B3: no knowledge read bypasses the gateway (source scan) and a direct read is counted at run time", async () => {
  const READERS = ["activeFacts", "readHandbook", "lessonsBlock", "listLessons", "projectRulesBlock", "readRules", "teamBlock", "brainSearch", "findDecision", "listDocuments", "searchCache"];
  // the stores that define the readers, the gateway itself and the view writer (it regenerates the files from the cache)
  const ALLOWED = new Set(["brain/shared/knowledge.ts", "brain/handbook.ts", "brain/lessons.ts", "brain/projectRules.ts", "knowledge/decisions.ts", "brain/docs.ts",
    "brain/shared/brief.ts", "brain/shared/index.ts", "brain/shared/cache.ts", "brain/shared/project.ts"]);
  const re = new RegExp(`(?<![\\w.])(?:\\w+\\.)?(${READERS.join("|")})\\(`, "g");
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) { if (f.name !== "test") walk(p); continue; }
      if (!f.name.endsWith(".ts")) continue;
      const rel = path.relative(SRC, p).replace(/\\/g, "/");
      if (ALLOWED.has(rel)) continue;
      fs.readFileSync(p, "utf8").split("\n").forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line) || /export (async )?function/.test(line) || line.includes("gateRead(")) return;
        for (const m of line.matchAll(re)) if (!/^Knowledge\.|^K\./.test(m[0])) bad.push(`${rel}:${i + 1} ${m[1]}`);
      });
    }
  };
  walk(SRC);
  assert.deepEqual(bad, [], `knowledge read outside brain/shared/knowledge.ts:\n${bad.join("\n")}`);
  // run time: a direct read counts a bypass; the same read through the gateway does not
  const G = await import("../brain/shared/gate.js");
  const H = await import("../brain/handbook.js");
  const K = await import("../brain/shared/knowledge.js");
  G.resetBypassCounts();
  K.facts(repoA);
  assert.equal(G.bypassCounts().activeFacts, undefined);
  H.activeFacts(repoA);
  assert.equal(G.bypassCounts().activeFacts, 1);
});

test("3.9.4 B4: brief freshness label, stale warning when the brain is unreachable, brain_search syncs on demand", { timeout: 60_000 }, async () => {
  const P = await import("../brain/shared/project.js");
  const K = await import("../brain/shared/knowledge.js");
  const { repo: _r, be } = await sharedProject("pw8", "acme__pw8");
  setBackendFactory(() => be);
  try {
    assert.match(K.freshnessLine("pw8"), /not synced yet/);
    await syncProject("pw8", be);
    assert.match(K.freshnessLine("pw8"), /^Brain synced .*\(0 min ago\)\.$/);
    await alertDown("pw8", "server", "connection refused");
    assert.match(K.freshnessLine("pw8"), /unreachable right now; using the cache/);
    assert.match(K.freshnessLine("pw8", Date.now() + 8 * 3600_000), /^Brain: STALE – .* \(8 h ago\)/);
    upAgain("pw8", "server");
    // a teammate's note that is not in the cache yet: brain_search pulls it with one quick sync
    await be.save([{ ...P.ruleCandidate("Always version the public API under /v1", "team"), project: "acme__pw8", said_by: "tess" }]);
    const hit = await K.searchTeam("pw8", "version public API");
    assert.ok(hit.some((n) => /version the public API/.test(n.claim)));
    process.env.AIW_V39_OFF = "brainFreshness";
    try { assert.equal(K.freshnessLine("pw8"), ""); } finally { delete process.env.AIW_V39_OFF; }
  } finally { setBackendFactory(); }
});

test("3.9.4 B5: a project with no team server uses the local backend through the same code", { timeout: 60_000 }, async () => {
  sharingOn();
  const { flushShared } = await import("../brain/shared/hook.js");
  const K = await import("../brain/shared/knowledge.js");
  const H = await import("../brain/handbook.js");
  const r = repo("pw9-repo");
  upsertProject(normaliseProject({ id: "pw9", local: { path: r }, roles: ["fullstack-developer"] }));     // no GitHub remote, no server
  resetBackends(); setBackendFactory();
  H.addFact(r, "architecture", "The CLI reads its settings from a YAML file", "scan");
  await flushShared();
  assert.ok(K.getKnowledge("pw9").some((n) => n.claim === "The CLI reads its settings from a YAML file" && n.kind === "fact"), "saved in the local backend and read through the gateway");
  assert.ok(fs.existsSync(path.join(paths.home(), "brain-shared", "pw9", "vault")));
  process.env.AIW_V39_OFF = "brainLocalFallback";
  try {
    H.addFact(r, "architecture", "The CLI writes logs to the home folder", "scan");
    await flushShared();
    assert.ok(!K.getKnowledge("pw9").some((n) => /writes logs/.test(n.claim)), "switch off: local-only projects keep only their files");
  } finally { delete process.env.AIW_V39_OFF; }
});

test("3.9.4 O2+O3: space folders are registered as Obsidian vaults only while Obsidian is closed; new spaces too; open links", async () => {
  const O = await import("../brain/shared/obsidian.js");
  const root = path.join(TMP, "host-vault");
  for (const d of ["acme__one/decision", "acme__two/fact", ".git", "notes-only-text"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const cfgFile = path.join(TMP, "obsidian", "obsidian.json");
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify({ vaults: { aaaa: { path: path.join(TMP, "my-own-vault"), ts: 1 } }, updateDisabled: true }));
  process.env.AIW_BRAIN_VAULT = root; process.env.AIW_OBSIDIAN_CONFIG = cfgFile;
  try {
    assert.equal(O.isHost(), true);
    assert.deepEqual(O.spaceFolders().map((d) => path.basename(d)).sort(), ["acme__one", "acme__two"]);
    process.env.AIW_OBSIDIAN_RUNNING = "1";
    const busy = O.registerVaults();
    assert.equal(busy.written, false); assert.equal(busy.pending.length, 2);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(cfgFile, "utf8")).vaults).length, 1, "never written while Obsidian runs");
    assert.equal(O.pendingVaults().length, 2);
    process.env.AIW_OBSIDIAN_RUNNING = "0";
    const ok = O.registerVaults();
    assert.equal(ok.written, true); assert.equal(ok.added.length, 2);
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.equal(cfg.updateDisabled, true, "other settings kept");
    assert.ok(cfg.vaults.aaaa, "the user's own vault kept");
    assert.equal(Object.keys(cfg.vaults).length, 3);
    assert.ok(fs.existsSync(`${cfgFile}.aiw-backup`));
    assert.equal(O.registerVaults().added.length, 0, "idempotent");
    // a new space (a new project / a teammate's repo) is registered on the next run
    fs.mkdirSync(path.join(root, "acme__three", "rule"), { recursive: true });
    assert.deepEqual(O.registerVaults().added.map((d) => path.basename(d)), ["acme__three"]);
    // links: a registered vault opens by name; an unknown folder by path (which registers it in Obsidian)
    assert.equal(O.obsidianUri(path.join(root, "acme__one")), "obsidian://open?vault=acme__one");
    assert.match(O.obsidianUri(path.join(root, "acme__nine")), /^obsidian:\/\/open\?path=/);
    await sharedProject("pw10", "acme__one");
    let opened = "";
    const r = O.openInObsidian("pw10", { open: (u) => { opened = u; } });
    assert.equal(opened, "obsidian://open?vault=acme__one"); assert.equal(r.space, "acme__one");
    process.env.AIW_V39_OFF = "brainObsidian";
    try { assert.match(O.registerVaults().skipped ?? "", /switched off/); } finally { delete process.env.AIW_V39_OFF; }
  } finally { delete process.env.AIW_BRAIN_VAULT; delete process.env.AIW_OBSIDIAN_CONFIG; delete process.env.AIW_OBSIDIAN_RUNNING; }
  assert.equal(O.isHost(), false);
  assert.throws(() => O.openInObsidian("pw10", { open: () => {} }), /not the memory server host – use: aiw brain graph/);
});

test("3.9.4 O4: readable notes – title-based ids and a header line (local backend saves like the server); views strip the header", async () => {
  const P = await import("../brain/shared/project.js");
  const be = freshLocal("o4space", "o4-vault");
  const r = await be.save([{ project: "o4space", kind: "decision", subject: "refund window", claim: "Refunds are possible for 30 days", said_by: "ann", said_at: "2026-03-01T09:00:00Z", source: "teams", source_ref: "chat/1" }]);
  const n = (await be.get(r.results[0].id!))!;
  assert.match(n.id, /^refunds-are-possible-for-30-days-[0-9a-f]{8}$/);
  assert.match(n.body, /^> \*\*Decision\*\* · ann · 2026-03-01 · teams: chat\/1\n\nRefunds are possible for 30 days/);
  assert.equal(P.stripMeta(n.body), "Refunds are possible for 30 days");
});
