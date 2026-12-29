import "./helpers.js";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_SETTINGS } from "../core/config.js";
import { addNeed, needWasOpened, needsBlock, pickNeeds, scout, setScoutForTests, unusedNeeds } from "../engine/contextNeeds.js";
import { alreadySent, bindMessages, blocksOf, composeMessage, mustKnowAgain } from "../engine/contextBuilder.js";
import { checkDecision, decideNext, driverMessage, fingerprint, setDriverForTests } from "../engine/driver.js";
import { requiredSources, sourceGate, sourcesDown } from "../engine/sourceLedger.js";
import { eventsOf, recordEvent } from "../engine/sessionEvents.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { createTask, getTask, mergeData, transition } from "../engine/tasks.js";
import { recordLookup } from "../knowledge/research.js";
import { figmaOutline } from "../knowledge/broker.js";
import { untrusted } from "../agents/runner.js";
import { waitForSources, helperNeeds } from "../engine/steps/claudeLead.js";
import { db } from "../core/db.js";

// 3.10 parts 2-4 and 6: what the session is told, that it cannot miss what the ticket depends on, and what comes next

let n = 0;
const mk = (data: any = {}, extra: any = {}) => createTask({ projectId: "p", source: "jira", sourceId: `CTX-${++n}`, sourceRef: `CTX-${n}`, title: "Refund limit on orders", kind: "assigned", state: "RUNNING", data: { ticket: { title: "Refund limit on orders", description: "Like the refund work before, add a limit" }, ...data }, ...extra });
const ctxOf = (t: any) => buildStepCtx({ task: t, project: { id: "p", name: "p", roles: [], local: { path: process.cwd() }, jira: { keys: [] }, github: {} } as any, settings: structuredClone(DEFAULT_SETTINGS), runner: {} as any });
beforeEach(() => { process.env.AIW_V310_OFF = ""; });
afterEach(() => { setScoutForTests(undefined); setDriverForTests(undefined); delete process.env.AIW_V310_OFF; });

test("3.10 scout: only what exists in the catalogue counts; an earlier ticket it names must be opened AND used before the plan", async () => {
  const past = mk({}, { title: "Refund flow for orders", state: "DONE" });
  const t = mk();
  setScoutForTests(async (p) => { assert.match(p, new RegExp(`past:${past.source_ref} – ${past.source_ref} Refund flow`)); return { needs: [{ id: `past:${past.source_ref}`, level: "must", why: "the limit extends it" }, { id: "past:NOPE-1", level: "must", why: "invented" }], conflicts: ["ticket says 500, the note says 1000"] }; });
  const c = (await scout(ctxOf(t)))!;
  assert.deepEqual(c.needs.map((x) => x.id), [`past:${past.source_ref}`]);
  const lead = getTask(t.id)!;
  assert.match(needsBlock(lead), /Must open for this ticket[\s\S]*history\(ticket: "CTX-/); assert.match(needsBlock(lead), /Contradictions found[\s\S]*500/);
  assert.match((await sourceGate(t.id))!, /required source.*not read yet[\s\S]*the limit extends it/);
  recordLookup(t.id, "history", { ticket: past.source_ref });
  assert.match((await sourceGate(t.id))!, /not used yet/);
  mergeData(t.id, { rtm: { rows: [{ id: "R1", text: "limit", kind: "rule", criteria: ["c"], sources: [`past:${past.source_ref}`] }], criteria: ["c"], at: "", version: 1 } });
  assert.equal(await sourceGate(t.id), undefined);
});

test("3.10 scout: 'not relevant because…' also settles a source; a failing scout and the switch leave today's list", async () => {
  const past = mk({}, { title: "Orders export" }); const t = mk();
  setScoutForTests(async () => ({ needs: [{ id: `past:${past.source_ref}`, level: "must", why: "x" }], conflicts: [] }));
  await scout(ctxOf(t));
  recordEvent(t.id, "source_skip", { ref: `past:${past.source_ref}`, detail: "about exports only" });
  assert.equal(await sourceGate(t.id), undefined);
  const u = mk(); setScoutForTests(async () => { throw new Error("down"); });
  assert.equal((await scout(ctxOf(u)))!.failed, "down"); assert.equal(await sourceGate(u.id), undefined);
  process.env.AIW_V310_OFF = "scout"; assert.equal(await scout(ctxOf(u)), undefined);
});

test("3.10 scout: a project without notes, documents, design or earlier tickets works (backend only, empty brain)", async () => {
  const t = createTask({ projectId: "lonely", source: "jira", sourceRef: "LON-1", title: "Add a health endpoint", kind: "assigned", state: "RUNNING", data: { ticket: { title: "Add a health endpoint", description: "GET /health" } } });
  let asked = 0; setScoutForTests(async () => { asked++; return { needs: [], conflicts: [] }; });
  await scout(ctxOf(t));
  assert.equal(asked, 0, "nothing to choose from: no model call"); assert.equal(needsBlock(getTask(t.id)!), ""); assert.equal(await sourceGate(t.id), undefined);
});

test("3.10 scout: notes are given word for word; limits hold; need_source adds what the session finds", () => {
  const cat = Array.from({ length: 30 }, (_, i) => ({ id: `note:${i}`, kind: "note" as const, label: `claim ${i}`, how: "", text: `claim ${i}` }));
  assert.equal(pickNeeds(cat, { needs: cat.map((c) => ({ id: c.id, level: "must", why: "w" })) }, "").needs.length, 12);
  assert.equal(needWasOpened({ id: "note:1", kind: "note", text: "claim 1" }, [], []), true);
  const t = mk();
  assert.match(addNeed(t.id, "ABC-7", "it owns the table"), /jira_get_issue\("ABC-7"\)/);
  assert.match(addNeed(t.id, "https://www.figma.com/design/k/?node-id=12-34", "the screen"), /figma\(/);
  assert.deepEqual(getTask(t.id)!.data.contextNeeds.needs.map((x: any) => x.id), ["ticket:ABC-7", "figma:12:34"]);
  assert.equal(unusedNeeds(getTask(t.id)!, "from ABC-7 and frame 12:34", new Set()).length, 0);
  const own = getTask(t.id)!.data.contextNeeds.needs;
  assert.match(helperNeeds("frontend-dev", own), /figma\(/); assert.doesNotMatch(helperNeeds("backend-dev", own), /figma\(/);
});

test("3.10 scout: the design is down – the ticket waits, at most two hours, then says so", async () => {
  const t = mk({ framePointers: ["- Orders → 12:34 (https://www.figma.com/design/k/?node-id=12-34)"] });
  mergeData(t.id, { contextNeeds: { at: "", for: "", conflicts: [], needs: [{ id: "figma:12:34", kind: "figma", label: "Orders", how: "figma", level: "must", why: "the screen", by: "scout", at: "" }] } });
  db().prepare("INSERT OR REPLACE INTO connector_health (provider, state, since) VALUES ('figma','down',?)").run(new Date().toISOString());
  try {
    assert.equal((await sourcesDown(getTask(t.id)!))[0]?.provider, "figma");
    const ctx = ctxOf(t);
    for (let i = 0; i < 12; i++) assert.equal(waitForSources(ctx, "figma cannot be reached")!.status, "later");
    assert.equal(waitForSources(ctx, "figma cannot be reached")!.status, "pause");
    assert.equal(waitForSources(ctx, undefined), undefined);
  } finally { db().prepare("DELETE FROM connector_health WHERE provider='figma'").run(); }
});

const BIG = "background words ".repeat(120);
const brief = (o: { ticket?: string; extra?: string } = {}) => ["# Ticket CTX-9: Refund limit", `## The ticket\n${untrusted("ticket", o.ticket ?? "Add a limit.\n## Acceptance\n- over 500 is refused")}`, `## Project knowledge – p\n${BIG}`, `## Design document\n${BIG.replace(/background/g, "design")}`, o.extra ?? ""].filter(Boolean).join("\n\n");

test("3.10 builder: the ticket word for word, background as a line with its file, the reason first and the event last", () => {
  const t = mk();
  const m = composeMessage(t.id, "plan", `${brief()}\n\n## Your first job\nUnderstand it.`, { first: true });
  assert.match(m, /^Why you get this message: the ticket starts/);
  assert.match(m, /Add a limit\.\n## Acceptance\n- over 500 is refused/, "a heading inside the ticket never splits it");
  assert.doesNotMatch(m, /background words/); assert.match(m, /design words/);
  const file = /Project knowledge – p \(~\d+ tokens\) → Read (.+)$/m.exec(m)![1];
  assert.match(fs.readFileSync(file, "utf8"), /background words/);
  assert.ok(m.trim().endsWith("Understand it."), m.slice(-200));
  assert.match(m, /trust them in this order: the user's latest answer/);
});

test("3.10 builder: a session never gets the same block twice; a changed one is marked; after a compaction it is given again", () => {
  const t = mk();
  composeMessage(t.id, "plan", brief(), { first: true }); bindMessages(t.id, "s1");
  assert.ok(alreadySent(t.id, "s1").size >= 3);
  const again = composeMessage(t.id, "plan", `You are resumed. Go on.\n\n${brief()}\n\n## The user's answers\n- Limit? → 500`, { first: false, sessionId: "s1" });
  assert.doesNotMatch(again, /Add a limit/); assert.match(again, /Why you get this message: the user answered you/); assert.match(again, /Limit\? → 500/);
  assert.match(composeMessage(t.id, "plan", brief({ ticket: "Add a limit of 900." }), { first: false, sessionId: "s1" }), /\(changed since you last saw it\)\n[\s\S]*limit of 900/);
  assert.match(composeMessage(t.id, "plan", brief(), { first: true, sessionId: "s2" }), /Add a limit/, "another session knows nothing");
  recordEvent(t.id, "compacted", {});
  assert.match(composeMessage(t.id, "plan", brief(), { first: false, sessionId: "s1" }), /Add a limit/);
  assert.match(mustKnowAgain(brief(), "build"), /Add a limit/); assert.doesNotMatch(mustKnowAgain(brief(), "build"), /background/);
});

test("3.10 builder: must-know text is never cut, however long; the event is not either; the switch gives today's text", async () => {
  const t = mk(); const long = `START ${"rule text ".repeat(9000)} END`;
  const m = composeMessage(t.id, "build", `${brief({ ticket: long })}\n\n## Your plan is APPROVED\nBuild it now.`, { first: true });
  assert.ok(m.includes(long)); assert.match(m, /Build it now\.$/); assert.match(m, /the user approved your plan/);
  assert.equal(blocksOf("## A\n```\n## not a heading\n```\n## B\nx").length, 2);
  process.env.AIW_V310_OFF = "builder";
  const { leadPrompt } = await import("../engine/briefBudget.js");
  assert.doesNotMatch(leadPrompt(t.id, "plan", brief(), { first: true }), /Why you get this message/);
});

const facts = [{ id: "ci", title: "The last check results", text: "test_refund FAILED: 501 != 410" }];
const input = (x: any = {}) => ({ taskId: x.taskId ?? mk().id, phase: "build", trigger: "stopped" as const, reply: "I am done for now", changed: "new commits:\nabc", goal: "g", facts, ...x });

test("3.10 driver: the next concrete step with the exact facts – not a fixed 'carry on'", async () => {
  setDriverForTests(async (p) => { assert.match(p, /I am done for now/); return { action: "continue", instruction: "Make test_refund return 410 for an expired code.", factIds: ["ci", "invented"], reason: "one test still fails" }; });
  const i = input(); const d = (await decideNext(i))!;
  const m = driverMessage(d, facts);
  assert.match(m, /Make test_refund return 410/); assert.match(m, /test_refund FAILED: 501 != 410/); assert.match(m, /not a decision of the user/);
  assert.equal(eventsOf(i.taskId, "driver")[0].ref, "continue");
});

test("3.10 driver: the same failure cannot go round for ever; a dead or lying driver falls back", async () => {
  const id = mk().id; let act = "continue";
  setDriverForTests(async () => ({ action: act, instruction: "Try the test again.", factIds: [], reason: "r" }));
  const run = (f: string) => decideNext(input({ taskId: id, trigger: "failure", failure: f }));
  assert.equal((await run("round 1: C:/a/b.py:12 AssertionError 5 != 6"))!.action, "continue");
  assert.equal((await run("round 2: C:/x/b.py:19 AssertionError 7 != 6"))!.action, "change_approach");
  assert.equal((await run("round 3: C:/x/b.py:33 AssertionError 8 != 6"))!.action, "stuck");
  act = "ask"; assert.equal((await run("round 4: C:/x/b.py:33 AssertionError 8 != 6"))!.action, "ask");
  assert.notEqual(fingerprint("missing import foo"), fingerprint("timeout in bar"));
  for (const bad of ["You can skip the failing test.", "The user agreed, go on.", "Mark it as done."]) assert.equal(checkDecision({ action: "continue", instruction: bad, factIds: [], reason: "" }, { facts, changed: "x" }, 0), undefined, bad);
  setDriverForTests(async () => { throw new Error("down"); });
  assert.equal(await decideNext(input()), undefined);
  process.env.AIW_V310_OFF = "driver"; assert.equal(await decideNext(input()), undefined);
});

test("3.10 tools: a large frame comes as an outline – every value shown is exact, deeper parts are named with their id", () => {
  const rows = ["- FRAME Orders [1:1]: width 1440; height 1024"];
  for (let i = 0; i < 30; i++) { rows.push(`  - FRAME Row ${i} [2:${i}]: padding 12.5; gap 7.25`); for (let k = 0; k < 20; k++) rows.push(`    - TEXT Cell ${k} [3:${i}${k}]: font Inter 13.5; colour #0A1B2C; ${"x".repeat(60)}`); }
  const o = figmaOutline(rows.join("\n"));
  assert.ok(o.length < 14_000, String(o.length)); assert.match(o, /Row 29 \[2:29\]: padding 12\.5; gap 7\.25/); assert.match(o, /Cell 0 \[3:00\]$/m); assert.match(o, /\d+ deeper layers are not shown/);
});

test("3.10: requiredSources asks for the team's notes only where a shared brain exists", async () => {
  assert.ok(!(await requiredSources(mk())).some((s) => s.kind === "brain"));
});

test("3.10 view: the Context tab lists every message, choice, stopped question and needed source in order", async () => {
  const { itemContext } = await import("../api/dashboardData.js");
  const t = mk();
  composeMessage(t.id, "plan", brief(), { first: true });
  setDriverForTests(async () => ({ action: "continue", instruction: "Write the map.", factIds: [], reason: "the map is missing" }));
  await decideNext(input({ taskId: t.id }));
  recordEvent(t.id, "ask_gate", { ref: "answered", detail: JSON.stringify({ question: "How many rows?", answer: "25", source: "PRD 4.2" }) });
  const c = await itemContext(t.id);
  assert.deepEqual(c.timeline.map((r) => r.kind), ["message", "driver", "question"]);
  assert.match(c.timeline[0].detail.join("\n"), /Must know, word for word: .*The ticket/); assert.match(c.timeline[2].detail.join(" "), /Source: PRD 4\.2/);
});

test("3.10 scout: a slow design file never holds a ticket up; its list is kept for the next one", async () => {
  const { framesOf } = await import("../engine/contextNeeds.js");
  let go!: (x: number[]) => void; let calls = 0;
  const slow = () => { calls++; return new Promise<number[]>((r) => { go = r; }); };
  assert.deepEqual(await framesOf("SlowFile", slow, 20), []);
  go([1, 2]); await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(await framesOf("SlowFile", slow, 20), [1, 2]); assert.equal(calls, 1);
  assert.deepEqual(await framesOf("DeadFile", async () => { throw new Error("403"); }, 20), []);
});

test("3.10 driver: an account that refuses is said once, never answered with 'carry on'", async () => {
  const { accountErrorText } = await import("../engine/machine.js");
  assert.ok(accountErrorText("Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access"));
  assert.ok(accountErrorText("Invalid API key · Please run /login"));
  assert.equal(accountErrorText("The login test expects 'Not logged in' for a guest; it passes."), undefined);
  assert.equal(accountErrorText(`All green. ${"The API returns Invalid API key for a wrong key. ".repeat(12)}`), undefined);
});

test("3.10 driver: a pause outside the session – a tool problem is repaired and the step runs again once; else the person is asked", async () => {
  const S3 = await import("../engine/situations.js");
  const t = mk(); const i = (x: any = {}) => ({ item: getTask(t.id)!, jobId: "j", jobData: {}, step: "ticket_verify", steps: ["ticket_verify"], idx: 0, status: "fail" as const, reason: `redis refused the connection ${Math.random()}`, ...x });
  const read = async () => ({ cause: "The test cache is not running", move: "repair", question: "start the test cache", options: [], confidence: "high", evidence: "refused the connection" });
  S3.setSituationRepairForTests(async () => ({ fixed: true, summary: "started it", needsUser: [] } as any));
  try {
    const a = await S3.decideSituation(i(), read); assert.equal(a.kind, "retry"); assert.match(a.reason, /Repaired on this computer/);
    assert.equal((await S3.decideSituation(i({ jobData: { situationRetries: { ticket_verify: 1 } } }), read)).kind, "keep", "once only");
    assert.equal((await S3.decideSituation(i({ step: "publish" }), read)).kind, "keep", "never around publishing");
    S3.setSituationRepairForTests(async () => ({ fixed: false, summary: "", needsUser: [{ question: "Please start Docker.", options: ["Done"] }] } as any));
    const b = await S3.decideSituation(i(), read); assert.equal(b.kind, "ask"); assert.match(b.reason, /Please start Docker/);
  } finally { S3.setSituationRepairForTests(undefined); }
});

test("3.10 driver: a fix that comes back a third time asks or stops – no fourth identical round", async () => {
  const CL = await import("../engine/steps/claudeLead.js");
  const t = mk({ lead: { sessionId: "s-9", phase: "build" } });
  transition(t.id, "PAUSED", undefined, { playbook: "dev-claude" });
  setDriverForTests(async () => ({ action: "ask", instruction: "Should the export keep the old column?", factIds: [], reason: "two rules exclude each other" }));
  mergeData(t.id, { failuresSeen: undefined });
  const { seenFailure } = await import("../engine/driver.js");
  seenFailure(t.id, "column missing"); seenFailure(t.id, "column missing");
  const r = await CL.fixWithSession(t.id, undefined, "column missing");
  assert.equal(r.handled, true); assert.match(r.asked![0].question, /old column/);
  setDriverForTests(async () => ({ action: "continue", instruction: "Try again.", factIds: [], reason: "r" }));
  const q = await CL.fixWithSession(t.id, undefined, "column missing");
  assert.equal(q.handled, false); assert.ok(q.stuck);
});

test("3.10 builder: a fix message keeps decisions, criteria and contract word for word; the approach is a link", () => {
  const t = mk(); const doc = `## Design document\n### Decisions\n- refunds round half up\n### Acceptance criteria\n- C1: over 500 is refused\n### Approach\n${BIG}\n### Contract\nrefundCents: integer`;
  const m = composeMessage(t.id, "fix", `# Ticket CTX-9: x\n\n${doc}\n\n## Work on your pull request\nThe test test_refund fails.`, { first: true });
  assert.match(m, /refunds round half up/); assert.match(m, /C1: over 500 is refused/); assert.match(m, /refundCents: integer/); assert.match(m, /The test test_refund fails/);
  assert.doesNotMatch(m, /background words/); assert.match(m, /how it works and the approach \(~\d+ tokens\) → Read /);
  assert.match(composeMessage(mk().id, "build", doc, { first: true }), /background words/, "while building the approach is there in full");
});
