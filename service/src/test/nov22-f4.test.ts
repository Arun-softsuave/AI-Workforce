import { sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, type Task } from "../engine/tasks.js";
import { MockRunner } from "../agents/runner.js";
import { runTests, compareTestsWithBase, routeSpecGaps } from "../engine/steps.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { numericScan, scanMoney, moneyConvention, isMoneyName } from "../git/numericScan.js";
import { needsConcurrencyTest, concurrencyWords, edgeCaseGuidance } from "../engine/qualityRules.js";
import { decide } from "../policy/gate.js";
import { AGENTS } from "../agents/catalog.js";

// 1.3 F4: quality scans and the test baseline – money held as a float (major when the repo already keeps money
// exactly), edge-case / concurrency rules, the project's test failures compared with the base, spec gaps as questions.

const S = (mode: "auto" | "normal" = "normal"): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings;
  s.notifications = { ...s.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" };
  s.workflow = { ...s.workflow, mode };
  return s;
};
saveSettings(S());

/** A small repository with its own origin and NO package.json (nothing to install for a base folder). */
function repoWith(name: string, files: Record<string, string>): { repo: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-f4-"));
  const origin = path.join(base, `${name}.git`);
  const repo = path.join(base, name);
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", origin]);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.email", "dev@example.com");
  sh(repo, "config", "user.name", "Dev");
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); }
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "initial");
  sh(repo, "remote", "add", "origin", origin); sh(repo, "push", "-q", "origin", "main");
  return { repo };
}
function commitAll(dir: string, msg: string): void { sh(dir, "add", "-A"); sh(dir, "commit", "-q", "-m", msg); }

let n = 0;
function projectAt(repo: string, testCommand = "node -e \"process.exit(0)\"") {
  const id = `f4-${++n}`;
  upsertProject(normaliseProject({ id, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: repo, testCommand }, roles: ["backend-developer"] } as any));
  return getProject(id)!;
}
function taskIn(projectId: string, data: Record<string, any> = {}): Task {
  const ref = `F4-${++n}`;
  return createTask({ projectId, source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING", data: { ticket: { key: ref, title: ref }, ...data } });
}
const ctxFor = (t: Task) => buildStepCtx({ task: getTask(t.id)!, project: getProject(t.project_id)!, settings: loadSettings(), runner: new MockRunner() });

// ================================================================ numericScan

const MODEL_DIFF = [
  "diff --git a/app/models/order.py b/app/models/order.py",
  "--- a/app/models/order.py",
  "+++ b/app/models/order.py",
  "@@ -3,1 +3,6 @@ class Order:",
  "     id: int",
  "+    unit_price: float",
  "+    # amount: float  (a comment is not code)",
  "+    item_count: float",
  "+    discount = Column(Float, nullable=True)",
  "+    rounded = round(order.total, 2)",
  "diff --git a/tests/test_order.py b/tests/test_order.py",
  "--- a/tests/test_order.py",
  "+++ b/tests/test_order.py",
  "@@ -1,1 +1,2 @@",
  "+    price: float = 9.99",
  "+    amount = parseFloat(x.amount)",
  "diff --git a/web/src/pay.ts b/web/src/pay.ts",
  "--- a/web/src/pay.ts",
  "+++ b/web/src/pay.ts",
  "@@ -10,1 +10,3 @@",
  "+const fee = parseFloat(form.fee); // fee",
  "+const pages = Number(resp.totalPages);",
  "+// const cost = parseFloat(c)",
].join("\n");

test("numericScan: float money in source is flagged with file:line evidence; tests, comments and counts are not", () => {
  const f = numericScan(MODEL_DIFF);
  const where = f.map((x) => `${x.file}:${x.line}`);
  assert.deepEqual(where, ["app/models/order.py:4", "app/models/order.py:7", "app/models/order.py:8", "web/src/pay.ts:10"]);
  assert.ok(f.every((x) => x.severity === "minor"), "minor without a repo convention");
  assert.match(f[0].detail, /"unit_price" is typed float: `unit_price: float`/);
  assert.match(f[1].detail, /"discount" is stored in a Float column/);
  assert.match(f[2].detail, /round\(total, 2\)/);
  assert.match(f[3].detail, /parseFloat\(…\) turns "fee"/);
  assert.ok(!f.some((x) => x.file.startsWith("tests/")), "test files are skipped");
  assert.ok(isMoneyName("unitPrice") && isMoneyName("TOTAL_AMOUNT") && !isMoneyName("totalCount") && !isMoneyName("costMs"));
});

test("numericScan: major when the repository already keeps money exactly (found in its base), minor otherwise", () => {
  const exact = repoWith("exact", { "app/money.py": "from decimal import Decimal\n\nZERO = Decimal('0')\n", "tests/test_x.py": "x = 1\n" });
  const plain = repoWith("plain", { "app/util.py": "def add(a, b):\n    return a + b\n", "tests/test_money.py": "from decimal import Decimal\n" });
  const baseExact = sh(exact.repo, "rev-parse", "HEAD");
  const basePlain = sh(plain.repo, "rev-parse", "HEAD");
  assert.match(moneyConvention(exact.repo, baseExact)!, /^app\/money\.py:1: from decimal import Decimal/);
  assert.equal(moneyConvention(plain.repo, basePlain), undefined, "a Decimal only in a test file does not count");
  const major = scanMoney(MODEL_DIFF, exact.repo, baseExact);
  assert.ok(major.findings.length && major.findings.every((x) => x.severity === "major"));
  assert.match(major.findings[0].detail, /keeps money exactly elsewhere \(app\/money\.py:1\)/, "the evidence for major");
  const minor = scanMoney(MODEL_DIFF, plain.repo, basePlain);
  assert.ok(minor.findings.length && minor.findings.every((x) => x.severity === "minor"));
  assert.deepEqual(scanMoney("+++ b/app/a.py\n@@ -1 +1 @@\n+x = 1\n", exact.repo, baseExact), { findings: [] }, "no candidate: the repo is not searched");
});

// ================================================================ edge cases and concurrency

test("needsConcurrencyTest: criteria about concurrency, queues, conflicts, versions, races or retries need a real concurrent test", () => {
  assert.equal(needsConcurrencyTest(["Two users editing the same fact get a 409 conflict"]), true);
  assert.equal(needsConcurrencyTest(["The job is retried up to 3 times"]), true);
  assert.equal(needsConcurrencyTest(["Saving with a stale version is rejected"]), true);
  assert.equal(needsConcurrencyTest(["Simultaneous submissions create one order"]), true);
  assert.equal(needsConcurrencyTest(["The list shows the user's name", "The button is blue"]), false);
  assert.equal(needsConcurrencyTest([]), false);
  assert.deepEqual(concurrencyWords(["a race between two saves", "messages are queued"]), ["race", "queued"]);
  const g = edgeCaseGuidance();
  for (const k of ["boundary values", "equivalence classes", "idempotent re-submit", "missing dependent field", "stale-version replay", "REAL concurrent test"]) assert.ok(g.includes(k), k);
  assert.ok(AGENTS.planner.system.includes("stale-version replay") && AGENTS.implementer.system.includes("REAL concurrent test"), "planner and implementer get the guidance");
  assert.match(AGENTS.reviewer.system, /Silent no-op[\s\S]*ignoring a field the request carries/);
  assert.match(AGENTS.reviewer.system, /route or handler that the callers in this diff/);
  assert.ok((AGENTS.analyst.schema as any).properties.specGaps, "the analyst returns specGaps");
});

// ================================================================ the project's test failures compared with the base

/** A tiny test runner: each tests/*.test.js line "name PASS|FAIL"; prints pytest-style FAILED lines (CRLF-safe: git may check files out with core.autocrlf). */
const RUNNER = `const fs = require("fs"), path = require("path");
let files = process.argv.slice(2).filter((a) => a !== "--");
if (!files.length) files = fs.readdirSync("tests").filter((f) => f.endsWith(".test.js")).map((f) => "tests/" + f);
let failed = 0, passed = 0;
for (const f of files) for (const l of fs.readFileSync(f, "utf8").split(/\\r?\\n/).filter(Boolean)) {
  const [name, verdict] = l.split(" ");
  if (verdict === "FAIL") { failed++; console.log("FAILED " + f + "::" + name + " - AssertionError: boom"); } else passed++;
}
console.log("===== " + (failed ? failed + " failed, " : "") + passed + " passed in 0.01s =====");
process.exit(failed ? 1 : 0);
`;

test("runTests base comparison: failures the base has too are pre-existing; a new one is the change's", async () => {
  const { repo } = repoWith("tb", { "run.cjs": RUNNER, "tests/a.test.js": "test_old FAIL\ntest_ok PASS\n" });
  const p = projectAt(repo, "node run.cjs");
  const wt = path.join(path.dirname(repo), "wt");
  sh(repo, "worktree", "add", "-q", "-b", "feat/f4", wt);
  const baseSha = sh(repo, "rev-parse", "HEAD");
  const t = taskIn(p.id, { baseSha });
  const ctx = ctxFor(t);
  ctx.task = { ...ctx.task, worktree: wt };

  // 1. only the failure main already has
  fs.writeFileSync(path.join(wt, "app.js"), "module.exports = 1;\n"); commitAll(wt, "change");
  const r1 = await runTests(ctx, "node run.cjs", wt, "all");
  assert.notEqual(r1.code, 0);
  const c1 = await compareTestsWithBase(ctx, "node run.cjs", wt, r1);
  assert.ok(c1, "compared");
  assert.deepEqual(c1!.newOnes, []);
  assert.equal(c1!.preexisting.length, 1);
  assert.match(c1!.preexisting[0], /tests\/a\.test\.js::test_old/);

  // 2. the change breaks a test that passes on main, and adds a failing test file main does not have
  fs.writeFileSync(path.join(wt, "tests", "a.test.js"), "test_old FAIL\ntest_ok FAIL\n");
  fs.writeFileSync(path.join(wt, "tests", "b.test.js"), "test_new FAIL\n");
  commitAll(wt, "break");
  const r2 = await runTests(ctx, "node run.cjs", wt, "all");
  const c2 = await compareTestsWithBase(ctx, "node run.cjs", wt, r2);
  assert.ok(c2);
  assert.deepEqual(c2!.preexisting.map((x) => x.split("::").pop()), ["test_old"]);
  assert.deepEqual(c2!.newOnes.map((x) => x.split("::").pop()).sort(), ["test_new", "test_ok"]);

  // 3. bounded cost: more than 30 failing tests are not compared
  const many = Array.from({ length: 31 }, (_, i) => `FAILED tests/a.test.js::t${i} - x`).join("\n") + "\n===== 31 failed in 0.1s =====";
  assert.equal(await compareTestsWithBase(ctx, "node run.cjs", wt, { code: 1, output: many }), undefined);
});

// ================================================================ spec gaps → questions

const GAPS = [
  { question: "Should a refund larger than the payment be rejected or capped?", impact: "high", recommended: "Rejected with a 422" },
  { question: "Which sort order should the refund history list use?", impact: "low", recommended: "Newest first" },
];

test("decide(question): a high-impact product question always asks; a low-impact one is taken in auto mode", () => {
  saveSettings(S("auto"));
  try {
    assert.equal(decide("question", undefined, { questionKind: "product", confidence: 0.2, impact: "low" }).proceed, true);
    assert.equal(decide("question", undefined, { questionKind: "product", confidence: 0.9, impact: "high" }).proceed, false);
    assert.equal(decide("question", undefined, { questionKind: "product", confidence: 0.2 }).proceed, false, "unchanged without an impact");
  } finally { saveSettings(S()); }
  assert.equal(decide("question", undefined, { questionKind: "product", confidence: 0.2, impact: "low" }).proceed, false, "normal mode asks");
});

test("spec gaps: normal mode asks both; auto mode asks the high-impact one once and assumes the low-impact one", async () => {
  const { repo } = repoWith("sg", { "app.js": "module.exports = 1;\n" });
  const p = projectAt(repo);

  saveSettings(S("normal"));
  const tn = taskIn(p.id);
  const normal = await routeSpecGaps(ctxFor(tn), GAPS, 5);
  assert.deepEqual(normal.questions.map((q) => q.question), [GAPS[0].question, GAPS[1].question]);
  assert.equal(normal.questions[0].options[0], "Rejected with a 422", "the recommended option first");
  assert.deepEqual(normal.assumed, []);
  assert.deepEqual(getTask(tn.id)!.data.specGaps, [{ question: GAPS[0].question, impact: "high" }, { question: GAPS[1].question, impact: "low" }]);

  saveSettings(S("auto"));
  try {
    const ta = taskIn(p.id);
    const ctx = ctxFor(ta);
    const auto = await routeSpecGaps(ctx, [GAPS[1], GAPS[0]], 5);
    assert.deepEqual(auto.questions.map((q) => q.question), [GAPS[0].question], "only the high-impact one is asked");
    assert.deepEqual(auto.assumed, [`${GAPS[1].question} – assumed: Newest first`]);
    const saved = getTask(ta.id)!.data;
    assert.equal(saved.specGapsAsked, true);
    assert.deepEqual(saved.specGaps.find((g: any) => g.impact === "low"), { question: GAPS[1].question, impact: "low", answer: "Newest first" });
    // asked once: the analyse step runs again (no answer recorded) – the recommended answer is used, nothing asked again
    const again = await routeSpecGaps(ctxFor(ta), GAPS, 5);
    assert.deepEqual(again.questions, []);
    assert.ok(again.assumed.some((a) => a.startsWith(GAPS[0].question) && a.endsWith("Rejected with a 422")));
  } finally { saveSettings(S()); }

  // no gaps from the analyst (or an older agent without the field): nothing happens
  const tz = taskIn(p.id);
  assert.deepEqual(await routeSpecGaps(ctxFor(tz), undefined, 5), { questions: [], assumed: [] });
});
