import { testHome, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { healthOptions, durationSeconds } from "../brain/ciPipeline.js";
import { healthWaitSeconds, waitHealthy, setHealthReader } from "../engine/localStack.js";
import { capTestWorkers, killedForMemory, testWorkers } from "../engine/machine.js";
import { onlyNonCodeChanges, rememberLoosePass, passedBeforeNonCodeChanges } from "../git/cmdCache.js";
import { isJunkFile, serviceUnreachable, excludeTestOutputs, ciChecksForParts } from "../engine/steps.js";
import { wholeSuiteRun, leadGuard, shellSegments } from "../agents/leadHooks.js";
import { leadToolNames, leadToolHandlers, LEAD_TOOLS_RULE } from "../agents/tools/leadTools.js";
import { LEAD_SYSTEM, LEAD_TOOLS_BY_MODE } from "../engine/steps/claudeLead.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { writeForTeams, setWriter, shortNote, SOURCE_TALK, WRITER_SYSTEM } from "../messenger/writer.js";
import { looksLikeQuestion } from "../conductor/sessionRoute.js";
import { isAskQuestion } from "../chat/askDesk.js";
import { dashboardLinkText } from "../knowledge/pluginHandbook.js";
import { pickNextToMerge } from "../engine/steps/close.js";
import { paths } from "../core/paths.js";

// 2.6.7 (26 Nov, KAN-90): the whole backend suite was started 7 times (1 finished), the plugin re-ran 33 CI jobs, ClamAV
// paused the ticket twice although clamd only needed time; Teams answered a busy ticket's question 87 minutes late, the
// writer said "the facts give no…", a merge notice named the merged ticket as next, and "dashboard url" got no address.

const git = (cwd: string, ...a: string[]) => sh(cwd, ...a);
function tmpRepo(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "aiw267-"));
  git(d, "init", "-q");
  git(d, "config", "user.email", "t@example.com");
  git(d, "config", "user.name", "T");
  fs.writeFileSync(path.join(d, "app.py"), "x = 1\n");
  fs.writeFileSync(path.join(d, ".gitignore"), "node_modules/\n");
  git(d, "add", "-A");
  git(d, "commit", "-qm", "init");
  return d;
}

// ------------------------------------------------------------------ CI services: the workflow's own health check

test("2.6.7: a service's --health-* options are read from the workflow (nothing else from options)", () => {
  const opts = `--health-cmd "clamdscan --ping 1"\n--health-interval 10s\n--health-timeout 10s\n--health-retries 30\n--health-start-period 120s --privileged -v /:/host`;
  assert.deepEqual(healthOptions(opts), ["--health-cmd", "clamdscan --ping 1", "--health-interval", "10s", "--health-timeout", "10s", "--health-retries", "30", "--health-start-period", "120s"]);
  assert.deepEqual(healthOptions(undefined), []);
  assert.equal(durationSeconds("1m30s"), 90);
  assert.equal(durationSeconds("500ms"), 0.5);
  // GitHub's rule: start period + retries × (interval + timeout) – ClamAV gets its 12 minutes, capped at 15
  assert.equal(healthWaitSeconds(healthOptions(opts)), 720);
  assert.equal(healthWaitSeconds([]), 180);
  assert.equal(healthWaitSeconds(["--health-retries", "1000", "--health-interval", "60s"]), 900);
});

test("2.6.7: the job waits for 'healthy'; 'unhealthy' or a vanished container is not ready (left to GitHub CI)", async () => {
  const seen: string[] = ["starting", "starting", "healthy"];
  setHealthReader(() => seen.shift() ?? "healthy");
  await waitHealthy("c1", ["--health-cmd", "x"], "clamav", 1);
  setHealthReader(() => "unhealthy");
  await assert.rejects(waitHealthy("c2", ["--health-cmd", "x"], "clamav (clamav/clamav:stable)", 1), (e: any) => e.notReady === true && /not healthy.*GitHub CI runs this job/.test(e.message));
  setHealthReader(() => "gone");
  await assert.rejects(waitHealthy("c3", ["--health-cmd", "x"], "svc", 1), (e: any) => e.notReady === true);
  setHealthReader(undefined);
});

test("2.6.7: tests that could not connect to a job's service are recognised", () => {
  assert.match(serviceUnreachable("E   ConnectionRefusedError: [Errno 111] Connection refused\nFAILED"), /ConnectionRefusedError/);
  assert.match(serviceUnreachable("Error: connect ECONNREFUSED 127.0.0.1:3310"), /ECONNREFUSED/);
  assert.equal(serviceUnreachable("AssertionError: expected 2 findings, got 1"), "");
});

// ------------------------------------------------------------------ workers and memory kills

test("2.6.7: CI test commands get parallel workers that fit the free memory; a memory kill is recognised", () => {
  assert.deepEqual(capTestWorkers("python -m pytest -n 8 --cov=app", 1), { command: "python -m pytest -n 1 --cov=app", env: { PYTEST_XDIST_AUTO_NUM_WORKERS: "1" } });
  assert.equal(capTestWorkers("pytest -n auto tests", 2).command, "pytest -n 2 tests");
  assert.equal(capTestWorkers("pytest -n 1 tests", 4).command, "pytest -n 1 tests", "fewer workers than allowed stay");
  assert.equal(capTestWorkers("npx vitest run --maxWorkers=50%", 2).command, "npx vitest run --maxWorkers=2");
  assert.equal(capTestWorkers("npm run test", 2).command, "npm run test");
  const GB = 1024 ** 3;
  assert.equal(testWorkers(2 * GB, 12), 1);
  assert.equal(killedForMemory("", 137), true);
  assert.equal(killedForMemory("[gw3] node down: Not properly terminated\nreplacing crashed worker gw3", 1), true);
  assert.equal(killedForMemory("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", 134), true);
  assert.equal(killedForMemory("3 failed, 120 passed", 1), false);
});

// ------------------------------------------------------------------ a pass survives commits that change no code

test("2.6.7: only docs, junk removals and (for test jobs) .gitignore count as no code change", () => {
  assert.equal(isJunkFile("cov-data-clamav"), true);
  assert.equal(isJunkFile(".coverage.shard1"), true);
  assert.equal(isJunkFile("app/coverage_data.py"), false);
  assert.equal(onlyNonCodeChanges("D\tcov-data-clamav", false, isJunkFile), true);
  assert.equal(onlyNonCodeChanges("D\tapp/models.py", false, isJunkFile), false, "a deleted source file is a code change");
  assert.equal(onlyNonCodeChanges("M\t.gitignore\nM\tREADME.md\nA\tdocs/notes.md", false, isJunkFile), true);
  assert.equal(onlyNonCodeChanges("M\t.gitignore", true, isJunkFile), false, "linters read .gitignore");
  assert.equal(onlyNonCodeChanges("M\tapp/x.py", false, isJunkFile), false);
  assert.equal(onlyNonCodeChanges("", false, isJunkFile), true);
});

test("2.6.7: a CI command that passed is reused after a .gitignore commit, not after a code commit", () => {
  const d = tmpRepo();
  const cmd = "python -m pytest -q", env = { CI: "true" };
  rememberLoosePass(cmd, d, env);
  assert.ok(passedBeforeNonCodeChanges(cmd, d, env), "same commit");
  fs.appendFileSync(path.join(d, ".gitignore"), "cov-data-*\n");
  git(d, "commit", "-qam", "ignore coverage data");
  assert.ok(passedBeforeNonCodeChanges(cmd, d, env), "a test job does not read .gitignore");
  assert.equal(passedBeforeNonCodeChanges(cmd, d, env, { ignoreAware: true }), undefined, "a lint job does");
  assert.equal(passedBeforeNonCodeChanges("python -m pytest -x", d, env), undefined, "another command");
  fs.writeFileSync(path.join(d, "app.py"), "x = 2\n");
  assert.equal(passedBeforeNonCodeChanges(cmd, d, env), undefined, "uncommitted work");
  git(d, "commit", "-qam", "code");
  assert.equal(passedBeforeNonCodeChanges(cmd, d, env), undefined, "a code commit");
});

test("2.6.7: test output is excluded locally (.git/info/exclude), never in the team's .gitignore", () => {
  const d = tmpRepo();
  excludeTestOutputs(d);
  excludeTestOutputs(d);   // once only
  const ex = fs.readFileSync(path.join(d, ".git", "info", "exclude"), "utf8");
  assert.equal(ex.split(/\r?\n/).filter((l) => l === "cov-data*").length, 1);
  fs.writeFileSync(path.join(d, "cov-data-clamav"), "sqlite");
  fs.writeFileSync(path.join(d, ".coverage"), "sqlite");
  assert.equal(git(d, "status", "--porcelain"), "", "git add -A can no longer pick them up");
  assert.doesNotMatch(fs.readFileSync(path.join(d, ".gitignore"), "utf8"), /cov-data/);
});

// ------------------------------------------------------------------ the whole suite runs once, through ci_checks

const guard = (command: string, on = true) => leadGuard("Bash", { command }, { worktrees: ["C:/w"], wholeSuiteGuard: on });

test("2.6.7: the real KAN-90 whole-suite commands are refused; targeted runs, lint and builds are not", () => {
  for (const c of [
    `. /c/x/kan90_env.sh && "$PY" -m pytest tests/ai_engine tests/buyer tests/core -n 2 -p no:cacheprovider`,
    `. /c/x/kan90_env.sh && export COVERAGE_FILE=/c/x/kan90.coverage && "$PY" -m pytest $(head -60 /c/x/files.txt) -q`,
    `PY="/d/New folder/nue-marketplace-backend/.venv/Scripts/python.exe" && "$PY" -m pytest tests/ --cov=app -n 8`,
    "npm run test:coverage",
    "npm test",
    "npx vitest run",
    "npx playwright test",
    "uv run pytest",
    "go test ./...",
  ]) { const r = guard(c); assert.equal(r.allow, false, c); assert.match((r as any).reason, /ci_checks/); }
  for (const c of [
    `"$PY" -m pytest tests/buyer/test_blueprint_findings_route.py -n 2`,
    "timeout 500 python -m pytest tests/ai_engine/test_traceable_findings.py tests/ai_engine/test_blueprint_builder.py",
    "pytest -k lens_findings",
    "python -m pytest tests/ai_engine",
    "npx vitest run src/features/blueprint/__tests__/api.get-finding.test.ts",
    "npx vitest run src/features/blueprint",
    "npm run test -- src/features/blueprint/components/__tests__/lens-panel.test.tsx",
    "npx playwright test e2e/smoke/blueprint-findings.spec.ts e2e/smoke/blueprint-lenses.spec.ts",
    "npm run lint && npm run typecheck && npm run format:check",
    "npm run build",
    "ruff check . && mypy app/",
    "git status",
  ]) assert.equal(guard(c).allow, true, c);
  assert.equal(guard("npm test", false).allow, true, "without the guard (chat turns, old sessions) nothing changes");
  assert.equal(wholeSuiteRun(shellSegments("python -m pytest --lf")[0]), "");
  // the compact run_tests tool: the whole command without files is refused, with files it runs
  assert.equal(leadGuard("mcp__aiw_compact_1__run_tests", {}, { worktrees: [], wholeSuiteGuard: true }).allow, false);
  assert.equal(leadGuard("mcp__aiw_compact_1__run_tests", { files: ["tests/a_test.py"] }, { worktrees: [], wholeSuiteGuard: true }).allow, true);
});

test("2.6.7: the lead has ci_checks (work and fix turns); the prompts say the whole suite runs only there", async () => {
  assert.ok(leadToolNames().some((n) => n.endsWith("__ci_checks")));
  assert.ok(LEAD_TOOLS_BY_MODE.fix!.includes("ci_checks"));
  assert.ok(!LEAD_TOOLS_BY_MODE.chat!.includes("ci_checks"));
  // 3.5: quick checks here, the whole suite on GitHub's CI after the PR (localCi "full" adds FULL_CI_RULE)
  assert.match(LEAD_SYSTEM, /ci_checks per repository \(minutes\).*Never the whole suite here: GitHub CI runs it on the PR/);
  assert.match(LEAD_SYSTEM, /ci_checks passes in every changed repository/);
  assert.match(LEAD_TOOLS_RULE, /ci_checks: quick checks on committed code.*the full CI runs on GitHub after the PR/);
  for (const n of ["backend-dev", "frontend-dev"]) if (LEAD_SUBAGENTS[n]) assert.match(LEAD_SUBAGENTS[n].prompt, /Never the whole suite/);
  const holder: any = {};
  const none = leadToolHandlers({ taskId: "t", itemId: "t", holder });
  assert.match((await none.ci_checks({})).content.at(-1)!.text, /not available/);
  let asked: string | undefined = "unset";
  const h = leadToolHandlers({ taskId: "t", itemId: "t", holder, ciChecks: async (repo) => { asked = repo; return "ci_checks: PASSED"; } });
  assert.match((await h.ci_checks({ repo: "nue-backend" })).content.at(-1)!.text, /PASSED/);
  assert.equal(asked, "nue-backend");
});

test("2.6.7: ci_checks names a wrong repository and refuses uncommitted work (CI runs committed code)", async () => {
  const d = tmpRepo();
  const part: any = { id: "p1", project_id: "nue-backend", worktree: d, data: {} };
  assert.match(await ciChecksForParts(part, [part], "frontend"), /No repository "frontend".*nue-backend/);
  fs.writeFileSync(path.join(d, "app.py"), "x = 3\n");
  const r = await ciChecksForParts(part, [part]);
  assert.match(r, /NOT PASSED/);
  assert.match(r, /No project settings|uncommitted changes – commit first/);
});

// ------------------------------------------------------------------ Teams

test("2.6.7: a busy ticket's question is answered at once; instructions still go to its session", () => {
  const q = "At what time can i expect kan 90 will complete its implementation and raise the prs?";
  assert.equal(looksLikeQuestion(q), true);
  assert.equal(isAskQuestion(q, ["KAN-90"]), true, "the desk takes it before the session (live state)");
  assert.equal(looksLikeQuestion("kan 90?"), true);
  assert.equal(looksLikeQuestion("can you also handle the empty state?"), false);
  assert.equal(looksLikeQuestion("use the validator instead"), false);
});

test("2.6.7: the writer never talks about 'the facts'; one-line replies are sent as they are", async () => {
  assert.match(WRITER_SYSTEM, /first person/);
  assert.ok(SOURCE_TALK.test("The facts give no completion time for KAN-90."));
  assert.ok(SOURCE_TALK.test("The system reports that KAN-54 (PR #149) is the next one to merge."));
  assert.ok(!SOURCE_TALK.test("KAN-90 is building; I'll tell you when the PR is up."));
  assert.equal(shortNote("💬 Asked KAN-90's session – it will answer here."), true);
  let calls = 0;
  setWriter(async () => { calls++; return "x"; });
  assert.equal(await writeForTeams({ facts: "💬 Asked KAN-90's session – it will answer here.", ownerMessage: "kan 90?" }), undefined);
  assert.equal(calls, 0, "no model call for a one-line note");
  const answers = ["**Summary:** The facts give no completion time for **KAN-90**.", "**Summary:** **KAN-90** has no finish time yet; I passed your question to its session."];
  setWriter(async () => answers.shift());
  assert.match((await writeForTeams({ facts: "KAN-90 is building.\nNo estimate yet.", ownerMessage: "when will KAN-90 finish?" }))!, /no finish time yet/);
  setWriter(async () => "The system reports nothing more.");
  assert.equal(await writeForTeams({ facts: "KAN-90 is building.\nNo estimate yet.", ownerMessage: "when?" }), undefined, "still talking about its input: the original is sent");
  setWriter(undefined);
});

test("2.6.7: 'next to merge' is never the merged ticket's own lead or its own PR", () => {
  const items: Record<string, any> = {
    part: { state: "MERGED", data: { leadId: "lead", pr: { repo: "be", num: 177 } } },
    lead: { state: "PR_OPEN", data: { pr: { repo: "be", num: 177 } } },
    twin: { state: "PR_OPEN", data: { pr: { repo: "be", num: 177 } } },
    other: { state: "PR_OPEN", data: { pr: { repo: "fe", num: 134 } } },
  };
  const prOf = (x: any) => x?.data?.pr;
  assert.equal(pickNextToMerge(["part", "lead", "twin", "other"], "part", items.part, (id) => items[id], prOf), "other");
  assert.equal(pickNextToMerge(["part", "lead"], "part", items.part, (id) => items[id], prOf), undefined, "nothing else waits");
});

test("2.6.7: 'give me the dashboard url' gets this computer's live address, never the sign-in token", () => {
  assert.ok(testHome);
  fs.mkdirSync(path.dirname(paths.runtime()), { recursive: true });
  fs.writeFileSync(paths.runtime(), JSON.stringify({ pid: 1, port: 4321, token: "SECRET-TOKEN" }));
  const t = dashboardLinkText();
  assert.match(t, /http:\/\/127\.0\.0\.1:4321\//);
  assert.doesNotMatch(t, /SECRET-TOKEN|\?t=/);
  fs.rmSync(paths.runtime(), { force: true });
  assert.match(dashboardLinkText(), /service is not running/);
});
