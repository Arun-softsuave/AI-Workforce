/**
 * 2.2 Phase B – PR checkboxes are ticked by code from proof; every open box says why. Works for any template wording.
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { evidenceFor, mapChecklist, fillChecklist, checklistLines, ruleFor, refillChecklist } from "../engine/prChecklist.js";

/** A template in two teams' styles (generic wording, no project names). */
const TEMPLATE = [
  "## Checklist",
  "- [ ] ESLint passes with no warnings",
  "- [ ] Unit tests added for new hooks and utilities",
  "- [ ] All tests pass",
  "- [ ] Coverage stays at or above 80%",
  "- [ ] No secrets or credentials committed",
  "- [ ] Screenshots attached for UI changes",
  "- [ ] Architecture follows the layering guide",
  "* [x] Type check passes",
].join("\n");

const proven = {
  id: "p1", data: {
    finalChecks: { passed: true, checks: ["eslint", "tsc --noEmit", "prettier --check"], tests: "passed" },
    changedFiles: ["src/api/refund.ts", "src/api/__tests__/refund.test.ts"],
    scans: { secrets: "clean", attribution: "clean" },
  },
} as any;

test("rules map common wording to evidence; unknown lines are 'none'", () => {
  assert.equal(ruleFor("ESLint passes with no warnings"), "lint");
  assert.equal(ruleFor("Unit tests added for new hooks"), "tests_added");
  assert.equal(ruleFor("All tests pass"), "tests_pass");
  assert.equal(ruleFor("No secrets or credentials committed"), "secrets");
  assert.equal(ruleFor("Architecture follows the layering guide"), undefined);
  assert.deepEqual(checklistLines(TEMPLATE).length, 8);
});

test("boxes are ticked only with proof; every open box says why (not run / failed)", async () => {
  const map = await mapChecklist("repo-a", checklistLines(TEMPLATE));
  const r = fillChecklist(TEMPLATE, map, evidenceFor(proven));
  assert.match(r.body, /- \[x\] ESLint passes/);
  assert.match(r.body, /- \[x\] Unit tests added/);
  assert.match(r.body, /- \[x\] All tests pass/);
  assert.match(r.body, /- \[x\] No secrets/);
  assert.match(r.body, /\* \[x\] Type check passes/);
  assert.match(r.body, /- \[ \] Coverage stays at or above 80% — not run: coverage was not measured/);
  assert.match(r.body, /- \[ \] Screenshots attached for UI changes — not run: screenshots are added when the PR is raised/);
  assert.match(r.body, /- \[ \] Architecture follows the layering guide — not run: no step checks this/);
  assert.equal(r.ticked, 5); assert.equal(r.open, 3);
});

test("nothing is ticked without evidence – a box the model pre-ticked is unticked with the reason", async () => {
  const map = await mapChecklist("repo-b", checklistLines(TEMPLATE));
  const r = fillChecklist(TEMPLATE, map, evidenceFor({ id: "p2", data: {} } as any));
  assert.equal(r.ticked, 0);
  assert.match(r.body, /\* \[ \] Type check passes — not run: no type check ran/);
});

test("failed evidence says failed; untested work says why", () => {
  const ev = evidenceFor({ id: "p3", data: { tests: { ran: true, passed: false }, testsUnavailable: undefined } } as any);
  assert.equal(ev.tests_pass.state, "fail");
  const ev2 = evidenceFor({ id: "p4", data: { testsUnavailable: { reason: "no database here" } } } as any);
  assert.match(ev2.tests_pass.why, /not run on this computer \(no database here\)/);
});

test("the Claude path: criteria proof and reviews come from the ticket's session", () => {
  const lead = { id: "L", data: { leadResult: { summary: "s", criteria: [{ criterion: "A refund over the limit waits", evidence: "test_refund_limit passed" }], gaps: [] } } } as any;
  const ev = evidenceFor({ id: "part", data: {} } as any, lead);
  assert.equal(ev.criteria.state, "pass");
  assert.equal(ev.reviews_code.state, "pass");
});

test("refill after screenshots: a new fact ticks its box with the saved mapping, no model", async () => {
  await mapChecklist("repo-c", checklistLines(TEMPLATE));
  const before = fillChecklist(TEMPLATE, await mapChecklist("repo-c", checklistLines(TEMPLATE)), evidenceFor(proven)).body;
  const after = refillChecklist(before, "repo-c", { id: "p5", data: { ...proven.data, screenshots: { taken: true } } } as any);
  assert.match(after, /- \[x\] Screenshots attached for UI changes$/m);
  assert.doesNotMatch(after, /Screenshots attached for UI changes — not run/);
});
