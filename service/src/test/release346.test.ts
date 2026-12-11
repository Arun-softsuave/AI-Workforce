import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { createTask, getTask, canTransition, type Task } from "../engine/tasks.js";
import { ciChecksForParts, PRE_CHECK_JOBS } from "../engine/steps.js";
import { prEvidenceBlockers, criterionProven } from "../policy/evidenceGate.js";
import { helperAgents } from "../engine/steps/claudeLead.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { EFFICIENCY_DEFAULTS } from "../core/config.js";
import { killedForMemory } from "../engine/machine.js";
import { parseWorkflow, localCiJobs, type SkippedCiJob } from "../brain/ciPipeline.js";
import { attributionInDiff } from "../core/attribution.js";
import { channelsFor } from "../notify/router.js";
import { needsOf } from "../intake/healthGate.js";
import { refreshTask } from "../engine/engine.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 3.4.6: the 3.4.5 bug list – one complete CI list (team checks never hide the CI jobs), helpers that must cite tests can
// run them, the lead's own gaps count, "approve with a change" on a PR is never dropped, refresh never leaves parts
// stuck, honest Jira pauses, no lost assignment, CI with an action-only secret still runs here, and smaller fixes.
// Generic fixtures only – no project names.

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings);

/** A repository with a team check (lint command) and a CI test job; `lintFails` / `testFails` break them. */
function repoWithChecks(name: string, opts: { lintFails?: boolean; testFails?: boolean } = {}) {
  const { repo } = makeRepo(name);
  upsertProject(normaliseProject({ id: name, local: { path: repo }, github: { repo: `acme/${name}`, baseBranch: "main" }, roles: ["backend-developer"],
    conventions: { checks: ["node teamlint.js"] } } as any));
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:",
    "  test:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: node pytest", "",
  ].join("\n"));
  fs.writeFileSync(path.join(repo, "teamlint.js"), "const fs=require('fs');if(fs.existsSync('lintbad.txt')){console.log('src/a.py:3:1: E999 bad style');process.exit(1)}console.log('ok')\n");
  fs.writeFileSync(path.join(repo, "pytest"), [
    "const fs=require('fs');",
    "if(fs.existsSync('broken.txt')){console.log('FAILED tests/test_a.py::test_x - AssertionError: broke');console.log('==== 1 failed, 2 passed in 0.1s ====');process.exit(1)}",
    "console.log('==== 3 passed in 0.1s ====')",
  ].join("\n"));
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", `feat/${name}`);
  fs.writeFileSync(path.join(repo, "feature.txt"), "work\n");
  if (opts.lintFails) fs.writeFileSync(path.join(repo, "lintbad.txt"), "x\n");
  if (opts.testFails) fs.writeFileSync(path.join(repo, "broken.txt"), "x\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const ref = `KAN-36${name.length}`;
  const part = createTask({ projectId: name, source: "jira", sourceId: `r346-${name}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: ref, title: ref }, baseSha: base } });
  db().prepare("UPDATE tasks SET worktree = ?, branch = ? WHERE id = ?").run(repo, `feat/${name}`, part.id);
  return { repo, part: getTask(part.id)! };
}

test("3.4.6 (B4): a failing team check is listed WITH the CI failures – the CI jobs still run, one complete list", async () => {
  const r = repoWithChecks("both346", { lintFails: true, testFails: true });
  const text = await ciChecksForParts(r.part, [r.part]);
  assert.match(text, /E999 \(src\/a\.py:3\)/, "the team check's failure is listed");
  assert.match(text, /test_a\.py::test_x/, "the CI test job ran too and its failure is listed");
  const lc = getTask(r.part.id)!.data.leadCi;
  const jobs = (lc.failures ?? []).map((f: any) => f.job);
  assert.ok(jobs.some((j: string) => j.startsWith(PRE_CHECK_JOBS.team)), jobs.join(","));
  assert.ok(jobs.includes("Tests"), jobs.join(","));
});

test("3.4.6 (B4): only a team check failing – the next ci_checks re-runs only the failed checks, then the full run", async () => {
  const r = repoWithChecks("lint346", { lintFails: true });
  const first = await ciChecksForParts(r.part, [r.part]);
  assert.match(first, /E999/);
  const lc = getTask(r.part.id)!.data.leadCi;
  assert.deepEqual(lc.testJobsPassed, ["Tests"], "the test job ran and passed although the lint failed");
  fs.rmSync(path.join(r.repo, "lintbad.txt")); sh(r.repo, "add", "-A"); sh(r.repo, "commit", "-q", "-m", "fix lint");
  const second = await ciChecksForParts(r.part, [getTask(r.part.id)!]);
  assert.match(second, /Only the jobs that failed last time ran/);
  assert.match(second, /PASSED/);
});

test("3.4.6 (B1): the lead's own gaps and criteria without a test that ran keep a PR from going out by itself", () => {
  const s = { ...structuredClone(DEFAULT_SETTINGS) } as Settings;
  s.workflow = { ...s.workflow, evidenceGate: "ask" } as any;
  assert.deepEqual(prEvidenceBlockers({ leadResult: { criteria: [{ criterion: "A", evidence: "tests/test_a.py::test_a passed" }], gaps: [] } }, s), []);
  const gap = prEvidenceBlockers({ leadResult: { criteria: [], gaps: ["NOT PROVEN – ci_checks FAILS in repo"] } }, s);
  assert.equal(gap.length, 1); assert.match(gap[0], /gap the lead reported/);
  const weak = prEvidenceBlockers({ leadResult: { criteria: [{ criterion: "B", evidence: "app/x.py:12 reads the role" }], gaps: [] } }, s);
  assert.match(weak.join(" "), /without a test or check that ran/);
  // the older path (criteria_verify ran) keeps its own rules
  assert.deepEqual(prEvidenceBlockers({ criteriaVerify: { at: "x" }, criteria: [{ text: "A", status: "met" }], leadResult: { gaps: ["x"] } }, s), []);
  assert.equal(criterionProven("ran pytest tests/test_roles.py – 4 passed"), true);
  assert.equal(criterionProven("GET /api/staff returned 200 in the live check"), true);
  assert.equal(criterionProven("not tested – no test database"), false);
  assert.equal(criterionProven(""), false);
});

test("3.4.6 (B5): a helper that must cite tests it ran (criteria, review) gets the repositories' run_tests tools", () => {
  const eff = { ...EFFICIENCY_DEFAULTS, readGuard: true, testBatch: true } as any;
  const a = helperAgents(LEAD_SUBAGENTS, "work", true, { eff, testTools: ["mcp__aiw_compact_1__run_tests", "mcp__aiw_compact_2__run_tests"] });
  for (const [name, x] of Object.entries<any>(a)) {
    if (!x.tools) continue;                      // inherits every tool
    if (x.tools.includes("Bash")) assert.ok(x.tools.includes("mcp__aiw_compact_1__run_tests") && x.tools.includes("mcp__aiw_compact_2__run_tests"), name);
    else assert.ok(!x.tools.some((t: string) => /run_tests/.test(t)), `${name} is read-only`);
  }
});

test("3.4.6 (B3): refreshing an expired PR approval gives each part a new run and closes its old waiting job", () => {
  const lead = createTask({ projectId: "p346", source: "jira", sourceId: "r346-lead", sourceRef: "KAN-3461", title: "t", kind: "assigned", state: "STALE" as any, data: {} });
  db().prepare("UPDATE tasks SET playbook='dev-claude' WHERE id=?").run(lead.id);
  const part = createTask({ projectId: "p346", source: "jira", sourceId: "r346-lead#p", sourceRef: "KAN-3461@p346", title: "t", kind: "part", state: "PART_READY" as any, data: { leadId: lead.id } });
  db().prepare("UPDATE tasks SET playbook='claude-part' WHERE id=?").run(part.id);
  db().prepare("INSERT INTO jobs (id, item_id, type, recipe, state, priority, data, created_at, updated_at) VALUES ('j346', ?, 'build', 'claude-part', 'waiting', 5, '{}', datetime('now'), datetime('now'))").run(part.id);
  const before = getTask(part.id)!.run_no;
  refreshTask(lead.id);
  const after = getTask(part.id)!;
  assert.equal(after.playbook, "claude-part-finish");
  assert.equal(after.run_no, before + 1);
  assert.equal(after.state, "QUEUED");
  const j = db().prepare("SELECT state FROM jobs WHERE id='j346'").get() as any;
  assert.notEqual(j.state, "waiting", "the old waiting job is closed");
});

test("3.4.6 (B6): a ticket asking a question can be paused when it leaves you in Jira", () => {
  assert.equal(canTransition({ state: "NEEDS_INFO" } as Task, "PAUSED"), true);
});

test("3.4.6 (B12): a connector problem also reaches the desktop when one channel is used for everything", () => {
  const s = structuredClone(DEFAULT_SETTINGS) as Settings;
  s.notifications = { ...s.notifications, primary: "teams-personal", exclusive: true } as any;
  assert.deepEqual(channelsFor("connector_problem", s), ["teams-personal", "desktop"]);
  assert.deepEqual(channelsFor("info", s), ["teams-personal"]);
});

test("3.4.6 (B11): the Ticket Lead's steps wait for GitHub (and Figma when the ticket links a design) when they are down", () => {
  const item = { id: "x", state: "QUEUED", title: "t", data: { ticket: { description: "https://www.figma.com/design/abc/x" } } };
  const at = (step: string) => needsOf(item, { type: "build", recipe: "dev-claude", step_index: ["claude_setup", "claude_lead", "claude_handback", "integration_check", "preview"].indexOf(step) } as any);
  assert.ok(at("claude_setup").has("github"));
  assert.ok(at("claude_setup").has("figma"));
  assert.ok(at("claude_lead").has("github"));
});

test("3.4.6 (B13): a CI job whose secret only an action uses still runs here; one whose commands need a secret is named", () => {
  const wf = [
    "name: CI", "on: [pull_request]", "jobs:",
    "  test:", "    name: Tests & Coverage", "    runs-on: ubuntu-latest", "    steps:",
    "      - run: pytest -q", "      - uses: codecov/codecov-action@v4", "        with:", "          token: ${{ secrets.UPLOAD_TOKEN }}",
    "  e2e:", "    name: E2E", "    runs-on: ubuntu-latest", "    env:", "      API_KEY: ${{ secrets.SERVICE_KEY }}", "    steps:", "      - run: npx playwright test",
  ].join("\n");
  const jobs = parseWorkflow("ci.yml", wf);
  const skipped: SkippedCiJob[] = [];
  const local = localCiJobs({ jobs } as any, "python", { withServices: true, skipped });
  assert.deepEqual(local.map((j) => j.job), ["Tests & Coverage"]);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].job, "E2E");
  assert.match(skipped[0].reason, /SERVICE_KEY/);
});

test("3.4.6 (B14): a real test failure that mentions MemoryError is a failure, not an out-of-memory kill", () => {
  assert.equal(killedForMemory("FAILED tests/test_buf.py::test_big - MemoryError\n==== 1 failed, 4 passed ====", 1), false);
  assert.equal(killedForMemory("def test_kill(): assert proc.status == 'Killed'\nAssertionError\n1 failed", 1), false);
  assert.equal(killedForMemory("[gw2] node down: Not properly terminated\nreplacing crashed worker gw2", 1), true);
  assert.equal(killedForMemory("Killed", 1), true);
  assert.equal(killedForMemory("MemoryError", 1), true, "no test failures reported: the run itself ran out of memory");
  assert.equal(killedForMemory("", 137), true);
});

test("3.4.6 (B17): a reference to the team's CLAUDE.md and a product the work is about are not authorship; authorship still is", () => {
  const diff = (line: string) => `+++ b/app/x.py\n+${line}\n`;
  assert.deepEqual(attributionInDiff(diff("    boundary (CLAUDE.md: never expose integer ids).")), []);
  assert.deepEqual(attributionInDiff(diff("see .claude/settings.json")), []);
  assert.equal(attributionInDiff(diff("client = anthropic.Anthropic()")).length, 1, "not allowed unless the work is about it");
  assert.deepEqual(attributionInDiff(diff("client = anthropic.Anthropic()"), { allowNames: true }), []);
  assert.equal(attributionInDiff(diff("# generated by Claude"), { allowNames: true }).length, 1);
  assert.equal(attributionInDiff(diff("Co-Authored-By: Claude <x@y>"), { allowNames: true }).length, 1);
});
