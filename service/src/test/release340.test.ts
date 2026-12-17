import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { createTask, getTask, mergeData } from "../engine/tasks.js";
import { ciChecksForParts, suiteCoveredByCi, suiteTimeoutMs, timedOutText, setCiJobMinLimitForTests } from "../engine/steps.js";
import { ciJobMinutes, recordJobMinutes, expectedMinutes } from "../engine/ciTimings.js";
import { finishGate } from "../engine/steps/claudeLead.js";
import { leadToolHandlers } from "../agents/tools/leadTools.js";
import { runCommand } from "../git/git.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 3.4.0 (9 Dec, KAN-141): the pre-PR check ran the whole suite again after every CI test job had passed, with a 30-minute
// limit the suite had outgrown – six runs killed with 0 failed tests, each read as "Tests fail", three fix rounds, "Stuck".
// The lead also finished with a failing CI test. Generic repositories and commands only – no project names.

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings);

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("3.4.0: a command stopped by its time limit says so, and everything it started is stopped too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw340-"));
  // a parent that starts a long-running child (like a test runner's workers) and never ends
  fs.writeFileSync(path.join(dir, "parent.js"), [
    "const cp=require('child_process');",
    "const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});",
    "require('fs').writeFileSync('child.pid',String(c.pid));",
    "console.log('started');setInterval(()=>{},1000);",
  ].join("\n"));
  const r = await runCommand("node parent.js", dir, 2500);
  assert.equal(r.timedOut, true);
  assert.equal(r.code, 124);
  assert.match(r.output, /stopped: no result after \d+ min – the time limit/);
  const pid = Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8"));
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { gone = !alive(pid); if (!gone) await wait(250); }
  assert.ok(gone, "the child process was stopped with its parent");
  // an ordinary failure is not a timeout
  const f = await runCommand(`node -e "process.exit(3)"`, dir, 60_000);
  assert.equal(f.code, 3);
  assert.equal(f.timedOut, undefined);
  assert.match(timedOutText("The whole test suite", r.output), /time limit.*unproven, not a failure of the code/);
});

test("3.4.0: the whole suite's limit comes from the CI test jobs' recorded minutes (30–180 min), a targeted run keeps 30", () => {
  const id = `proj340-${Date.now()}`;
  assert.equal(suiteTimeoutMs({ id }, true), 30 * 60_000, "no recorded times: 30 min");
  recordJobMinutes(id, "Tests (one)", 20, true);
  recordJobMinutes(id, "Tests (two)", 22, true);
  recordJobMinutes(id, "Lint", 9, false);
  assert.equal(suiteTimeoutMs({ id }, true), Math.round(42 * 1.5) * 60_000, "test jobs only, x1.5");
  assert.equal(suiteTimeoutMs({ id }, false), 30 * 60_000);
  for (let i = 0; i < 6; i++) recordJobMinutes(id, "Tests (big)", 200, true);
  assert.equal(suiteTimeoutMs({ id }, true), 180 * 60_000, "capped at 180");
  // the median of the last 5 runs
  for (const m of [10, 50, 12, 11, 13]) recordJobMinutes(id, "Tests (median)", m, true);
  assert.equal(ciJobMinutes(id)["Tests (median)"].minutes, 12);
  assert.equal(ciJobMinutes(id)["Tests (median)"].runs.length, 5);
  assert.ok((expectedMinutes(id, ["Lint", "Tests (one)"]) ?? 0) === 29);
});

test("3.4.0: the whole suite is not run again when this check's CI test jobs passed on this code", () => {
  assert.equal(suiteCoveredByCi({ ok: true, testJobsPassed: ["Tests (one)"] }), true);
  assert.equal(suiteCoveredByCi({ ok: true, testJobsPassed: [] }), false, "no test job proved anything");
  assert.equal(suiteCoveredByCi({ ok: true, testJobsPassed: ["Tests (one)"], timedOut: ["Tests (two)"] }), false, "a job stopped by its limit proves nothing");
  assert.equal(suiteCoveredByCi({ ok: false, testJobsPassed: ["Tests (one)"] }), false);
});

/** A repository whose CI has a lint job and a test job; `slow` makes the test job outlive its limit. */
function repoWithCi(name: string, opts: { slow?: boolean; failing?: boolean } = {}) {
  const { repo } = makeRepo(name);
  upsertProject(normaliseProject({ id: name, local: { path: repo }, github: { repo: `acme/${name}`, baseBranch: "main" }, roles: ["backend-developer"] } as any));
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:",
    "  lint:", "    name: Lint", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: node lint.js",
    "  test:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: node pytest", "",
  ].join("\n"));
  fs.writeFileSync(path.join(repo, "lint.js"), "console.log('lint ok')\n");
  fs.writeFileSync(path.join(repo, "pytest"), [
    "const fs=require('fs');",
    opts.slow ? "setInterval(()=>{},1000);" : "",
    "if(fs.existsSync('broken.txt')){console.log('FAILED tests/test_a.py::test_x - AssertionError: broke');console.log('==== 1 failed, 2 passed in 0.1s ====');process.exit(1)}",
    "if(!" + JSON.stringify(!!opts.slow) + ")console.log('==== 3 passed in 0.1s ====')",
  ].join("\n"));
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", `feat/${name}`);
  fs.writeFileSync(path.join(repo, "feature.txt"), "work\n");
  if (opts.failing) fs.writeFileSync(path.join(repo, "broken.txt"), "x\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const ref = `KAN-34${name.length}`;
  const part = createTask({ projectId: name, source: "jira", sourceId: `r340-${name}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: ref, title: ref }, baseSha: base } });
  db().prepare("UPDATE tasks SET worktree = ?, branch = ? WHERE id = ?").run(repo, `feat/${name}`, part.id);
  return { repo, part: getTask(part.id)! };
}

test("3.4.0: a CI test job stopped by its time limit is 'unproven' – never a failure, never a fix list", async () => {
  setCiJobMinLimitForTests(2500);
  try {
    const r = repoWithCi("slow340", { slow: true });
    const text = await ciChecksForParts(r.part, [r.part]);
    assert.ok(!/FAILS/.test(text), "no failure");
    assert.match(text, /Tests \(stopped by its time limit after \d+ min before it finished – unproven, not a failure of the change/);
    assert.match(text, /NO TEST JOB RAN on this computer/);
    const lc = getTask(r.part.id)!.data.leadCi;
    assert.deepEqual(lc.timedOut, ["Tests"]);
    assert.deepEqual(lc.testJobsPassed, []);
    assert.equal(lc.testJobsTotal, 1);
  } finally { setCiJobMinLimitForTests(null); }
});

test("3.4.0: ci_checks records which test jobs passed (by job kind, any runner) and how long each job took", async () => {
  const r = repoWithCi("pass340");
  const text = await ciChecksForParts(r.part, [r.part]);
  assert.match(text, /ci_checks: PASSED/);
  const lc = getTask(r.part.id)!.data.leadCi;
  assert.deepEqual(lc.testJobsPassed, ["Tests"]);
  assert.equal(lc.testJobsTotal, 1);
  assert.ok(ciJobMinutes("pass340")["Tests"], "the test job's minutes are recorded");
  assert.equal(ciJobMinutes("pass340")["Tests"].test, true);
  assert.equal(ciJobMinutes("pass340")["Lint"].test, false);
});

test("3.4.0: finish is refused until ci_checks passed on every changed repository's current commit – a third refusal asks the person (3.7)", async () => {
  const ok = repoWithCi("gateok340");
  const bad = repoWithCi("gatebad340", { failing: true });
  const lead = createTask({ projectId: "gateok340", source: "jira", sourceId: "r340-lead", sourceRef: "KAN-340", title: "KAN-340", kind: "assigned", state: "RUNNING" as any, data: {} });
  // nothing ran yet
  let g = finishGate(lead.id, [ok.part, bad.part]);
  assert.match(g.refuse ?? "", /gateok340: ci_checks has not run on its current commit/);
  await ciChecksForParts(lead, [ok.part, bad.part]);
  g = finishGate(lead.id, [ok.part, bad.part]);
  assert.ok(!/gateok340/.test(g.refuse ?? ""), "the passing repository is fine");
  assert.match(g.refuse ?? "", /gatebad340: ci_checks FAILS \(1 job, 1 failing tests: Tests\)/);
  assert.match(g.refuse ?? "", /ask_user/);
  // through the tool: refused, and the third identical refusal lets finish through with the gap recorded
  mergeData(lead.id, { finishGate: null });   // the direct calls above counted too
  const holder: any = {};
  const h = leadToolHandlers({ taskId: lead.id, itemId: lead.id, holder, agentLabel: "lead", ciProof: () => finishGate(lead.id, [ok.part, bad.part]) } as any);
  const first = await h.finish({ summary: "done" });
  assert.match(JSON.stringify(first), /Not yet – the CI is not proven/);
  assert.match(JSON.stringify(await h.finish({ summary: "done" })), /Not yet/);
  // 3.7 (G-21): the third identical refusal no longer lets the work through – the lead must ask the person
  const third = await h.finish({ summary: "done" });
  assert.match(JSON.stringify(third), /Still not proven after 3 tries/);
  assert.match(JSON.stringify(third), /ask_user/);
  assert.equal(holder.outcome, undefined, "nothing recorded as finished");
  // a new commit after a pass: ci_checks must run again
  fs.writeFileSync(path.join(ok.repo, "more.txt"), "more\n"); sh(ok.repo, "add", "-A"); sh(ok.repo, "commit", "-q", "-m", "more");
  mergeData(bad.part.id, { leadCi: { ...getTask(bad.part.id)!.data.leadCi, ok: true, failures: [], testJobsPassed: ["Tests"] } });
  g = finishGate(lead.id, [ok.part, bad.part]);
  assert.match(g.refuse ?? "", /gateok340: ci_checks has not run on its current commit/);
});

test("3.4.0: finish passes – with the gap named – when the CI has no test job or none could run here", () => {
  const { repo } = makeRepo("notest340");
  fs.writeFileSync(path.join(repo, "x.txt"), "x\n"); sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "x");
  const head = sh(repo, "rev-parse", "HEAD");
  const base = sh(repo, "rev-parse", "HEAD~1");
  const p = createTask({ projectId: "notest340", source: "jira", sourceId: "r340-nt", sourceRef: "KAN-3401", title: "t", kind: "assigned", state: "RUNNING" as any, data: { baseSha: base, leadCi: { ok: true, head, testJobsPassed: [], testJobsTotal: 0 } } });
  db().prepare("UPDATE tasks SET worktree = ? WHERE id = ?").run(repo, p.id);
  const lead = createTask({ projectId: "notest340", source: "jira", sourceId: "r340-ntl", sourceRef: "KAN-3402", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
  let g = finishGate(lead.id, [getTask(p.id)!]);
  assert.equal(g.refuse, undefined);
  assert.match(g.gaps.join("\n"), /its CI has no test job/);
  mergeData(p.id, { leadCi: { ok: true, head, testJobsPassed: [], testJobsTotal: 2, timedOut: ["Tests (a)"] } });
  g = finishGate(lead.id, [getTask(p.id)!]);
  assert.equal(g.refuse, undefined);
  assert.match(g.gaps.join("\n"), /no CI test job could run on this computer \(stopped before finishing – time limit or memory: Tests \(a\)\)/);
});

// ---------------------------------------------------------------- 3.4.1: the order of work, enforced in code

test("3.4.1: after a failing ci_checks a full run is refused until failed_only passed – the second refusal on the same commit runs anyway", async () => {
  const r = repoWithCi("order341", { failing: true });
  const lead = createTask({ projectId: "order341", source: "jira", sourceId: "r341-lead", sourceRef: "KAN-3411", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
  let text = await ciChecksForParts(lead, [r.part]);
  assert.match(text, /FAILS/);
  // the lead asks for a full run again: refused, it is told to run failed_only
  text = await ciChecksForParts(lead, [getTask(r.part.id)!]);
  assert.match(text, /Not run yet: the last ci_checks here failed \("Tests"\)\. Run ci_checks with failed_only first/);
  // the fix, then failed_only passes, then the full run is allowed
  fs.rmSync(path.join(r.repo, "broken.txt")); sh(r.repo, "add", "-A"); sh(r.repo, "commit", "-q", "-m", "fix");
  text = await ciChecksForParts(lead, [getTask(r.part.id)!]);
  assert.match(text, /Run ci_checks with failed_only first/, "a new commit: still failed_only first");
  text = await ciChecksForParts(lead, [getTask(r.part.id)!], undefined, { failedOnly: true });
  assert.match(text, /now PASS/);
  text = await ciChecksForParts(lead, [getTask(r.part.id)!]);
  assert.match(text, /ci_checks: PASSED/);
  // never a loop: a second refusal on the same commit runs the full check
  const loop = repoWithCi("loop341", { failing: true });
  await ciChecksForParts(lead, [loop.part]);
  assert.match(await ciChecksForParts(lead, [getTask(loop.part.id)!]), /failed_only first/);
  assert.match(await ciChecksForParts(lead, [getTask(loop.part.id)!]), /FAILS/, "the second time it runs");
});

test("3.4.1: a full ci_checks brings in the latest base first; a conflict goes back to the lead and nothing is resolved for it", async () => {
  const r = repoWithCi("sync341");
  const lead = createTask({ projectId: "sync341", source: "jira", sourceId: "r341-sl", sourceRef: "KAN-3412", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
  // the base moves on: another change lands on main
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "aiw341-"));
  const origin = sh(r.repo, "remote", "get-url", "origin");
  sh(other, "clone", "-q", origin, "c"); const c = path.join(other, "c");
  sh(c, "config", "user.email", "t@example.com"); sh(c, "config", "user.name", "t");
  fs.writeFileSync(path.join(c, "landed.txt"), "from main\n"); sh(c, "add", "-A"); sh(c, "commit", "-q", "-m", "landed"); sh(c, "push", "-q", "origin", "HEAD:main");
  let text = await ciChecksForParts(lead, [r.part]);
  assert.match(text, /Brought in the latest main first/);
  assert.ok(fs.existsSync(path.join(r.repo, "landed.txt")), "the base's change is in the branch");
  assert.equal(getTask(r.part.id)!.data.baseSha, sh(c, "rev-parse", "HEAD"));
  // a conflicting change on main: the merge is undone and the lead gets the files
  fs.writeFileSync(path.join(c, "feature.txt"), "main's version\n"); sh(c, "add", "-A"); sh(c, "commit", "-q", "-m", "clash"); sh(c, "push", "-q", "origin", "HEAD:main");
  const head = sh(r.repo, "rev-parse", "HEAD");
  text = await ciChecksForParts(lead, [getTask(r.part.id)!]);
  assert.match(text, /Not run: the latest main conflicts with this branch in feature\.txt/);
  assert.equal(sh(r.repo, "rev-parse", "HEAD"), head, "the branch is as it was");
  assert.equal(sh(r.repo, "status", "--porcelain"), "", "no half-done merge");
});

test("3.4.2 review: a failing failed_only run does not unlock the full run on the same commit", async () => {
  const r = repoWithCi("fo342", { failing: true });
  const lead = createTask({ projectId: "fo342", source: "jira", sourceId: "r342-fo", sourceRef: "KAN-3421", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
  await ciChecksForParts(lead, [r.part]);
  fs.writeFileSync(path.join(r.repo, "note.md"), "still broken\n"); sh(r.repo, "add", "-A"); sh(r.repo, "commit", "-q", "-m", "try");
  assert.match(await ciChecksForParts(lead, [getTask(r.part.id)!], undefined, { failedOnly: true }), /still failing/);
  assert.match(await ciChecksForParts(lead, [getTask(r.part.id)!]), /Run ci_checks with failed_only first/, "still failing: not yet");
});
