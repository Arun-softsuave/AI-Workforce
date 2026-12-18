import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createTask, mergeData, getTask, updateTask } from "../engine/tasks.js";
import { testBatches, mergeTestRuns, MAX_TEST_COMMAND_CHARS } from "../engine/steps.js";
import { parseJunit } from "../engine/localStack.js";
import { acceptFailures, finishGate } from "../engine/steps/claudeLead.js";

// 3.7.4 – three loops seen on the first 3.7 tickets. Generic fixtures only.

test("a long test-file list runs in batches that each fit one command line; a short one stays one run", () => {
  const files = Array.from({ length: 340 }, (_, i) => `tests/area_${i}/test_module_number_${i}.py`);
  const batches = testBatches(files, 60);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), files, "every file once, in order");
  for (const b of batches) assert.ok(60 + b.join(" ").length < MAX_TEST_COMMAND_CHARS);
  assert.equal(testBatches(files.slice(0, 5), 60).length, 1);
  assert.equal(testBatches([], 60).length, 0);
});

test("batched runs merge into one result: any failed batch fails it, counts and ids add up", () => {
  const r = (code: number, passed: string[], failed: string[] = []): { code: number; output: string; command: string; scope?: string; results: any } => ({ code, output: `out ${code}`, command: "cmd", results: { tests: passed.length + failed.length, failures: failed.length, errors: 0, skipped: 0, passed, failed } });
  const ok = mergeTestRuns([r(0, ["a::x"]), r(0, ["b::y", "b::z"])], 3);
  assert.equal(ok.code, 0);
  assert.equal(ok.results!.tests, 3);
  assert.match(ok.scope!, /in 2 batches/);
  const bad = mergeTestRuns([r(0, ["a::x"]), r(1, [], ["b::y"])], 2);
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.results!.failed, ["b::y"]);
  assert.match(bad.output, /batch 2 of 2: FAILED/);
});

test("test names in JUnit results are decoded (a &gt; b → a > b), so cited ids match", () => {
  const r = parseJunit(`<testsuite tests="1"><testcase classname="x" file="src/a.test.ts" name="route &gt; finds the app&apos;s pages"/></testsuite>`);
  assert.deepEqual(r.passed, ["src/a.test.ts::route > finds the app's pages"]);
});

test("a job that failed before any test ran can be accepted (by job, this commit only) and finish lets it through", () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-374-"));
  const sh = (...a: string[]) => execFileSync("git", a, { cwd: wt, stdio: "pipe" }).toString().trim();
  sh("init", "-q"); sh("config", "user.email", "t@t"); sh("config", "user.name", "t");
  fs.writeFileSync(path.join(wt, "a.txt"), "1\n"); sh("add", "-A"); sh("commit", "-q", "-m", "base");
  const base = sh("rev-parse", "HEAD");
  fs.writeFileSync(path.join(wt, "a.txt"), "2\n"); sh("add", "-A"); sh("commit", "-q", "-m", "change");
  const head = sh("rev-parse", "HEAD");
  const lead = createTask({ projectId: "p374", source: "manual", sourceId: "l374", sourceRef: "T-374", kind: "assigned", data: {} });
  const part = createTask({ projectId: "p374", source: "manual", sourceId: "l374#p", sourceRef: "T-374@p374", kind: "part", data: { leadId: lead.id, baseSha: base } });
  updateTask(part.id, { worktree: wt });
  const at = "2026-12-18T09:00:00.000Z";
  mergeData(part.id, { leadCi: { ok: false, head, at, failures: [{ job: "the change's tests", step: -1, command: "npm test", tests: [], text: "The command line is too long." }] } });
  const parts = [getTask(part.id)!];
  assert.match(finishGate(lead.id, parts).refuse ?? "", /ci_checks FAILS/);
  mergeData(lead.id, { clarifications: [{ at: "2026-12-18T09:05:00.000Z", by: "you", answer: "accept it" }] });
  const msg = acceptFailures(lead.id, parts, "p374", [], "the command could not start on this computer; GitHub CI runs the tests");
  assert.match(msg, /failed job "the change's tests".*accepted by you/);
  const g = finishGate(lead.id, [getTask(part.id)!]);
  assert.equal(g.refuse, undefined);
  assert.match(g.gaps.join("\n"), /before any test ran – accepted by you.*NOT PROVEN locally/);
});

test("'Fix them' sends the open findings to the ticket's session at once – no re-check and re-ask on unchanged code", () => {
  const src = fs.readFileSync(new URL("../../src/engine/steps/ticketVerify.ts", import.meta.url), "utf8");
  const answer = src.slice(src.indexOf("if (d.verifyAsked)"), src.indexOf("passedAt(d.verifyReviews, heads)"));
  assert.match(answer, /rounds = 0;/);
  assert.match(answer, /return sendVerifyFix\(/);
});
