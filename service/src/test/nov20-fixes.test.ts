import { makeRepo, sh, testHome } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, type Settings } from "../core/config.js";
import { createTask, getTask } from "../engine/tasks.js";
import { db } from "../core/db.js";

// 20 Nov: KAN-54's CI fix got stuck because an E2E spec was handed to the unit-test runner; a fix on an open PR was
// pushed after only the quick checks; dependency scans were never run here; and a failed screenshot run left only
// "No PNGs exist" as its reason.

// the TypeScript source (tests run from dist/test)
const src = (rel: string) => fs.readFileSync(fileURLToPath(new URL(`../../src/${rel.replace(/\.js$/, ".ts")}`, import.meta.url)), "utf8");

function frontend(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-runner-"));
  const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  put("package.json", JSON.stringify({ scripts: { test: "vitest run", "test:e2e": "playwright test" } }));
  put("playwright.config.ts", `import { defineConfig } from "@playwright/test";\nexport default defineConfig({ testDir: "./e2e" });\n`);
  put("e2e/smoke/chat-fact-edit.spec.ts", `import { test, expect } from "@playwright/test";\ntest("x", async () => {});\n`);
  put("e2e/helpers/no-import.spec.ts", `test("y", () => {});\n`);
  put("tests/browser/other.spec.ts", `import { test } from '@playwright/test';\n`);
  put("src/chat/fact.test.tsx", `import { describe, it } from "vitest";\n`);
  put("tests/test_api.py", "def test_x():\n    assert True\n");
  return dir;
}

test("1: a browser spec is never handed to the unit-test runner (it belongs to the CI's E2E job)", async () => {
  const { testFilesForRunner, resolvedTestCommand } = await import("../engine/localStack.js");
  const dir = frontend();
  const all = ["e2e/smoke/chat-fact-edit.spec.ts", "e2e/helpers/no-import.spec.ts", "tests/browser/other.spec.ts", "src/chat/fact.test.tsx", "tests/test_api.py"];
  assert.match(resolvedTestCommand(dir, "npm test"), /vitest run/, "npm test → the package.json script it runs");
  assert.deepEqual(testFilesForRunner(dir, all, "npm test"), ["src/chat/fact.test.tsx", "tests/test_api.py"],
    "Playwright specs go – by their import, and by the Playwright config's testDir");
  assert.deepEqual(testFilesForRunner(dir, all, "npm run test:e2e"), all, "a command that IS the browser runner keeps every file");
  assert.deepEqual(testFilesForRunner(dir, all, undefined), all, "no command known: unchanged");
});

test("2: a targeted run that finds no tests is not a failure of the code", async () => {
  const { NO_TESTS_FOUND } = await import("../engine/localStack.js");
  assert.ok(NO_TESTS_FOUND.test("RUN  v4.1.12 C:/x\nNo test files found, exiting with code 1"), "vitest");
  assert.ok(NO_TESTS_FOUND.test("No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0"), "jest");
  assert.ok(NO_TESTS_FOUND.test("===== no tests ran in 0.01s ====="), "pytest");
  assert.ok(!NO_TESTS_FOUND.test("Tests  3 failed | 12 passed"), "a real failure is not mistaken for it");
  const steps = src("engine/steps.js");
  assert.match(steps, /NO_TESTS_FOUND\.test\(r\.output\)[\s\S]{0,200}return once\(\[\]\)/, "falls back to the runner's whole suite");
});

test("3: a dependency scan runs here when the change touches the dependencies; multi-line commands are joined", async () => {
  const { parseWorkflow, localCiJobs, ciNotCheckedLocally, joinContinuations } = await import("../brain/ciPipeline.js");
  const wf = `name: CI
on: [pull_request]
jobs:
  security:
    name: Dependency Vulnerability Scan
    runs-on: ubuntu-latest
    steps:
      - run: pip install uv pip-audit
      - run: |
          uv export --no-dev -o /tmp/requirements.txt
          pip-audit -r /tmp/requirements.txt \\
            --ignore-vuln PYSEC-1
  secret-scan:
    name: Secret Scan
    runs-on: ubuntu-latest
    steps:
      - run: gitleaks detect --source . --redact
`;
  const ci = { files: ["ci.yml"], jobs: parseWorkflow("ci.yml", wf), detectedAt: "" };
  assert.deepEqual(joinContinuations(["a \\", "  b \\", "c", "d"]), ["a b c", "d"]);
  assert.deepEqual(localCiJobs(ci, "py", { changedFiles: ["app/x.py"] }), [], "dependencies unchanged: the scan answers as on the base branch");
  const [j] = localCiJobs(ci, "py", { changedFiles: ["app/x.py", "pyproject.toml"] });
  assert.equal(j.job, "Dependency Vulnerability Scan");
  const tmp = os.tmpdir().replace(/\\/g, "/");
  assert.deepEqual(j.steps.map((s) => s.command), [`uv export --no-dev -o ${tmp}/requirements.txt`, `pip-audit -r ${tmp}/requirements.txt --ignore-vuln PYSEC-1`],
    "continued lines are one command; CI's /tmp is this computer's temp folder");
  assert.deepEqual(ciNotCheckedLocally(ci, ["app/x.py"]), ["Secret Scan"], "an unchanged-dependency scan is not a gap; the secret scan is named");
  assert.deepEqual(ciNotCheckedLocally(ci, ["pyproject.toml"]), ["Secret Scan"], "the scan ran here");
  const steps = src("engine/steps.js");
  assert.match(steps, /scan && environmentFailure\(r\.output\)[\s\S]{0,120}notRun\.push/, "a scanner not installed here is named as not run, never a failure");
});

test("4: a fix on an open PR passes every CI check and the whole suite here before it is pushed", () => {
  const pr = src("engine/prFix.js");
  const gate = pr.slice(pr.indexOf("async fix_gate(ctx)"), pr.indexOf("async fix_publish(ctx)"));
  assert.match(gate, /greenOrFix\(ctx, wt, [^)]*, 2, true\)/, "whole suite + service jobs, with fix rounds");
  assert.ok(gate.indexOf("greenOrFix(") < gate.indexOf("requestApproval("), "checked before you are asked to push");
  assert.match(gate, /personCheckStop\(ctx, wt, g, "Before pushing the fix"\)\)\.result/, "an eval / recorded baseline is a person's call (explained, paused)");
  assert.match(gate, /alreadyRed[\s\S]{0,2000}greenOrFix\(ctx, wt, allChecks, 2, true, \[g\.needsPerson\]\)/,
    "a person's check the PR ALREADY fails does not hold a fix back – every other check still runs, and it is named");
  assert.match(gate, /const codeFix = [\s\S]{0,120}action === "fix"/, "only when the code agent changed code (a formatter's fix is checked by the PR's CI)");
  const steps = src("engine/steps.js");
  assert.match(steps, /changedFiles: prChangedFiles\(ctx, wt\)/, "workflow path filters see the whole PR, not only the fix");
  assert.match(steps, /const whole = scan \|\| \(job\.fixable === "human" && !job\.services\.length\)/, "a person's check that fails on the base branch too is not this change's");
  assert.match(steps, /!fs\.existsSync\(path\.join\(wt, "\.github", "workflows"\)\) \? undefined/, "only the branch's own workflows are CI");
});

test("5: a failed screenshot run says what failed – the browser error, the failed expectation, the backend's error", async () => {
  const { captureEvidence, backendErrors } = await import("../engine/screenshots.js");
  const run = [
    "Running 1 test using 1 worker",
    "PAGEERROR invariant expected layout router to be mounted",
    "  1) .aiw-shots/capture.spec.ts:23:5 › fact edit",
    "    Error: expect(locator).toBeVisible() failed",
    "    Locator: getByRole('button', { name: /^Edit /i }).first()",
    "    Expected: visible",
    "  1 failed",
  ].join("\n");
  const e = captureEvidence(run);
  assert.match(e, /PAGEERROR invariant expected layout router/);
  assert.match(e, /Error: expect\(locator\)\.toBeVisible\(\) failed/);
  assert.match(e, /Locator: getByRole/);
  const log = [
    "INFO:     127.0.0.1 - \"POST /api/v1/buyer/conversations/x/turns HTTP/1.1\" 500",
    "Traceback (most recent call last):",
    "  File \"app/x.py\", line 3, in f",
    "openai.AuthenticationError: Error code: 401 - invalid api key",
    "2026-11-19 [error    ] assistant.turn.failed  error=AuthenticationError",
  ].join("\n");
  const b = backendErrors(log);
  assert.ok(b.some((l) => /^openai\.AuthenticationError/.test(l)), "the traceback's exception line");
  assert.ok(b.some((l) => /assistant\.turn\.failed/.test(l)), "the error log line");
  const shots = src("engine/screenshots.js");
  assert.match(shots, /screenshot: "only-on-failure"/, "Playwright keeps a picture of the page at the failure");
  assert.match(shots, /evidence from the last run/, "the reason quotes the evidence");
  assert.match(src("engine/localStack.js"), /log: \(\) => out\.join\(""\)/, "the live backend's output is kept for the capture");
});

// ================================================================ 20 Nov (2): stacked work, the page at a failure,
// a person's check explained and accepted in one reply, screenshots for PRs that went out without them

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);

test("6: stacked work is compared with the branch it is built on, not the project's base (falls back when that branch is gone)", async () => {
  const { baseBranchOf } = await import("../engine/steps.js");
  const { repo } = makeRepo("stacked");
  sh(repo, "checkout", "-q", "-b", "feat/KAN-1/parent");
  fs.writeFileSync(path.join(repo, "parent.txt"), "x\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "parent");
  sh(repo, "push", "-q", "origin", "feat/KAN-1/parent");
  sh(repo, "checkout", "-q", "main");
  const ctx = (data: Record<string, any>) => ({ project: { id: "p", local: { path: repo }, github: { baseBranch: "main" } }, task: { id: "t", data } }) as any;
  assert.equal(baseBranchOf(ctx({})), "main");
  assert.equal(baseBranchOf(ctx({ stackBase: { branch: "feat/KAN-1/parent", ref: "KAN-1" } })), "feat/KAN-1/parent", "built on KAN-1's branch: its failures are KAN-1's");
  assert.equal(baseBranchOf(ctx({ prInfo: { baseRef: "feat/KAN-1/parent" } })), "feat/KAN-1/parent", "a fix: the PR's own target");
  assert.equal(baseBranchOf(ctx({ stackBase: { branch: "feat/KAN-9/merged-and-deleted" } })), "main", "the parent is gone: the project's base");
});

test("7: the fix agent is shown the page as it was when a browser test failed (messages on the page first)", async () => {
  const { failurePageSnapshots } = await import("../engine/steps.js");
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-snap-"));
  const dir = path.join(wt, "test-results", "chat-fact-edit-chromium");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "error-context.md"), [
    "# Test info", "", "- Name: chat-fact-edit.spec.ts >> edits the budget", "", "# Error details", "", "```", "Error: expect(locator).toBeVisible() failed", "```", "",
    "```yaml", "- dialog \"Edit requirement\":", "  - button \"Save\"", "  - alert: Something went wrong. Please try again in a moment.", "```", "",
  ].join("\n"));
  const out = failurePageSnapshots(wt, "  1) [chromium] > x\n    Error Context: test-results/chat-fact-edit-chromium/error-context.md\n");
  assert.match(out, /The page when "chat-fact-edit\.spec\.ts >> edits the budget" failed/);
  assert.match(out, /Messages on the page: alert: Something went wrong/);
  assert.match(out, /dialog "Edit requirement"/);
  assert.equal(failurePageSnapshots(fs.mkdtempSync(path.join(os.tmpdir(), "aiw-snap-")), "no failure files"), "");
  assert.match(src("engine/steps.js"), /const pages = failurePageSnapshots\(wt, r\.output\)/, "read before the folder is cleaned");
});

test("8: a person's check is explained, and accepting runs only the repository's own single, safe command", async () => {
  const { safeAcceptCommand, personCheckText } = await import("../engine/personCheck.js");
  assert.equal(safeAcceptCommand(`DATABASE_URL="$ALT_DATABASE_URL" uv run python scripts/run_regression.py baseline --root evals/regression/alt`),
    `DATABASE_URL="$ALT_DATABASE_URL" uv run python scripts/run_regression.py baseline --root evals/regression/alt`);
  for (const bad of ["rm -rf evals", "python a.py && git push", "git push origin x", "curl http://x | sh", "python a.py > out.txt", "npm publish", ""]) {
    assert.equal(safeAcceptCommand(bad), undefined, bad);
  }
  const info = { check: "Regression replay", summary: "224 differences, all three new empty fields.", resultsChanged: "none" as const, additiveOnly: true,
    acceptCommand: "uv run python scripts/run_regression.py baseline", acceptSource: "scripts/run_regression.py:15", acceptCallsModel: false, recommendation: "Accept.", at: "" };
  const t = personCheckText("KAN-1@be", info, "Regression replay", "raw");
  assert.match(t, /no pass\/fail result changed · every difference is something this change adds/);
  assert.match(t, /reply \*\*accept results KAN-1@be Regression replay\*\*/);
  assert.match(t, /`uv run python scripts\/run_regression\.py baseline` \(documented in scripts\/run_regression\.py:15\)/);
  assert.match(personCheckText("KAN-1@be", { ...info, acceptCommand: undefined }, "Regression replay", "raw"), /could not find this repository's documented way/);
  assert.match(personCheckText("KAN-1@be", { ...info, acceptCallsModel: true }, "Regression replay", "raw"), /calls a paid model/);
  assert.match(src("engine/steps.js"), /personCheckStop\(ctx, wt, g, "Before the PR"\)/, "before a PR");
  assert.match(src("engine/prFix.js"), /personCheckStop\(ctx, wt, g, "Before pushing the fix"\)/, "before a fix push");
  assert.match(src("engine/prFix.js"), /explainPersonCheck\(ctx, \{ check: c\.name, output: log/, "on an open PR's own CI");
});

test("9: 'accept results <ref> <check>' saves your decision and continues the waiting work", async () => {
  const { acceptResultsReply } = await import("../intake/teamsIntent.js");
  const { repo } = makeRepo("accept");
  upsertProject(normaliseProject({ id: "be", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/be", baseBranch: "main" }, local: { path: repo }, roles: ["backend-developer"] }));
  const info = { check: "Regression replay", summary: "s", resultsChanged: "none", additiveOnly: true, acceptCommand: "python scripts/replay.py baseline", acceptCallsModel: false, recommendation: "", at: "" };
  const t = createTask({ projectId: "be", source: "jira", sourceId: "id-KAN-701", sourceRef: "KAN-701@be", title: "x", kind: "assigned" as any, state: "PAUSED" as any,
    data: { personChecks: { "Regression replay": info }, blocked: { reason: "needs-person-check", check: "Regression replay" } } });
  assert.match(await acceptResultsReply("KAN-701@be", "Something else", "sneha", ""), /No check of KAN-701@be is waiting/);
  const r = await acceptResultsReply("KAN-701@be", "regression replay", "sneha", "");
  assert.match(r, /I run the repository's own `python scripts\/replay\.py baseline` exactly as CI runs it/);
  assert.deepEqual({ ...getTask(t.id)!.data.acceptResults, at: "" }, { check: "Regression replay", command: "python scripts/replay.py baseline", by: "sneha", at: "" });
  const none = createTask({ projectId: "be", source: "jira", sourceId: "id-KAN-702", sourceRef: "KAN-702@be", title: "x", kind: "assigned" as any, state: "PAUSED" as any,
    data: { personChecks: { "Regression replay": { ...info, acceptCommand: undefined } } } });
  assert.match(await acceptResultsReply("KAN-702@be", "", "sneha", ""), /won't guess/);
  assert.equal(getTask(none.id)!.data.acceptResults, undefined, "nothing is run without the repository's own command");
});

test("10: fresh test credentials give every open frontend PR without real screenshots a screenshots job (once); a failed capture is retried", async () => {
  const { queueMissingPrScreenshots } = await import("../engine/screenshots.js");
  const { repo } = makeRepo("web");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "web", scripts: { build: "next build", start: "next start" }, dependencies: { next: "^15" }, devDependencies: { "@playwright/test": "^1" } }));
  upsertProject(normaliseProject({ id: "web", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/web", baseBranch: "main" }, local: { path: repo }, roles: ["frontend-developer"] }));
  const missing = createTask({ projectId: "web", source: "jira", sourceId: "id-KAN-801", sourceRef: "KAN-801@web", title: "x", kind: "assigned" as any, state: "PR_OPEN" as any,
    data: { pr: { number: 110 }, screenshots: { taken: false, reason: "No PNGs exist", pages: [], problems: [], at: "" } } });
  const done = createTask({ projectId: "web", source: "jira", sourceId: "id-KAN-802", sourceRef: "KAN-802@web", title: "x", kind: "assigned" as any, state: "PR_OPEN" as any,
    data: { pr: { number: 111 }, screenshots: { taken: true, pages: [{ name: "a", route: "/", state: "" }], problems: [], at: "" } } });
  assert.deepEqual(queueMissingPrScreenshots("test credentials arrived"), ["KAN-801@web"], "only the PR without real screenshots");
  assert.deepEqual(queueMissingPrScreenshots("again"), [], "not twice");
  const jobs = db().prepare("SELECT type, recipe FROM jobs WHERE item_id=?").all(missing.id) as any[];
  assert.deepEqual(jobs.map((j) => `${j.type}/${j.recipe}`), ["screenshots/pr_screenshots"]);
  assert.deepEqual(queueMissingPrScreenshots("asked", done.id), ["KAN-802@web"], "named: taken again on request");
  const qa = src("engine/qaCredentials.js");
  assert.match(qa, /\["qa-login", "screenshots"\]\.includes\(t\.data\?\.blocked\?\.reason\)/, "a failed capture is retried with the new keys");
  assert.match(qa, /queueMissingPrScreenshots\("test credentials arrived"\)/);
  assert.ok(fs.existsSync(fileURLToPath(new URL("../../recipes/pr_screenshots.yaml", import.meta.url))), "the job's recipe");
});

test("11: screenshots refreshed on an open PR show the WHOLE PR's change and are saved where the PR text is built from", () => {
  const shots = src("engine/screenshots.js");
  const fn = shots.slice(shots.indexOf("export async function refreshPrScreenshots"), shots.indexOf("export async function prScreenshotsStep"));
  assert.match(fn, /\["merge-base", "HEAD", b\.sha\]/, "from where the PR's branch left its base, not the fix's start");
  assert.match(fn, /shotCtx\.save = \(patch\) => \{ mergeData\(item\.id, patch\)/, "saved on the ticket, not only the job");
  assert.match(fn, /withScreenshots\(getTask\(item\.id\) \?\? item/);
});

test("12: the frontend's own API address in its .env files is pointed at the live local backend for the build and the run", async () => {
  const { localApiOverrides } = await import("../engine/localStack.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-fe-env-"));
  fs.writeFileSync(path.join(dir, ".env"), "NEXT_PUBLIC_API_BASE_URL=http://localhost:8001/api/v1\nMINIO_ORIGIN=http://localhost:9000\nNEXT_PUBLIC_SITE=https://example.com\n");
  fs.writeFileSync(path.join(dir, ".env.local"), "VITE_BACKEND_URL=http://127.0.0.1:8000\nNEXT_PUBLIC_COGNITO_URL=http://localhost:9229/api\n");
  assert.deepEqual(localApiOverrides(dir, "http://127.0.0.1:56041"), {
    NEXT_PUBLIC_API_BASE_URL: "http://127.0.0.1:56041/api/v1",
    VITE_BACKEND_URL: "http://127.0.0.1:56041",
  }, "API addresses on this computer only – storage, sign-in and public sites are left alone");
  assert.match(src("engine/localStack.js"), /Object\.assign\(env, localApiOverrides\(frontend\.local\.path, stack\.origin\)\)/);
});

test("13: a picture the screenshot agent rejected never counts as taken", () => {
  const shots = src("engine/screenshots.js");
  assert.match(shots, /if \(p\?\.ok !== false\) continue;[\s\S]{0,200}rejected\.add/, "pages it marked bad");
  assert.match(shots, /if \(allBad\) \{ for \(const f of pngs\) rejected\.add\(f\); pages\.splice\(0\); \}/, "its problems say none show the change");
  const re = /(do(es)?n['’]?t|do(es)? not|never|neither|none of them)\s+(show|render|display)[^.]{0,80}(change|changed|new|feature|ui)|error (state|screen)s? (instead|not)/i;
  assert.ok(re.test("Both PNGs were taken and aren't blank, but neither shows the changed UI (the requirement summary)"), "20 Nov's own words");
  assert.ok(!re.test("Both pictures show the changed Need Summary with its Edit button."));
});

test("14: failures are compared at the commit the work is built on (stacked work sits on an older commit of its parent)", () => {
  const steps = src("engine/steps.js");
  assert.match(steps, /baseFailures\(ctx, job, si, wt\)/);
  assert.match(steps, /\["merge-base", "HEAD", base\.sha\][\s\S]{0,120}base = \{ sha: mb \}/);
});

/** A minimal ZIP (stored or deflated entries) – what GitHub's artifact download gives. */
async function makeZip(files: { name: string; text: string; deflate?: boolean }[]): Promise<Buffer> {
  const zlib = await import("node:zlib");
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0;
  for (const f of files) {
    const raw = Buffer.from(f.text, "utf8");
    const data = f.deflate ? zlib.deflateRawSync(raw) : raw;
    const name = Buffer.from(f.name, "utf8");
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(f.deflate ? 8 : 0, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(f.deflate ? 8 : 0, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, data); centrals.push(ch, name); offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test("15: a CI run's uploaded report is read (zip, in memory) and a long report is grouped so every kind of difference is seen", async () => {
  const { readZipTexts } = await import("../core/zip.js");
  const { reportDigest } = await import("../engine/personCheck.js");
  const zip = await makeZip([{ name: "20261119_ci.md", text: "# Regression report\n", deflate: true }, { name: "raw.bin", text: "x" }, { name: "r.json", text: "{\"a\":1}" }]);
  assert.deepEqual(readZipTexts(zip, /\.(md|json)$/i).map((e) => [e.name, e.text]), [["20261119_ci.md", "# Regression report\n"], ["r.json", "{\"a\":1}"]]);
  assert.deepEqual(readZipTexts(Buffer.from("not a zip")), [], "never throws");
  const rows = (n: number, p: string, b: string, a: string) => Array.from({ length: n }, (_, i) => `| \`turns[${i}].outcome.${p}\` | ${b} | ${a} |`).join("\n");
  const report = ["# Regression report — ci", "- Passing: baseline 7 -> now 7", "| Scenario | Baseline | Now |", "|---|---|---|", "| ALT-01 | FAIL | FAIL |", "", "| Path | Baseline | Now |", "|---|---|---|",
    rows(166, "brief.lines[0].edit_reason", "<absent>", "null"), rows(29, "edit_result", "<absent>", "null"), rows(29, "suggestions", "<absent>", "[]"), "x".repeat(200_000)].join("\n");
  const d = reportDigest(report);
  assert.ok(d.length < 8000, "small enough to read");
  assert.match(d, /grouped \(224 rows, 3 kinds\)/);
  assert.match(d, /- 166× `turns\[\]\.outcome\.brief\.lines\[\]\.edit_reason`: <absent> → null/);
  assert.match(d, /- 29× `turns\[\]\.outcome\.suggestions`: <absent> → \[\]/);
  assert.ok(!/ALT-01`?:/.test(d), "a summary table is not a difference");
  assert.match(src("connectors/github.js"), /async checkReports\(repo, check\)/);
  assert.match(src("engine/prFix.js"), /gh\.checkReports\?\.\(f\.repo, c\)[\s\S]{0,200}reportDigest/, "an open PR's check is explained from its report");
});

// ================================================================ 20 Nov (3): recorded results are part of the plan

test("16: the plan names the recorded-results checks its files can change (read from the repository's own workflows)", async () => {
  const { recordedChecksFor, recordedChecksPlanStep } = await import("../engine/personCheck.js");
  const { withRecordedChecks, planDetails } = await import("../engine/steps.js");
  const { repo } = makeRepo("evals");
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "evals.yml"), [
    "name: AI evals", "on:", "  pull_request:", "    paths: [\"app/components/ai_engine/**\", \"evals/**\"]", "jobs:",
    "  replay:", "    name: Regression replay (synthetic catalogue)", "    runs-on: ubuntu-latest", "    steps:",
    "      - run: python scripts/run_regression.py replay --label ci",
  ].join("\n"));
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:", "  lint:", "    name: Lint", "    runs-on: ubuntu-latest", "    steps:", "      - run: ruff check .",
  ].join("\n"));
  const project = { id: "be", local: { path: repo } };
  const rc = await recordedChecksFor(project, ["app/components/ai_engine/domain/turn_types.py", "tests/ai_engine/test_x.py"]);
  assert.deepEqual(rc.map((r) => r.check), ["Regression replay (synthetic catalogue)"], "the replay only – not lint");
  assert.match(rc[0].why, /turn_types\.py/);
  assert.deepEqual(await recordedChecksFor(project, ["app/components/buyer/api.py"]), [], "outside the workflow's paths");
  assert.deepEqual(await recordedChecksFor(project, ["evals/README.md", "app/components/ai_engine/tests/test_a.py"]), [], "docs and tests do not change recorded results");
  assert.match(recordedChecksPlanStep(rc), /only ADDS to their results \(no pass\/fail changes\), the new expected results are re-recorded .* when you approve it; anything else stops and asks you/);
  const plan = await withRecordedChecks({ summary: "s", steps: ["a"], files: ["app/components/ai_engine/domain/turn_types.py"] }, [{ project: project as any, files: ["app/components/ai_engine/domain/turn_types.py"] }]);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.recordedChecks[0].check, "Regression replay (synthetic catalogue)");
  const same = { summary: "s", steps: [], files: ["app/components/buyer/api.py"] };
  assert.equal(await withRecordedChecks(same, [{ project: project as any, files: same.files }]), same, "nothing to add: the same plan");
  const shown = planDetails({ id: "t", project_id: "be", data: { plan } } as any);
  assert.match(shown, /🧾 Recorded results this change can alter[\s\S]*"Regression replay \(synthetic catalogue\)" \(be\)/);
});

test("17: only a PLANNED check whose new results only add (no pass/fail change, the repository's own command) goes with the PR approval", async () => {
  const { acceptableWithPr, plannedRecordedCheck } = await import("../engine/personCheck.js");
  const ok = { check: "R", summary: "s", resultsChanged: "none" as const, additiveOnly: true, acceptCommand: "python x.py baseline", acceptCallsModel: false, recommendation: "", at: "" };
  assert.equal(acceptableWithPr(ok), true);
  assert.equal(acceptableWithPr({ ...ok, resultsChanged: "some" }), false, "a verdict flipped: you look first");
  assert.equal(acceptableWithPr({ ...ok, resultsChanged: "unknown" }), false);
  assert.equal(acceptableWithPr({ ...ok, additiveOnly: false }), false, "existing values changed");
  assert.equal(acceptableWithPr({ ...ok, acceptCommand: undefined }), false);
  assert.equal(acceptableWithPr({ ...ok, acceptCallsModel: true }), false, "a paid model: a person runs it");
  const { repo } = makeRepo("planned");
  upsertProject(normaliseProject({ id: "pbe", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/pbe", baseBranch: "main" }, local: { path: repo }, roles: ["backend-developer"] }));
  const lead = createTask({ projectId: "pbe", source: "jira", sourceId: "id-KAN-901", sourceRef: "KAN-901", title: "x", kind: "assigned" as any, state: "RUNNING" as any,
    data: { plan: { recordedChecks: [{ repo: "pbe", check: "Regression replay", why: "" }] } } });
  const part = createTask({ projectId: "pbe", source: "jira", sourceId: "id-KAN-901@pbe", sourceRef: "KAN-901@pbe", title: "x", kind: "assigned" as any, state: "RUNNING" as any, data: { leadId: lead.id } });
  assert.equal(plannedRecordedCheck(part.id, "regression replay"), true, "named in its ticket's plan");
  assert.equal(plannedRecordedCheck(part.id, "Golden files"), false, "not planned: it stops and asks");
});

test("18: approving the PR re-records the planned results just before the push – and that one commit is not 'changed after approval'", async () => {
  const { onlyAcceptedSinceApproval } = await import("../engine/personCheck.js");
  const { repo } = makeRepo("approved");
  const head = sh(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "baseline.json"), "{}\n"); sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "re-record");
  const after = sh(repo, "rev-parse", "HEAD");
  assert.equal(onlyAcceptedSinceApproval({ data: { acceptWithPrDone: { from: head, to: after } } } as any, head, repo), true);
  assert.equal(onlyAcceptedSinceApproval({ data: {} } as any, head, repo), false, "no recorded re-record: a real change after approval");
  assert.equal(onlyAcceptedSinceApproval({ data: { acceptWithPrDone: { from: "0".repeat(40), to: after } } } as any, head, repo), false, "approved a different commit");
  const steps = src("engine/steps.js");
  const pre = steps.slice(steps.indexOf("async prepublish(ctx)"), steps.indexOf("async report(ctx)"));
  assert.match(pre, /plannedRecordedCheck\(ctx\.task\.id, check\)[\s\S]{0,400}acceptableWithPr\(info\)[\s\S]{0,900}greenOrFix\(ctx, wt, finalCheck, fixRoundsFor\(ctx\.settings\), true, withPr\)/, "every other check must still pass");
  const pub = steps.slice(steps.indexOf("  async publish(ctx)"), steps.indexOf("G.pushBranch(wt, repo, ctx.task.branch!"));
  assert.match(pub, /onlyAcceptedSinceApproval\(ctx\.task, a\.head_sha, wt\)/);
  assert.match(pub, /acceptWithPrNow\(ctx, wt, a\.approver/, "before the push");
  const parts = steps.slice(steps.indexOf("async publish_parts(ctx)"), steps.indexOf("F9: every repository is pushed BEFORE"));
  assert.match(parts, /onlyAcceptedSinceApproval\(part, b\.headSha, part\.worktree\)/);
  assert.match(parts, /acceptWithPrNow\(partCtx, it\.part\.worktree!, a\.approver/);
});

test("19: the files an accept command rewrote keep their full names (20 Nov: 'vals/regression/…'), and your decision survives a failed attempt", async () => {
  const { rewrittenFiles } = await import("../engine/personCheck.js");
  const { repo } = makeRepo("rewritten");
  fs.mkdirSync(path.join(repo, "evals", "regression", "alt", "baseline"), { recursive: true });
  fs.writeFileSync(path.join(repo, "evals", "regression", "alt", "baseline", "ALT-01.json"), "{}\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "baseline");
  fs.writeFileSync(path.join(repo, "evals", "regression", "alt", "baseline", "ALT-01.json"), "{\"edit_result\":null}\n");
  fs.writeFileSync(path.join(repo, "evals", "regression", "alt", "baseline", "ALT-12.json"), "{}\n");
  fs.mkdirSync(path.join(repo, "evals", "regression", "alt", "reports"), { recursive: true });
  fs.writeFileSync(path.join(repo, "evals", "regression", "alt", "reports", "run.md"), "# report\n");
  assert.deepEqual(rewrittenFiles(repo).sort(), ["evals/regression/alt/baseline/ALT-01.json", "evals/regression/alt/baseline/ALT-12.json"],
    "full paths; a new file beside a rewritten one counts; the run's report elsewhere does not");
  const pc = src("engine/personCheck.js");
  assert.ok(!/l\.slice\(3\)/.test(pc), "no fixed-position slicing of git status lines");
  assert.match(pc, /\} catch \(e: any\) \{\s*\/\/ a clear reason for you/, "an error becomes a reason, not a crashed step");
  const pr = src("engine/prFix.js");
  assert.ok(pr.indexOf("acceptResultsHere(ctx, wt, i.check!") < pr.indexOf("mergeData(ctx.task.id, { acceptResults: null })"), "cleared after the attempt");
});

// ================================================================ 20 Nov (4): the Python environment the lockfile asks for

test("20: a branch's Python code runs with the environment ITS lockfile asks for – stale or missing means not used", async () => {
  const { lockedEnvFor, lockedPython, useLockedPython } = await import("../engine/localStack.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-lock-"));
  fs.writeFileSync(path.join(dir, "pyproject.toml"), "[project]\nname='x'\ndependencies=['openai>=3.26']\n");
  fs.writeFileSync(path.join(dir, "uv.lock"), "[[package]]\nname = \"openai\"\nversion = \"3.48.0\"\n");
  assert.equal(lockedPython(dir), undefined, "not built yet");
  const e = lockedEnvFor(dir)!;
  fs.mkdirSync(path.dirname(e.python), { recursive: true });
  fs.writeFileSync(e.python, "");
  assert.equal(lockedPython(dir), undefined, "no marker: not trusted");
  fs.writeFileSync(path.join(e.envDir, ".aiw-lock"), e.key);
  assert.equal(lockedPython(dir), e.python);
  assert.ok(e.envDir.startsWith(path.join(testHome, "envs")), "the plugin's own folder – never the developer's .venv");
  // the configured command names the main clone's old environment: pointed at the branch's
  const q = `"${e.python}"`;
  assert.equal(useLockedPython(`"D:\\New folder\\be\\.venv-local\\Scripts\\python.exe" -m pytest -q`, dir), `${q} -m pytest -q`);
  assert.equal(useLockedPython(".venv/bin/python -m pytest", dir), `${q} -m pytest`);
  assert.equal(useLockedPython("python -m pytest tests/x.py", dir), `${q} -m pytest tests/x.py`);
  assert.equal(useLockedPython("npm test", dir), "npm test", "not a Python command");
  // the lockfile changes (a dependency bump on the branch): that environment no longer counts
  fs.writeFileSync(path.join(dir, "uv.lock"), "[[package]]\nname = \"openai\"\nversion = \"3.50.0\"\n");
  assert.equal(lockedPython(dir), undefined, "a different lockfile needs its own environment");
  assert.equal(useLockedPython("python -m pytest", dir), "python -m pytest");
  assert.equal(lockedPython(fs.mkdtempSync(path.join(os.tmpdir(), "aiw-nolock-"))), undefined, "no uv.lock: the project's own environment as before");
});

test("21: everything that runs a branch's Python builds its lockfile environment first; a backend error keeps where it happened", async () => {
  const ls = src("engine/localStack.js");
  const start = ls.slice(ls.indexOf("export async function startBackend"), ls.indexOf("// ------------------------------------------------------------------ the demo account"));
  assert.ok(start.indexOf("await ensureLockedEnv(wt)") > 0 && start.indexOf("await ensureLockedEnv(wt)") < start.indexOf("fill(prof.start, repo, port, wt)"), "the live backend: built, then started with it");
  assert.match(ls, /"\$\{uv\}" sync --frozen --no-install-project/, "exactly the lockfile, the project's code from the folder");
  const steps = src("engine/steps.js");
  assert.match(steps, /await ensureLockedEnv\(wt\);\s*cmd = useLockedPython\(cmd, wt\);/, "tests");
  assert.match(steps, /localCiJobs\(ci, lockedPython\(wt\) \?\? findPython/, "CI checks");
  assert.match(steps, /return out \? useLockedPython\(out, ctx\.task\.worktree/, "the coding agent's own test command");
  assert.match(src("engine/personCheck.js"), /await ensureLockedEnv\(wt\);[\s\S]{0,200}lockedPython\(wt\)/, "accepting recorded results");
  const { backendErrors } = await import("../engine/screenshots.js");
  const log = [
    "Traceback (most recent call last):",
    '  File "C:\\Users\\Arun\\.ai-workforce\\worktrees\\nue-backend\\t-api\\app\\infra\\llm\\decisions_client.py", line 88, in classify',
    '  File "C:\\x\\.venv-local\\Lib\\site-packages\\openai\\_client.py", line 10, in __getattr__',
    "AttributeError: 'AsyncOpenAI' object has no attribute 'decisions'",
  ].join("\n");
  assert.deepEqual(backendErrors(log), ["AttributeError: 'AsyncOpenAI' object has no attribute 'decisions' – at app/infra/llm/decisions_client.py:88 (classify)"],
    "the repository's own frame, not the package's");
});

// ================================================================ 20 Nov (5): the live app's database and sign-in

test("22: a branch that adds migrations runs the live app on a temporary database with them (the CI's database image), never migrating the .env one", async () => {
  const { branchAddsMigrations, ciDatabaseImage } = await import("../engine/localStack.js");
  const { repo } = makeRepo("migr");
  const project = { id: "migr", local: { path: repo }, github: { baseBranch: "main" } } as any;
  sh(repo, "push", "-q", "origin", "main");
  sh(repo, "checkout", "-q", "-b", "feat/x");
  fs.writeFileSync(path.join(repo, "app.py"), "x = 1\n"); sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "code only");
  assert.equal(branchAddsMigrations(project, repo), false, "no new migration: the .env database is fine");
  fs.mkdirSync(path.join(repo, "alembic", "versions"), { recursive: true });
  fs.writeFileSync(path.join(repo, "alembic", "versions", "0106_ai_fact_changes.py"), "def upgrade(): pass\n"); sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "migration");
  assert.equal(branchAddsMigrations(project, repo), true, "a new table the shared database has not got");
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:", "  tests:", "    name: Tests", "    runs-on: ubuntu-latest",
    "    services:", "      postgres:", "        image: pgvector/pgvector:pg16", "        ports: [\"5432:5432\"]", "      redis:", "        image: redis:7",
    "    steps:", "      - run: pytest",
  ].join("\n"));
  assert.equal(ciDatabaseImage(project, "postgres"), "pgvector/pgvector:pg16", "the image CI uses (with the vector extension)");
  assert.equal(ciDatabaseImage(project, "mysql"), undefined);
  const ls = src("engine/localStack.js");
  // the .env database is used only when the branch adds no migrations (and, since 2.2, only when the live database is "env")
  assert.match(ls, /ownDb = !!prof\.migrate && branchAddsMigrations\(project, wt\);[\s\S]{0,600}?if \(envDb && !ownDb && !wantTemp && await loginWorks/);
});

test("23: the live app signs in fresh for every run – a saved refresh token is never reused; a temporary database gets a throwaway account", () => {
  const qs = src("engine/qaSession.js");
  assert.match(qs, /const saved = opts\.fresh && account \? undefined : savedSession\(frontend\.id\);/, "fresh: no saved session, no renewal with its refresh token");
  assert.match(qs, /if \(!opts\.fresh\) saveSession\(frontend\.id, s\.access, s\.refresh\)/, "a fresh session is not saved for reuse");
  assert.match(qs, /const put = \(k: `qa\.\$\{string\}`, v: string\) => \{ if \(keep\) setSecret\(k, v\); \};/, "a throwaway account is never saved");
  assert.match(qs, /made: \{ email, password, totp: totpSecret \}/, "kept in memory for this run's renewals");
  const ls = src("engine/localStack.js");
  // 21 Nov: a temporary database tries the kept account first. 23 Nov: a new account is also made when the kept one's
  // authenticator is still refused after a fresh-code retry (it belongs to another identity pool), and the new account
  // is kept – no throwaway users filling the pool
  assert.match(ls, /const codeMismatch = !!failed && \/authenticator code\/i\.test\(failed\.reason\)/);
  // 3.2.1: the sign-up also gets the folder the running backend's code is in (stack.dir)
  assert.match(ls, /createDemoAccount\(frontend, backend, api, \{ keep: true, codeDir: stack\.dir \}\)/);
  assert.match(ls, /getSession\(frontend, backend, api, account, \{ fresh: true \}\)/);
  assert.match(ls, /const renew = async \(\) => \{[\s\S]{0,200}getSession\(frontend, backend, api, signIn, \{ fresh: true, totp: totpSecret \}\)/);
  assert.match(src("engine/screenshots.js"), /if \(round > 1\) await live\?\.renew\?\.\(\);/, "before every later browser run");
});
