import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, loadSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, localCiMode, CI_FIX_ROUNDS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { createTask, getTask } from "../engine/tasks.js";
import { ciChecksForParts, ciOutputFiles, ciLogTestFiles, strayFiles, quickTestFiles } from "../engine/steps.js";
import { parseWorkflow, localCiJobs, type GithubOnlyJob } from "../brain/ciPipeline.js";
import { commitAll } from "../git/git.js";
import { LEAD_SYSTEM, FULL_CI_RULE, leadSystemPrompt, finishGate, ciFactsBlock } from "../engine/steps/claudeLead.js";
import { LEAD_TOOLS_RULE } from "../agents/tools/leadTools.js";
import { MAX_CI_ROUNDS } from "../engine/prFix.js";
import { CI_ROUNDS } from "../engine/steps/ci_watch.js";
import { CI_MAX_ROUNDS } from "../kernel/reactions.js";

// 3.5 (11 Dec): the owner's new flow – learn the CI before coding, only quick checks on this computer (lint / format /
// types, the change's tests, the guard tests), the full CI on GitHub after the PR and a red result fixed from its log.
// Generic fixtures only – no project names.

const S = (localCi?: "quick" | "full"): Settings => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.models = { ...s.models, provider: "mock" };
  s.notifications = { ...s.notifications, primary: "desktop", fallback: [], quietHours: "off" };
  if (localCi) s.workflow.localCi = localCi;
  return s;
};
saveSettings(S());

const WF = `
name: CI
on: [pull_request]
jobs:
  lint:
    name: Lint
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: node lint.js
  test:
    name: Tests
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: node pytest
  mixed:
    name: Types and unit
    runs-on: ubuntu-latest
    steps:
      - run: npx tsc --noEmit
      - run: npx vitest run --reporter=blob
  db:
    name: Database tests
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
    steps:
      - run: npx eslint src
`;

test("3.5: the default is the quick local check; 'full' brings back the 3.4 way", () => {
  assert.equal(DEFAULT_SETTINGS.workflow.localCi, "quick");
  assert.equal(localCiMode(undefined), "quick");
  assert.equal(localCiMode({ workflow: {} }), "quick");
  assert.equal(localCiMode({ workflow: { localCi: "full" } }), "full");
  assert.equal(localCiMode(loadSettings()), "quick");
});

test("3.5: quick runs only the lint / format / type work of the CI jobs; tests, builds and service jobs are GitHub's", () => {
  const ci = { files: ["ci.yml"], jobs: parseWorkflow("ci.yml", WF), detectedAt: "" };
  const githubOnly: GithubOnlyJob[] = [];
  const quick = localCiJobs(ci, undefined, { quick: true, githubOnly });
  const names = quick.map((j) => j.job);
  assert.ok(names.includes("Lint"), `lint runs here: ${names}`);
  assert.ok(names.includes("Types and unit"), "the type step of a mixed job runs here");
  const mixed = quick.find((j) => j.job === "Types and unit")!;
  assert.ok(mixed.steps.every((s) => !/vitest/.test(s.command)), `its test step is GitHub's: ${mixed.steps.map((s) => s.command)}`);
  assert.ok(!names.includes("Tests") && !names.includes("Database tests"));
  const gh = githubOnly.map((j) => j.job);
  for (const j of ["Tests", "Types and unit", "Database tests"]) assert.ok(gh.includes(j), `${j} named as GitHub's: ${gh}`);
  // the full mode is unchanged: the test job runs here
  assert.ok(localCiJobs(ci, undefined, {}).some((j) => j.job === "Tests"));
});

test("3.5 (KAN-141): CI output folders are read from the commands – vitest's blob results never reach git", () => {
  const out = ciOutputFiles(["npx vitest run --reporter=blob --shard=1/3", "npx playwright test --output=e2e/out", "py -m pytest --junitxml=reports/x.xml"]);
  assert.ok(out.includes(".vitest-reports/"), String(out));
  assert.ok(out.includes("e2e/out/"), String(out));
  assert.ok(!out.includes("reports/x.xml"), "a file inside a folder is still not named (unchanged)");
  assert.ok(!ciOutputFiles(["npx vitest run --reporter=blob --outputFile=r/blob.json"]).includes(".vitest-reports/"));
});

test("3.5 (KAN-141): the automatic formatting commit takes only tracked files – never new files a check produced", () => {
  const { repo } = makeRepo("fmt-repo");
  fs.writeFileSync(path.join(repo, "README.md"), "# changed by a formatter\n");
  fs.mkdirSync(path.join(repo, ".vitest-reports"));
  fs.writeFileSync(path.join(repo, ".vitest-reports", "blob-1-3.json"), "{}");
  commitAll(repo, "chore: apply the project's formatting", "Dev", { trackedOnly: true });
  const files = sh(repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  assert.deepEqual(files, ["README.md"]);
  assert.match(sh(repo, "status", "--porcelain", "--untracked-files=all"), /\.vitest-reports\/blob-1-3\.json/);
});

test("3.5 (KAN-141): a new file in a CI output folder is stray – taken out before the PR", () => {
  const { repo } = makeRepo("stray-repo");
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), WF);
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci");
  const base = sh(repo, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, ".vitest-reports"));
  fs.writeFileSync(path.join(repo, ".vitest-reports", "blob-2-3.json"), "{}");
  fs.writeFileSync(path.join(repo, "src", "feature.ts"), "export const x = 1;\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const ctx = { task: { id: "t", data: { baseSha: base } }, project: { id: "stray-repo", conventions: {} }, settings: loadSettings() } as any;
  const stray = strayFiles(ctx, repo).map((x) => x.file);
  assert.ok(stray.includes(".vitest-reports/blob-2-3.json"), String(stray));
  assert.ok(!stray.includes("src/feature.ts"));
});

test("3.5: a PR fix re-runs the test files GitHub's CI reported failing – CI's absolute paths matched to this folder", () => {
  const { repo } = makeRepo("log-repo");
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tests", "test_orders.py"), "def test_a():\n    assert True\n");
  const body = [
    'CI check "Tests" failed (failure) on abc1234',
    "FAILED tests/test_orders.py::test_a - AssertionError: boom",
    "FAILED /home/runner/work/log-repo/log-repo/tests/test_orders.py::test_b - AssertionError: boom",
    "==== 2 failed, 10 passed in 3.1s ====",
  ].join("\n");
  const files = ciLogTestFiles(repo, [{ kind: "check", body }, { kind: "comment", body: "FAILED tests/nothing.py::x" }]);
  assert.deepEqual(files, ["tests/test_orders.py"]);
  assert.deepEqual(ciLogTestFiles(repo, undefined), []);
});

test("3.5: one number of CI fix rounds for every path that fixes a red PR", () => {
  assert.equal(CI_FIX_ROUNDS, 3);
  assert.equal(MAX_CI_ROUNDS, CI_FIX_ROUNDS);
  assert.equal(CI_ROUNDS, CI_FIX_ROUNDS);
  assert.equal(CI_MAX_ROUNDS, CI_FIX_ROUNDS);
});

test("3.5: the lead is told quick checks here, the whole suite on GitHub's CI, and a CI impact part in the plan", () => {
  assert.match(LEAD_SYSTEM, /CI impact/);
  assert.match(LEAD_SYSTEM, /Never the whole suite here: GitHub CI runs it on the PR/);
  assert.doesNotMatch(LEAD_SYSTEM, /Whole suite ONCE/);
  assert.doesNotMatch(leadSystemPrompt(LEAD_TOOLS_RULE, "work"), /localCi: full/);
  saveSettings(S("full"));
  try { assert.ok(leadSystemPrompt(LEAD_TOOLS_RULE, "work").includes(FULL_CI_RULE)); } finally { saveSettings(S()); }
});

/** A repository whose CI has a lint job and a test job; each command leaves a marker file when it runs. */
function repoWithCi(name: string, opts: { lintFails?: boolean } = {}) {
  const { repo } = makeRepo(name);
  upsertProject(normaliseProject({ id: name, local: { path: repo }, github: { repo: `acme/${name}`, baseBranch: "main" }, roles: ["backend-developer"], conventions: { checks: [] } } as any));
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:",
    "  lint:", "    name: Lint", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: node lint.js", "",
    "  test:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: node pytest", "",
  ].join("\n"));
  const marker = (m: string) => `require('fs').appendFileSync(require('path').join(require('os').tmpdir(), ${JSON.stringify(`aiw350-${name}.log`)}), ${JSON.stringify(`${m}\n`)});`;
  fs.writeFileSync(path.join(repo, "lint.js"), `${marker("lint")}if(require('fs').existsSync('lintbad.txt')){console.log('src/a.ts:3:1: error bad style');process.exit(1)}console.log('ok')\n`);
  fs.writeFileSync(path.join(repo, "pytest"), `${marker("suite")}console.log('==== 3 passed in 0.1s ====')\n`);
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", `feat/${name}`);
  fs.writeFileSync(path.join(repo, "feature.txt"), "work\n");
  if (opts.lintFails) fs.writeFileSync(path.join(repo, "lintbad.txt"), "x\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const ref = `KAN-35${name.length}`;
  const part = createTask({ projectId: name, source: "jira", sourceId: `r350-${name}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: ref, title: ref }, baseSha: base } });
  db().prepare("UPDATE tasks SET worktree = ?, branch = ? WHERE id = ?").run(repo, `feat/${name}`, part.id);
  const log = path.join(require_tmp(), `aiw350-${name}.log`);
  try { fs.rmSync(log); } catch { /* fresh */ }
  return { repo, part: getTask(part.id)!, ran: () => { try { return fs.readFileSync(log, "utf8").split("\n").filter(Boolean); } catch { return []; } } };
}
function require_tmp(): string { return process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"; }

test("3.5: ci_checks (quick) runs the lint job here, never the whole suite – the test job is named as GitHub's", async () => {
  const r = repoWithCi("quick-ok");
  const lead = createTask({ projectId: "quick-ok", source: "jira", sourceId: "r350-lead-ok", sourceRef: "KAN-3501", title: "KAN-3501", kind: "assigned", data: {} });
  const out = await ciChecksForParts(lead, [r.part]);
  assert.match(out, /^ci_checks: PASSED/);
  assert.match(out, /quick checks PASS/);
  assert.match(out, /Runs on GitHub CI after the PR \(not here\): Tests/);
  assert.deepEqual(r.ran(), ["lint"], "the suite never ran here");
  const lc = getTask(r.part.id)!.data.leadCi;
  assert.equal(lc.quick, true);
  assert.equal(lc.ok, true);
  assert.equal(lc.head, sh(r.repo, "rev-parse", "HEAD"));
  // the finish gate accepts the quick pass on the current commit – no "no test job ran" gap
  const g = finishGate(lead.id, [getTask(r.part.id)!]);
  assert.equal(g.refuse, undefined);
  assert.deepEqual(g.gaps, []);
});

test("3.5: a failing quick check is listed for one fix round; the finish gate refuses until it passes on the current commit", async () => {
  const r = repoWithCi("quick-bad", { lintFails: true });
  const lead = createTask({ projectId: "quick-bad", source: "jira", sourceId: "r350-lead-bad", sourceRef: "KAN-3502", title: "KAN-3502", kind: "assigned", data: {} });
  const out = await ciChecksForParts(lead, [r.part]);
  assert.match(out, /^ci_checks: NOT PASSED/);
  assert.match(out, /quick checks FAIL/);
  assert.match(out, /Fix ALL of it in ONE round/);
  assert.ok(!r.ran().includes("suite"));
  assert.ok(finishGate(lead.id, [getTask(r.part.id)!]).refuse);
});

test("3.5: the brief says what is checked here and what GitHub's CI runs after the PR", () => {
  const r = repoWithCi("facts-repo");
  const text = ciFactsBlock([getTask(r.part.id)!]);
  assert.match(text, /Checked here by ci_checks before the PR.*Lint/);
  assert.match(text, /Runs on GitHub CI after the PR \(not here[^)]*\): Tests/);
});

test("3.5: the quick test files are the change's tests – none means no test run here, never the whole suite", () => {
  const { repo } = makeRepo("qt-repo");
  const base = sh(repo, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "services", "refund.ts"), "export const refund = 2;\n");
  fs.writeFileSync(path.join(repo, "tests", "refund.test.ts"), "test('r', () => {});\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const ctx = { task: { id: "t", data: { baseSha: base } }, project: { id: "qt-repo", conventions: {} }, settings: loadSettings() } as any;
  const files = quickTestFiles(ctx, repo, "npx vitest run");
  assert.ok(files.includes("tests/refund.test.ts"), String(files));
  const ctx2 = { ...ctx, task: { id: "t2", data: { baseSha: sh(repo, "rev-parse", "HEAD") } } };
  assert.deepEqual(quickTestFiles(ctx2, repo, "npx vitest run"), []);
});
