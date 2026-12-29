import { sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { clearChangeReply, readChangeReply, setChangeReplyRunner } from "../approvals/changeReply.js";
import { leadHooks, cancelledInTranscript } from "../agents/leadHooks.js";
import { limitHit } from "../engine/steps/claudeLead.js";
import { KeySpendMeter } from "../core/modelAccess.js";

// 3.10 part 1: stop always stops, a reply is understood before it is stored, costs are a run's own

test("3.10 control: clear stop and later words are read by code; real changes are not mistaken for them", () => {
  for (const s of ["Leave the ticket abc-141", "leave it", "stop", "Stop working on this ticket.", "please cancel ABC-7", "drop the ticket", "don't build it", "not needed", "no, forget it", "ok leave this ticket for now"])
    assert.equal(clearChangeReply(s), "stop", s);
  for (const s of ["later", "not now", "I'll check it later", "wait", "let me review it first"]) assert.equal(clearChangeReply(s), "later", s);
  for (const s of ["leave the header as it is", "stop using the old validator", "cancel button should be red", "drop the email part", "don't build the export, only the list", "skip the migration", "wait for the API before showing the table", "close the dialog after saving"])
    assert.equal(clearChangeReply(s), undefined, s);
});

test("3.10 control: the rest is read by a model; without one the words stay a change, except a plain question", async () => {
  setChangeReplyRunner(async () => ({ meaning: "stop" }));
  assert.equal(await readChangeReply("we decided against this one in the meeting", "plan"), "stop");
  setChangeReplyRunner(async () => { throw new Error("down"); });
  assert.equal(await readChangeReply("use the existing validator", "plan"), "change");
  assert.equal(await readChangeReply("what does step 3 do?", "plan"), "question");
  setChangeReplyRunner(undefined);
});

test("3.10 control: only a really cancelled call sends a stopping session back to work", async () => {
  const CANCEL = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
  const said = { stop_hook_active: false, last_assistant_message: "I've stopped as you asked and won't run anything more." };
  const h: any = leadHooks({ worktrees: ["C:/w"], protectedBranches: ["dev"] });
  assert.deepEqual(await h.Stop[0].hooks[0](said), {}, "the owner asked: it stays stopped");
  await h.PostToolUseFailure[0].hooks[0]({ error: CANCEL });
  assert.equal((await h.Stop[0].hooks[0](said)).decision, "block");
  await h.UserPromptSubmit[0].hooks[0]({});
  assert.deepEqual(await h.Stop[0].hooks[0](said), {}, "a new turn forgets the old cancellation");
  // the transcript proves it too, but only since the last message
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiw-tr-")), "s.jsonl");
  const cancelled = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: CANCEL }] } });
  fs.writeFileSync(f, `${JSON.stringify({ type: "user", message: { content: "go" } })}\n${cancelled}\n`);
  assert.equal(cancelledInTranscript(f), true);
  fs.appendFileSync(f, `${JSON.stringify({ type: "user", message: { content: "stop now" } })}\n`);
  assert.equal(cancelledInTranscript(f), false);
});

test("3.10 control: words about a rate limit are no usage limit; the CLI's own wording and errors are", () => {
  assert.equal(limitHit("The login endpoint keeps its rate limit of 5 tries.", undefined), false);
  assert.equal(limitHit("You've hit your 5-hour limit · resets 9pm (Asia/Kolkata)", undefined), true);
  assert.equal(limitHit("", "429 rate_limit_error"), true);
});

test("3.10 control: a resumed session on a key counts only this run's cost", () => {
  const m = new KeySpendMeter(() => 0, "x", new Date(), undefined, 40);
  m.see({ type: "result", total_cost_usd: 42.5 });
  assert.equal(m.costUsd, 2.5);
});

test("3.10 control: stop / later / unclear on an approval change nothing and leave it open; a change is stored", async () => {
  const { createTask, getTask } = await import("../engine/tasks.js");
  const { requestApproval, latestApproval } = await import("../approvals/approvals.js");
  const { decideAndApply } = await import("../engine/engine.js");
  const { getAwaiting } = await import("../conductor/state.js");
  const t = createTask({ projectId: "p", source: "jira", sourceId: "ZED-1", sourceRef: "ZED-1", title: "x", kind: "feature", state: "AWAITING_APPROVAL" });
  requestApproval(t.id, "implement_plan", {});
  const open = () => { assert.equal(getTask(t.id)!.state, "AWAITING_APPROVAL"); assert.equal(latestApproval(t.id)!.state, "pending"); assert.equal((getTask(t.id)!.data.feedback ?? []).length, 0); };
  const stop = await decideAndApply("ZED-1", "rejected", "me", "teams-personal", "Leave the ticket zed-1");
  assert.match(stop.message, /stopped/); open();
  assert.equal(getAwaiting()?.type, "confirm_cancel");
  assert.match((await decideAndApply("ZED-1", "rejected", "me", "dashboard", "later")).message, /waits for your decision/); open();
  setChangeReplyRunner(async () => ({ meaning: "unclear" }));
  assert.equal((await decideAndApply("ZED-1", "rejected", "me", "dashboard", "hmm the thing")).ok, false); open();
  setChangeReplyRunner(undefined);
  process.env.AIW_V310_OFF = "control";
  try { await decideAndApply("ZED-1", "rejected", "me", "dashboard", "later"); assert.equal(latestApproval(t.id)!.state, "rejected", "switched off: as before"); }
  finally { delete process.env.AIW_V310_OFF; }
});

test("3.10 control: taking over and cancelling stop the commands running in every folder of the ticket", async () => {
  const { spawn } = await import("node:child_process");
  const { trackProcess, setProcessKiller } = await import("../core/procs.js");
  const { createTask, updateTask, getTask } = await import("../engine/tasks.js");
  const { takeOver } = await import("../engine/steps/adopt.js");
  const { cancelTask } = await import("../engine/engine.js");
  const killed: number[] = [];
  setProcessKiller((pid) => { killed.push(pid); });
  const kids = [];
  for (const [ref, act] of [["ZED-2", (r: string) => takeOver(r, "me")], ["ZED-3", (r: string) => cancelTask(r)]] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-stop-"));
    sh(dir, "init", "-q"); sh(dir, "-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "-q", "--allow-empty", "-m", "x");
    const t = createTask({ projectId: "p", source: "jira", sourceId: ref, sourceRef: ref, title: "x", kind: "feature", state: "RUNNING" });
    updateTask(t.id, { worktree: dir });
    const kid = spawn(process.execPath, ["-e", "setTimeout(()=>{},20000)"], { stdio: "ignore" }); kids.push(kid);
    trackProcess(kid, dir);
    await act(ref);
    assert.ok(killed.includes(kid.pid!), ref);
    assert.notEqual(getTask(t.id)!.state, "RUNNING");
  }
  for (const k of kids) k.kill();
  setProcessKiller(undefined);
});
