import "./helpers.js";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../core/config.js";
import { formatQuestions, normaliseQuestions, resolveReply, resolveEach } from "../core/questions.js";
import { setAskGateForTests, setGateRepairForTests, GATE_BY } from "../engine/askGate.js";
import { buildStepCtx, runWithAskDesk } from "../engine/stepRun.js";
import { createTask, getTask } from "../engine/tasks.js";
import { couldNotCheck } from "../engine/verifyJudge.js";
import { findDecision, recordDecision } from "../knowledge/decisions.js";
import { chatText, writtenChatText } from "../notify/channels.js";

// 3.10 part 5: a question reaches the user only when a person is really needed

let n = 0;
const ctxFor = (kind = "assigned", data: any = {}) => {
  const ref = `ASK-${++n}`;
  const t = createTask({ projectId: "p", source: "jira", sourceId: ref, sourceRef: ref, title: "Orders", kind, state: "RUNNING", data: { ticket: { title: "Orders", description: "Show orders" }, ...data } });
  return buildStepCtx({ task: t, project: { id: "p", name: "p", roles: [], local: { path: process.cwd() }, jira: { keys: [] }, github: {} } as any, settings: structuredClone(DEFAULT_SETTINGS), runner: {} as any });
};
const row = (x: any) => ({ n: 1, result: "ask", answer: "", source: "", reason: "", repo: "", affectsOthers: false, leavesOutTicket: false, acceptsFailure: false, title: "", question: "", why: "", options: [], recommended: "", multi: false, ...x });
/** A step that asks once and is done when it runs again. */
const asksOnce = (questions: any[]) => { let runs = 0; const fn = async () => (runs++ ? { status: "ok" as const, note: "went on" } : { status: "need_info" as const, questions }); return Object.assign(fn, { runs: () => runs }); };

beforeEach(() => { process.env.AIW_V310_OFF = ""; });
afterEach(() => { setAskGateForTests(undefined); setGateRepairForTests(undefined); delete process.env.AIW_V310_OFF; });

test("3.10 gate: an answer that is written somewhere goes back to the work with its source – nobody is asked", async () => {
  const ctx = ctxFor();
  setAskGateForTests(async (p) => { assert.match(p, /How many rows/); return { questions: [row({ result: "answered", answer: "25 rows", source: "PRD 4.2: \"25 per page\"" })] }; });
  const r = await runWithAskDesk(asksOnce([{ question: "How many rows per page?", options: [] }]) as any, ctx);
  assert.equal(r.status, "ok");
  const c = getTask(ctx.task.id)!.data.clarifications[0];
  assert.equal(c.by, GATE_BY); assert.match(c.answer, /25 rows \(source: PRD 4\.2/);
});

test("3.10 gate: a small choice is decided and listed for the plan and PR", async () => {
  const ctx = ctxFor();
  setAskGateForTests(async () => ({ questions: [row({ result: "decide", answer: "Reuse the existing badge", reason: "every list uses it" })] }));
  assert.equal((await runWithAskDesk(asksOnce([{ question: "Which badge?", options: ["A", "B"] }]) as any, ctx)).status, "ok");
  const { situationLines } = await import("../engine/situations.js");
  assert.match(situationLines(getTask(ctx.task.id)!.data).join("\n"), /Decided: Which badge\? → Reuse the existing badge – every list uses it/);
});

test("3.10 gate: a computer problem is repaired; only what a person must do is asked", async () => {
  let ctx = ctxFor();
  setAskGateForTests(async () => ({ questions: [row({ result: "repair", answer: "the test command cannot start" })] }));
  setGateRepairForTests(async () => ({ fixed: true, summary: "shorter command", needsUser: [], recorded: 0 }));
  assert.equal((await runWithAskDesk(asksOnce([{ question: "The command line is too long. What now?", options: [] }]) as any, ctx)).status, "ok");
  assert.match(getTask(ctx.task.id)!.data.clarifications[0].answer, /Repaired on this computer: shorter command/);
  ctx = ctxFor();
  setGateRepairForTests(async () => ({ fixed: false, summary: "disk full", needsUser: [{ question: "Drive C: is full. Can you free 5 GB?", why: "tests need space", options: ["Done"] }], recorded: 0 }));
  const r: any = await runWithAskDesk(asksOnce([{ question: "Tests cannot run. What now?", options: [] }]) as any, ctx);
  assert.equal(r.status, "need_info"); assert.match(r.questions[0].question, /Drive C: is full/);
});

test("3.10 gate: a real product question is asked in clear words with effects and the right recommendation", async () => {
  const ctx = ctxFor();
  setAskGateForTests(async () => ({ questions: [row({ title: "Cancelled orders", question: "Should cancelled orders appear in the list?", why: "Finance uses this list", options: [{ label: "Hide them", effect: "The list stays short" }, { label: "Show them greyed out", effect: "Totals still match" }], recommended: "Show them greyed out" })] }));
  const r: any = await runWithAskDesk(asksOnce([{ question: "isCancelled filter?", options: [] }]) as any, ctx);
  assert.deepEqual(r.questions[0].options, ["Show them greyed out", "Hide them"]);
  assert.deepEqual(r.questions[0].effects, ["Totals still match", "The list stays short"]);
});

test("3.10 gate: what only the user may decide is always asked – whatever the model says", async () => {
  let called = 0;
  setAskGateForTests(async () => { called++; return { questions: [row({ result: "decide", answer: "leave it out", reason: "simple" })] }; });
  for (const q of [{ question: "Leave out R3?", options: ["Build it", "Not now [drops: R3]"] }, { question: "Accept the failing checks?", options: ["Fix", "Accept"], mustAsk: true }])
    assert.equal((await runWithAskDesk(asksOnce([q]) as any, ctxFor())).status, "need_info");
  assert.equal(called, 0);
  // the model's own flags, a missing source and a cut in the answer
  for (const v of [{ result: "decide", answer: "x", reason: "y", affectsOthers: true }, { result: "decide", answer: "x", reason: "y", leavesOutTicket: true }, { result: "answered", answer: "blue", source: "" },
    { result: "decide", answer: "Skip the failing test", reason: "flaky" }, { result: "decide", answer: "Accept it as it is", reason: "small" }]) {
    setAskGateForTests(async () => ({ questions: [row(v)] }));
    assert.equal((await runWithAskDesk(asksOnce([{ question: "What about this?", options: [] }]) as any, ctxFor())).status, "need_info", JSON.stringify(v));
  }
});

test("3.10 gate: a failing gate loses no question; the same question is never settled twice; parts and the switch keep today's way", async () => {
  setAskGateForTests(async () => { throw new Error("down"); });
  const q = { question: "Which currency?", options: ["EUR", "USD"] };
  assert.deepEqual(((await runWithAskDesk(asksOnce([q]) as any, ctxFor())) as any).questions[0].options, q.options);
  let calls = 0;
  setAskGateForTests(async () => { calls++; return { questions: [row({ result: "decide", answer: "EUR", reason: "used elsewhere" })] }; });
  const always = async () => ({ status: "need_info" as const, questions: [q] });
  assert.equal((await runWithAskDesk(always as any, ctxFor())).status, "need_info");
  assert.equal(calls, 1, "it came back: the user is asked");
  assert.equal((await runWithAskDesk(asksOnce([q]) as any, ctxFor("part"))).status, "need_info");
  process.env.AIW_V310_OFF = "askGate";
  assert.equal((await runWithAskDesk(asksOnce([q]) as any, ctxFor())).status, "need_info");
  assert.equal(calls, 1);
});

test("3.10 gate: at most 4 questions at a time – the rest follow, none is lost", async () => {
  const ctx = ctxFor();
  setAskGateForTests(async () => ({ questions: [] }));
  const step = asksOnce([1, 2, 3, 4, 5, 6].map((i) => ({ question: `Open product point number ${i}?`, options: [] })));
  const a: any = await runWithAskDesk(step as any, ctx);
  assert.equal(a.questions.length, 4);
  const b: any = await runWithAskDesk(step as any, ctx);
  assert.deepEqual(b.questions.map((q: any) => q.question), ["Open product point number 5?", "Open product point number 6?"]);
  assert.equal(step.runs(), 1);
  assert.equal((await runWithAskDesk(step as any, ctx)).status, "ok");
});

test("3.10 gate: only the same question reuses an earlier answer", () => {
  const ctx = ctxFor();
  recordDecision({ scope: "item", scopeId: ctx.task.id, question: "Show cancelled orders in the export file?", answer: "yes", source: "user" });
  assert.equal(findDecision(ctx.task.id, "show cancelled orders in the export file")?.answer, "yes");
  assert.equal(findDecision(ctx.task.id, "Show cancelled orders in the invoice export file?"), undefined);
});

test("3.10 gate: a checker that had no tool says nothing about the code; a real finding does", () => {
  for (const s of ["I could not run the tests because no tool to run them was available.", "The tests were not run here.", "the edge checker could not finish (out of turns) – not verified"]) assert.equal(couldNotCheck(s), true, s);
  for (const s of ["The export is missing the header row.", "Tests were not run for the new path and the total is wrong.", "The form does not validate the email."]) assert.equal(couldNotCheck(s), false, s);
});

test("3.10 question format: title, why, effects, one ⭐, several choices; plain strings still work", async () => {
  const qs = normaliseQuestions([{ title: "Sorting", question: "How should the list be sorted?", why: "It is the first thing people see", options: [{ label: "By name", effect: "Easy to scan" }, { label: "By date", effect: "Newest first" }], recommended: "By date", multi: true }, "Anything else?"]);
  assert.deepEqual(qs[0].options, ["By date", "By name"]);
  const text = formatQuestions(qs);
  assert.match(text, /Question 1 of 2: Sorting/); assert.match(text, /By date {3}⭐ recommended\n {3}→ Newest first/); assert.equal((text.match(/⭐/g) ?? []).length, 1);
  assert.deepEqual(resolveReply([qs[0]], "1, 2"), { ok: true, answer: "How should the list be sorted? → By date + By name" });
  assert.deepEqual(resolveEach([qs[0]], ["1, 2"], "x"), { ok: true, answer: "How should the list be sorted? → By date + By name" });
  assert.deepEqual(normaliseQuestions([{ question: "Old?", options: ["a", "b"] }]), [{ question: "Old?", options: ["a", "b"] }]);
  assert.doesNotMatch(formatQuestions([{ question: "Q?", options: ["a", "b"], noPick: true }]), /⭐/);
  const notice: any = { kind: "needs_info", title: "🤔 X-1 · question", body: "While planning.", questions: [qs[0]], taskRef: "X-1" };
  const sent = await writtenChatText(notice);
  assert.equal(sent, chatText(notice)); assert.equal(sent.split("How should the list be sorted?").length, 2, "shown once");
});
