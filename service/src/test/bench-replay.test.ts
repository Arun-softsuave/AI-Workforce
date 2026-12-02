/**
 * 3.2 (Step 7) – the bench run: the same ticket built again in isolation (frozen base, the same answers, never pushed, no
 * messages), recorded with the tokens the model really read and the quality of the result; a saving is kept only when no
 * quality number got worse.
 */
import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { upsertProject, normaliseProject } from "../core/config.js";
import { createTask, getTask, mergeData, updateTask } from "../engine/tasks.js";
import { audit } from "../core/db.js";
import { benchAnswers, recordedAnswers, provenCriteria, startBench, benchRow, frozenBases, sourceTask } from "../bench/replay.js";
import { recordBenchmark, benchmarkRows, acceptSaving, accuracyOf, acceptSavingRuns, compareRuns, renderComparison } from "../bench/benchmark.js";
import { isBenchItem } from "../notify/router.js";
import { getPlaybook } from "../engine/playbooks.js";

const { repo } = makeRepo("bench-backend");
sh(repo, "branch", "dev");
upsertProject(normaliseProject({ id: "bb", jira: { projectKey: "BN" }, github: { repo: "acme/bench", baseBranch: "dev" }, local: { path: repo }, roles: ["fullstack-developer"] } as any));

function ticket(key: string, data: Record<string, any> = {}) {
  return createTask({ projectId: "bb", source: "jira", sourceId: key, sourceRef: key, title: "Finance limits", kind: "assigned", data: { ticket: { key, title: "Finance limits", description: "d" }, ...data } });
}

test("answers: a recorded answer to a similar question wins, else the first (recommended) option, else a default that asks to record the assumption", () => {
  const asked = [
    { question: "Who sees budget and prices when the Owner hasn't set a grant?", options: ["Owner, Requester and Approver ⭐ recommended", "Everyone"] },
    { question: "Which screens hide money fields?", options: ["Approvals and RFQ detail", "Every screen"] },
    { question: "Anything else?" },
  ];
  const a = benchAnswers(asked, [{ question: "Who sees the budget and prices when the Owner has not set a grant for that member?", answer: "Owner, Requester and Approver by default" }]);
  assert.equal(a[0].from, "recorded");
  assert.equal(a[0].answer, "Owner, Requester and Approver by default");
  assert.equal(a[1].from, "recommended");
  assert.equal(a[1].answer, "Approvals and RFQ detail");
  assert.equal(a[2].from, "default");
  assert.match(a[2].answer, /record the assumption/);
});

test("answers: a ticket's clarifications become question → answer pairs (a reply to several questions counts for each)", () => {
  const r = recordedAnswers({ data: { clarifications: [{ questions: ["Q1?", { question: "Q2?" }], answer: "1 then 2" }, { questions: ["Q3?"], reply: "" }] } } as any);
  assert.deepEqual(r, [{ question: "Q1?", answer: "1 then 2" }, { question: "Q2?", answer: "1 then 2" }]);
});

test("criteria: proven only with evidence from a test or check that ran – a claim, 'not run' or a gap is not proven", () => {
  const c = provenCriteria([
    { criterion: "AC1", evidence: "test_masks_restricted passed for 10 routes" },
    { criterion: "AC2", evidence: "commercial-value.test.tsx 6/6" },
    { criterion: "AC3", evidence: "implemented in approval_service.py:120" },
    { criterion: "AC4", evidence: "test written but not run (database missing)" },
    { criterion: "AC5", evidence: "" },
  ]);
  assert.deepEqual(c, { total: 5, proven: 2 });
});

test("start: a bench run copies the ticket, freezes each repository's base commit and the answers, and is never a Jira item", () => {
  const src = ticket("BN-1", { clarifications: [{ questions: ["Default visibility?"], answer: "Owner only" }], triage: { size: "M" } });
  assert.equal(sourceTask("BN-1")?.id, src.id);
  const devSha = sh(repo, "rev-parse", "dev");
  assert.deepEqual(frozenBases("bb"), { bb: devSha });
  const { runId, task } = startBench("BN-1", { label: "A", efficiency: { freshHelpers: false } });
  assert.equal(task.source, "bench");
  assert.equal(task.source_ref, "BN-1~A");
  assert.equal(task.state, "DETECTED");
  assert.equal(task.data.bench.runId, runId);
  assert.deepEqual(task.data.bench.base, { bb: devSha });
  assert.deepEqual(task.data.bench.answers, [{ question: "Default visibility?", answer: "Owner only" }]);
  assert.equal(task.data.ticket.key, "BN-1");
  assert.ok(isBenchItem(task.id));
  assert.ok(!isBenchItem(src.id));
  // a part of a bench run is a bench item too (its lead is)
  const part = createTask({ projectId: "bb", source: "bench", sourceRef: "BN-1~A@bb", kind: "part", data: { leadId: task.id } });
  assert.ok(isBenchItem(part.id));
  // the same label again while it runs is refused
  assert.throws(() => startBench("BN-1", { label: "A" }), /still running/);
  // an unknown ticket is refused with what to do
  assert.throws(() => startBench("BN-404", { label: "A" }), /arrive from Jira first/);
});

test("start: the second run reuses the first run's frozen bases and answers – even after the base branch moved", () => {
  ticket("BN-2");
  const a = startBench("BN-2", { label: "A" });
  mergeData(a.task.id, { clarifications: [{ questions: ["Which screens?"], answer: "Approvals only", by: "bench" }] });
  const before = a.task.data.bench.base.bb;
  sh(repo, "checkout", "-q", "dev"); sh(repo, "commit", "-q", "--allow-empty", "-m", "dev moved"); sh(repo, "checkout", "-q", "main");
  const b = startBench("BN-2", { label: "B", sameAs: a.runId, efficiency: { freshHelpers: true } });
  assert.equal(b.task.data.bench.base.bb, before);
  assert.ok(b.task.data.bench.answers.some((x: any) => x.answer === "Approvals only"));
  assert.deepEqual(b.task.data.bench.efficiency, { freshHelpers: true });
  assert.throws(() => startBench("BN-2", { label: "C", sameAs: "bench_nope" }), /No bench run/);
});

test("the bench playbook builds and checks but has no approval, publish or report step (nothing leaves this computer)", () => {
  const pb = getPlaybook("dev-claude-bench")!;
  const names = pb.steps.map((s) => s.name);
  assert.deepEqual(names, ["claude_setup", "claude_lead", "claude_handback", "integration_check", "bench_collect"]);
  for (const n of ["request_approval", "publish", "publish_parts", "preview", "ticket_report"]) assert.ok(!names.includes(n), n);
});

test("row: tokens read come from the transcripts plus the steps' own agents; quality from the criteria, final checks, fix rounds and gaps", () => {
  ticket("BN-3");
  const { runId, task } = startBench("BN-3", { label: "A" });
  mergeData(task.id, {
    lead: { usage: { tokensIn: 30_000_000, calls: 300, peakContext: 150_000, agents: [] } },
    criteriaEvidence: [{ criterion: "AC1", evidence: "test_a passed" }, { criterion: "AC2", evidence: "claimed" }],
    leadResult: { gaps: ["blueprint endpoints not covered"] },
    bench: { ...task.data.bench, asked: 3 },
  });
  const part = createTask({ projectId: "bb", source: "bench", sourceId: `x#${task.id}`, sourceRef: "BN-3~A@bb", kind: "part", data: { leadId: task.id, finalChecks: { passed: true } } });
  updateTask(part.id, { playbook: "claude-part-finish", cost_usd: 1.5 } as any);
  audit("service", "build.fix_round", part.id, { round: 1 });
  const row = benchRow(getTask(task.id)!);
  assert.equal(row.runId, runId);
  assert.equal(row.ticket, "BN-3");
  assert.equal(row.tokensRead, 30_000_000);
  assert.equal(row.calls, 300);
  assert.equal(row.peakContext, 150_000);
  assert.equal(row.criteriaTotal, 2);
  assert.equal(row.criteriaProven, 1);
  assert.equal(row.finalGreen, true);
  assert.equal(row.fixRounds, 1);
  assert.equal(row.ciFirstGreen, false);
  assert.equal(row.gaps, 1);
  assert.equal(row.questions, 3);
  recordBenchmark(row);
  const back = benchmarkRows(runId)[0];
  assert.equal(back.tokensRead, 30_000_000);
  assert.equal(back.criteriaProven, 1);
  assert.equal(back.finalGreen, 1);
});

test("gate: a cheaper run is kept only when criteria proven, final checks, fix rounds and gaps held – fewer criteria proven is refused", () => {
  const base = { tickets: 1, costUsd: 90, criteriaProven: 1, finalGreen: 1, fixRounds: 1, gaps: 1, questions: 3 };
  assert.equal(acceptSaving(base, { ...base, costUsd: 45 }).keep, true);
  const fewer = acceptSaving(base, { ...base, costUsd: 45, criteriaProven: 0.8 });
  assert.equal(fewer.keep, false);
  assert.deepEqual(fewer.worse, ["criteria proven"]);
  assert.equal(acceptSaving(base, { ...base, costUsd: 45, fixRounds: 2 }).keep, false);
  assert.equal(acceptSaving(base, { ...base, costUsd: 45, gaps: 2 }).keep, false);
  assert.equal(acceptSaving(base, { ...base, costUsd: 45, finalGreen: 0 }).keep, false);
  // the proven share is over all criteria of the sample
  const acc = accuracyOf([{ runId: "r", ticket: "x", version: "v", criteriaTotal: 10, criteriaProven: 9 }, { runId: "r", ticket: "y", version: "v", criteriaTotal: 10, criteriaProven: 7 }]);
  assert.equal(acc.criteriaProven, 0.8);
});

test("compare and gate over two recorded bench runs show tokens read and quality side by side", () => {
  const A = { runId: "bench_A", ticket: "BN-9", version: "3.2.0", tokensRead: 150_000_000, calls: 700, peakContext: 480_000, costUsd: 97, criteriaTotal: 8, criteriaProven: 8, finalGreen: true, fixRounds: 1, gaps: 3, questions: 5 };
  recordBenchmark(A);
  recordBenchmark({ ...A, runId: "bench_B", tokensRead: 70_000_000, calls: 520, peakContext: 150_000, costUsd: 48 });
  const c = compareRuns("bench_A", "bench_B");
  assert.deepEqual(c.worse, []);
  assert.equal(c.total.tokensRead, -80_000_000);
  const text = renderComparison(c);
  assert.match(text, /Tokens read/);
  assert.match(text, /Criteria/);
  assert.equal(acceptSavingRuns("bench_A", "bench_B").keep, true);
  recordBenchmark({ ...A, runId: "bench_C", tokensRead: 60_000_000, costUsd: 40, criteriaProven: 6 });
  const g = acceptSavingRuns("bench_A", "bench_C");
  assert.equal(g.keep, false);
  assert.match(g.text, /criteria proven/);
});
