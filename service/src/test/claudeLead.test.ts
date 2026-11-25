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

test("Claude-led tickets run like separate terminals: only the final suite and publishing are heavy", async () => {
  const { thinkingOnly } = await import("../kernel/scheduler.js");
  const pb = getPlaybook(CLAUDE_PLAYBOOK);
  const at = (name: string) => stepIndex(pb, name);
  const item = (step: string, phase?: string) => ({ id: "x", project_id: "p", state: "RUNNING", priority: "medium", due: null, areas: [], playbook: CLAUDE_PLAYBOOK, step_index: at(step), data: { lead: phase ? { phase } : undefined } }) as any;
  assert.equal(thinkingOnly(item("claude_setup")), true);
  assert.equal(thinkingOnly(item("claude_lead")), true, "understanding / planning");
  assert.equal(thinkingOnly(item("claude_lead", "build")), true, "the lead session builds in its own folders, like a terminal");
  assert.equal(thinkingOnly(item("request_approval")), true);
  assert.equal(thinkingOnly(item("publish_parts")), false, "publishing takes screenshots");
  assert.equal(thinkingOnly({ id: "p", project_id: "p", state: "QUEUED", priority: "medium", due: null, areas: [], playbook: "claude-part-ws", step_index: 0 } as any), true, "folder setup never waits");
  assert.equal(thinkingOnly({ id: "p", project_id: "p", state: "QUEUED", priority: "medium", due: null, areas: [], playbook: "claude-part-finish", step_index: 0 } as any), false, "the final full test suite keeps the repo limit");
  assert.equal(thinkingOnly({ ...item("claude_lead"), playbook: "dev-lead" }), false, "the fixed pipeline keeps today's rule");
});

test("status shows the Claude session and how to open it in a terminal", async () => {
  const { leadSessionInfo, statusText } = await import("../api/ops.js");
  const t = createTask({ projectId: "p-claude", source: "jira", sourceId: "CL-2", sourceRef: "CL-2", title: "Claude-led 2", kind: "assigned" });
  updateTask(t.id, { playbook: CLAUDE_PLAYBOOK });
  assert.equal(leadSessionInfo(getTask(t.id)!), undefined, "no session yet");
  const { mergeData } = await import("../engine/tasks.js");
  mergeData(t.id, { lead: { sessionId: "sess-123", phase: "build", turns: 3 } });
  const info = leadSessionInfo(getTask(t.id)!)!;
  assert.equal(info.id, "sess-123");
  assert.match(info.watch, /claude --resume sess-123/);
  assert.match(statusText("CL-2")!, /Claude session\*\* \(building, 3 turns\)/);
});

test("leadOf finds the lead from the lead or a part, only when it has a session", async () => {
  const { leadOf } = await import("../engine/steps/claudeLead.js");
  const { mergeData } = await import("../engine/tasks.js");
  const lead = createTask({ projectId: "p-claude", source: "jira", sourceId: "CL-3", sourceRef: "CL-3", title: "Claude-led 3", kind: "assigned" });
  updateTask(lead.id, { playbook: CLAUDE_PLAYBOOK });
  const part = createTask({ projectId: "p-claude-fe", source: "jira", sourceId: "CL-3#fe", sourceRef: "CL-3@fe", title: "part", kind: "part", data: { leadId: lead.id } });
  assert.equal(leadOf("CL-3"), undefined, "no session yet");
  mergeData(lead.id, { lead: { sessionId: "s-3" } });
  assert.equal(leadOf("CL-3")?.id, lead.id);
  assert.equal(leadOf(part.id)?.id, lead.id, "a part's PR finds its lead");
});

test("L1 / L16 / L15: the lead keeps going while it waits for helpers, stops on a usage limit, and may read its temp output", async () => {
  const { LEAD_CONTINUATIONS, CONTINUE_LEAD, USAGE_LIMIT, LEAD_TEMP_DIR } = await import("../engine/steps/claudeLead.js");
  // 2.3: more than 2 nudges, but each one re-reads the whole conversation – the lead now waits for helpers inside its turn
  assert.ok(LEAD_CONTINUATIONS > 2 && LEAD_CONTINUATIONS <= 8, "a few nudges, not 25");
  assert.match(CONTINUE_LEAD, /not a request to stop/);
  assert.match(CONTINUE_LEAD, /inside this turn/);
  assert.ok(USAGE_LIMIT.test("You've hit your 5-hour limit · resets 9pm (Asia/Kolkata)"));
  assert.ok(USAGE_LIMIT.test("rate_limit_error"));
  assert.ok(!USAGE_LIMIT.test("The backend tests passed"));
  assert.ok(LEAD_TEMP_DIR.endsWith("claude"));
});
