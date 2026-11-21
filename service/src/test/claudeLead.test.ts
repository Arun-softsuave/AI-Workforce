import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { getPlaybook, stepIndex } from "../engine/playbooks.js";
import { STEPS } from "../engine/steps.js";
import { createTask, getTask, transition, updateTask } from "../engine/tasks.js";
import { requestApproval } from "../approvals/approvals.js";
import { decideAndApply } from "../engine/engine.js";
import { CLAUDE_PLAYBOOK, CLAUDE_PART_WS, CLAUDE_PART_FINISH, CLAUDE_REPLACES, claudeOrchestrator, claudeRejectStep, abortLead } from "../engine/steps/claudeLead.js";

test("dev-claude playbooks: every step exists", () => {
  for (const id of [CLAUDE_PLAYBOOK, CLAUDE_PART_WS, CLAUDE_PART_FINISH]) {
    for (const s of getPlaybook(id).steps) assert.ok(typeof (STEPS as any)[s.name] === "function", `${id}: step ${s.name} is registered`);
  }
  const pb = getPlaybook(CLAUDE_PLAYBOOK);
  // the must-do steps stay code: final checks via the parts, one PR approval, publish, PDF report
  for (const must of ["claude_lead", "claude_handback", "request_approval", "publish_parts", "ticket_report"]) assert.ok(stepIndex(pb, must) >= 0, must);
  assert.ok(stepIndex(pb, "claude_lead") < stepIndex(pb, "request_approval"));
  assert.deepEqual(getPlaybook(CLAUDE_PART_FINISH).steps.map((s) => s.name), ["prepublish", "report", "part_ready"]);
});

test("the switch is opt-in and only replaces the dev playbooks", () => {
  assert.equal(claudeOrchestrator({ workflow: {} }), false);
  assert.equal(claudeOrchestrator({ workflow: { orchestrator: "pipeline" } }), false);
  assert.equal(claudeOrchestrator({ workflow: { orchestrator: "claude" } }), true);
  assert.ok(CLAUDE_REPLACES.has("dev-feature") && CLAUDE_REPLACES.has("dev-lead") && CLAUDE_REPLACES.has("dev-small-change"));
  for (const side of ["pr-review", "pr-fix", "pr-qa", "devops-ci-failure", "qa-test-plan", "ba-stories"]) assert.equal(CLAUDE_REPLACES.has(side), false, side);
});

test("a rejected plan on a dev-claude ticket goes back to the lead session with the feedback", async () => {
  const t = createTask({ projectId: "p-claude", source: "jira", sourceId: "CL-1", sourceRef: "CL-1", title: "Claude-led", kind: "assigned" });
  updateTask(t.id, { playbook: CLAUDE_PLAYBOOK, step_index: stepIndex(getPlaybook(CLAUDE_PLAYBOOK), "claude_lead") });
  transition(t.id, "QUEUED", "test"); transition(t.id, "RUNNING", "test"); transition(t.id, "AWAITING_APPROVAL", "plan");
  requestApproval(t.id, "implement_plan", {});
  await decideAndApply("CL-1", "rejected", "Tester", "dashboard", "Also build the frontend Unknown badge");
  const after = getTask(t.id)!;
  assert.equal(after.state, "QUEUED");
  assert.equal(after.step_index, claudeRejectStep());
  assert.ok((after.data.feedback ?? []).some((f: string) => /Unknown badge/.test(f)), "the feedback is kept for the resumed session");
});

test("abortLead is a no-op when no session runs", () => {
  assert.equal(abortLead("nothing-running"), false);
});
