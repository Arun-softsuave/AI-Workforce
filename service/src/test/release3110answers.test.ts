import "./helpers.js";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { db } from "../core/db.js";
import { saveSettings, DEFAULT_SETTINGS } from "../core/config.js";
import { resolveEach, questionsKey, normaliseQuestions, dropsOf } from "../core/questions.js";
import { createTask, getTask, mergeData, type Task } from "../engine/tasks.js";
import { answerTask } from "../engine/engine.js";
import { asksOf, actionsFor, runDashboardAction } from "../api/actions.js";
import { itemTimeline, needsYou, boardCard } from "../api/dashboardData.js";

// 3.11 part 1: questions are answered in the opened ticket – an option, own words, both, or "you decide"

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, workflow: { ...DEFAULT_SETTINGS.workflow, decisionsVia: "any" } } as any);
afterEach(() => { delete process.env.AIW_V311_OFF; });

let n = 0;
const item = (state: string, data: Record<string, any> = {}, more: Record<string, any> = {}): Task => {
  const key = `ANS-${++n}`;
  return createTask({ projectId: "shop", source: "jira", sourceId: `id-${key}`, sourceRef: key, title: `Ticket ${key}`, kind: "assigned", state: state as any, data: { ticket: { key, title: key }, ...data }, ...more });
};
const LIMIT = { question: "How many suppliers?", options: ["5 suppliers", "10 suppliers"] };
const SORT = { question: "Sort by?", options: ["Date", "Name", "Price"], multi: true };
const FREE = { question: "Who approves?", options: [] };
const CUT = { question: "What about export?", options: ["Leave it out [drops: R3]", "Build it"] };
const keyOf = (qs: any[]) => questionsKey(normaliseQuestions(qs, 10));
const send = (t: Task, answers: any[], qs: any[]) => runDashboardAction({ id: t.id, action: "answers", answers, key: keyOf(qs), who: "Asha" });
const last = (t: Task) => getTask(t.id)!.data.clarifications?.at(-1);
const job = (t: Task, questions: any[]) => { const id = `job-${++n}`; const at = new Date().toISOString();
  db().prepare("INSERT INTO jobs (id, item_id, type, recipe, state, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)").run(id, t.id, "comment_fix", "fix", "waiting", JSON.stringify({ questions, ctx: {} }), at, at); return id; };

test("form answers: option, own words, option with a note, several options, you decide", () => {
  const qs = normaliseQuestions([LIMIT, SORT, FREE, LIMIT]);
  const r: any = resolveEach(qs, [{ options: [2], text: "from 2027 on" }, { options: [3, 1] }, { text: "the finance\nteam" }, { decide: true }], "FALLBACK");
  assert.equal(r.answer, "How many suppliers? → 10 suppliers – note: from 2027 on\nSort by? → Date + Price\nWho approves? → the finance · team\nHow many suppliers? → 5 suppliers");
  assert.deepEqual(r.decided, ["How many suppliers?"]);
  assert.equal((resolveEach([qs[2]], [{ decide: true }], "FALLBACK") as any).answer, "Who approves? → FALLBACK");
  // own words that are a number are the person's words, never "option 2"
  assert.equal((resolveEach([qs[0]], [{ text: "2" }], "x") as any).answer, "How many suppliers? → 2");
  for (const bad of [{}, { options: [3] }, { options: [1, 2] }, { options: [0] }]) assert.equal(resolveEach([qs[0]], [bad], "x").ok, false, JSON.stringify(bad));
  // plain strings (Teams, the old page) work as before
  assert.deepEqual(resolveEach([qs[0]], ["2"], "x"), { ok: true, answer: "How many suppliers? → 10 suppliers" });
});

test("a note can not cut the ticket's scope, and 'you decide' never leaves out part of the ticket", async () => {
  const q = normaliseQuestions([CUT]);
  const note: any = resolveEach(q, [{ options: [2], text: "maybe [drops: R1] → later" }], "x");
  assert.deepEqual(dropsOf(note.answer), []);
  assert.equal(note.answer.split(" → ").length, 2);
  assert.match((resolveEach(q, [{ decide: true }], "x") as any).answer, /Build it$/);
  assert.equal(resolveEach(normaliseQuestions([{ question: "x?", options: ["A [drops: R1]"] }]), [{ decide: true }], "x").ok, false);
  const t = item("NEEDS_INFO", { questions: [CUT] });
  assert.equal((await send(t, [{ options: [1], text: "agreed" }], [CUT])).ok, true);
  assert.deepEqual(getTask(t.id)!.data.rtmAccepted.map((x: any) => x.row), ["R3"], "the option the person chose does");
});

test("the ticket continues with the answer, and each decision knows who made it", async () => {
  const t = item("NEEDS_INFO", { questions: [LIMIT, FREE] });
  const r = await send(t, [{ options: [2], text: "ok" }, { decide: true }], [LIMIT, FREE]);
  assert.equal(r.ok, true, r.message);
  assert.notEqual(getTask(t.id)!.state, "NEEDS_INFO");
  assert.match(last(t).answer, /10 suppliers – note: ok/);
  const said = db().prepare("SELECT title FROM notifications WHERE task_id=? ORDER BY id DESC").all(t.id).map((x: any) => x.title).join("\n");
  assert.match(said, /you answered: 1\. 10 suppliers – ok · 2\. you decide/, "Teams is told the words, not the numbers");
});

test("answered in Teams first, or changed meanwhile: nothing is stored, the page says so", async () => {
  const t = item("NEEDS_INFO", { questions: [LIMIT] });
  assert.equal((await answerTask(t.id, "1", "Asha", "dashboard")).ok, true);
  const before = getTask(t.id)!.data.clarifications.length;
  const late = await send(t, [{ options: [2] }], [LIMIT]);
  assert.equal(late.ok, false); assert.match(late.message, /Already answered: .*5 suppliers/);
  assert.equal(getTask(t.id)!.data.clarifications.length, before);
  const u = item("NEEDS_INFO", { questions: [SORT] });
  assert.equal((await send(u, [{ options: [1] }], [LIMIT])).ok, false);
  assert.equal(getTask(u.id)!.state, "NEEDS_INFO");
  // the quick buttons are held to the same rule
  const old = actionsFor(getTask(u.id)!)[0].body as any;
  mergeData(u.id, { questions: [LIMIT] });
  assert.equal((await runDashboardAction({ ...old, who: "Asha" })).ok, false);
  assert.equal(getTask(u.id)!.state, "NEEDS_INFO");
});

test("the opened ticket shows its own questions, those of its parts and of a job beside it, each answered where it was asked", async () => {
  const lead = item("WAITING_PARTS", {}, { kind: "lead", playbook: "dev-lead" });
  db().prepare("UPDATE tasks SET playbook='dev-lead' WHERE id=?").run(lead.id);
  const part = item("NEEDS_INFO", { leadId: lead.id, questions: [LIMIT] }, { kind: "part" });
  const pr = item("PR_OPEN");
  const j = job(pr, [FREE, SORT]);
  const fromPart = itemTimeline(lead.id)!.asks!;
  assert.deepEqual(fromPart.map((a) => [a.id, a.from]), [[part.id, "shop"]]);
  assert.equal(boardCard(getTask(lead.id)!).asks, 1);
  assert.equal((fromPart[0].action.body as any).key, fromPart[0].key);
  const beside = itemTimeline(pr.id)!.asks!;
  assert.equal(beside[0].from, "comment fix"); assert.equal(asksOf(getTask(pr.id)!).length, 1);
  assert.ok(needsYou().find((x) => x.taskId === pr.id)?.answerAll);
  const r = await send(pr, [{ text: "Hari" }, { options: [2, 1] }], [FREE, SORT]);
  assert.equal(r.ok, true, r.message);
  const c = JSON.parse((db().prepare("SELECT data FROM jobs WHERE id=?").get(j) as any).data);
  assert.equal(c.ctx.clarifications[0].answer, "Who approves? → Hari\nSort by? → Date + Name");
  assert.equal(getTask(pr.id)!.state, "PR_OPEN");
  process.env.AIW_V311_OFF = "ticketAnswers";
  assert.equal(itemTimeline(lead.id)!.asks, undefined);
});
