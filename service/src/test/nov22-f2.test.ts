import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, updateTask, type Task } from "../engine/tasks.js";
import { MockRunner, setRunner, type AgentRequest } from "../agents/runner.js";
import { STEPS } from "../engine/steps.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { getPlaybook, stepIndex } from "../engine/playbooks.js";
import { latestApproval, decide as decideApproval } from "../approvals/approvals.js";
import { setSenders } from "../notify/router.js";
import { decide } from "../policy/gate.js";
import { prEvidenceBlockers, gapId } from "../policy/evidenceGate.js";
import { gapsFrom, admittedInDiff } from "../engine/gaps.js";
import {
  judgeVerification, passedTestIds, testRan, unmappedCriteria, ensureCriteria, criteriaReportMarkdown, parseGapsReply, gapChoiceOf, gapsMessage,
} from "../engine/steps/criteriaVerify.js";

// 1.3 F2: a developer's review found PRs that "passed" while the ticket's criteria were not met and the agents' own
// summaries admitted it ("only on xl for now"). Behaviour tests: a criterion is met only with a passed test or live
// step, admitted gaps are read from the summary / diff / review, the PR gate asks in auto mode while anything is open,
// "fix gaps / accept gaps" replies, and a small change gets criteria too.

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = {
    ...structuredClone(DEFAULT_SETTINGS),
    profile: { name: "Dev", workingHours: "00:00-23:59", roles: ["fullstack-developer"] },
    models: { ...DEFAULT_SETTINGS.models, provider: "mock" },
    notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" },
  } as Settings;
  s.workflow = { ...s.workflow, evidenceGate: "ask" };          // the helpers switch it to "list" for the flow tests
  patch(s);
  return s;
};
saveSettings(S());
const { repo } = makeRepo("f2-web");
upsertProject(normaliseProject({ id: "f2-web", jira: { site: "x.atlassian.net", keys: ["F2"] }, github: { repo: "acme/f2-web", baseBranch: "main" }, local: { path: repo, testCommand: "node -e \"process.exit(0)\"" }, roles: ["frontend-developer"] }));

const sent: { title: string; body: string; action?: string }[] = [];
setSenders({ desktop: { send: async (n) => { sent.push({ title: n.title, body: n.body, action: n.approvalAction }); return undefined; } } });
setRunner(new MockRunner());

let n = 0;
const ticket = (o: { description?: string; playbook?: string; data?: Record<string, any> } = {}): Task => {
  const ref = `F2-${100 + ++n}`;
  const t = createTask({ projectId: "f2-web", source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING",
    data: { ticket: { key: ref, title: ref, description: o.description ?? "" }, ...(o.data ?? {}) } });
  updateTask(t.id, { playbook: o.playbook ?? "dev-feature" });
  return getTask(t.id)!;
};
const ctxFor = (t: Task, runner: MockRunner) => buildStepCtx({ task: getTask(t.id)!, project: getProject(t.project_id)!, settings: loadSettings(), runner });

// ------------------------------------------------------------------ code decides what proves a criterion

test("a criterion claimed met without a passed test or live step is downgraded; made-up evidence is dropped", () => {
  const criteria = ["Saving an edit writes a history row", "The edit control is shown on every screen size", "Totals are shown in the summary"];
  const raw = { criteria: [
    { criterion: criteria[0], status: "met", evidence: [{ kind: "test", ref: "tests/test_history.py::test_written", ok: true, detail: "row written" }] },   // did not run
    { criterion: criteria[1], status: "met", evidence: [{ kind: "read", ref: "src/app.ts:3", ok: true, detail: "route" }, { kind: "read", ref: "src/nowhere.ts:9", ok: true, detail: "made up" }] },
    { criterion: criteria[2], status: "met", evidence: [{ kind: "test", ref: "src/services/refund.test.ts::shows totals", ok: true, detail: "passes" }] },
  ] };
  const j = judgeVerification(raw, criteria, { passed: ["src/services/refund.test.ts"], live: [], dirs: [repo] });
  assert.equal(j.criteria[0].status, "unverified", "a test that did not run proves nothing");
  assert.equal(j.criteria[0].evidence.length, 0);
  assert.equal(j.criteria[1].status, "unverified", "code read is not proof");
  assert.deepEqual(j.criteria[1].evidence.map((e) => e.ref), ["src/app.ts:3"], "a file:line that does not exist is dropped");
  assert.equal(j.criteria[2].status, "met", "a passed test id proves it");
  assert.ok(j.dropped >= 2);
  // a failed live step (from the live results, not the agent's word) keeps it from being met
  const live = [{ criterion: criteria[0], path: "edit → save → reload", ok: true, detail: "saved", readBack: { path: "GET /items/1/history", ok: false, detail: "no history row" } }];
  const k = judgeVerification({ criteria: [{ criterion: criteria[0], status: "met", evidence: [{ kind: "live", ref: "edit → save → reload", ok: true, detail: "fine" }] }] }, [criteria[0]], { passed: [], live });
  assert.notEqual(k.criteria[0].status, "met");
  assert.equal(k.criteria[0].evidence[0].ok, false, "the live result decides ok, not the agent");
  assert.match(k.criteria[0].evidence[0].detail, /no history row/);
});

test("passed test ids come only from a passing run; ids match files and tests inside them", () => {
  const changed = ["src/a.ts", "tests/test_a.py", "web/x.test.tsx"];
  assert.deepEqual(passedTestIds({ tests: { ran: true, passed: false } }, changed), []);
  assert.deepEqual(passedTestIds({ tests: { ran: true, passed: true }, testsUnavailable: { reason: "x" } }, changed), []);
  const ids = passedTestIds({ tests: { ran: true, passed: true }, implementation: { testsAdded: ["saves the history row"] } }, changed);
  assert.deepEqual(ids, ["tests/test_a.py", "web/x.test.tsx", "saves the history row"]);
  assert.ok(testRan("tests/test_a.py::test_edit", ids));
  assert.ok(!testRan("tests/test_ab.py", ids));
  assert.ok(testRan("web/x.test.tsx > saves the history row", ids));
});

// ------------------------------------------------------------------ admitted gaps

test("gapsFrom reads what the change admits: summary, assumptions, outside work, open majors and TODO / 'only on' lines", () => {
  const diff = [
    "diff --git a/src/ui/panel.tsx b/src/ui/panel.tsx", "--- a/src/ui/panel.tsx", "+++ b/src/ui/panel.tsx", "@@ -10,2 +10,4 @@",
    " const a = 1;", "+// edit control only on xl screens for now", "+const b = 2;", "+// TODO: write history on save",
    "diff --git a/package-lock.json b/package-lock.json", "--- a/package-lock.json", "+++ b/package-lock.json", "@@ -1 +1 @@", "+  \"todo-for-now\": \"TODO\"",
  ].join("\n");
  const hits = admittedInDiff(diff);
  assert.deepEqual(hits.map((h) => `${h.file}:${h.line}`), ["src/ui/panel.tsx:11", "src/ui/panel.tsx:13"], "line numbers in the new file; lock files skipped");
  const t = { data: {
    implementation: { summary: "Added the edit pencil. The pencil is only shown on xl screens for now. Tests cover the save." },
    assumptions: ["Is the reason required?"],
    plan: { outsideWork: ["Create the storage bucket"] },
    unresolvedIssues: [{ reviewer: "code", severity: "major", file: "src/api.ts", description: "PATCH ignores the reason" }, { reviewer: "code", severity: "minor", file: "a", description: "naming" }],
  } };
  const gaps = gapsFrom(t, diff);
  const by = (s: string) => gaps.filter((g) => g.source === s);
  assert.equal(by("summary").length, 1);
  assert.match(by("summary")[0].text, /only shown on xl screens for now/);
  assert.equal(by("assumption").length, 1);
  assert.equal(by("outsideWork").length, 1);
  assert.equal(by("review").length, 1, "minors are not gaps");
  assert.deepEqual(by("diff").map((g) => g.ref), ["src/ui/panel.tsx:11", "src/ui/panel.tsx:13"]);
  // found again: same ids, and what you accepted stays accepted
  const again = gapsFrom({ data: { ...t.data, gaps: gaps.map((g) => ({ ...g, accepted: true })) } }, diff);
  assert.deepEqual(again.map((g) => g.id), gaps.map((g) => g.id));
  assert.ok(again.every((g) => g.accepted));
});

// ------------------------------------------------------------------ the PR gate

test("decide('pr') asks in auto mode while gaps, unproven criteria, open majors or a failed live check remain", () => {
  const auto = S((s) => { s.workflow.mode = "auto"; });
  const item = (data: Record<string, any>) => ({ id: "f2-no-such-item", data });
  assert.equal(decide("pr", item({}), { settings: auto }).proceed, true, "nothing open: auto mode raises the PR");
  const gap = { id: gapId("diff", "only on xl"), text: "// edit control only on xl for now", source: "diff", ref: "src/ui/panel.tsx:11" };
  const d1 = decide("pr", item({ gaps: [gap] }), { settings: auto });
  assert.equal(d1.proceed, false);
  assert.match(d1.why, /only on xl/, "the gap is quoted");
  assert.equal(decide("pr", item({ gaps: [{ ...gap, accepted: true }] }), { settings: auto }).proceed, true, "an accepted gap does not block");
  const crit = { criteriaVerify: { at: "x", rounds: 2, verdict: "partial" }, criteria: [{ text: "History is written", status: "unverified", evidence: [] }] };
  assert.equal(decide("pr", item(crit), { settings: auto }).proceed, false);
  assert.equal(decide("pr", item({ ...crit, criteriaVerify: { ...crit.criteriaVerify, accepted: ["History is written"] } }), { settings: auto }).proceed, true);
  const major = { reviewer: "code", severity: "major", file: "src/api.ts", description: "PATCH ignores the reason" };
  assert.equal(decide("pr", item({ unresolvedIssues: [major] }), { settings: auto }).proceed, false, "an open major no longer passes silently");
  assert.equal(decide("pr", item({ unresolvedIssues: [{ ...major, severity: "minor" }] }), { settings: auto }).proceed, true);
  const live = { liveVerify: { ran: true, ok: false, checks: [{ criterion: "x", path: "edit → save", ok: false, detail: "PATCH returned 422", net: [] }], at: "x" } };
  assert.match(decide("pr", item(live), { settings: auto }).why, /PATCH returned 422/);
  assert.equal(decide("pr", item({ liveVerify: { ran: false, ok: true, skipped: "no UI change", checks: [], at: "x" } }), { settings: auto }).proceed, true, "not applicable is fine");
  assert.match(decide("pr", item({ liveVerify: { ran: false, ok: false, cause: "backend did not start", checks: [], at: "x" } }), { settings: auto }).why, /could not run/);
  assert.equal(decide("pr", item({ ...live, criteriaVerify: { at: "x", liveAccepted: true } }), { settings: auto }).proceed, true, "accepted by you");
  assert.equal(decide("pr", item({ unresolvedIssues: [{ ...major, reviewer: "live" }] }), { settings: auto }).proceed, true, "a live finding counts once, through liveVerify");
  // "list" keeps the old behaviour (listed in the PR only)
  assert.equal(decide("pr", item({ gaps: [gap] }), { settings: S((s) => { s.workflow.mode = "auto"; s.workflow.evidenceGate = "list"; }) }).proceed, true);
  assert.deepEqual(prEvidenceBlockers({ gaps: [gap] }, S((s) => { s.workflow.evidenceGate = "list"; })), []);
});

// ------------------------------------------------------------------ the step: ask, then your reply

test("criteria_verify asks 'fix or accept' with the evidence quoted; 'accept gaps' records them for the PR", async () => {
  const base = sh(repo, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, "src", "ui"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "ui", "panel.ts"), "export const panel = () => 'edit';\n// TODO: edit control only on xl for now\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "panel");
  const t = ticket({ data: { baseSha: base, testsUnavailable: { reason: "no runtime on this computer" }, requirements: { acceptanceCriteria: ["The edit control is shown on every screen size"] },
    implementation: { summary: "Added the panel." } } });
  updateTask(t.id, { worktree: repo });
  const calls: AgentRequest[] = [];
  const runner = new MockRunner({
    "criteria-verifier": (req) => { calls.push(req); return { summary: "", criteria: [{ criterion: "The edit control is shown on every screen size", status: "met", evidence: [{ kind: "read", ref: "src/ui/panel.ts:1", ok: true, detail: "panel exists" }] }] }; },
    implementer: () => { throw new Error("no fix round: nothing can prove it here"); },
  });
  const r = await STEPS.criteria_verify(ctxFor(t, runner));
  assert.equal(r.status, "await_approval", JSON.stringify(r));
  assert.match(calls[0].prompt, /NOT run on this computer/);
  const after = getTask(t.id)!;
  assert.equal(after.data.criteria[0].status, "unverified", "met without a passed test → unverified");
  assert.ok(after.data.gaps.some((g: any) => g.source === "diff" && g.ref === "src/ui/panel.ts:2" && /only on xl/.test(g.text)));
  const ask = sent.find((m) => m.action === "accept_gaps")!;
  assert.ok(ask, "asked in Teams");
  assert.match(ask.body, /only on xl/);
  assert.match(ask.body, /accept gaps F2-/);
  const ap = latestApproval(t.id, "accept_gaps")!;
  assert.equal(ap.state, "pending");
  assert.ok(prEvidenceBlockers(after.data, loadSettings()).length > 0, "the PR gate would ask too");
  // your reply: accept
  decideApproval(ap.id, "approved", "dev", "dashboard", "gaps: accept");
  const r2 = await STEPS.criteria_verify(ctxFor(getTask(t.id)!, runner));
  assert.equal(r2.status, "ok");
  const done = getTask(t.id)!;
  assert.ok(done.data.gaps.every((g: any) => g.accepted));
  assert.deepEqual(done.data.criteriaVerify.accepted, ["The edit control is shown on every screen size"]);
  assert.deepEqual(prEvidenceBlockers(done.data, loadSettings()), []);
  const md = criteriaReportMarkdown(done.data);
  assert.match(md, /\*\*Acceptance criteria\*\*/);
  assert.match(md, /unverified \(accepted\)/);
  assert.match(md, /\*\*Accepted gaps\*\*[\s\S]*only on xl/);
});

test("replies: 'fix gaps KAN-1 …' / 'accept gaps' are read; a plain approve accepts, a change or a rejection fixes", () => {
  assert.deepEqual(parseGapsReply("fix gaps KAN-12 also show it on phones"), { choice: "fix", ref: "KAN-12", words: "also show it on phones" });
  assert.deepEqual(parseGapsReply("accept gaps KAN-12"), { choice: "accept", ref: "KAN-12", words: "" });
  assert.deepEqual(parseGapsReply("KAN-12 accept the gaps."), { choice: "accept", ref: "KAN-12", words: "" });
  assert.deepEqual(parseGapsReply("fix the gaps for KAN-3"), { choice: "fix", ref: "KAN-3", words: "" });
  assert.equal(parseGapsReply("accept gaps but not the history one"), undefined, "a conditional accept is not a plain accept");
  assert.equal(parseGapsReply("fix the login bug"), undefined);
  assert.deepEqual(gapChoiceOf({ state: "approved", reason: null }), { kind: "accept" });
  assert.deepEqual(gapChoiceOf({ state: "approved", reason: "gaps: fix the phone layout" }), { kind: "fix", words: "the phone layout" });
  assert.deepEqual(gapChoiceOf({ state: "approved", reason: "change: write the history row" }), { kind: "fix", words: "write the history row" });
  assert.deepEqual(gapChoiceOf({ state: "rejected", reason: "no" }), { kind: "fix", words: "no" });
  assert.equal(gapChoiceOf({ state: "expired", reason: null }), undefined);
  const msg = gapsMessage("KAN-1", [{ text: "History is written", status: "unverified", evidence: [] }], [{ id: "g-1", text: "TODO: history", source: "diff", ref: "src/a.ts:4" }], 2);
  assert.match(msg, /after 2 fix rounds/);
  assert.match(msg, /no passed test or live step proves it/);
  assert.match(msg, /"TODO: history" \(in the code, src\/a\.ts:4\)/);
});

// ------------------------------------------------------------------ criteria for every playbook, mapped in the plan

test("a small change gets criteria (ticket bullets, else written from the ticket) and the plan must map each to a test or live check", async () => {
  const pb = getPlaybook("dev-small-change");
  assert.ok(stepIndex(pb, "criteria_verify") > stepIndex(pb, "reviews") && stepIndex(pb, "criteria_verify") < stepIndex(pb, "prepublish"));
  for (const id of ["dev-feature", "dev-lead"]) assert.ok(stepIndex(getPlaybook(id), "criteria_verify") > 0, id);
  const runner = new MockRunner();
  const a = ticket({ playbook: "dev-small-change", description: "Rename the button.\n\nAcceptance criteria:\n- The button reads Save changes\n- The old label is gone\n" });
  const ctx = ctxFor(a, runner);
  assert.deepEqual(await ensureCriteria(ctx), ["The button reads Save changes", "The old label is gone"]);
  const saved = getTask(a.id)!.data;
  assert.deepEqual(saved.requirements.acceptanceCriteria, ["The button reads Save changes", "The old label is gone"]);
  assert.deepEqual(saved.criteria.map((c: any) => c.status), ["unverified", "unverified"]);
  const b = ticket({ playbook: "dev-small-change", description: "Make the header sticky" });
  const list = await ensureCriteria(ctxFor(b, runner));
  assert.ok(list.length >= 1, "written from the ticket when it has none");
  assert.ok(runner.calls.some((c) => c.agent === "criteria-writer"));
  // the plan's map: a criterion with no test and no live path fails plan_review (code), an older plan without a map is left to the reviewer
  const crit = ["The button reads Save changes", "The old label is gone"];
  assert.deepEqual(unmappedCriteria({ steps: [] }, crit), []);
  const issues = unmappedCriteria({ criteriaMap: [{ criterion: crit[0], tests: ["tests/button.test.ts"], live: "", edgeCases: [] }, { criterion: crit[1], tests: [], live: "", edgeCases: [] }] }, crit);
  assert.equal(issues.length, 1);
  assert.match(issues[0].description, /The old label is gone/);
  assert.equal(unmappedCriteria({ criteriaMap: [{ criterion: crit[0], tests: [], live: "open page → read the label", edgeCases: [] }] }, [crit[0]]).length, 0, "a live path is enough");
});

test("integration: a review finding (e.g. the money scan) is asked once – not again as a review-sourced gap; the playbooks run the 1.3 checks in order", () => {
  const x = { reviewer: "money-scan", severity: "major", file: "app/models.py:3", description: "price held as a float" };
  const d = { unresolvedIssues: [x], gaps: gapsFrom({ data: { unresolvedIssues: [x] } }, "") };
  const open = prEvidenceBlockers(d, { workflow: { ...DEFAULT_SETTINGS.workflow, evidenceGate: "ask" } } as Settings);
  assert.equal(open.length, 1, open.join("\n"));
  assert.match(open[0], /1 open blocker\/major finding/);
  // accepted as a gap → no longer open
  const acc = { ...d, gaps: d.gaps.map((g) => ({ ...g, accepted: true })) };
  assert.deepEqual(prEvidenceBlockers(acc, { workflow: { ...DEFAULT_SETTINGS.workflow, evidenceGate: "ask" } } as Settings), []);
  for (const [pb, last] of [["dev-feature", "prepublish"], ["dev-small-change", "prepublish"], ["dev-lead", "request_approval"]] as const) {
    const names = getPlaybook(pb).steps.map((s) => s.name);
    const at = ["cross_contract_check", "live_verify", "criteria_verify", "self_review", last].map((n) => names.indexOf(n));
    assert.ok(at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1])), `${pb}: ${names.join(", ")}`);
  }
});
