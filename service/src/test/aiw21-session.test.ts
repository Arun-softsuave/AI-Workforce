/**
 * AIW 2.1 (IMPLEMENTATION-PLAN-2.1-SESSION-OWNS-TICKET.md): the Claude session owns the ticket.
 * §3 goldfish gate · §4 knowledge out (brain_note, save_code_note) · §7 live dashboard stage · §8 questions answered on
 * the dashboard and told in Teams · §9 structured messages.
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { leadToolHandlers, goldfishGate, GOLDFISH_MAX_ROUNDS, type LeadHolder } from "../agents/tools/leadTools.js";
import { setRunner, type AgentRequest, type AgentResult } from "../agents/runner.js";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask, getTask, mergeData, transition, updateTask } from "../engine/tasks.js";
import { createDoc } from "../knowledge/designDoc.js";
import { readCodeNote } from "../knowledge/codeNote.js";
import { listLessons } from "../brain/lessons.js";
import { activeFacts } from "../brain/handbook.js";
import { setSenders } from "../notify/router.js";
import type { Notice } from "../notify/channels.js";
import { stageOf, needsYou, STEP_STAGE } from "../api/dashboardData.js";
import { runDashboardAction } from "../api/actions.js";
import { getPlaybook } from "../engine/playbooks.js";
import { resolveEach } from "../core/questions.js";
import { untilLabel } from "../core/until.js";

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");
const sent: Notice[] = [];
setSenders({ desktop: { send: async (n: Notice) => { sent.push(n); return undefined; } } });
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });

const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw21-repo-"));
fs.writeFileSync(path.join(repoDir, "refund.ts"), "export function refund(amount: number) { return amount; }\n");
upsertProject(normaliseProject({ id: "p21", jira: { projectKey: "R" }, github: { repo: "acme/refunds", baseBranch: "main" }, local: { path: repoDir }, roles: ["fullstack-developer"] } as any));

/** Through the normal states to RUNNING. */
const running = (id: string) => { for (const s of ["TRIAGED", "QUEUED", "RUNNING"] as const) transition(id, s, "test"); };

/** A lead with one part whose workspace is the repo folder. */
function lead(ref: string, data: Record<string, any> = {}) {
  const t = createTask({ projectId: "p21", source: "jira", sourceId: ref, sourceRef: ref, title: "Refund limit", kind: "assigned", data });
  updateTask(t.id, { playbook: "dev-claude", size: "M" });
  const p = createTask({ projectId: "p21", source: "jira", sourceId: `${ref}@p21`, sourceRef: `${ref}@p21`, title: "Refund limit", kind: "part", data: { leadId: t.id } });
  updateTask(p.id, { worktree: repoDir, parent_id: t.id } as any);
  return getTask(t.id)!;
}

// ------------------------------------------------------------------ §3 goldfish before the plan

test("§3 the plan is refused until fresh reviewers read the design document; they see the document, never the lead's conversation", async () => {
  const t = lead("R-1", { feedback: ["SECRET-CHAT-LINE: only the lead knows this"], clarifications: [{ questions: ["q"], answer: "CHAT-ANSWER-XYZ" }] });
  const holder: LeadHolder = {};
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder });
  assert.match(goldfishGate(t.id) ?? "", /run goldfish_review first/);
  assert.match(text(await h.request_plan_approval({ summary: "s", plan: "1. Check the limit" })), /Not sent: run goldfish_review first/);
  assert.equal(holder.outcome, undefined, "no plan recorded while the gate is closed");

  // no plan in the document yet → told to write it first
  assert.match(text(await h.goldfish_review({})), /no plan yet/);

  createDoc(t.id, { title: "Refund limit", sections: { "Problem and goal": "Large refunds need a manager.", "Approach": "Check a limit in `refund.ts`.", "Tests": "refund over limit" } });
  const prompts: AgentRequest[] = [];
  setRunner({ run: async (req): Promise<AgentResult> => {
    prompts.push(req);
    const data = req.agent === "goldfish-readiness"
      ? { ready: false, understanding: "Add a refund limit.", questions: [{ question: "What is the limit amount?", kind: "product", section: "Approach", options: ["1000", "500"] }] }
      : { pass: true, issues: [] };
    return { ok: true, data, text: "", tokensIn: 10, tokensOut: 5, costUsd: 0 } as any;
  } });
  try {
    const r1 = text(await h.goldfish_review({}));
    assert.match(r1, /Goldfish review – round 1/);
    assert.match(r1, /What is the limit amount\?/);
    assert.match(r1, /PRODUCT decision only the user can make → put it in ONE ask_user batch/);
    assert.ok(prompts.length >= 1);
    for (const p of prompts) {
      assert.match(p.prompt, /Large refunds need a manager/, "the goldfish reads the document");
      assert.match(p.prompt, /refund\.ts/, "and the files it names");
      assert.doesNotMatch(p.prompt, /SECRET-CHAT-LINE|CHAT-ANSWER-XYZ/, "never the lead's feedback or chat");
    }
    const rec = getTask(t.id)!.data.goldfishReview;
    assert.equal(rec.rounds, 1);
    assert.ok(fs.existsSync(rec.report), "the report is a file next to the design document");
    assert.equal(goldfishGate(t.id), undefined, "the gate opens after one review");
    // one re-audit, then no more
    await h.goldfish_review({});
    assert.equal(getTask(t.id)!.data.goldfishReview.rounds, GOLDFISH_MAX_ROUNDS);
    assert.match(text(await h.goldfish_review({})), /Round limit reached/);
    await h.requirements_map({ rows: [{ id: "R1", text: "Large refunds need a manager", kind: "rule", criteria: ["A refund over the limit waits for a manager"] }] });
    const ok = text(await h.request_plan_approval({ summary: "Refund limit", plan: "1. Check the limit in refund.ts" }));
    assert.match(ok, /Plan sent for approval/);
    assert.equal((holder as LeadHolder).outcome?.kind, "plan");
  } finally { setRunner(undefined); }
});

// ------------------------------------------------------------------ §4 knowledge out

test("§4 brain_note saves a durable fact or lesson (unverified) and refuses secrets; save_code_note keeps the code note", async () => {
  const t = lead("R-2");
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: {} });
  assert.match(text(await h.brain_note({ kind: "architecture", text: "Refunds are computed in refund.ts and never in the controller." })), /Saved to the p21 Brain/);
  assert.ok(activeFacts(repoDir).some((f) => /never in the controller/.test(f.text) && f.status === "unverified"));
  assert.match(text(await h.brain_note({ kind: "lesson", text: "In this repo, money is kept in integer cents." })), /Saved/);
  assert.ok(listLessons("p21", { all: true }).some((l) => /integer cents/.test(l.text)));
  assert.match(text(await h.brain_note({ kind: "standards", text: "use token ghp_abcdefghijklmnopqrstuvwxyz0123" })), /secret/);
  assert.match(text(await h.brain_note({ kind: "nonsense", text: "x" })), /kind must be one of/);
  assert.equal(getTask(t.id)!.data.brainNotes.length, 2);

  assert.match(text(await h.save_code_note({ repository: "p21", text: "refund() at refund.ts:1 returns the amount unchanged.", files: ["refund.ts"] })), /Code note for p21 saved \(1 file/);
  assert.match(readCodeNote(t.id, "p21")!.text, /refund\.ts:1/);
});

// ------------------------------------------------------------------ §7 live dashboard stage

test("§7 every playbook step has a dashboard column; a Claude-led ticket shows its live phase; PR_OPEN shows as PR open", async () => {
  for (const pb of ["dev-claude", "dev-lead", "dev-feature", "dev-small-change", "dev-part", "claude-part-ws", "claude-part-finish"]) {
    for (const s of getPlaybook(pb).steps) assert.ok(STEP_STAGE[s.name], `${pb}: ${s.name} has no column`);
  }
  const t = lead("R-3");
  updateTask(t.id, { step_index: 1 });                                  // claude_lead
  running(t.id);
  assert.equal(stageOf(getTask(t.id)!), "plan");
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: {} });
  await h.report_progress({ text: "Building the backend", phase: "build", pct: 40 });
  const now = getTask(t.id)!;
  assert.equal(now.data.lead.livePhase, "build");
  assert.equal(now.data.lead.livePct, 40);
  assert.equal(stageOf(now), "build", "the phase moves the card at once – not at the end of the turn");
  await h.report_progress({ text: "Proving the criteria", phase: "verify" });
  assert.equal(stageOf(getTask(t.id)!), "review");
  transition(t.id, "PR_OPEN", "test");
  updateTask(t.id, { step_index: 99 });
  assert.equal(stageOf(getTask(t.id)!), "pr", "by state, not by a step index that can shift");
});

// ------------------------------------------------------------------ §8 questions on the dashboard, in step with Teams

test("§8 every question shows with its own options; answering per question on the dashboard uses the Teams path and is told in Teams", async () => {
  const t = lead("R-4");
  running(t.id);
  const qs = Array.from({ length: 6 }, (_, i) => ({ question: `Question ${i + 1}?`, options: [`A${i + 1}`, `B${i + 1}`] }));
  mergeData(t.id, { questions: qs });
  transition(t.id, "NEEDS_INFO", "asked");
  const need = needsYou().find((n) => n.taskId === t.id && n.kind === "question")!;
  assert.ok(need, "the question is on the dashboard");
  assert.equal(need.questions!.length, 6, "all six – none dropped");
  assert.deepEqual(need.questions![5], { question: "Question 6?", options: ["A6", "B6"] });
  assert.equal(need.answerAll!.path, "/api/act");

  sent.length = 0;
  const res = await runDashboardAction({ id: t.id, action: "answers", answers: ["2", "", "my own words", "A4", "1", "2"], who: "Sneha" });
  assert.equal(res.ok, true, res.message);
  const after = getTask(t.id)!;
  const answer = after.data.clarifications.at(-1).answer as string;
  assert.match(answer, /Question 1\? → B1/);
  assert.match(answer, /Question 2\? → A2/, "an empty box takes the recommended option");
  assert.match(answer, /Question 3\? → my own words/);
  assert.match(answer, /Question 4\? → A4/);
  assert.notEqual(after.state, "NEEDS_INFO");
  assert.ok(sent.some((n) => /From the dashboard – R-4: you answered/.test(n.title)), "Teams is told");
  assert.ok(!needsYou().some((n) => n.taskId === t.id && n.kind === "question"), "and the dashboard item is gone");
});

test("§8 resolveEach: numbers pick options, words stay words, a wrong number is refused", () => {
  const qs = [{ question: "Limit?", options: ["1000", "500"] }, { question: "Who?", options: [] }];
  assert.deepEqual(resolveEach(qs, ["2", "the finance team"], "x"), { ok: true, answer: "Limit? → 500\nWho? → the finance team" });
  assert.equal(resolveEach(qs, ["3", "y"], "x").ok, false);
  assert.equal(resolveEach(qs, ["1"], "x").ok, false);
});

// ------------------------------------------------------------------ dates in messages

test("untilLabel uses the local date (midnight in India is not the day before)", () => {
  const now = new Date(2026, 10, 23, 18, 0);
  assert.match(untilLabel(new Date(2026, 10, 30, 0, 0).toISOString(), now), /^next Monday 00:00$/);
  assert.equal(untilLabel(new Date(2026, 11, 2, 9, 0).toISOString(), now), "2026-12-02 09:00");
});

// ------------------------------------------------------------------ 2.6.3: a prepared workspace is not work done

test("2.6.3: a Claude-led ticket's repo bars follow the lead session – a prepared workspace never shows 100%, Reviewing or 'built and tested'", async () => {
  const { boardCard } = await import("../api/dashboardData.js");
  const { taskNow } = await import("../api/ops.js");
  const t = lead("R-263");
  running(t.id);
  updateTask(t.id, { step_index: 1 } as any);   // dev-claude: claude_setup, claude_lead, … (as KAN-90 on 26 Nov)
  mergeData(t.id, { lead: { livePhase: "understand", livePct: 5 } });
  const part = (await import("../engine/tasks.js")).partsOf(t.id)[0];
  updateTask(part.id, { playbook: "claude-part-ws" } as any);
  running(part.id);
  transition(part.id, "PART_READY", "test");
  const p = getTask(part.id)!;
  const card = boardCard(getTask(t.id)!);
  assert.ok(card.parts[0].pct < 100, `bar shows ${card.parts[0].pct}%`);
  assert.doesNotMatch(card.parts[0].state, /Ready, waiting for the others/);
  assert.match(card.parts[0].state, /Workspace ready/);
  assert.equal(stageOf(p), stageOf(getTask(t.id)!), "the repo sits in the lead's stage");
  assert.notEqual(stageOf(p), "review");
  assert.doesNotMatch(taskNow(p).now, /built and tested/);
  assert.match(taskNow(p).now, /workspace ready – the lead session is/);
  // a repo that finished its own work (claude-part-finish) is still 100%
  updateTask(part.id, { playbook: "claude-part-finish" } as any);
  assert.equal(boardCard(getTask(t.id)!).parts[0].pct, 100);
});
