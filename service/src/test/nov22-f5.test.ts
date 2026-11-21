import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { upsertProject, normaliseProject, getProject } from "../core/config.js";
import { buildSelfReview, selfReviewStep, selfReviewAppendix, selfReviewSection, reviewHold, reviewReportPath, fixedFindings } from "../engine/steps/selfReview.js";
import { stateLabel, stateTone, reviewHeld } from "../api/dashboardData.js";
import { lessonsFromSelfReview, listLessons } from "../brain/lessons.js";
import { STEPS } from "../engine/steps.js";
import { sampleAppDir } from "./sampleApp.js";

// 1.3 F5: the self-review – the reviewer's report the plugin writes itself before asking to raise the PR, from what ran
// (no model call). Absent data is "not tested", blockers keep the ticket "In review", and the report is saved per ticket.

const FULL = {
  requirements: { acceptanceCriteria: ["A correction is saved with its reason", "Every correction appears in the history"] },
  tests: { ran: true, passed: true, attempts: 1, scope: "full suite" },
  testBaseline: { preexisting: [], flaky: [] },
  reviews: { code: { pass: true }, security: { pass: true } },
  unresolvedIssues: [],
  scans: { numeric: [] },
  crossContract: { related: [{ ref: "KAN-2", key: "KAN-2", project: "web", head: "abcdef1234", issues: 0 }], open: [], at: "2026-11-21T10:00:00Z" },
  liveVerify: {
    ran: true, ok: true, at: "2026-11-21T10:05:00Z",
    pairing: { frontendSha: "1111111aaaa", backendProject: "api", backendSha: "2222222bbbb", how: "the backend branch of the paired ticket" },
    checks: [{ criterion: "A correction is saved with its reason", path: "/records", ok: true, detail: "saved", net: [{ method: "POST", url: "/api/records/1/correct", status: 200 }], readBack: { path: "/api/records/1/history", ok: true, detail: "1 new entry" } }],
  },
  responsive: { ran: true, issues: [] },
  criteria: [
    { text: "A correction is saved with its reason", status: "met", evidence: [{ kind: "live", ref: "POST /api/records/1/correct", ok: true, detail: "200, read back" }] },
    { text: "Every correction appears in the history", status: "met", evidence: [{ kind: "test", ref: "tests/test_records.py::test_correct_writes_history_every_time", ok: true, detail: "passed" }] },
  ],
  criteriaVerify: { rounds: 1, verdict: "complete", at: "2026-11-21T10:06:00Z" },
  gaps: [{ id: "g1", text: "only on xl screens", source: "implementer summary", accepted: true }],
  specGaps: [{ question: "What if two people correct the same record?", impact: "lost update", answer: "last write wins" }],
};

test("F5: full data – ready, every section filled from the evidence", () => {
  const r = buildSelfReview({ id: "t1", source_ref: "KAN-1", title: "Correct a record", project_id: "api", branch: "feat/KAN-1", data: { ...FULL, baseSha: "9999999cccc" } }, [], { heads: { api: "3333333dddd" }, ciNotRun: ["contract-tests"], at: "2026-11-21T10:07:00Z" });
  assert.equal(r.verdict, "ready", r.markdown);
  assert.equal(r.blockers, 0);
  for (const h of ["## Verdict", "## How it was tested", "## Not tested", "## What works", "## Findings", "## Acceptance criteria", "## Recommended fixes, in order"]) assert.ok(r.markdown.includes(h), h);
  assert.match(r.markdown, /frontend at 1111111 with api at 2222222/, "the stack pairing and its commits");
  assert.match(r.markdown, /feat\/KAN-1 at 3333333, base 9999999/);
  assert.match(r.markdown, /CI jobs that run on GitHub only: contract-tests/, "CI-only jobs are not tested here");
  assert.match(r.markdown, /real concurrency/, "concurrency is never claimed");
  assert.match(r.markdown, /live: A correction is saved with its reason \(\/records – POST \/api\/records\/1\/correct → 200; read back \/api\/records\/1\/history: ok\)/);
  assert.match(r.markdown, /\| 2 \| Every correction appears in the history \| met \| test ✓ tests\/test_records.py/);
  assert.deepEqual(r.essentialMissing, []);
});

test("F5: absent data – everything is under Not tested and the verdict is not ready", () => {
  const r = buildSelfReview({ id: "t2", source_ref: "KAN-3", data: { requirements: { acceptanceCriteria: ["Users can export a list"] } } });
  assert.notEqual(r.verdict, "ready");
  assert.equal(r.verdict, "needs_you");
  const nt = r.notTested.join("\n");
  for (const re of [/no test run is recorded/, /live click-through .* did not run/, /related tickets .* not compared/, /screen widths/, /real concurrency/, /no acceptance criterion has evidence/, /not compared with the base branch/, /money handling was not scanned/]) assert.match(nt, re);
  assert.match(r.markdown, /\| 1 \| Users can export a list \| unverified \| none \|/, "criteria without evidence are shown as unverified");
  assert.ok(r.fixes.some((f) => /^Test it: .*live click-through/.test(f)));
  // the live step's convention (liveVerify.ts): ran=false + ok=true is "not applicable", ran=false + ok=false "could not run"
  const s = buildSelfReview({ id: "t3", data: { liveVerify: { ran: false, ok: true, skipped: "no web frontend in this ticket", checks: [] } } });
  assert.ok(!s.notTested.some((x) => /live click-through/.test(x)), "not applicable is not 'not tested'");
  assert.ok(s.markdown.includes("live click-through: not applicable (no web frontend in this ticket)"));
  const c = buildSelfReview({ id: "t3b", data: { liveVerify: { ran: false, ok: false, cause: "the backend did not start", checks: [] } } });
  assert.ok(c.essentialMissing.some((x) => /could not run \(the backend did not start\)/.test(x)), "could not run is essential");
});

test("F5: blockers – a failed read-back, a contract mismatch, a missing control and a missing criterion make it blocked", () => {
  const r = buildSelfReview({ id: "t4", source_ref: "KAN-4", data: {
    ...FULL,
    liveVerify: { ...FULL.liveVerify, ok: false, checks: [{ criterion: "Every correction appears in the history", path: "/records", ok: true, detail: "saved", net: [{ method: "PATCH", url: "/api/records/1", status: 200 }], readBack: { path: "/api/records/1/history", ok: false, detail: "no new history entry after the save" } }] },
    crossContract: { related: [], open: [{ kind: "route", severity: "blocker", name: "PATCH /records/{}", message: "The screen calls PATCH /api/records/{id}, but the new logic is only on POST /api/records/{id}/correct.", evidence: ["web:public/records.js:14", "api:app/records.py:112"], repo: "web", with: "KAN-2" }] },
    responsive: { ran: true, issues: [{ view: "390", kind: "missing_control", detail: "Edit button is outside the visible area" }, { view: "768", kind: "overflow", detail: "table wider than the screen", accepted: true }] },
    criteria: [{ text: "Every correction appears in the history", status: "missing", evidence: [] }],
    gaps: [{ id: "g2", text: "History only written on the action route", source: "implementer summary" }],
    scans: { numeric: [{ file: "app/models.py", line: 12, detail: "money stored as float", severity: "major" }] },
  } });
  assert.equal(r.verdict, "blocked");
  assert.equal(r.blockers, 4, r.findings.map((f) => `${f.severity}: ${f.finding}`).join("\n"));
  assert.equal(r.findings[0].severity, "blocker", "blockers first");
  assert.match(r.markdown, /\| blocker \| live check failed: Every correction appears in the history – no new history entry after the save \| \/records – PATCH \/api\/records\/1 → 200; read back/);
  assert.match(r.markdown, /web:public\/records\.js:14 \\\| api:app\/records\.py:112/, "evidence quoted, pipes escaped");
  assert.ok(!r.markdown.includes("table wider than the screen"), "an accepted issue is not a finding");
  assert.ok(r.findings.some((f) => f.topic === "money" && f.evidence === "app/models.py:12"));
  assert.ok(r.findings.some((f) => /admitted gap: History only written/.test(f.finding) && f.fix.includes("accept gaps KAN-4")));
  assert.match(r.fixes[0], /^\[web\] |^Make |^Build: /, "the recommended fixes start with a blocker");
  assert.ok(r.fixes.findIndex((f) => /admitted gap/.test(f)) > r.fixes.findIndex((f) => /live check failed/.test(f)));
  // the route mismatch kept by the contract step as an unresolved issue is listed once
  const twice = buildSelfReview({ id: "t5", data: { ...FULL, unresolvedIssues: [{ reviewer: "contract", severity: "blocker", file: "public/records.js:14", description: "The screen calls PATCH /api/records/{id}, but the new logic is only on POST /api/records/{id}/correct." }],
    crossContract: { related: [], open: [{ severity: "blocker", message: "The screen calls PATCH /api/records/{id}, but the new logic is only on POST /api/records/{id}/correct.", evidence: ["x"], repo: "web" }] } } });
  assert.equal(twice.findings.filter((f) => /PATCH/.test(f.finding)).length, 1);
});

test("F5: a ticket across repositories reads each part's tests and the lead's ticket-level checks", () => {
  const r = buildSelfReview({ id: "lead", source_ref: "KAN-6", data: { crossContract: FULL.crossContract, integration: { pass: true, issues: [{ repo: "web", severity: "major", description: "web reads updated_by, which the api never sends" }] } } },
    [{ id: "p1", project_id: "api", data: { tests: FULL.tests, liveVerify: FULL.liveVerify } }, { id: "p2", project_id: "web", data: { testsUnavailable: { reason: "no browser here" } } }]);
  assert.ok(r.works.some((w) => /^api: tests pass/.test(w)));
  assert.ok(r.notTested.some((x) => /^web: the tests could not run on this computer \(no browser here\)/.test(x)));
  assert.ok(r.findings.some((f) => f.repo === "web" && /updated_by/.test(f.finding) && f.topic === "contract"));
  assert.ok(r.works.some((w) => /^live: /.test(w)), "the live run recorded on a part counts for the ticket");
});

test("F5: the self_review step saves reports/<ref>-review.md and data.selfReview; the PR body and the Raise-PR message carry it", async () => {
  assert.equal(typeof STEPS.self_review, "function", "registered as a step");
  const saved: Record<string, any> = {};
  const task: any = { id: "task-f5-step", source_ref: "KAN-7", title: "Records", kind: "task", project_id: "f5-proj", playbook: "dev-feature", worktree: null, branch: null, data: {} };
  const ctx: any = { task, project: { id: "f5-proj" }, settings: {}, params: {}, save: (p: Record<string, any>) => { Object.assign(saved, p); task.data = { ...task.data, ...p }; return task; } };
  const res = await selfReviewStep(ctx);
  assert.equal(res.status, "ok");
  const file = reviewReportPath("f5-proj", "KAN-7");
  assert.equal(saved.selfReview.path, file);
  assert.ok(file.replace(/\\/g, "/").endsWith("/projects/f5-proj/reports/KAN-7-review.md"));
  assert.ok(fs.existsSync(file));
  assert.match(fs.readFileSync(file, "utf8"), /^# Self-review – KAN-7: Records/);
  assert.equal(saved.selfReview.verdict, "needs_you");
  assert.ok(saved.selfReview.notTested.length > 3);
  assert.match(String(res.status === "ok" ? res.note : ""), /needs you – 0 blockers/);
  // the PR body gets the lines once; the "Raise PR?" message gets the section
  const body = selfReviewAppendix("PR body", task);
  assert.match(body, /\*\*Self-review:\*\* needs you/);
  assert.match(body, /\*\*Not tested:\*\*\n- /);
  assert.equal(selfReviewAppendix(body, task), body, "never twice");
  assert.ok(!/\*\*Not tested:\*\*/.test(selfReviewAppendix("**Warnings:** Not tested: a; b", task)), "the warnings line carries the list already");
  assert.match(selfReviewSection(saved.selfReview, saved.selfReview.fixes), /Self-review: ⚠️ needs you[\s\S]*Full report: /);
});

test("F5: honest status – with blockers the ticket is In review, never Done or plain PR open", () => {
  const pr = { url: "https://github.com/o/r/pull/9" };
  const blocked = { state: "DONE" as const, data: { pr, selfReview: { verdict: "blocked", blockers: 2, path: "x", at: "" } } };
  assert.equal(stateLabel(blocked as any), "In review – 2 blockers");
  assert.equal(stateTone(blocked as any), "bad");
  assert.equal(stateLabel({ state: "AWAITING_APPROVAL", data: { selfReview: { verdict: "needs_you", blockers: 0 } } } as any), "In review – needs you");
  assert.equal(stateLabel({ state: "DONE", data: { pr, selfReview: { verdict: "ready", blockers: 0 } } } as any), "PR open");
  assert.equal(reviewHeld({ state: "DONE", data: { pr, merged: true, selfReview: { verdict: "blocked", blockers: 1 } } } as any), undefined, "merged is merged");
  assert.equal(reviewHeld({ state: "RUNNING", data: { selfReview: { verdict: "blocked", blockers: 1 } } } as any), undefined, "still working: its own label");
  assert.equal(reviewHold(blocked as any)?.blockers, 2, "auto mode and the Jira move read the same hold");
  assert.equal(reviewHold({ data: { selfReview: { verdict: "ready", blockers: 0 } } } as any), undefined);
});

test("F5: lessons – a fixed contract mismatch is a verified lesson, an open money finding an unverified one; other kinds are not kept", () => {
  const { repo } = makeRepo("f5-lessons");
  upsertProject(normaliseProject({ id: "f5-lessons", github: { repo: "acme/f5-lessons", baseBranch: "main" }, local: { path: repo, testCommand: "node -e \"process.exit(0)\"" }, roles: ["backend-developer"] } as any));
  assert.ok(getProject("f5-lessons"));
  const fixed = fixedFindings({ id: "x", data: { crossContract: { rounds: 1, open: [] } } });
  assert.equal(fixed.length, 1);
  const n = lessonsFromSelfReview(["f5-lessons"], [
    { severity: "major", finding: "money stored as float", evidence: "app/models.py:12", topic: "money" },
    { severity: "major", finding: "open question: what about two people", topic: "question" },
    { severity: "minor", finding: "flaky test", topic: "tests" },
  ], "KAN-8", fixed);
  assert.equal(n, 2);
  const lessons = listLessons("f5-lessons", { all: true }).filter((l) => l.kind === "self_review");
  assert.equal(lessons.length, 2);
  assert.ok(lessons.some((l) => l.status === "verified" && /contract/.test(l.text)));
  assert.ok(lessons.some((l) => l.status === "unverified" && /exact decimal types/.test(l.text)));
});

test("F6: the sample app has the two-route resource, the PATCH-calling screen, the orphan field and the clipping table", () => {
  const dir = sampleAppDir();
  const be = fs.readFileSync(path.join(dir, "backend", "app", "records.py"), "utf8");
  assert.match(be, /@router\.patch\("\/\{record_id\}"/);
  assert.match(be, /@router\.post\("\/\{record_id\}\/correct"/);
  assert.match(be, /@router\.get\("\/\{record_id\}\/history"/);
  assert.doesNotMatch(be, /updated_by/, "nothing produces updated_by");
  assert.match(fs.readFileSync(path.join(dir, "backend", "app", "main.py"), "utf8"), /api\.include_router\(records\.router\)/);
  const fe = fs.readFileSync(path.join(dir, "frontend", "public", "records.js"), "utf8");
  assert.match(fe, /method: "PATCH"/);
  assert.match(fe, /rec\.updated_by/);
  assert.doesNotMatch(fe, /\/correct/, "the screen never reaches the action route");
  const html = fs.readFileSync(path.join(dir, "frontend", "public", "records.html"), "utf8");
  assert.match(html, /overflow: hidden/);
  assert.match(html, /min-width: 860px/, "wider than a 390px phone");
  assert.match(fs.readFileSync(path.join(dir, "frontend", "src", "server.mjs"), "utf8"), /for await \(const c of req\)/, "saves pass their body on");
});

test("F5: checks with their own section are listed once (money scan, live check, responsive in the design gate)", () => {
  const r = buildSelfReview({ id: "t9", data: {
    ...FULL,
    scans: { numeric: [{ file: "app/models.py", line: 3, detail: "price held as a float", severity: "major" }] },
    responsive: { ran: true, issues: [{ view: "phone", kind: "overflow", detail: "table scrolls sideways" }] },
    designGate: { blockers: ["Responsive › phone: expected no sideways scroll or clipped content, the app shows table scrolls sideways"] },
    unresolvedIssues: [
      { reviewer: "money-scan", severity: "major", file: "app/models.py:3", description: "price held as a float" },
      { reviewer: "live", severity: "blocker", file: "/records", description: "save – 500" },
      { reviewer: "design", severity: "blocker", file: "Responsive › phone", description: "expected no sideways scroll" },
    ],
  } });
  assert.equal(r.findings.filter((f) => /float/.test(f.finding)).length, 1);
  assert.equal(r.findings.filter((f) => /sideways/.test(f.finding)).length, 1);
  assert.ok(!r.findings.some((f) => /save – 500/.test(f.finding)), "live entries come from data.liveVerify");
  assert.ok(r.findings.some((f) => f.topic === "responsive" && f.severity === "blocker"), "an overflow is a blocker, as in the design gate");
  const acc = buildSelfReview({ id: "t10", data: { ...FULL, responsive: { ran: true, issues: [{ view: "phone", kind: "overflow", detail: "x" }] }, designAccepted: { by: "auto mode", blockers: ["Responsive › phone: x"] } } });
  assert.ok(!acc.findings.some((f) => f.topic === "responsive"), "accepted design differences are not findings");
  assert.ok(acc.notTested.some((x) => /design differences accepted by auto mode: 1/.test(x)));
});
