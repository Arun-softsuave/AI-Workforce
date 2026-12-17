import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJunit, withResults } from "../engine/localStack.js";
import { unprovenTestIds } from "../engine/rtm.js";
import { liveChecksFor } from "../engine/steps/liveVerify.js";
import { acceptanceTexts } from "../engine/steps/design_check.js";
import { CHECKERS, checkerInstructions, severityRubric } from "../engine/steps/ticketVerify.js";
import { runnerCall } from "../knowledge/goldfish.js";
import { isPartsLead } from "../engine/steps.js";

// 3.7.0b – the rest of "nothing reaches you unproven" (reviewer gaps G-08, G-14, G-17, G-18, G-20, G-28, G-33). Generic fixtures.

test("G-33: the runner's JUnit report gives counts and test ids (pytest and vitest shapes)", () => {
  const py = `<?xml version="1.0"?><testsuites><testsuite name="pytest" errors="0" failures="1" skipped="1" tests="4">
    <testcase classname="tests.core.test_scan" name="test_ok" file="tests/core/test_scan.py"/>
    <testcase classname="tests.core.test_scan" name="test_bad" file="tests/core/test_scan.py"><failure message="x">boom</failure></testcase>
    <testcase classname="tests.core.test_scan" name="test_skip"><skipped/></testcase>
    <testcase classname="tests.api.test_rules" name="test_saved"></testcase>
  </testsuite></testsuites>`;
  const r = parseJunit(py);
  assert.equal(r.tests, 4);
  assert.equal(r.failures, 1);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.failed, ["tests/core/test_scan.py::test_bad"]);
  assert.ok(r.passed.includes("tests/core/test_scan.py::test_ok"));
  assert.ok(r.passed.includes("tests/api/test_rules::test_saved"), "classname used when the file is missing");
  const vi = `<testsuites tests="2" failures="0"><testsuite name="src/review/view.test.tsx" tests="2" failures="0" errors="0" skipped="0">
    <testcase classname="src/review/view.test.tsx" name="shows the original &gt; and the edit" time="0.01"></testcase>
    <testcase classname="src/review/view.test.tsx" name="keeps both" time="0.01"></testcase></testsuite></testsuites>`;
  assert.equal(parseJunit(vi).passed.length, 2);
});

test("G-33: vitest gets a JUnit report too – directly or through the package script", () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-vi-"));
  fs.writeFileSync(path.join(wt, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  assert.match(withResults("npm test", wt).cmd, /^npm test -- --reporter=default --reporter=junit --outputFile\.junit="/);
  assert.match(withResults("npx vitest run src/a.test.ts", wt).cmd, /--reporter=junit/);
  assert.match(withResults("pytest -q tests/x.py").cmd, /--junitxml=/);
  assert.equal(withResults("cargo test", wt).cmd, "cargo test", "other runners unchanged (exit code only, said so)");
  process.env.AIW_V37_OFF = "testProof";
  try { assert.equal(withResults("npm test", wt).cmd, "npm test"); } finally { delete process.env.AIW_V37_OFF; }
});

test("G-33: a test id cited as evidence must be one a recorded run passed", () => {
  const ids = ["tests/core/test_scan.py::test_ok", "src/review/view.test.tsx::keeps both"];
  const ev = (e: string) => [{ criterion: "c", evidence: e }];
  assert.deepEqual(unprovenTestIds(ev("tests/core/test_scan.py::test_ok passed"), ids), []);
  assert.deepEqual(unprovenTestIds(ev("tests\\core\\test_scan.py::test_ok"), ids), []);
  assert.deepEqual(unprovenTestIds(ev("tests/core/test_scan.py::test_invented"), ids), ["tests/core/test_scan.py::test_invented"]);
  assert.deepEqual(unprovenTestIds(ev("tests/x.py::test_y"), []), [], "no report recorded → not judged here");
});

test("G-08: the live check walks the ticket map's use case and screen rows first", () => {
  const data = { rtm: { rows: [
    { id: "R1", text: "Reviewer edits the output; the original stays", kind: "use_case", criteria: ["Original and edit side by side"] },
    { id: "R2", text: "Version the edits", kind: "rule", criteria: ["x"] },
    { id: "R3", text: "Banner shows who edited", kind: "ui", criteria: [] },
    { id: "R4", text: "Later", kind: "ui", criteria: [], outOfScope: true },
  ] }, requirements: { acceptanceCriteria: ["something else"] } };
  const wanted = liveChecksFor({ data });
  assert.deepEqual(wanted.map((w) => w.criterion.split(" ")[0]), ["R1", "R3"]);
  assert.match(wanted[0].criterion, /Original and edit side by side/);
});

test("G-17: the lead's own plan risks no longer excuse a design difference – only what you accepted", () => {
  const data = { plan: { risks: ["The table scrolls sideways on phone width"] }, gaps: [{ text: "Phone layout later", accepted: true }] };
  assert.deepEqual(acceptanceTexts(data), ["Phone layout later"]);
  process.env.AIW_V37_OFF = "designOwner";
  try { assert.equal(acceptanceTexts(data).length, 2); } finally { delete process.env.AIW_V37_OFF; }
});

test("G-15 / G-18: dev-claude runs design, live and criteria checks after the independent checkers, before the PR question", () => {
  const steps = [...fs.readFileSync(path.join(process.cwd(), "playbooks", "dev-claude.yaml"), "utf8").matchAll(/^\s*-\s+(\w+)/gm)].map((m) => m[1]);
  const at = (s: string) => steps.indexOf(s);
  for (const s of ["design_check_parts", "cross_contract_check", "live_verify", "criteria_verify"]) {
    assert.ok(at(s) > at("ticket_verify"), `${s} after ticket_verify`);
    assert.ok(at(s) < at("request_approval"), `${s} before the PR question`);
  }
  assert.equal(isPartsLead({ playbook: "dev-claude" }), true);
  assert.equal(isPartsLead({ playbook: "dev-feature" }), false);
});

test("G-28 / G-20: a contract checker; one severity rubric for every checker", () => {
  assert.ok((CHECKERS as readonly string[]).includes("contract"));
  const c = checkerInstructions("contract");
  assert.match(c, /producer/);
  assert.match(c, /file:line/);
  const rubric = severityRubric();
  assert.match(rubric, /blocker/);
  assert.doesNotMatch(rubric, /# Your job/);
});

test("G-14: the fresh plan reviewers may search the repositories read-only; without them, no tools", async () => {
  const seen: any[] = [];
  const runner = { run: async (req: any) => { seen.push(req); return { data: {}, text: "" } as any; } } as any;
  await runnerCall(runner, "medium", ["/repo/api", "/repo/web"])("goldfish-readiness", "p");
  assert.deepEqual(seen[0].tools, ["Read", "Grep", "Glob"]);
  assert.equal(seen[0].cwd, "/repo/api");
  assert.deepEqual(seen[0].additionalDirectories, ["/repo/web"]);
  assert.ok(!seen[0].tools.some((t: string) => /Edit|Write|Bash/.test(t)), "never write tools");
  await runnerCall(runner, "medium")("goldfish-readiness", "p");
  assert.deepEqual(seen[1].tools, []);
});
