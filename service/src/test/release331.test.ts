import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { matrixCombos, withMatrix, parseWorkflow, localCiJobs, ciNotCheckedLocally, quotesForShell, type SkippedCiJob } from "../brain/ciPipeline.js";
import { lockedEnvFor, setPythonModuleProbeForTests } from "../engine/localStack.js";
import { fillPython, missingModule } from "../agents/tools/compact.js";
import { ciOutputFiles, TEST_OUTPUT_EXCLUDES } from "../engine/steps.js";

// 3.3.1 (8 Dec, KAN-141): (1) a CI job's tests ran as `pytest ${{ matrix.args }}` – the plugin dropped that step and the job
// "passed" on its set-up alone; (2) run_tests used the project's fixed `.venv-local` Python while the branch needed a
// package only its lockfile environment had. Generic workflows and folders only – no project names.

const MATRIX_WF = `
name: CI
on: [pull_request]
jobs:
  test:
    name: Tests (\${{ matrix.name }})
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - { name: "fast", args: "-m fast", index: 0, total: 2 }
          - { name: "slow", args: "-m slow", index: 1, total: 2 }
    env:
      SHARD_INDEX: \${{ matrix.index }}
      COVERAGE_FILE: cov-\${{ strategy.job-index }}
    steps:
      - run: pip install uv
      - run: uv sync --frozen
      - run: uv run alembic upgrade head
      - run: >-
          uv run pytest -n 2 \${{ matrix.args }}
          --junitxml=junit-\${{ strategy.job-index }}.xml
`;

test("3.3.1: a matrix job becomes one job per combination with its values filled in", () => {
  const jobs = parseWorkflow("ci.yml", MATRIX_WF);
  assert.deepEqual(jobs.map((j) => j.name), ["Tests (fast)", "Tests (slow)"]);
  assert.equal(jobs[1].env?.SHARD_INDEX, "1");
  assert.equal(jobs[0].env?.COVERAGE_FILE, "cov-0");
  const local = localCiJobs({ files: ["ci.yml"], jobs, detectedAt: "" }, "py");
  const pytest = local.map((j) => j.steps.find((s) => /pytest/.test(s.command))?.command);
  assert.equal(pytest[0], "py -m pytest -n 2 -m fast --junitxml=junit-0.xml");
  assert.equal(pytest[1], "py -m pytest -n 2 -m slow --junitxml=junit-1.xml");
});

test("3.3.1: matrix axes are crossed, exclude removes, include extends or adds (GitHub's rules)", () => {
  const c = matrixCombos({ matrix: { os: ["a", "b"], py: ["3.11", "3.12"], exclude: [{ os: "b", py: "3.11" }], include: [{ os: "a", extra: "x" }, { os: "c", py: "3.13" }] } })!;
  assert.deepEqual(c, [{ os: "a", py: "3.11", extra: "x" }, { os: "a", py: "3.12", extra: "x" }, { os: "b", py: "3.12" }, { os: "c", py: "3.13" }]);
  assert.deepEqual(matrixCombos({}), []);
  assert.equal(matrixCombos({ matrix: "${{ fromJSON(needs.plan.outputs.m) }}" }), undefined);
  assert.equal(matrixCombos({ matrix: { n: Array.from({ length: 40 }, (_, i) => i) } }), undefined);
  assert.equal(withMatrix("x ${{ matrix.unknown }} ${{ strategy.job-total }}", {}, 0, 3), "x ${{ matrix.unknown }} 3");
});

test("3.3.1: a test step that can't run here leaves the WHOLE job to GitHub CI and names it – never a pass on set-up alone", () => {
  const wf = `
on: [pull_request]
jobs:
  test:
    name: Tests
    strategy:
      matrix: \${{ fromJSON(needs.plan.outputs.shards) }}
    steps:
      - run: uv run alembic upgrade head
      - run: uv run pytest \${{ matrix.args }}
  lint:
    name: Lint
    steps:
      - run: uv run ruff check .
      - run: echo done >> "$GITHUB_STEP_SUMMARY"
`;
  const ci = { files: ["ci.yml"], jobs: parseWorkflow("ci.yml", wf), detectedAt: "" };
  const skipped: SkippedCiJob[] = [];
  const local = localCiJobs(ci, "py", { skipped });
  assert.deepEqual(local.map((j) => j.job), ["Lint"], "the lint job's own work runs; its summary line is not work");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].job, "Tests");
  assert.match(skipped[0].reason, /matrix\.args/);
  assert.ok(ciNotCheckedLocally(ci).includes("Tests"), "named in the PR as not checked here");
});

test("3.3.1: the report files CI commands write are read from the commands and kept out of git", () => {
  assert.deepEqual(ciOutputFiles([
    "py -m pytest -n 2 -m fast --junitxml=junit-0.xml",
    "npx vitest run --outputFile=results.json",
    "py -m pytest --cov-report=xml:cov.xml --junit-xml ../outside.xml",
    "py -m pytest --junitxml=reports/x.xml",
  ], [{ COVERAGE_FILE: "cov-data-3" }, { COVERAGE_FILE: "/tmp/abs" }]), ["junit-0.xml", "results.json", "cov.xml", "cov-data-3"]);
  assert.ok(TEST_OUTPUT_EXCLUDES.includes("junit*.xml"));
});

test("3.3.1: POSIX single quotes in a CI line become double quotes for cmd.exe; double-quoted text is untouched", () => {
  assert.equal(quotesForShell("py -m pytest -m 'not slow and not db' -q", "win32"), 'py -m pytest -m "not slow and not db" -q');
  const script = `py -c "skip = ['a/*', 'b']; d('x')" -k 'fast'`;
  assert.equal(quotesForShell(script, "win32"), `py -c "skip = ['a/*', 'b']; d('x')" -k "fast"`);
  assert.equal(quotesForShell(`echo 'say "hi"'`, "win32"), `echo 'say "hi"'`);
  assert.equal(quotesForShell("py -m pytest -m 'not slow'", "linux"), "py -m pytest -m 'not slow'");
});

test("3.3.1: run_tests / run_lint use the branch's lockfile environment, not a fixed virtualenv path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw331-"));
  fs.writeFileSync(path.join(dir, "uv.lock"), "version = 1\n");
  fs.writeFileSync(path.join(dir, "pyproject.toml"), "[project]\nname = \"x\"\ndependencies = [\"pyjwt\"]\n");
  const e = lockedEnvFor(dir)!;
  fs.mkdirSync(path.dirname(e.python), { recursive: true });
  fs.writeFileSync(e.python, "");
  fs.writeFileSync(path.join(e.envDir, ".aiw-lock"), e.key);
  const q = `"${e.python}"`;
  setPythonModuleProbeForTests((_py, mod) => mod !== "only_in_user_venv");
  // a tool the lockfile environment lacks: the configured command is kept
  assert.equal(await fillPython(`"C:\\repo\\.venv\\Scripts\\python.exe" -m only_in_user_venv run`, dir), `"C:\\repo\\.venv\\Scripts\\python.exe" -m only_in_user_venv run`);
  assert.equal(await fillPython(`"D:\\some folder\\repo\\.venv-local\\Scripts\\python.exe" -m pytest -q`, dir), `${q} -m pytest -q`);
  assert.equal(await fillPython("/home/u/repo/.venv/bin/python -m pytest", dir), `${q} -m pytest`);
  assert.equal(await fillPython("{python} -m pytest -q", dir), `${q} -m pytest -q`);
  assert.equal(await fillPython("uv run pytest -q", dir), `${/\s/.test(e.python) ? q : e.python} -m pytest -q`);
  assert.equal(await fillPython("npm test", dir), "npm test", "not a Python command – unchanged");
  assert.equal(missingModule("E   ModuleNotFoundError: No module named 'jwt'"), "jwt");
  setPythonModuleProbeForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});
