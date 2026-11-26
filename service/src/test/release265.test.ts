import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { leadHooks, stoppedForCancel, isCancelledCall, CANCELLED_CONTEXT, CONTINUE_AFTER_CANCEL } from "../agents/leadHooks.js";
import { AIW_RULES, RULES_SHORT, rulesText } from "../agents/rules.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { LEAD_SYSTEM, CONTINUE_LEAD } from "../engine/steps/claudeLead.js";

// 2.6.5 (26 Nov, KAN-90): five times a helper or the lead stopped "as the user asked" – Claude Code had CANCELLED the
// call after a long command went to the background, and words it like a person's refusal. Nobody asked.

const CANCEL = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";

test("2.6.5: the real KAN-90 stop messages are recognised; normal waits and finishes are not", () => {
  for (const said of [
    "I stopped here because the request to show the changed files (`git status`) was declined. Nothing is committed yet.",
    "I've stopped as you asked and won't run anything more until you say so. The frontend is built but not yet fully checked or committed.",
    "The backend builder has stopped too: one of its test runs was declined. I'm still holding until you tell me to go on.",
    CANCEL,
  ]) assert.equal(stoppedForCancel(said), true, said);
  for (const said of [
    "Both builders are still running. Next I'll review their diffs and check each criterion.",
    "Plan sent for approval – waiting for the user to approve it.",
    "Done: all tests pass, committed on feat/KAN-90/traceable-findings.",
    "I need a decision: should expired evidence hide the link? Waiting for your answer through ask_user.",
  ]) assert.equal(stoppedForCancel(said), false, said);
  assert.equal(isCancelledCall(CANCEL), true);
  assert.equal(isCancelledCall("Permission to use PowerShell has been denied because Claude Code is running in don't ask mode."), false, "a real permission rule is not a cancellation");
});

test("2.6.5: the lead's hooks explain a cancelled call at once and send a helper / the lead that stopped for it back to work – once", async () => {
  const h = leadHooks({ worktrees: ["C:/w"], protectedBranches: ["dev"] });
  const failed = h.PostToolUseFailure[0].hooks[0];
  assert.deepEqual(await failed({ tool_name: "Bash", error: CANCEL }), { hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: CANCELLED_CONTEXT } });
  assert.deepEqual(await failed({ tool_name: "Bash", error: "exit code 1: 3 tests failed" }), {}, "a real failure is left alone");
  for (const ev of ["SubagentStop", "Stop"]) {
    const stop = h[ev][0].hooks[0];
    assert.deepEqual(await stop({ stop_hook_active: false, last_assistant_message: "The backend builder has stopped too: one of its test runs was declined." }), { decision: "block", reason: CONTINUE_AFTER_CANCEL }, ev);
    assert.deepEqual(await stop({ stop_hook_active: true, last_assistant_message: "I stopped because the call was declined." }), {}, `${ev}: never twice in a row (no loop)`);
    assert.deepEqual(await stop({ stop_hook_active: false, last_assistant_message: "Done: all tests pass." }), {}, `${ev}: a normal stop is not touched`);
  }
});

test("2.6.5: every agent is told (R9); implementers start long commands in the background; the nudge says it too", () => {
  assert.match(AIW_RULES.R9, /runtime cancelled it/);
  assert.match(rulesText(), /R9\. Nobody refuses your tool calls/, "the lead's full rule list");
  // helpers learn it from the hooks at the moment it happens (PostToolUseFailure / SubagentStop fire inside helpers too),
  // so their prompts stay small; every helper still carries the short rules line
  for (const [name, a] of Object.entries(LEAD_SUBAGENTS)) assert.ok(a.prompt.includes(RULES_SHORT), `${name} has the rules line`);
  for (const name of ["backend-dev", "frontend-dev"]) if (LEAD_SUBAGENTS[name]) assert.match(LEAD_SUBAGENTS[name].prompt, /Run ONLY the tests of the files you changed[^\n]*FOREGROUND/, `${name}: targeted runs in the foreground (2.6.7: the whole suite only through ci_checks)`);
  assert.match(LEAD_SYSTEM, /stopped by a "declined" call \(R9\): send it back to work/);
  for (const t of [AIW_RULES.R9, RULES_SHORT, LEAD_SYSTEM, CONTINUE_LEAD, CANCELLED_CONTEXT, CONTINUE_AFTER_CANCEL]) assert.doesNotMatch(t, /Claude Code/, "no product names in prompts");
  assert.match(CONTINUE_LEAD, /Nobody asked you or your helpers to stop/);
});
