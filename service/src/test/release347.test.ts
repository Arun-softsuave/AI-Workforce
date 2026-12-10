import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWorkflow, localCiJobs, failureOnlyStep, type SkippedCiJob } from "../brain/ciPipeline.js";

// 3.4.7 (KAN-141): a coverage-combine job ran its failure-only guard `exit 1` here unconditionally and needed the other
// runners' uploads – the pre-PR step spent 3 fix rounds on a job that can never pass on this computer.
const WF = `
name: CI
on: [pull_request]
jobs:
  test:
    name: Tests
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run tests
        run: pytest -q
      - name: Report a failure
        if: failure()
        run: exit 1
      - name: Upload coverage data
        uses: actions/upload-artifact@v4
  coverage:
    name: Tests & Coverage
    needs: [test]
    runs-on: ubuntu-latest
    steps:
      - name: Fail if a test job did not pass
        if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')
        run: |
          echo "a test job did not succeed"
          exit 1
      - uses: actions/checkout@v4
      - uses: actions/download-artifact@v4
        with:
          pattern: coverage-*
      - name: Combine coverage
        run: coverage combine cov-data-*
`;

test("3.4.7: a step that runs only after a failure is not part of the job's local run", () => {
  const jobs = parseWorkflow("ci.yml", WF);
  const t = jobs.find((j) => j.name === "Tests")!;
  assert.ok(!t.runs!.some((l) => /exit 1/.test(l)), `failure-only step dropped: ${t.runs}`);
  assert.ok(t.runs!.some((l) => /pytest/.test(l)));
});

test("3.4.7: failure-only conditions are told apart from success / always conditions", () => {
  assert.equal(failureOnlyStep({ if: "failure()" }), true);
  assert.equal(failureOnlyStep({ if: "contains(needs.*.result, 'failure')" }), true);
  assert.equal(failureOnlyStep({ if: "steps.tests.outcome == 'failure'" }), true);
  assert.equal(failureOnlyStep({ if: "always()" }), false);
  assert.equal(failureOnlyStep({ if: "!contains(needs.*.result, 'failure')" }), false);
  assert.equal(failureOnlyStep({ if: "needs.test.result != 'failure'" }), false);
  assert.equal(failureOnlyStep({ if: "${{ !cancelled() && needs.test.result == 'success' }}" }), false);
  assert.equal(failureOnlyStep({ run: "pytest" }), false);
});

test("3.4.7: a job that joins other jobs' uploads is named as GitHub's, never run or failed here", () => {
  const jobs = parseWorkflow("ci.yml", WF);
  assert.equal(jobs.find((j) => j.name === "Tests & Coverage")!.needsArtifacts, "actions/download-artifact@v4");
  assert.equal(jobs.find((j) => j.name === "Tests")!.needsArtifacts, undefined, "uploading is not joining");
  const skipped: SkippedCiJob[] = [];
  const local = localCiJobs({ files: ["ci.yml"], jobs, detectedAt: "" }, "python", { skipped });
  assert.ok(!local.some((j) => j.job === "Tests & Coverage"), "not run here");
  assert.ok(local.some((j) => j.job === "Tests"), "the real tests still run");
  const s = skipped.find((x) => x.job === "Tests & Coverage");
  assert.ok(s && /exist only on GitHub/.test(s.reason), JSON.stringify(skipped));
});

test("3.4.7: a download without `needs` (a job fetching a release asset) is not treated as a join", () => {
  const wf = `
on: [pull_request]
jobs:
  e2e:
    name: E2E
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v4
      - run: npx playwright test
`;
  assert.equal(parseWorkflow("ci.yml", wf)[0].needsArtifacts, undefined);
});
