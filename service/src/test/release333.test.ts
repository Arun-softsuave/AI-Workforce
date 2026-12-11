import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { createTask, getTask } from "../engine/tasks.js";
import { ciChecksForParts, fixAllText } from "../engine/steps.js";
import { failedOnlyCommand, failingTests, ciFailuresText, ciFailuresDoc, type CiFailure } from "../engine/ciFailures.js";
import { agentWatchdog } from "../agents/runner.js";
import { CiRuns, madeProgress, LEAD_SYSTEM, LEAD_TOOLS_BY_MODE, FULL_CI_RULE } from "../engine/steps/claudeLead.js";
import { leadGuard, busyTouched } from "../agents/leadHooks.js";
import { leadToolHandlers, leadToolNames } from "../agents/tools/leadTools.js";
import { serviceAlive, setCommandLineReaderForTests } from "../core/runtime.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 3.3.3 (8 Dec, KAN-141): ci_checks stopped at the first failing CI job, so one change's 120 + 1 + 3 failures surfaced one
// CI run at a time (6 runs of 16–90 minutes) and the helpers hunted the rest folder by folder; the 3-hour limit then
// stopped the lead twice while it waited inside ci_checks. Generic workflows and folders only – no project names.

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings);

const PYTEST_FAIL = (n: string) => [
  `FAILED tests/test_part${n}.py::test_first - AssertionError: part ${n} broke`,
  `FAILED tests/test_part${n}.py::test_second[case-a] - AssertionError: part ${n} broke again`,
  `======== 2 failed, 3 passed in 0.12s ========`,
].join("\n");

/** A repository whose CI has a lint job and a 3-combination test matrix; the feature branch breaks lint and 2 combinations. */
function brokenRepo(name: string) {
  const { repo } = makeRepo(name);
  upsertProject(normaliseProject({ id: name, local: { path: repo }, github: { repo: `acme/${name}`, baseBranch: "main" }, roles: ["backend-developer"] } as any));
  const ranLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiw333-")), "ran.txt");
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:",
    "  lint:", "    name: Lint", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", "      - run: node lint.js",
    "  test:", "    name: Tests (${{ matrix.name }})", "    runs-on: ubuntu-latest", "    strategy:", "      fail-fast: false", "      matrix:", "        include:",
    "          - { name: \"one\", n: \"1\" }", "          - { name: \"two\", n: \"2\" }", "          - { name: \"three\", n: \"3\" }",
    // a runner script named "pytest": read as a test job, and its failed_only command gets the node ids
    "    steps:", "      - uses: actions/checkout@v4", "      - run: node pytest ${{ matrix.n }}", "",
  ].join("\n"));
  fs.writeFileSync(path.join(repo, "lint.js"), "const fs=require('fs');if(fs.existsSync('broken.txt')){console.log('src/app.ts:1:1: error  Missing semicolon  semi');process.exit(1)}console.log('lint ok')\n");
  fs.writeFileSync(path.join(repo, "pytest"), [
    "const fs=require('fs');const n=process.argv[2];const only=process.argv.slice(3);",
    `fs.appendFileSync(${JSON.stringify(ranLog)}, n+(only.length?' only:'+only.join(','):'')+'\\n');`,
    "if(fs.existsSync('broken.txt')&&(n==='1'||n==='2')){",
    `  const all=${JSON.stringify(PYTEST_FAIL("N"))}.split('N').join(n).split('\\n');`,
    "  console.log(only.length?all.filter((l)=>!l.startsWith('FAILED')||only.some((o)=>l.includes(o))).join('\\n'):all.join('\\n'));process.exit(1)}",
    "console.log('======== 5 passed in 0.10s ========')",
  ].join("\n"));
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", `feat/${name}`);
  fs.writeFileSync(path.join(repo, "broken.txt"), "x\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const ref = `KAN-33${name.length}`;
  const part = createTask({ projectId: name, source: "jira", sourceId: `r333-${name}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: ref, title: ref }, baseSha: base } });
  db().prepare("UPDATE tasks SET worktree = ?, branch = ? WHERE id = ?").run(repo, `feat/${name}`, part.id);
  const ran = () => (fs.existsSync(ranLog) ? fs.readFileSync(ranLog, "utf8").trim().split(/\r?\n/) : []);
  return { repo, part: getTask(part.id)!, ran, clearRan: () => { try { fs.rmSync(ranLog); } catch { /* none */ } } };
}

test("3.3.3: ci_checks runs EVERY CI job and lists every failure – lint and both failing combinations, the third still ran", async () => {
  const r = brokenRepo("all333");
  const text = await ciChecksForParts(r.part, [r.part]);
  assert.match(text, /NOT PASSED/);
  assert.match(text, /3 CI jobs fail \(\d+ failing tests?\)/);
  for (const j of ["Lint", "Tests (one)", "Tests (two)"]) assert.ok(text.includes(`"${j}"`), `${j} is listed`);
  assert.ok(!/"Tests \(three\)" fails/.test(text));
  assert.ok(r.ran().some((l) => l.startsWith("3")), "the job after the failing ones still ran");
  assert.match(text, /Fix ALL of it in ONE round/);
  assert.ok(!/the jobs that passed are reused/.test(text), "no promise of reuse after a code change");
  // the complete list, one section per job, every test id
  const file = /Every failing test, by job and file: (.+?\.md)/.exec(text)?.[1];
  assert.ok(file && fs.existsSync(file), "the full list is written");
  const doc = fs.readFileSync(file!, "utf8");
  for (const id of ["tests/test_part1.py::test_first", "tests/test_part1.py::test_second[case-a]", "tests/test_part2.py::test_first", "tests/test_part2.py::test_second[case-a]"]) assert.ok(doc.includes(id), id);
  assert.match(doc, /## Lint/);
  // saved for the next run: the failed jobs first, and failed_only
  const ci = getTask(r.part.id)!.data.leadCi;
  assert.deepEqual([...ci.failedJobs].sort(), ["Lint", "Tests (one)", "Tests (two)"]);
});

test("3.3.3: failed_only re-runs only the failed tests with each job's own command; then the full run puts the failed jobs first", async () => {
  const r = brokenRepo("only333");
  await ciChecksForParts(r.part, [r.part]);
  r.clearRan();
  const only = await ciChecksForParts(r.part, [r.part], undefined, { failedOnly: true });
  assert.match(only, /still failing \(only the tests that failed before were run\)/);
  const lines = r.ran();
  assert.ok(lines.length === 2 && lines.every((l) => /^([12]) only:tests\/test_part\1\.py::test_first,tests\/test_part\1\.py::test_second\[case-a\]$/.test(l)), lines.join(" | "));
  assert.ok(!lines.some((l) => l.startsWith("3")), "a job that passed is not run by failed_only");
  // fixed: failed_only passes, and says to run the full ci_checks once
  sh(r.repo, "rm", "-q", "broken.txt"); sh(r.repo, "commit", "-q", "-m", "fix");
  const green = await ciChecksForParts(getTask(r.part.id)!, [getTask(r.part.id)!], undefined, { failedOnly: true });
  assert.match(green, /now PASS – now run ci_checks once \(the full run/);
  assert.match(green, /ci_checks: PASSED/);
  assert.notEqual(getTask(r.part.id)!.data.leadCi.ok, true, "failed_only is never recorded as the CI jobs' pass");
  r.clearRan();
  const full = await ciChecksForParts(getTask(r.part.id)!, [getTask(r.part.id)!]);
  assert.match(full, /ci_checks: PASSED/);
  assert.ok(r.ran()[0]?.startsWith("1") || r.ran()[0]?.startsWith("2"), `a job that failed before ran first: ${r.ran().join(",")}`);
  assert.equal(getTask(r.part.id)!.data.leadCi.ok, true);
});

test("3.3.3: failed_only commands – pytest node ids, other runners' files (after -- for npm), unknown → the whole job", () => {
  const tests = failingTests(PYTEST_FAIL("7"));
  assert.deepEqual(tests.map((t) => t.file), ["tests/test_part7.py", "tests/test_part7.py"]);
  assert.equal(failedOnlyCommand("py -m pytest -n 2 -m 'not slow'", tests), `py -m pytest -n 2 -m 'not slow' tests/test_part7.py::test_first "tests/test_part7.py::test_second[case-a]"`);
  const many = Array.from({ length: 400 }, (_, i) => ({ id: `tests/test_long_module_name_${i % 3}.py::test_a_long_test_name_${i}`, file: `tests/test_long_module_name_${i % 3}.py` }));
  assert.equal(failedOnlyCommand("pytest -q", many), "pytest -q tests/test_long_module_name_0.py tests/test_long_module_name_1.py tests/test_long_module_name_2.py", "too long for one command line: their files");
  assert.equal(failedOnlyCommand("npm test", [{ id: "adds", file: "src/a.test.ts" }, { id: "subtracts", file: "src/a.test.ts" }]), "npm test -- src/a.test.ts");
  assert.equal(failedOnlyCommand("npx vitest run", [{ id: "x", file: "src/b.spec.tsx" }]), "npx vitest run src/b.spec.tsx");
  assert.equal(failedOnlyCommand("npm test", [{ id: "something broke" }]), undefined, "no file named: the whole job");
  assert.equal(failedOnlyCommand("pytest", []), undefined);
});

test("3.3.3: the failure text shares its space across every job and points at the complete list", () => {
  const f = (job: string, n: number): CiFailure => ({ job, step: 0, command: "pytest", text: `CI check "${job}" fails\n${"x".repeat(5000)}`, tests: Array.from({ length: n }, (_, i) => ({ id: `t${i}` })) });
  const all = [f("A", 120), f("B", 1), f("C", 3)];
  const text = ciFailuresText(all, 6000, "/tmp/list.md");
  assert.match(text, /^3 CI jobs fail \(124 failing tests\): "A", "B", "C"/);
  for (const j of ["A", "B", "C"]) assert.ok(text.includes(`CI check "${j}" fails`), j);
  assert.ok(text.length < 7000);
  assert.match(fixAllText(all, text, false), /every CI job ran\. Fix ALL of it in ONE round.*failed_only/s);
  assert.match(fixAllText([{ ...f("E", 1), person: true }], "x", false), /person's check/);
  assert.match(ciFailuresDoc("repo", "abcdef123", all), /## B/);
});

test("3.3.3: the watchdog does not count time inside the plugin's own tools; a time-limit stop continues only with new commits", async () => {
  const ctrl = new AbortController();
  const w = agentWatchdog(ctrl, 10_000, 120);
  w.pause();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(ctrl.signal.aborted, false, "paused: the limit does not run");
  w.resume();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(ctrl.signal.aborted, true);
  assert.equal(w.reason, "max");
  w.stop();
  // nested pauses (a background run and a foreground one) resume only when both ended
  const c2 = new AbortController();
  const w2 = agentWatchdog(c2, 10_000, 80);
  w2.pause(); w2.pause(); w2.resume();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(c2.signal.aborted, false);
  w2.resume();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(c2.signal.aborted, true);
  w2.stop();
  assert.equal(madeProgress(["a", "b"], ["a", "c"]), true);
  assert.equal(madeProgress(["a", "b"], ["a", "b"]), false, "no new commit: stops for the user");
  assert.equal(madeProgress(["a"], [""]), false);
});

test("3.3.3: while ci_checks runs, its repository takes no edit or commit; a second start and finish wait", async () => {
  const wtA = path.join(os.tmpdir(), "wt-a"), wtB = path.join(os.tmpdir(), "wt-b");
  const runs = new CiRuns();
  const k = runs.start([wtA]);
  assert.deepEqual(runs.clash([wtA, wtB]), [wtA]);
  const ctx = { worktrees: [wtA, wtB], ciBusy: () => runs.busy() };
  assert.equal(leadGuard("Edit", { file_path: path.join(wtA, "src", "x.ts"), new_string: "y" }, ctx).allow, false);
  assert.equal(leadGuard("Edit", { file_path: "src/x.ts", new_string: "y" }, ctx).allow, false, "a relative path is in the first worktree");
  assert.equal(leadGuard("Edit", { file_path: path.join(wtB, "src", "x.ts"), new_string: "y" }, ctx).allow, true, "the other repository is free");
  assert.equal(leadGuard("Bash", { command: `git -C ${wtA.replace(/\\/g, "/")} commit -qm "x"` }, ctx).allow, false);
  assert.equal(leadGuard("Bash", { command: `cd ${wtB} && git add -A && git commit -qm "y"` }, ctx).allow, true);
  assert.equal(leadGuard("Bash", { command: "git status && git log -3" }, ctx).allow, true, "reading is fine");
  assert.deepEqual(busyTouched("git commit -m x", [wtA, wtB], [wtA]), [wtA], "no folder named: the session's own (first) worktree");
  runs.end(k);
  assert.equal(leadGuard("Edit", { file_path: path.join(wtA, "src", "x.ts"), new_string: "y" }, ctx).allow, true, "free again when it ends");
  // the tools: failed_only / background reach the session; finish waits for a running check
  const asked: any[] = [];
  const holder: any = {};
  const h = leadToolHandlers({ taskId: "t", itemId: "t", holder, ciChecks: async (repo, o) => { asked.push({ repo, ...o }); return "ok"; }, ciChecksResult: () => "the result", ciRunning: () => [wtA] });
  await h.ci_checks({ repo: "api", failed_only: true, background: true });
  assert.deepEqual(asked[0], { repo: "api", failedOnly: true, background: true });
  assert.equal((await h.ci_checks_result({})).content.at(-1)!.text, "the result");
  assert.match((await h.finish({ summary: "done" })).content.at(-1)!.text, /still running/);
  assert.equal(holder.outcome, undefined);
  assert.ok(leadToolNames().some((n) => n.endsWith("__ci_checks_result")));
  assert.ok(LEAD_TOOLS_BY_MODE.fix!.includes("ci_checks_result"));
  // 3.5: the one-round rule with failed_only is the full mode's (FULL_CI_RULE); quick: one round, then ci_checks again
  assert.match(FULL_CI_RULE, /fix ALL it lists in one round, then failed_only, then a full run/);
  assert.match(LEAD_SYSTEM, /ci_checks per repository \(minutes\) – fix ALL it lists in one round/);
});

test("3.3.3: a lock pid is the service only when that pid runs the service (a reboot can reuse the pid)", () => {
  const me = process.pid;
  setCommandLineReaderForTests(() => "C:\\Program Files\\SomeApp\\other.exe --background");
  assert.equal(serviceAlive(me), false, "another program has the old pid: take over");
  setCommandLineReaderForTests(() => "\"C:\\Program Files\\nodejs\\node.exe\" D:\\x\\service\\dist\\daemon\\main.js");
  assert.equal(serviceAlive(me), true);
  setCommandLineReaderForTests(() => undefined);
  assert.equal(serviceAlive(me), true, "unreadable: treated as the service (the old, safe behaviour)");
  setCommandLineReaderForTests(null);
  assert.equal(serviceAlive(0), false);
});
