import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { compact, detect } from "../agents/tools/compact.js";
import { failedOnlyCommand, failingTests, runnerFamily } from "../engine/ciFailures.js";
import { parseWorkflow, localCiJobs, repoSubdir, type CiPipeline } from "../brain/ciPipeline.js";

// 3.4.2: one CI model for any repository – failing tests read from any common runner, "only the failed tests" for each
// runner family, jobs that run in a folder (monorepos), and jobs done by an action named instead of dropped.

const GO = [
  "=== RUN   TestAdd",
  "--- PASS: TestAdd (0.00s)",
  "=== RUN   TestSplit",
  "=== RUN   TestSplit/empty",
  "    split_test.go:21: want 0 parts, got 1",
  "--- FAIL: TestSplit (0.00s)",
  "    --- FAIL: TestSplit/empty (0.00s)",
  "--- FAIL: TestJoin (0.00s)",
  "    join_test.go:9: boom",
  "FAIL",
  "FAIL\texample.com/m/strs\t0.004s",
  "ok  \texample.com/m/nums\t0.002s",
  "FAIL\texample.com/m/broken [build failed]",
].join("\n");

const CARGO = [
  "running 3 tests",
  "test tests::adds ... ok",
  "test tests::splits ... FAILED",
  "test parse::reads ... FAILED",
  "",
  "failures:",
  "",
  "---- tests::splits stdout ----",
  "thread 'tests::splits' panicked at src/lib.rs:12:5:",
  "assertion `left == right` failed",
  "",
  "test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
].join("\n");

const DOTNET = [
  "  Failed Shop.Tests.CartTests.Adds_item [12 ms]",
  "  Error Message:",
  "   Assert.Equal() Failure",
  "  Stack Trace:",
  "     at Shop.Tests.CartTests.Adds_item() in /src/CartTests.cs:line 33",
  "Failed!  - Failed:     1, Passed:    10, Skipped:     0, Total:    11, Duration: 1 s",
].join("\n");

const RSPEC = [
  "Failures:",
  "  1) Cart adds an item",
  "Finished in 0.1 seconds",
  "4 examples, 1 failure",
  "",
  "Failed examples:",
  "",
  "rspec ./spec/cart_spec.rb:12 # Cart adds an item",
].join("\n");

const GRADLE = [
  "> Task :app:test",
  "com.acme.CartTest > addsItem() FAILED",
  "    org.opentest4j.AssertionFailedError: expected: <1> but was: <0>",
  "        at app//com.acme.CartTest.addsItem(CartTest.java:21)",
  "5 tests completed, 1 failed",
].join("\n");

const MAVEN = [
  "[ERROR] Failures: ",
  "[ERROR]   CartTest.addsItem:21 expected: <1> but was: <0>",
  "[ERROR]   OrderTest.totals:40 boom",
  "[INFO] ",
  "[ERROR] Tests run: 9, Failures: 2, Errors: 0, Skipped: 1",
].join("\n");

test("3.4.2: failing tests are read from go, cargo, dotnet, rspec, gradle and maven output", () => {
  assert.equal(detect(GO)?.name, "go test");
  const go = compact(GO, 1);
  assert.deepEqual(go.failures.map((f) => f.name), ["example.com/m/strs::TestSplit", "example.com/m/strs::TestJoin", "example.com/m/broken::"]);
  assert.equal(go.failures[0].file, "split_test.go");
  assert.equal(go.failures[0].line, 21);

  assert.equal(detect(CARGO)?.name, "cargo test");
  const cargo = compact(CARGO, 101);
  assert.deepEqual(cargo.failures.map((f) => f.name), ["tests::splits", "parse::reads"]);
  assert.equal(cargo.failures[0].file, "src/lib.rs");
  assert.equal(cargo.passed, 1);

  assert.equal(detect(DOTNET)?.name, "dotnet test");
  const dn = compact(DOTNET, 1);
  assert.equal(dn.failures[0].name, "Shop.Tests.CartTests.Adds_item");
  assert.equal(dn.failures[0].line, 33);
  assert.equal(dn.passed, 10);

  assert.equal(detect(RSPEC)?.name, "rspec");
  assert.deepEqual(compact(RSPEC, 1).failures.map((f) => f.name), ["spec/cart_spec.rb:12"]);

  assert.equal(detect(GRADLE)?.name, "gradle test");
  const gr = compact(GRADLE, 1);
  assert.equal(gr.failures[0].name, "com.acme.CartTest.addsItem");
  assert.equal(gr.failures[0].file, "CartTest.java");

  assert.equal(detect(MAVEN)?.name, "maven test");
  const mv = compact(MAVEN, 1);
  assert.deepEqual(mv.failures.map((f) => f.name), ["CartTest.addsItem", "OrderTest.totals"]);
  assert.equal(mv.failed, 2);
  assert.equal(mv.skipped, 1);
});

test("3.4.2: 'only the failed tests' is built in each runner family's own form", () => {
  assert.equal(runnerFamily("go test -race ./..."), "go");
  assert.equal(runnerFamily("make test"), undefined, "a wrapper has no single runner – the job is re-run instead");
  // go: the failing packages and a -run pattern; a package that did not build runs whole
  const goOnly = failedOnlyCommand("go test -race ./...", failingTests(GO).filter((t) => !t.id.endsWith("::")))!;
  assert.match(goOnly, /^go test -race -run "\^\(TestSplit\|TestJoin\)\$" example\.com\/m\/strs$/);
  const goPkg = failedOnlyCommand("go test ./...", failingTests(GO))!;
  assert.match(goPkg, /^go test example\.com\/m\/strs example\.com\/m\/broken$/, "a package that does not build: whole packages, no -run");
  assert.equal(failedOnlyCommand("cargo test", failingTests(CARGO)), "cargo test -- --exact tests::splits parse::reads");
  assert.equal(failedOnlyCommand("dotnet test", failingTests(DOTNET)), `dotnet test --filter FullyQualifiedName=Shop.Tests.CartTests.Adds_item`);
  assert.equal(failedOnlyCommand("bundle exec rspec", failingTests(RSPEC)), "bundle exec rspec spec/cart_spec.rb:12");
  assert.equal(failedOnlyCommand("./gradlew test", failingTests(GRADLE)), `./gradlew test --tests "*CartTest.addsItem"`);
  assert.equal(failedOnlyCommand("mvn -B verify", failingTests(MAVEN)), "mvn -B verify -Dtest=CartTest#addsItem,OrderTest#totals -Dsurefire.failIfNoSpecifiedTests=false");
  assert.equal(failedOnlyCommand("npx playwright test", [{ id: "[chromium] › tests/cart.spec.ts:14:5 › adds" }]), "npx playwright test tests/cart.spec.ts:14");
  assert.equal(failedOnlyCommand("npx cypress run", [{ id: "adds", file: "cypress/e2e/cart.cy.ts" }]), "npx cypress run --spec cypress/e2e/cart.cy.ts");
  // a failure that can't be named in the runner's form: no narrowed command (never a wrong one)
  assert.equal(failedOnlyCommand("cargo test", [{ id: "something odd (x)" }]), undefined);
  assert.equal(failedOnlyCommand("npx cypress run", [{ id: "adds" }]), undefined);
  // pytest and npm-script runners behave as before
  assert.equal(failedOnlyCommand("pytest -q", [{ id: "tests/test_a.py::test_x" }]), "pytest -q tests/test_a.py::test_x");
});

const pipeline = (yml: string): CiPipeline => ({ files: ["ci.yml"], jobs: parseWorkflow("ci.yml", yml), detectedAt: "" });

test("3.4.2: a job's working directory (workflow, job, step, or `cd`) is where its commands run here", () => {
  const ci = pipeline([
    "on: pull_request",
    "defaults:", "  run:", "    working-directory: ./services/api",
    "jobs:",
    "  api:", "    name: API tests", "    runs-on: ubuntu-latest", "    steps:",
    "      - uses: actions/checkout@v4",
    "      - run: npm ci",
    "      - run: npm test",
    "  web:", "    name: Web lint", "    runs-on: ubuntu-latest",
    "    defaults:", "      run:", "        working-directory: apps/web",
    "    steps:",
    "      - run: npx eslint .",
    "      - run: npx tsc --noEmit", "        working-directory: apps/web/types",
    "  root:", "    name: Root tests", "    runs-on: ubuntu-latest", "    steps:",
    "      - run: |", "          cd packages/core", "          npx vitest run",
    "      - run: cd tools && npx jest",
  ].join("\n"));
  const jobs = localCiJobs(ci);
  const by = Object.fromEntries(jobs.map((j) => [j.job, j.steps.map((s) => `${s.cwd ?? ""}>${s.command}`)]));
  assert.deepEqual(by["API tests"], ["services/api>npm test"]);
  assert.deepEqual(by["Web lint"], ["apps/web>npx eslint .", "apps/web/types>npx tsc --noEmit"]);
  // the root job's default folder is the workflow's
  assert.deepEqual(by["Root tests"], ["services/api/packages/core>npx vitest run", "services/api/tools>npx jest"]);
  assert.equal(repoSubdir("../outside"), undefined);
  assert.equal(repoSubdir("${{ matrix.dir }}"), undefined);
  assert.equal(repoSubdir("./"), "");
});

test("3.4.2: a job done by an action, or in a folder the CI file can't name, is listed as not run – never dropped", () => {
  const ci = pipeline([
    "on: pull_request",
    "jobs:",
    "  e2e:", "    name: E2E", "    runs-on: ubuntu-latest", "    steps:",
    "      - uses: actions/checkout@v4",
    "      - uses: cypress-io/github-action@v6",
    "  lint:", "    name: Go lint", "    runs-on: ubuntu-latest", "    steps:",
    "      - uses: golangci/golangci-lint-action@v6",
    "  dyn:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:",
    "      - run: npx jest", "        working-directory: ${{ env.APP_DIR }}",
  ].join("\n"));
  const skipped: any[] = [];
  const jobs = localCiJobs(ci, undefined, { skipped });
  assert.equal(jobs.length, 0);
  const why = Object.fromEntries(skipped.map((s) => [s.job, s.reason]));
  assert.match(why["E2E"], /runs through the action cypress-io\/github-action/);
  assert.match(why["Go lint"], /runs through the action golangci\/golangci-lint-action/);
  assert.match(why["Tests"], /runs in the folder \$\{\{ env\.APP_DIR \}\}, which can't be found/);
});

test("3.4.2 review: `cd ..` stays inside the repository; leaving it blocks the job; go narrows ./sub/... patterns too", async () => {
  const { joinSubdir } = await import("../brain/ciPipeline.js");
  assert.equal(joinSubdir("apps/web", ".."), "apps");
  assert.equal(joinSubdir("apps", "../services/api"), "services/api");
  assert.equal(joinSubdir("", ".."), undefined);
  const ci = pipeline([
    "on: pull_request", "jobs:",
    "  t:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:",
    "      - name: vitest and jest", "        run: |", "          cd frontend", "          npx vitest run", "          cd ..", "          npx jest",
  ].join("\n"));
  assert.deepEqual(localCiJobs(ci)[0].steps.map((s) => `${s.cwd ?? ""}>${s.command}`), ["frontend>npx vitest run", ">npx jest"]);
  assert.match(failedOnlyCommand("go test ./internal/...", [{ id: "example.com/m/internal/x::TestA" }])!, /^go test -run "\^\(TestA\)\$" example\.com\/m\/internal\/x$/);
});
