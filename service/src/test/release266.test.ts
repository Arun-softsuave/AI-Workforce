import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "../core/db.js";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask, getTask, transition, mergeData, updateTask } from "../engine/tasks.js";
import { createJob, startJob } from "../kernel/mailbox.js";
import { resumeTask } from "../engine/engine.js";
import { ticketStatus, lastSaid, ageOf } from "../chat/askTools.js";
import { activityLine } from "../agents/leadHooks.js";
import { testWorkers, machineRule, CONTINUE_AFTER_IDLE } from "../engine/steps/claudeLead.js";
import { taskNow } from "../api/ops.js";
import { DESK_MAX_RESUME_TOKENS } from "../chat/askDesk.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";

// 2.6.6 (26 Nov, KAN-90): Teams said "stalled – lead stopped: idle, say resume" while the ticket ran, from saved values
// hours old; close jobs of merged PRs never started; a killed background test run left the session silent for 45 min.

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as any);
upsertProject(normaliseProject({ id: "p266", jira: { projectKey: "S" }, github: { repo: "acme/s", baseBranch: "dev" }, local: { path: process.cwd() }, roles: ["fullstack-developer"] } as any));
const item = (ref: string, data: Record<string, any> = {}) => createTask({ projectId: "p266", source: "jira", sourceId: ref, sourceRef: ref, title: `Ticket ${ref}`, kind: "assigned", data });
const running = (id: string) => { for (const s of ["TRIAGED", "QUEUED", "RUNNING"] as const) transition(id, s, "test"); };

test("2.6.6 (a): a close job starts beside a job that waits for a person (the claim no longer refuses it)", () => {
  const t = item("S-1");
  const waiting = createJob({ itemId: t.id, type: "ci_fix", recipe: "ci_fix" } as any);
  db().prepare("UPDATE jobs SET state='waiting' WHERE id=?").run(waiting.id);
  const close = createJob({ itemId: t.id, type: "close", recipe: "close" } as any);
  assert.equal(startJob(close.id)?.state, "running");
  // a normal job still waits behind it
  const other = createJob({ itemId: t.id, type: "comment_fix", recipe: "comment_fix" } as any);
  db().prepare("UPDATE jobs SET state='done' WHERE id=?").run(close.id);
  assert.equal(startJob(other.id), undefined);
});

test("2.6.6 (b)+(c): resuming clears the old error; a running ticket shows no old error and an old self-report is marked out of date", async () => {
  const t = item("S-2");
  running(t.id);
  transition(t.id, "FAILED", "test");
  updateTask(t.id, { error: "The lead session stopped without asking, planning or finishing: lead stopped: idle." });
  resumeTask(t.id);
  assert.equal(getTask(t.id)!.error, null, "resume clears the error");
  // even if an error is still saved, a working ticket does not show it as news
  updateTask(t.id, { error: "lead stopped: idle" });
  transition(getTask(t.id)!.id, "RUNNING", "test");
  mergeData(t.id, { lead: { livePhase: "build", livePct: 45, liveAt: new Date(Date.now() - 130 * 60_000).toISOString() } });
  const s = await ticketStatus(getTask(t.id)!);
  assert.doesNotMatch(s, /Last error/);
  assert.match(s, /last self-report at \d\d:\d\d, 130 min ago/);
  assert.match(s, /OUT OF DATE/);
  assert.match(ageOf(new Date().toISOString()), /0 min ago/);
});

test("2.6.6 (d): an activity line says how the command ended", () => {
  assert.equal(activityLine("Bash", { command: ". env.sh && pytest tests/a" }, 'exit=0 errors="0" failures="0" skipped="0" tests="337"'), "Bash . env.sh && pytest tests/a → 337 tests, 0 failed");
  assert.match(activityLine("Bash", { command: "pytest" }, "===== 12 passed, 1 failed in 3.2s ====="), /→ 12 passed, 1 failed$/);
  assert.match(activityLine("Bash", { command: "pytest -n 8" }, "Command did not complete within its 600s timeout and was moved to the background (ID: x)"), /→ moved to the background$/);
  assert.equal(activityLine("Read", { file_path: "a.py" }, "1 import x"), "Read a.py");
});

test("2.6.6 (e): live state reads what an agent last WROTE from its session log (not tool output)", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiw266-")), "s.jsonl");
  const line = (role: string, content: any, ts: string) => JSON.stringify({ timestamp: ts, message: { role, content } });
  fs.writeFileSync(f, [
    line("assistant", [{ type: "text", text: "Both builders are running." }], "2026-11-26T11:01:48Z"),
    line("user", [{ type: "tool_result", content: "337 passed" }], "2026-11-26T11:02:00Z"),
    line("assistant", [{ type: "tool_use", name: "Bash", input: {} }], "2026-11-26T11:03:00Z"),
    line("assistant", [{ type: "text", text: "The full backend suite passed: 14,556 tests." }], "2026-11-26T13:58:56Z"),
  ].join("\n"));
  const said = lastSaid(f, 4);
  assert.equal(said.length, 2);
  assert.match(said[1], /The full backend suite passed: 14,556 tests\./);
});

test("2.6.6: the stop after three cancelled reads (KAN-90, 19:23) is recognised; a real wait for the owner is not", async () => {
  const { stoppedForCancel } = await import("../agents/leadHooks.js");
  for (const said of [
    "The background job that was waiting for the full backend suite has finished too, with exit code 0. I still haven't read the pass count or coverage figure, because my last three tries to open the results were cancelled. I'm holding until you say \"continue\".",
    "An older partial backend test run hit its time limit and was stopped. It doesn't matter. I'm still holding until you say \"continue\".",
  ]) assert.equal(stoppedForCancel(said), true, said);
  for (const said of [
    "Plan sent for approval – waiting for the user to approve it.",
    "The plan is in Teams; I'll wait for your approval there.",
    "Both builders are still running. Next I'll review their diffs.",
  ]) assert.equal(stoppedForCancel(said), false, said);
});

test("2.6.6: coverage data files never go into a change (cov-data-clamav, KAN-90); real source files with that word do", async () => {
  const { classifyFile } = await import("../brain/standards.js");
  for (const f of ["cov-data-clamav", ".coverage.shard1", "backend/.coverage.ci-3", "kan90.coverage", "coverage-data"]) assert.equal(classifyFile(f, undefined, false).kind, "junk", f);
  for (const f of ["app/coverage_data.py", "src/lib/coverage-data.ts", "docs/coverage_data.md"]) assert.notEqual(classifyFile(f, undefined, false).kind, "junk", f);
  assert.equal(classifyFile("cov-data-clamav", undefined, true).kind, "source", "a file the team already has is never removed");
});

test("2.6.6 (f)+(g)+(h)+(i): desk session cap, silent-stop continuation, workers from free memory, no step counter", () => {
  assert.ok(DESK_MAX_RESUME_TOKENS > 0 && DESK_MAX_RESUME_TOKENS <= 200_000);
  assert.match(CONTINUE_AFTER_IDLE, /\[killed\]/);
  assert.match(CONTINUE_AFTER_IDLE, /FOREGROUND/);
  const GB = 1024 ** 3;
  assert.equal(testWorkers(2 * GB, 12), 1, "2 GB free (26 Nov): one worker, not 8");
  assert.equal(testWorkers(16 * GB, 12), 4);
  assert.equal(testWorkers(16 * GB, 4), 2, "never more than half the cores");
  assert.match(machineRule(2.4 * GB, 12), /2\.4 GB memory free, 12 cores: run tests with at most 1 parallel worker \(e\.g\. pytest -n 1/);
  for (const name of ["backend-dev", "frontend-dev"]) assert.doesNotMatch(LEAD_SUBAGENTS[name].prompt, /run_in_background/, `${name}: no background test runs`);
  const t = item("S-9", { lead: { livePhase: "build" } });
  updateTask(t.id, { playbook: "dev-claude", step_index: 1 } as any);
  running(t.id);
  const now = taskNow(getTask(t.id)!).now;
  assert.doesNotMatch(now, /step \d+ of \d+/);
  assert.match(now, /the lead session is building/);
});
