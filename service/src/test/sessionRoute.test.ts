import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { saveSettings, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask, getTask, mergeData, transition, updateTask, type State } from "../engine/tasks.js";
import { requestApproval } from "../approvals/approvals.js";
import { setFocus } from "../notify/chatLog.js";
import { CLAUDE_PLAYBOOK } from "../engine/steps/claudeLead.js";
import { routeDecision, sessionTurn } from "../conductor/sessionRoute.js";

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "claude" } });

/** A ticket led by a Claude session (dev-claude with a session id), in the given state. */
function claudeTicket(ref: string, state: State = "RUNNING", playbook = CLAUDE_PLAYBOOK, sessionId: string | null = "sess-1") {
  const t = createTask({ projectId: "p-sr", source: "jira", sourceId: ref, sourceRef: ref, title: `Ticket ${ref}`, kind: "assigned", state });
  updateTask(t.id, { playbook });
  if (sessionId) mergeData(t.id, { lead: { sessionId } });
  return getTask(t.id)!;
}

test("routeDecision: no Claude session → none", () => {
  const plain = claudeTicket("SR-1", "RUNNING", "dev-feature");
  assert.equal(routeDecision("SR-1 can you add a loading spinner to the refund button", plain), "none");
  const noSession = claudeTicket("SR-2", "RUNNING", CLAUDE_PLAYBOOK, null);
  assert.equal(routeDecision("SR-2 can you add a loading spinner to the refund button", noSession), "none");
  assert.equal(routeDecision("anything", undefined), "none");
  const done = claudeTicket("SR-9", "DONE");
  assert.equal(routeDecision("SR-9 what did you change in the refund flow", done), "none");
});

test("routeDecision: a running ticket – free text goes to its session, fixed commands stay commands", () => {
  const t = claudeTicket("SR-3");
  assert.equal(routeDecision("SR-3 can you also add a loading spinner to the refund button?", t), "session");
  assert.equal(routeDecision("why did you put the refund logic in the service and not the controller", t), "session");
  assert.equal(routeDecision("SR-3 please also handle the empty state", t), "session");   // reads as a "start" to the rules
  for (const cmd of ["status SR-3", "pause SR-3", "resume SR-3", "cancel SR-3", "stop", "retry SR-3", "explain SR-3",
    "adopt SR-3", "review SR-3", "fix the CI on SR-3", "qa SR-3", "accept results SR-3", "start SR-3", "SR-3 status",
    "no plan approval for SR-3", "add rule R1", "thanks", "details SR-3"])
    assert.equal(routeDecision(cmd, t), "command", cmd);
  assert.equal(routeDecision("SR-3", t), "command");
});

test("routeDecision: a waiting plan approval – approve / numbers / yes / no stay decisions", () => {
  const t = claudeTicket("SR-4", "QUEUED");
  transition(t.id, "RUNNING", "test"); transition(t.id, "AWAITING_APPROVAL", "plan");
  requestApproval(t.id, "implement_plan", {});
  setFocus("SR-4");
  const lead = getTask(t.id)!;
  for (const d of ["approve SR-4", "1", "yes", "SR-4 1", "SR-4 yes", "no, use the existing validator", "2", "lgtm", "SR-4: reject"])
    assert.equal(routeDecision(d, lead), "command", d);
  // a question about the plan is not a decision: the session explains its own plan
  assert.equal(routeDecision("SR-4 why did you choose a new table instead of a column?", lead), "session");
});

test("routeDecision: a ticket with open questions – replies go to the existing answer path", () => {
  const t = claudeTicket("SR-5", "NEEDS_INFO");
  mergeData(t.id, { questions: [{ question: "Partial refunds?", options: [] }] });
  setFocus("SR-5");
  const lead = getTask(t.id)!;
  assert.equal(routeDecision("only full refunds for now", lead), "answer");
  assert.equal(routeDecision("1", lead), "answer");
  assert.equal(routeDecision("SR-5 you decide", lead), "answer");
  assert.equal(routeDecision("status SR-5", lead), "command");
});

test("sessionTurn: undefined unless the message is for a Claude session", async () => {
  claudeTicket("SR-6", "RUNNING", "dev-feature");
  assert.equal(await sessionTurn("SR-6 can you add a spinner to the refund button", "Tester"), undefined);
  const q = claudeTicket("SR-7", "NEEDS_INFO");
  mergeData(q.id, { questions: [{ question: "Which roles?", options: [] }] });
  assert.equal(await sessionTurn("SR-7 only admins may refund", "Tester"), undefined);
  const a = claudeTicket("SR-8", "QUEUED");
  transition(a.id, "RUNNING", "test"); transition(a.id, "AWAITING_APPROVAL", "plan");
  requestApproval(a.id, "implement_plan", {});
  setFocus("SR-8");
  assert.equal(await sessionTurn("approve SR-8", "Tester"), undefined);
  assert.equal(await sessionTurn("1", "Tester"), undefined);
  assert.equal(await sessionTurn("yes", "Tester"), undefined);
  assert.equal(await sessionTurn("SR-1 and SR-3: what is left?", "Tester"), undefined);    // several tickets: the Conductor
});

test("sessionTurn: a session message whose turn cannot run gives an honest reason (no model call)", async () => {
  claudeTicket("SR-10");                                       // no repository workspace → leadTurn stops before the SDK
  const r = await sessionTurn("SR-10 can you also add a loading spinner to the refund button?", "Tester");
  assert.match(r ?? "", /^Couldn't reach the SR-10 session: .*workspaces are gone/);
});

test("sessionTurn: nothing for a session while the model is off (mock)", async () => {
  claudeTicket("SR-11");
  saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } });
  try { assert.equal(await sessionTurn("SR-11 can you add a spinner to the refund button", "Tester"), undefined); }
  finally { saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "claude" } }); }
});
