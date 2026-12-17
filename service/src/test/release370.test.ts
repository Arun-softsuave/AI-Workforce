import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createTask, mergeData, getTask } from "../engine/tasks.js";
import { dropsOf, optionText, recommendedAnswer, splitNumberedReply, resolveReply, resolveEach, formatQuestions } from "../core/questions.js";
import { cleanRtm, rtmGaps, unprovenCriteria, scopeLine, saveRtm, criteriaOf } from "../engine/rtm.js";
import { leadToolHandlers, rtmGate, type LeadHolder } from "../agents/tools/leadTools.js";
import { checkerInstructions, blockingFindings, passedAt, type Review } from "../engine/steps/ticketVerify.js";
import { answersByQuestion } from "../engine/engine.js";
import { testsImporting } from "../engine/steps.js";
import { v37On } from "../core/config.js";
import { ticketAndMap } from "../knowledge/goldfish.js";

// 3.7.0 – the reviewer's gap analysis (16 Dec, KAN-145 / KAN-155 as worked examples). Generic fixtures only.

const holder = (): LeadHolder => ({ outcome: undefined } as any);
const lead = (tag: string, data: Record<string, any> = {}) => {
  const t = createTask({ projectId: `p37-${tag}`, source: "jira", sourceRef: `T37-${tag}`, kind: "ticket", title: "Keep the original" });
  mergeData(t.id, data);
  return getTask(t.id)!;
};

// ---------------------------------------------------------------- G-10 / G-12: only the user cuts scope, answers per question

test("G-10: an option marked [drops: …] is never picked by 'you decide'; a question whose every option drops is held", () => {
  assert.deepEqual(dropsOf("Defer it to later [drops: R4, R7]"), ["R4", "R7"]);
  assert.deepEqual(dropsOf("Keep everything"), []);
  assert.equal(optionText("Defer it [drops: R4]"), "Defer it");
  const qs = [
    { question: "Version gate edits here?", options: ["No, later [drops: R3]", "Yes, version them"] },
    { question: "Label text?", options: ["Atlas", "System"] },
    { question: "Challenged result trigger?", options: ["Defer [drops: R9]", "Drop it [drops: R9]"] },
  ];
  const r = recommendedAnswer(qs, "agent decides");
  assert.deepEqual(r.picked, ["Yes, version them", "Atlas"]);
  assert.equal(r.held.length, 1);
  assert.equal(r.held[0].question, "Challenged result trigger?");
  assert.deepEqual(r.byQuestion.map((x) => x.answer), ["Yes, version them", "Atlas"]);
  // the switch restores the old behaviour
  assert.deepEqual(recommendedAnswer(qs, "x", false).picked, ["No, later [drops: R3]", "Atlas", "Defer [drops: R9]"]);
  // the dashboard's empty box ("you decide") refuses a question that only has dropping options
  const each = resolveEach([qs[2]], [""], "x");
  assert.equal(each.ok, false);
  // the user sees the warning and no ⭐ on a dropping first option
  const shown = formatQuestions([qs[0]]);
  assert.match(shown, /leaves out part of the ticket \(R3\)/);
  assert.doesNotMatch(shown.split("\n")[2] ?? "", /recommended/);
});

test("G-12: one free text answering 'Question 1 … Question 2 …' is split per question; never the whole text under both", () => {
  const qs = [{ question: "Banner body?", options: ["Time only", "Name and time"] }, { question: "Re-check banner?", options: ["Figma wording", "Current wording"] }];
  const parts = splitNumberedReply("Question 1 (banner body): option 1 of the options you gave. Question 2 (re-check): keep the current wording", 2);
  assert.ok(parts);
  assert.match(parts![0], /option 1/);
  assert.match(parts![1], /current wording/);
  const r = resolveReply(qs, "Question 1: Time only\nQuestion 2: Figma wording");
  assert.equal(r.ok, true);
  const per = answersByQuestion(qs, (r as any).answer);
  assert.deepEqual(per.map((x) => x.answer), ["Time only", "Figma wording"]);
  // a reply that doesn't address each question by number is not split
  assert.equal(splitNumberedReply("disk is free now, continue", 3), undefined);
});

// ---------------------------------------------------------------- G-07 / G-09 / G-11: the ticket map

test("G-07: the ticket map blocks the plan while a ticket line has no criterion or a cut is not accepted by the user", () => {
  const t = lead("map");
  assert.match(rtmGate(t.id) ?? "", /no ticket map yet/);
  const { rows } = cleanRtm([
    { id: "R1", text: "Reviewer edits the recommendation; Original stays next to Reviewed", kind: "use_case", criteria: ["Original and reviewed shown side by side"] },
    { id: "R2", text: "Applies to every review type", kind: "rule", criteria: [] },
    { id: "R3", text: "Version gate edits", kind: "rule", criteria: [], out_of_scope: true, why: "later ticket" },
  ]);
  saveRtm(t.id, rows);
  const gaps = rtmGaps(getTask(t.id)!.data.rtm, getTask(t.id)!.data);
  assert.equal(gaps.length, 2);
  assert.ok(gaps.some((g) => g.startsWith("R2")) && gaps.some((g) => g.startsWith("R3")));
  // the user (not a delegation) accepted R3; R2 gets a criterion → complete
  mergeData(t.id, { rtmAccepted: [{ row: "R3", by: "user", at: new Date().toISOString() }] });
  saveRtm(t.id, cleanRtm([...rows.slice(0, 1), { ...rows[1], criteria: ["Every queue keeps its original"] }, { ...rows[2], out_of_scope: true }]).rows);
  assert.equal(rtmGate(t.id), undefined);
  // G-09: the map's criteria are the ticket's requirements (no markdown parsing)
  assert.deepEqual(getTask(t.id)!.data.requirements.acceptanceCriteria, criteriaOf(getTask(t.id)!.data.rtm.rows));
  // G-11: the plan message names what is left out and whether the use case still works
  const line = scopeLine(getTask(t.id)!.data.rtm, getTask(t.id)!.data);
  assert.match(line, /leaves out/);
  assert.match(line, /R3 Version gate edits \(you accepted this\)/);
  assert.match(line, /Use case still works:\*\* yes/);
});

test("G-07: request_plan_approval and finish are refused without a complete map; finish needs evidence for every criterion", async () => {
  process.env.AIW_NO_GOLDFISH_GATE = "1";
  try {
    const t = lead("tools");
    const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: holder(), requireRtm: true } as any);
    const refused = await h.request_plan_approval({ summary: "s", plan: "p" });
    assert.match(JSON.stringify(refused), /ticket map is not complete/);
    await h.requirements_map({ rows: [{ id: "R1", text: "Save the field", kind: "data", criteria: ["The field is saved"] }, { id: "R2", text: "Show it", kind: "ui", criteria: ["The field is shown"] }] });
    const fin = await h.finish({ summary: "done", criteria: [{ criterion: "The field is saved", evidence: "tests/test_save.py::test_saved passed" }] });
    assert.match(JSON.stringify(fin), /The field is shown/);
  } finally { delete process.env.AIW_NO_GOLDFISH_GATE; }
});

test("G-07: unprovenCriteria needs evidence text, matched loosely", () => {
  const rtm = { rows: [], criteria: ["The field is saved", "The field is shown"], at: "", version: 1 } as any;
  assert.deepEqual(unprovenCriteria(rtm, [{ criterion: "the field is SAVED.", evidence: "test x" }, { criterion: "The field is shown", evidence: "" }]), ["The field is shown"]);
});

test("G-14: the fresh plan reviewers get the original ticket and the map", () => {
  const t = lead("gold", { ticket: { key: "T37-gold", description: "Use case: Lena edits the output; the original stays.", criteria: ["Original kept"] } });
  saveRtm(t.id, cleanRtm([{ id: "R1", text: "Lena edits the output", kind: "use_case", criteria: ["Original kept"] }]).rows);
  const block = ticketAndMap(t.id);
  assert.match(block, /The original ticket/);
  assert.match(block, /Lena edits the output; the original stays/);
  assert.match(block, /R1 \[use_case\] Lena edits the output → Original kept/);
});

// ---------------------------------------------------------------- G-15 / G-25: independent verify, stored verdicts

test("G-15: dev-claude runs the independent verify step after the handback, before the PR question", () => {
  const yaml = fs.readFileSync(path.join(process.cwd(), "playbooks", "dev-claude.yaml"), "utf8");
  const steps = [...yaml.matchAll(/^\s*-\s+(\w+)/gm)].map((m) => m[1]);
  assert.ok(steps.indexOf("ticket_verify") > steps.indexOf("claude_handback"));
  assert.ok(steps.indexOf("ticket_verify") < steps.indexOf("request_approval"));
});

test("G-25: the checkers' instructions come from the aiw-verify skill; a fail or a major finding blocks; a pass counts only for its commits", () => {
  for (const c of ["reviewer", "reachability", "criteria", "contract"] as const) {
    const text = checkerInstructions(c);
    assert.match(text, /# Severity/);
    assert.match(text, /blocker/);
    assert.ok(text.length > 300, `${c} has its own section`);
  }
  assert.match(checkerInstructions("reachability"), /entry point/i);
  const at = { api: "abc" };
  const pass = (c: any): Review => ({ checker: c, verdict: "pass", findings: [{ severity: "minor", description: "nit" }], evidence: [], commits: at, round: 1, at: "" });
  const reviews = [pass("reviewer"), pass("reachability"), pass("criteria"), pass("contract")];   // 3.7.0b: + contract (G-28)
  assert.equal(blockingFindings(reviews).length, 0);
  assert.equal(passedAt(reviews, at), true);
  assert.equal(passedAt(reviews, { api: "def" }), false, "a pass on an older commit does not count");
  const failed: Review = { ...pass("reviewer"), verdict: "fail", findings: [{ severity: "major", description: "Nothing in production can reach the feature" }] };
  assert.equal(blockingFindings([failed]).length, 1);
  assert.equal(passedAt([...reviews, failed], at), false, "the latest reviewer verdict is a fail");
  const bare: Review = { ...pass("criteria"), verdict: "fail", findings: [] };
  assert.equal(blockingFindings([bare]).length, 1, "a fail without findings still blocks");
});

// ---------------------------------------------------------------- G-32: honest quick CI

test("G-32: a test that imports a changed module runs in the quick check, wherever it lives", () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-imp-"));
  const w = (f: string, t: string) => { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.writeFileSync(path.join(wt, f), t); };
  w("app/review/decisions.py", "class Decision: pass\n");
  w("tests/core/test_email_scan.py", "from app.review.decisions import Decision\n");
  w("tests/core/test_other.py", "import os\n");
  w("web/src/review/types.ts", "export type X = 1;\n");
  w("web/src/review/view.test.tsx", "import { X } from './../review/types';\n");
  execFileSync("git", ["init", "-q"], { cwd: wt });
  execFileSync("git", ["add", "-A"], { cwd: wt });
  const hits = testsImporting(wt, ["app/review/decisions.py", "web/src/review/types.ts"]);
  assert.ok(hits.includes("tests/core/test_email_scan.py"));
  assert.ok(hits.includes("web/src/review/view.test.tsx"));
  assert.ok(!hits.includes("tests/core/test_other.py"));
});

test("3.7 switches: each fix can be turned off on its own", () => {
  assert.equal(v37On("rtm", { workflow: {} }), true);
  assert.equal(v37On("rtm", { workflow: { v37: { rtm: false } } }), false);
  process.env.AIW_V37_OFF = "verify";
  try { assert.equal(v37On("verify", { workflow: {} }), false); } finally { delete process.env.AIW_V37_OFF; }
});
