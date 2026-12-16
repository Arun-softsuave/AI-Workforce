# Claude-led tickets (dev-claude) – observed bugs

This log covers the new Claude-session path only (`aiw config orchestrator claude`, playbook `dev-claude`). Bugs in the fixed pipeline stay in `OBSERVED-BUGS.md`.

It was started on 21 Nov 2026, during the first live run of KAN-79 and KAN-80 on the new path (commits `fe0026f`, `07649ab`, `fec3db7` on `aiw-1.3`).

Each bug lists:
- **Seen**: what happened, with evidence.
- **Cause**: why it happened ("not confirmed" when we don't know yet).
- **Impact**
- **Fix**: what to change.
- **Status**

---

## L1. A long lead turn fails after 2 "continue" nudges
- **Seen (21 Nov, live, KAN-80):**
  - The lead sent its backend and frontend helpers off and ended its turn to wait for them.
  - The plugin sent "Continue exactly where you stopped…" at 14:02:49 and again at 14:19:54.
  - After the second nudge the lead said "I've stopped as you asked", because it read the nudge as an instruction.
  - Session `3d04085e-589f-4bb0-bf88-ab2610c24745`; the nudges are in its transcript.
- **Cause (confirmed):**
  - `runLead()` in `service/src/engine/steps/claudeLead.ts` allows `MAX_CONTINUATIONS` (2) nudges when a turn ends without `ask_user` / `request_plan_approval` / `finish`.
  - A lead that waits for background helpers ends turns many times on a large ticket.
  - On the third end, `claude_lead` returns `fail`: "The lead session stopped without asking, planning or finishing".
- **Impact:**
  - High. Size-L tickets will fail in the middle of building.
  - Nothing is lost: `aiw resume KAN-xx` resumes the same session.
- **Fix:**
  1. In work and fix modes, keep continuing while the session makes progress (new tool calls, file changes, or helpers still running), with a high safety cap (about 30), instead of a fixed 2.
  2. Reword the nudge so it isn't read as "stop". For example: "Your helpers may still be working. Wait for them or check their results, then continue the ticket. Call finish only when everything is verified."
  3. Write a test where the lead ends 5 turns without an outcome while making progress → no fail.
- **Status:** open. The fix is waiting until KAN-79 and KAN-80 finish, because it needs a service restart.

## L2. Tokens, phase and turn count update only when a turn ends
- **Seen (21 Nov):**
  - `aiw show KAN-80` stayed at "Tokens: 543858" for more than 30 minutes while the lead and its helpers were building.
  - `data.lead.phase` still said `plan` after the plan was approved and the build had started.
- **Cause (confirmed):**
  - `claude_lead` saves usage (`ctx.usage`) and `data.lead` (phase, turns) only after `runLead()` returns.
  - Live activity lines are streamed, but tokens are not added to the task as the run goes.
  - `phase` becomes `build` only on the save after the approval.
- **Impact:** medium. The dashboard and `aiw show` under-report cost and show the wrong phase during long turns.
- **Fix:**
  1. Add tokens as the run goes. Use `addUsage` with deltas from `result` / `assistant` usage, without counting them twice at the end.
  2. Set `phase: "build"` as soon as the approval is read, at the start of the resumed turn.
- **Status:** open.

## L3. `aiw show` does not show the ticket's Claude session
- **Seen (21 Nov):** `aiw show KAN-79` lists the steps but not the session id, phase or `claude --resume` command. Only the Teams/status text (`statusText`) and the API (`taskSummary.session`) have them.
- **Cause:** `leadSessionInfo()` (`service/src/api/ops.ts`) is not used by the CLI `show` command.
- **Impact:** low. The user has to ask for the session id to watch it.
- **Fix:** print the 🧠 line (phase, turns, `cd "<worktree>" && claude --resume <id> --fork-session`) in `aiw show` for dev-claude tickets.
- **Status:** open.

## L4. The watch command must use `--fork-session`
- **Seen (21 Nov):** the status line built by `leadSessionInfo()` is `claude --resume <id>`, without `--fork-session`.
- **Cause:** written before it was clear that the session may be live.
- **Impact:** medium. Resuming a live session from a terminal means two writers in one session, so the user's messages can mix into the lead's turn.
- **Fix:** add `--fork-session` to the watch command, or show the read-only viewer `node scripts/watch-lead.mjs KAN-xx` (added 21 Nov, not committed yet).
- **Status:** open.

## L5. The lead edits shared test or CI config without asking
- **Seen (21 Nov, KAN-80, 14:03):** the lead edited the frontend `vitest.config.ts` to add its new module to the coverage list ("only strengthens the gate").
- **Cause:** nothing in the lead prompt or the hooks treats shared config (test, CI, lint, build, dependency files) as needing a reason or approval.
- **Impact:** medium. Unrequested changes to shared config end up in the PR, and reviewers may reject them.
- **Fix:**
  1. Lead prompt: change shared config files only when the ticket needs it, and list every such change with its reason in `finish`.
  2. Show those files in their own section of the PR approval message.
  3. Optionally a hook that flags edits to `*.config.*`, `.github/**`, lock files and `package.json` scripts.
- **Status:** open.

## L6. A fresh restart of a ticket asks the same questions again
- **Seen (21 Nov):**
  - KAN-79 and KAN-80 were cancelled on the pipeline and started fresh on dev-claude. The old runs had 5 answered questions each.
  - The new tickets started with 0 clarifications, and KAN-79 asked again.
- **Cause:**
  - Clarifications live on the task (`data.clarifications`), and the new run is a new task.
  - The decision log (`knowledge/decisions.ts`) is reused for triage questions only, not for the lead's `ask_user`.
- **Impact:** low to medium. The user answers twice.
- **Fix:** on `claude_setup`, copy the clarifications and decisions of the latest cancelled run of the same Jira key into the new lead, and say so in the brief ("Answers from an earlier run").
- **Status:** open.

## L7. The lead's test runs are not limited across tickets
- **Seen:** by design since `fec3db7` (lead sessions run like separate terminals).
- **Cause:**
  - `thinkingOnly()` (`kernel/scheduler.ts`) makes a dev-claude lead light in every step except `publish_parts`.
  - Two leads may run the full backend suite at the same time on the shared `.env` test database (`workflow.testDatabase: env`).
  - The final `prepublish` (`claude-part-finish`) is still limited by the repo limit.
- **Impact:** medium. Tests can fail or flake because of the other ticket's data, and the lead may chase failures that aren't its own.
- **Fix:** give each lead its own temporary test database (the existing `testDatabase: temp` mode / `agentTestEnv`), or a per-repo lock around the compact `run_tests` tool only (reading and editing stay parallel).
- **Status:** open, not yet seen failing.

## L8. A session cannot start before its folders exist
- **Seen (21 Nov):** both tickets showed 0 agents until all 4 worktrees were created.
- **Cause:**
  - `claude_lead` runs after `claude_setup` (worktree + package install per repo).
  - A session is tied to the folder it started in, so it cannot begin in the main repo and move into the worktrees later.
- **Impact:** low since `fec3db7`: setup now starts at once and in parallel, so it is a wait of a minute or two.
- **Fix (optional):** create the worktrees first without installing packages (fast), start the lead, and install packages in the background before the first test run.
- **Status:** open (improvement).

## L9. Teams: a message without a ticket key goes to the focused ticket
- **Seen:** by design (`conductor/sessionRoute.ts`), reported by the builder of that file.
- **Cause:** without a key, `sessionTurn` uses the chat focus (the last ticket talked about).
- **Impact:** medium. A general question ("what's on my plate?") can reach the focused ticket's session.
- **Fix:**
  1. Route a message without a key to the session only when it quotes or replies to that ticket's message.
  2. Otherwise send it to the Conductor / desk.
  3. Narrow the command words that start a message ("fix…", "review…", "run…" currently always go to the old path).
- **Status:** open.

## L10. A PR fix waits while the lead's own turn runs
- **Seen:** by design (`engine/steps/claudeFix.ts`), reported by its builder.
- **Cause:** one session cannot run two turns at once, so `claude_fix` returns `later` every 2 minutes while the lead is busy.
- **Impact:** low. It only matters if a PR gets comments while the same ticket's lead is still working (for example on rework).
- **Fix:** none needed now. Show "waiting for the ticket's session to finish its turn" as the hold reason.
- **Status:** open (watch).

## L11. A PR fix's cost is added to the ticket, not to the fix job
- **Seen:** by design (`leadTurn` adds usage to the lead).
- **Impact:** low. The fix approval message under-reports the fix's cost.
- **Fix:** also record the fix turn's tokens on the fix job's step row (without adding them to the ticket total twice).
- **Status:** open.

## L12. Read-only helpers can still run Bash
- **Seen:** `qa-verifier` and `design-checker` (`agents/leadAgents.ts`) have Bash so they can run tests and take screenshots.
- **Impact:** low. They are read-only by prompt only, though the lead's hooks still block push, merge, `gh` and writes outside the worktrees.
- **Fix:** a PreToolUse rule for sidechain (helper) calls that denies Edit/Write and file-changing shell commands for helpers marked read-only.
- **Status:** open.

## L13. Coverage-skip flags for jest / vitest are untested against real runners
- **Seen:** the bug-#15 fix (`agents/tools/compact.ts` `targetedCoverageOff`) adds `--coverage=false` (jest) and `--coverage.enabled=false` (vitest). Only the pytest path was tested end to end.
- **Impact:** low until a jest or vitest repo hits it.
- **Fix:** an opt-in live test against a sample project with jest and vitest coverage thresholds.
- **Status:** open.

## L14. The low-memory rule and a running rebase held new tickets for minutes
- **Seen (21 Nov, 13:28–13:43):**
  - KAN-79 and KAN-80 workspace setup was held: "low memory (1.0 GB free, a build needs 2.5 GB)".
  - A KAN-54 rebase (job type `rebase`, counted as a build) was running.
  - The dashboard showed 0 agents.
- **Cause (confirmed):** the scheduler's memory rule (`limits.minFreeGbForHeavy` 2.5) applied to `claude-part-ws` setup jobs.
- **Fix:** applied in `fec3db7`. Claude-led setup and lead jobs are light. Settings changed to `maxParallel` 8 and `minFreeGbForHeavy` 1.
- **Status:** fixed (watch: rebase jobs still count as heavy for pipeline tickets).

## L15. The lead cannot read its own background test output (outside its folders)
- **Seen (21 Nov, 14:39, KAN-79):**
  - The lead ran the full backend suite as a background Bash task.
  - It then tried to Read the task's output file at `C:\Users\Arun\AppData\Local\Temp\claude\…\tasks\b07wp4tl2.output`, and the read was denied.
  - The lead stopped: "you declined my attempt to read its results, so I don't know whether it passed".
- **Cause (likely):**
  - The session runs with `permissionMode: "dontAsk"`.
  - Reads outside `cwd` / `additionalDirectories` need permission, and in that mode they are denied.
  - Claude Code writes background-task output under the system temp folder, which is outside the ticket's worktrees.
- **Impact:** high. Any long test run the lead starts in the background ends in a stop.
- **Fix:**
  1. Add the Claude Code temp tasks folder to the lead's allowed read paths (an `additionalDirectories` entry or a `Read(<temp>/claude/**)` allow rule), read-only.
  2. Tell the lead (and the helpers) to run test suites in the foreground or through the compact `run_tests` tool, not as background shell tasks.
  3. Write a test that a lead can read the output of its own background task.
- **Status:** open.

## L16. The Claude plan's usage limit stops the sessions; the ticket isn't paused until the reset
- **Seen (21 Nov, 14:40, KAN-80):** the session's last message was "You've hit your 5-hour limit · resets 9pm (Asia/Kolkata)". Both leads use the `claude-login` provider (your Claude plan).
- **Cause:** the plan's 5-hour usage limit. `runLead()` treats the result like any other end of turn. It doesn't recognise a usage limit, so the ticket fails, or uses up its continuations, instead of waiting.
- **Impact:** high on a subscription login. Two large tickets with parallel helpers used the 5-hour allowance in about 70 minutes, and the work stops mid-build.
- **Fix:**
  1. Recognise usage-limit and rate-limit results ("hit your … limit", "resets <time>", 429).
  2. Pause the ticket with `waitsFor: "retry_at"` until the reset time, so `autoResume` resumes the same session by itself.
  3. Tell the user once in Teams ("paused until 21:00 – Claude usage limit").
  4. Count it in `noteRateLimit()` so fewer sessions start.
  5. Optionally fall back to an API key if one is configured.
- **Status:** open.

## L17. The lead's own tools were refused once ("The user doesn't want to take this action right now")
- **Seen (21 Nov, 15:07, KAN-79):**
  - `mcp__aiw_lead__design_doc_update` and `mcp__aiw_lead__ask_user` both returned "The user doesn't want to take this action right now. STOP what you are doing…".
  - The lead stopped and wrote "you declined both my design-doc update and my question".
  - The same tools worked before (14:52) and again after the next carry-on nudge (15:16). The tool names match the allow list (checked).
- **Cause:** not confirmed. The text is Claude Code's refusal for a tool that isn't allowed, or for a call made while the turn is being interrupted. The likely cause is a call that came in while the SDK was closing the turn, so the in-process `aiw_lead` server or the permission check was no longer there. Another possible cause is a mismatch in `dontAsk` mode.
- **Impact:**
  - Medium. The lead loses a question or a design-document update and pauses until the next nudge.
  - If the lost call was `ask_user`, your question never reaches Teams.
- **Fix:**
  1. Log every denied `aiw_lead` call with the turn's state.
  2. Add `canUseTool` that always allows the `aiw_lead` / lookup / compact MCP tools, so `dontAsk` cannot refuse them.
  3. If `ask_user` was refused, re-send it on the next nudge.
- **Status:** open, seen once.

## L18. The dashboard makes Claude-led tickets look stuck
- **Seen (21 Nov, 21:15 IST, screenshot):**
  - KAN-79 card: "working 58 min · 3k tokens". KAN-80 card: "120 min · 573 tokens". Both have an almost empty progress bar.
  - Header: "2 of 1 slots in use" and "1 of 8 slots… limited by this computer (0.4 GB free memory)".
  - KAN-79 timeline: "KAN-79 failed" and a "failed" Teams message at 20:20, then "again – retry after a failed check" and "again – the service restarted while it ran" at 20:21. Meanwhile both sessions were working (live transcripts, helpers running).
- **Cause:**
  - **Tokens:** L2. The card shows only the tokens streamed in the current turn's activity line; the ticket total is added only when the turn ends.
  - **Progress:** `claude_lead` is one long step and the lead's `report_progress` rarely sends a percentage, so the bar stays near its start.
  - **"2 of 1 slots":** the slot plan dropped to 1 because free memory fell to 0.4 GB. The two leads were already running and Claude-led tickets don't wait for memory (`fec3db7`), so the count goes over the limit.
  - **"failed" at 20:20:** a real failure from L1 (fixed in `ae19159`). It was followed by an automatic retry and the restart; the timeline gives no sign that the ticket recovered.
- **Impact:** medium. You can't tell from the dashboard that the tickets are healthy.
- **Fix:**
  1. Live token totals (L2).
  2. A milestone-based progress for `claude_lead`: understood 10%, plan 20%, approved 30%, building 30–70%, reviewing 70–85%, verifying 85–95%, finish 100%. The lead tool `report_progress` should also require `pct`.
  3. Show "2 running · memory low (0.4 GB) – no new work starts" instead of "2 of 1".
  4. After a failed step that was retried, mark the failure in the timeline as "recovered".
- **Status:** open.

### L17 – update (21 Nov, 21:28 IST)
- **Pattern confirmed:** every refusal happens at the moment the lead acts on a **background helper's task-notification**:
  - KAN-79 at 15:07 UTC
  - KAN-80 at 15:30, 15:41 and 15:58 UTC (`SendMessage`, and a `Bash` full-suite run "declined three times")
- **Any tool is refused**, including Bash, which is on the allow list.
- **Likely cause:**
  - `query()` is called with a plain string prompt, so its input channel closes after the first result.
  - Later turns that Claude Code starts by itself, for background-task notifications, have no control channel, so the permission check and our PreToolUse hook cannot run. The CLI then refuses the call and tells the model to stop.
  - The carry-on nudge (L1) starts a new turn with a live channel, which is why it always recovers.
- **Fix:** run the lead in **streaming-input mode**: pass an async generator as the prompt that stays open until the step ends, so every turn, including notification turns, has the channel. Alternatively, tell the lead not to start helpers in the background (run them in the foreground) until that is done.

## L19. Pausing or stopping a lead leaves its test runs behind, and runs pile up
- **Seen (21 Nov, 22:07 IST):**
  - After you paused KAN-80, two of its full backend suites were still running: `pytest tests/ -n 4 --cov=app`, started 21:44 and 21:49 IST, with 4 xdist workers each.
  - KAN-79 also left earlier runs behind (crashed or refused ones, see L17).
  - Free memory stayed at about 0.3–0.4 GB, and tests failed with `MemoryError`.
- **Cause:**
  - A pause (`stopItemJobs`) doesn't abort the lead session; only cancel calls `abortLead`.
  - Background Bash tasks that a lead starts survive the end of its turn, its abort, and the refused turns of L17. The lead then starts a new run without stopping the old one.
- **Impact:** high on this PC. Old runs fill memory, new runs crash, and the leads re-run tests again and again.
- **Fix:**
  1. `abortLead` on pause too, and kill the session's whole process tree (`spawnAgentProcess` already uses `taskkill /T`). Also kill any shells the session started, found through its shell-snapshot id.
  2. One full-suite run per repository at a time: a lock in the compact `run_tests` tool, and lead/helper prompts that say to run suites through `run_tests`, not background Bash.
  3. Before a new full run, check for and stop the previous one.
- **Status:** open.

## L20. After the lead finishes, the parts never start their final checks
- **Seen (21 Nov, 22:17 IST, KAN-79):**
  - The lead called `finish` and `claude_handback` switched both parts to `claude-part-finish` and set them to QUEUED.
  - Each part still had its `claude-part-ws` job waiting at `part_ready` ("waiting for the lead"), so the kernel started no new job and the parts sat QUEUED.
- **Cause (confirmed):** the kernel allows one active job per item. Changing the item's playbook doesn't replace a job that is waiting.
- **Fix:** `claude_handback` now calls `stopItemJobs(part)` after re-queueing it, so a fresh job runs the final-checks recipe (in the code, deployed at the next restart). KAN-79 was unblocked by hand (stale jobs closed).
- **Also seen:** right after, the final checks waited for a slot ("all slots busy (1 of 1)"). The slot plan drops to 1 slot when free memory is below `minFreeGbForHeavy`. That setting was lowered to 0.5 GB.
- **Status:** fixed in the code, live at the next restart.

## L21. A "tests fail" stop doesn't say which tests failed
- **Seen (22 Nov, 02:11 IST, KAN-80@nue-backend):**
  - After 2 fix rounds, prepublish stopped with "Stuck: Tests fail: ........ [ 0%] · ........ [ 1%] · ……". The note holds only pytest's progress dots.
  - No failing test names were kept in `data.stuck`, the task error or the service log (the log had rotated by 23 Nov).
- **Cause (likely):** `stuckResult` / `failureSummary` take the first lines of the test output. Pytest's quiet mode prints a long run of progress dots first and the `FAILED …` summary last.
- **Impact:** medium. Nobody can tell what failed without re-running the full suite.
- **Fix:** build the failure summary from the end of the output and pick the `FAILED` / `ERROR` lines and the `N failed, M passed` line (any runner: pytest `-rfE`, jest/vitest `✕` / `FAIL` lines). Keep the last 200 lines of the run in the item's folder.
- **Status:** open.

## L22. "retake screenshots" re-uploads the old pictures when the code didn't change
- **Seen (23 Nov, 14:40 IST, KAN-79 PR #134):**
  - `retake screenshots KAN-79@nue-frontend` finished in minutes with "1 page added to PR #134".
  - The picture was byte-identical to the first one (127312 bytes), still showing "QA Demo (AI Workforce)" and "not assessed". The new setup note and the account-rename rule were never applied.
- **Cause (confirmed):** `captureScreenshots` (`engine/screenshots.ts` ~233) returns the saved screenshots when `prev.head === head`. An explicit retake doesn't bypass that.
- **Fix:** an explicit retake (Teams/dashboard) sets a flag that skips the reuse once. Done by hand for KAN-79 (saved screenshot record cleared), code fix pending.
- **Status:** open.

## L23. The plugin's own test account carried an AI name into PR screenshots
- **Seen (23 Nov, PR #134):** the account made by `createDemoAccount` was named "QA Demo (AI Workforce)" (`engine/qaSession.ts` `fieldValue`). The name was visible in the PR screenshot, which breaks the no-AI-attribution rule.
- **Fix:** `9f36486`. New accounts are named "QA Demo", and the live rules tell the screenshot agent to rename an existing account with an AI name through the app's profile before any picture. The first image stays in the history of the `pr-screenshots/KAN-79` branch.
- **Status:** fixed in the code. The KAN-79 pictures are being retaken.

## L24. After a restart, a final-check step can hang with no process and no activity
- **Seen (23 Nov, 14:39 to 16:52 IST, KAN-80@nue-backend):** its `claude-part-finish` job was "running" at `prepublish`, but `activity_at` had not changed since 09:09 UTC and no test process was running in its worktree. A normal `aiw service restart` waited for it indefinitely; `--now` re-queued it.
- **Cause:** not confirmed. Most likely the job was taken over during a restart and its in-memory run was lost, while the row stayed "running". `recoverJobs` only runs at service start.
- **Fix:** a watchdog for running jobs. When a job is "running" with no activity for more than N minutes and no live process, re-queue it at its step (the stale-job sweep should cover kernel jobs). A normal restart should not wait for a job that has no live work.
- **Status:** open.

## L25. Rebase / conflict jobs start from the PR's GitHub head and miss the ticket's local commits
- **Seen (23 Nov, 17:05–17:40 IST, KAN-79):**
  - The ticket's session committed the review fixes locally (backend 426f331, frontend cdce586 + a80b710).
  - The plugin's rebase jobs checked out the PR heads from GitHub (`refs/aiw/rebase/<n>`) into separate folders, merged dev and pushed. Frontend #134 got only the dev merge (79c763f) without the fixes, and its green CI tested the old code.
  - On the backend the tests failed after the merge, so nothing was pushed.
- **Cause (confirmed):** `rebase_prepare` works from the PR head, not from the ticket's part worktree. Commits made after the PR was raised (by the lead's fix turn, or by hand) are never published by this path.
- **Fix:**
  1. Before a rebase, compare the part worktree with the PR head. If the worktree is ahead, rebase or merge from the worktree branch (or push it first through the fix-publish path, with its checks).
  2. A lead fix turn on an open PR always ends with the fix-publish step (checks, then push).
- **Also seen:** a "rebase …" request worded without a command word went to the ticket's session chat (L9), and the conductor read "fix PR 177: rebase…" as a comment fix. The deterministic path is the `fix_pr` tool with `mode: rebase`.
- **Status:** open.

## L26. "accept results" runs the re-record command without the CI steps before it, and re-explains old failures
- **Seen (23 Nov, 20:00 IST, KAN-80):**
  - `accept results KAN-80@nue-backend Regression replay (synthetic catalogue)` ran `run_regression.py baseline` against a database the CI job's earlier step ("Build the synthetic catalogue") had never built. It failed with `relation "ai_conversation_states" does not exist`.
  - Before that, the pause explanation described an old migration crash (`KeyError 0108_evidence_ledger`, naming a file that no longer existed) while the real difference was additive replay changes.
  - The re-record also rewrote all 11 baselines where only 3 changed.
- **Fix:**
  1. Run the accept command as the last step of the same CI job: start its services and run every step before it.
  2. Explain from the current run's output only (cache by output hash, not by check + commit).
  3. Keep only the baseline files whose content really changed (compare parsed JSON), and restore the rest.
- **Done by hand for KAN-80:** fresh pgvector → build catalogue → baseline → replay (11/11 same) → kept ALT-06/09/10 only → commit f455495f.
- **Status:** open.

## L27. A Figma link in the "start" message is dropped – the Teams Operator takes the message before the link reader
- **Seen (11 Dec, 13:29 IST, KAN-141, 3.5.0):**
  - Sent: `start KAN-141` plus `Figma: https://www.figma.com/design/d3bnPo5brHzMrWdyuFwNRd/Nue-Marketplace?node-id=2778-23494`.
  - The audit log shows `teams.intent {"path":"operator"}` and then `conductor.tool start`. No link was read and nothing was attached.
  - Ticket `t_58c31f3d8551`: `data.framePointers` is empty, `designFrameChoice` is empty, the design document has no Figma line, and there is no `inputs` row for the link.
  - The plan was written and approved without the design. The design-checker helper was not offered (`hasFigmaFrames` is false).
  - The same thing happened on the first KAN-141 run (9 Dec), where the link also had to be sent a second time.
- **Cause (confirmed in code):**
  - `intake/teamsIntent.ts:617` sends every message the fixed commands don't take to the Operator (`chat/operator.ts`).
  - The link reader `conductor/linkStart.ts linkTurn`, which opens the links and saves Figma frames through `knowledge/itemLinks.ts attachLinks` → `data.framePointers`, runs only later (`teamsIntent.ts:652`). It is reached only when the Operator is off or fails.
  - The Operator's `start` tool (`conductor/tools.ts`) has no argument for links, so the links are lost.
- **Impact:** high. The UI is planned and built without the user's design, and the pre-PR Figma comparison is skipped ("no Figma frame in the design document").
- **Fix (generic):**
  1. Run `linkTurn` before the Operator for any message that contains links (or let the Operator's `start` call `attachLinks` with the links of the original message).
  2. Guard test: "start <KEY> <figma link>" with the Operator on → `framePointers` holds the frame and the design document has the pointer line.
- **Status:** fixed in 3.5.1 – teamsIntent attaches the links of any message for a ticket before the Operator (linkStart.attachMessageLinks / attachPendingLinks).

## L28. Operator replies claim actions that no tool performed
- **Seen (11 Dec, KAN-141):**
  - 13:29 IST, after the start: "I gave it your Figma link (node 2778-23494) as the design to follow." Nothing was attached (L27).
  - 14:04 IST, after "Figma for KAN-141: <link>": "The build already had this link from the start, because it was also passed in when I started the ticket." This is false for the same reason.
  - The tool result for the second message only said the text was queued for the running session (`work.now {"how":"running session"}`).
- **Cause (confirmed):**
  - The Operator writes its reply freely. Its rule "never promise an action that none of your tools performs" (`chat/operator.ts:82`) is prompt text only.
  - Nothing checks the reply against the tool results.
- **Impact:** medium–high. The user is told the design is in use when it isn't, so they don't resend it or check it.
- **Fix (generic):**
  1. Tool results return facts (for example `attached: [frames]`, `queued: true`).
  2. Before sending, the reply is checked: a claim of attaching, sending or saving needs a matching fact. Otherwise the sentence is replaced with the fact ("queued for the session", "not attached").
  3. Guard test: a start without attached links must not produce "gave it your Figma link".
- **Status:** fixed in 3.5.1 – chat/operator.ts checkLinkClaims: a design claim without an attached frame is removed and corrected.

## L29. A Figma link sent to a running ticket stays chat text – never saved as the ticket's frame
- **Seen (11 Dec, 14:04 IST, KAN-141):**
  - "Figma for KAN-141: <link>" went through the Operator's `work_now` into `data.leadInbox` (`queueLeadMessage`).
  - It is delivered only at the reply of the lead's next lead tool call (`leadTools.ts withInbox`). At 14:06 it was still waiting while `ci_checks` ran.
  - `data.framePointers` stayed empty.
- **Cause (confirmed):** `work_now` passes the text only. The link is not opened and not run through `attachLinks`. `framePointersFor` and `hasFigmaFrames` read only `data.framePointers` and the pointer lines in the design document.
- **Impact:** high for UI tickets.
  - The lead can read the frame with its Figma lookup tool once it sees the message, but late (here after the build and quick checks).
  - The design-checker helper stays off.
  - The pre-PR Figma comparison still skips unless the lead writes the pointer into the design document itself.
- **Fix (generic):**
  1. Any message with a Figma link for a ticket (start, `work_now`, an answer) runs `attachLinks` first, which saves the frame and adds the pointer line to the design document. Then the text is queued.
  2. A newly attached frame during a build is a "design changed" event: the lead is told at once (not only at its next tool call), and the design check is due before the PR.
  3. Guard test for both paths.
- **Status:** fixed in 3.5.1 – attached links of a running ticket are queued to its lead once (notifyLeadOfLinks); frames go to data.framePointers.

## L30. A Teams message queued for the lead is handed to whichever agent calls a lead tool first – here a helper, who ignored it
- **Seen (11 Dec, KAN-141):**
  - The Figma message queued at 14:04 IST (L29) was delivered at 14:49 IST inside the reply of `design_doc_section("Contract")`. That call was made by the **backend-dev helper** writing tests (subagent `ad9884acb97094a46`), not by the lead.
  - The helper treated it as data and only mentioned it at the end of its report: "it's for you to handle".
  - The lead read that report at 14:58 and went on with the backend review and CI fixes. It did not open the frame, did not answer in Teams and did not record the change.
  - `data.leadInbox` is now empty, so the message counts as delivered. No Teams reply was sent.
- **Cause (confirmed):** `agents/tools/leadTools.ts withInbox` appends the inbox to the reply of *any* lead tool call and then clears it. Helpers share the lead's tool server (they call `design_doc_section`, `run_tests` and others), so the first caller gets the message. In this case that was a helper whose brief says to treat tool text as data.
- **Impact:** high. The user's instruction is lost without anyone noticing, while the Operator has already said it was applied (L28).
- **Fix (generic):**
  1. Deliver inbox messages only to the lead's own calls (check the caller, or use a separate lead-only tool), never to helpers.
  2. Delete a message from the inbox only after the lead has acknowledged it (a `send_teams` reply or `queue_change`). If no acknowledgement arrives within N minutes, tell the user in Teams.
  3. Guard test: a helper's tool call never takes the inbox, and the lead's next call does.
- **Status:** fixed in 3.5.1 – helpers' read tools never take the inbox; messages are pushed into the open session, kept until send_teams / queue_change, Teams told after 10 min.

## L31. Helpers fix quick-check failures blind: no failure output, and run_tests passes where the check fails
- **Seen (11 Dec, KAN-141 backend, 3.5.0):**
  - The quick check (`ci_checks`, tests run in the CI job's form) failed 3 times: at 15:12 IST (1 test), 16:07 (20 tests) and 16:31 (the same 20).
  - The fix helpers ran the same files with `run_tests` and got a plain "OK" with no counts. They could not reproduce the failures.
  - `ci_checks_result` had "no stored result" for the helper. Shell `pytest`, `gh` and `cat` were blocked by hooks.
  - The helper at 16:07–16:19 stopped without a fix ("I can't reproduce any of the failures and I won't guess"). The lead then re-ran the 12-min check, got the same 20 failures, and asked the user.
- **Cause (confirmed from transcripts):**
  - The check's failure output (assertion and traceback per test, and the run form: `-n 2`, markers, shared DB, files run together) is not handed to the helpers.
  - `run_tests` runs files in a different form than the check (separately, without the CI job's flags), so order and shared-state failures pass there.
  - `run_tests` hides counts on success.
- **Impact:** high for time. In this run about 40 min of blind fixing and repeated checks, and the user had to answer a question the evidence could have settled.
- **Fix (generic):**
  1. `ci_checks` stores per-test failure text and the exact command and form. The lead's brief to a fix helper includes it automatically, and `ci_checks_result` serves it to helpers too.
  2. A `run_tests(form: "ci")` mode reruns the failing set exactly as the check did (same flags, markers and file set), so helpers reproduce before they fix.
  3. `run_tests` reports passed/failed counts.
  4. When the failure also happens on base (`tests.base_compare`), say so with the evidence before any fix round.
  5. Guard tests for all four.
- **Status:** fixed in 3.5.1 – run_tests gets the quick check's test environment; failure report items/<lead>/ci/<repo>.md; ci_checks_result serves the stored result; run_tests({ failed: true }); counts on OK.

## L32. The local test database is always named `qa`, so a repo's "only wipe test databases" guard breaks its real-commit tests
- **Seen (11 Dec, KAN-141 backend):**
  - 8 real-commit tests in `tests/early_access/test_staff_delete.py` fail in their cleanup in the quick check.
  - Earlier, the rows they left behind caused the 20 `test_staff_export.py` failures (questions at 16:35 and 18:41 IST).
  - The repo's cleanup refuses to wipe any database whose name has no `test` segment. GitHub CI uses `nue_market_test`, so it passes there.
  - `tests.base_compare` shows the same failures on dev, but only on this computer.
- **Cause (confirmed):** `engine/localStack.ts:421-423` hard-codes the database name `qa` for the temporary Postgres, MySQL and Mongo.
- **Impact:** high.
  - About 2.5 h of KAN-141: 4 extra quick checks, 2 helper rounds and 2 questions to the user.
  - Tests that pass on GitHub CI are reported as failing, including as "failing on base".
- **Fix (generic):**
  1. Take the database name from the CI job's own service env (`POSTGRES_DB`, `MYSQL_DATABASE`) or from the `DATABASE_URL` in the test job.
  2. Otherwise use a name with a `_test` suffix.
  3. Guard test: a workflow with `POSTGRES_DB: x_test` gets a temporary database named `x_test`.
- **Status:** fixed in 3.5.1 – localStack.testDbName: aiw_<tag>_<CI test database name> (else <repo>_test); step-level env read.

## L33. The finish gate ignores a failure the user has accepted – the lead keeps re-running the check
- **Seen (11 Dec, 18:43 IST, KAN-141):**
  - The lead asked whether the 8 environment failures (L32) may be treated as the checker's problem. The user answered "you decide", and the recommended option was "accept".
  - `finish` still answered "Not yet – nue-backend: ci_checks FAILS … 1 failing test". That was the third refusal.
  - The lead started another full 12-min `ci_checks`, which will fail the same way.
- **Cause (confirmed from the tool replies):** `finishGate` asks for `ask_user` when the user must accept a failure, but it has no record of such an acceptance. Only a passing `leadCi` on the head counts.
- **Impact:** high. The ticket can loop on check → refused → check until the user steps in by hand.
- **Fix (generic):**
  1. An accepted failure is stored as a `leadCi.accepted {tests, head, by, reason}` entry. The finish gate passes when every remaining failure is in it and the head matches.
  2. The accepted failures are listed in the PR as "fails only on this computer: …".
  3. Guard test.
- **Status:** fixed in 3.5.1 – accept_failures records the user's acceptance; finishGate lets exactly those ids through; loop signature by failing ids.

## L34. Pausing a ticket lets the running check finish, and the session's process stays alive
- **Seen (11 Dec, 18:55 IST, KAN-141):**
  - `pause` (dashboard action) set the ticket to PAUSED at 18:55:26.
  - The backend `ci_checks` it had started at 18:43 kept running until 18:56:08 (pytest pid 39572).
  - The lead's Claude process (pid 39084) was still alive and idle afterwards. The transcript stopped at 18:56:18.
- **Cause (confirmed):**
  - `abortLead` (`engine/steps/claudeLead.ts:58`) only signals the session's AbortController.
  - A lead tool already running (`ci_checks`, a test run) is not cancelled. The SDK child process is not ended once the abort is handled.
- **Impact:** low–medium. Minutes of extra CPU and database use after a pause, and a leftover process.
- **Fix (generic):** on pause or cancel, also stop the item's running check and test processes (tracked per item). End the SDK child process if it hasn't exited within N seconds. Guard test.
- **Status:** fixed in 3.5.1 – pause calls abortLead and stops the commands running in the ticket's folders (core/procs.ts); a stopped check records nothing.

## L35. `aiw pause --help` pauses everything
- **Seen (11 Dec):** `aiw pause --help` printed "Paused. New work is queued, nothing starts." and set the global pause (`service.pause` in the audit log). It was undone at once with `aiw resume-all`.
- **Cause (confirmed):** `cli/main.ts:708` runs `pauseAll` for `pause` with any flags. The CLI has no per-command `--help`.
- **Impact:** low. It's easy to stop all work by accident.
- **Fix:** `--help` / `-h` on any command prints its help line and does nothing else. Guard test.
- **Status:** fixed in 3.5.1 – `aiw <command> --help` only prints that command's help.

## L36. Screenshots need the AWS sign-in even when only the login uses it
- **Seen (11–14 Dec, KAN-141):** the PR screenshots paused for an expired `nue-dev` AWS SSO sign-in. The backend needs AWS keys only to sign in (Cognito `admin_initiate_auth`, `app/infra/auth/cognito.py:160`); after that it issues its own tokens (`app/core/security/tokens.py:68`).
- **Cause:** `screenshotNeeds` marks the sign-in as needed when any sign-in file changes in any repository (here `mfa_reset_service.py`), so the real sign-in path with cloud keys is used instead of local sessions.
- **Impact:** medium. A pause every time the SSO sign-in has expired (it lasts hours).
- **Fix (proposed):** the real sign-in only when the frontend's sign-in screens changed; otherwise local sessions from the backend's own code.
- **Status:** open (L37's fallback makes the run work once the keys are there). Planned for 3.6: Claude decides from the change (skill aiw-screenshot-plan).

## L37. Admin-page screenshots taken as a buyer
- **Seen (14 Dec, KAN-141):** all 3 pages (`/admin/staff-roles`, the access banner, `/admin/review-workbench`) showed "Not found – it may have been deleted"; 0 screenshots.
- **Cause (confirmed):** on the plugin's temporary database the kept demo login failed (401), so the plugin signed up a throwaway account through the public sign-up – always a buyer. The frontend middleware deliberately answers 404 to a non-admin on `/admin` (`src/middleware.ts:240-257`). The KAN-141 code was right (both endpoints registered). The saved session script also predated the new staff-role table (its admin had no staff role).
- **Fix:** before any sign-up on a temporary database, the backend's own sessions are made for every role (`localSessions`); when the commit changes how roles are stored, a session script for that commit is written and used once (the saved one is kept); the writer is told a role's session holds every layer its pages check. Guard tests (`release352.test.ts`).
- **Status:** fixed in 3.5.2.

## L38. A screenshot run "passes" with no pictures, and its folder is deleted
- **Seen (14 Dec):** `capture.spec.ts` logged MISSING for all 3 pictures and still passed; the copy with its results was deleted before anyone could look.
- **Fix:** the plugin already refuses a run without pictures ("reported passed, but no PNG files exist"); a new capture now moves the last attempts' logs and failure pictures to `screenshot-runs/previous-<time>/` (newest 3 kept) instead of deleting them (`keepPreviousRuns`).
- **Status:** fixed in 3.5.3.

## L39. Auto-resume missed the AWS sign-in
- **Seen (14 Dec):** after `aws sso login --profile nue-dev` succeeded, KAN-141 was still paused 8 minutes later; it was resumed by hand.
- **Cause:** only the pause that asked for keys stored the SSO profile; the general "screenshots could not be taken" pause did not, so autoResume had nothing to check.
- **Fix:** every screenshot pause stores the backend's SSO profile when its sign-in does not work now (`expiredSsoProfile`).
- **Status:** fixed in 3.5.3.

## L40. "Design changed" on the first attach of a frame
- **Seen (11 Dec):** attaching the Figma frame for the first time sent "FR-242 design changed – could not compare it with the earlier copy".
- **Fix:** no earlier copy = first sighting: the copy is cached and nothing is said (`watchVersions`).
- **Status:** fixed in 3.5.3.

## L41. A conditional answer stops counting after a new check
- **Seen (11 Dec):** the user said "if it's not ours, accept it"; the lead re-ran ci_checks, and `accept_failures` then refused because the answer was older than the check, so the user was asked again.
- **Fix (proposed):** an answer that names the condition counts for the failing ids it covers, whatever check came after.
- **Status:** open.

## L42. The checker and run_tests still disagree on one test
- **Seen (11 Dec):** `test_hard_fail_list_isolation.py::…lists_and_searches_nothing_of_ours` errors at setup in the quick check (even alone) and passes in `run_tests` in the same order; the check's log cut off the exception.
- **Fix (proposed):** keep the full setup error in the failure file; compare both commands' env names and working folder.
- **Status:** open.

## L43. A stale GitHub login refused the owner's own PR
- **Seen (14 Dec, KAN-141):** "fix the CI on PR #303" paused: "PR #303 is SnehaS-Softsuave's – only its author pushes fixes", though that is the owner.
- **Cause:** `myLogin` kept the first login it ever read (`Arun-softsuave`) forever and ignored `team.me.github`; four places read the cache directly.
- **Fix:** one `myLogin`: `team.me.github`, then a cache of at most 1 h, then GitHub; a GitHub reconnect forgets the cache. Guard tests (`release353.test.ts`).
- **Status:** fixed in 3.5.3.

## L44. PRs raised outside the plugin left a stale "raise the PRs?"
- **Seen (14 Dec, KAN-141):** PRs #303 and #249 were open on the ticket's branches while the plugin still asked whether to raise them.
- **Fix:** the PR watcher finds open PRs on a waiting ticket's branches and says so once, with the links; "yes" links them (the PR step already updates an existing PR). Nothing is approved without the owner.
- **Status:** fixed in 3.5.3.

## L45. "Disconnected" notices outlived the outage
- **Seen (14 Dec):** the session summary showed GitHub, Jira and Figma disconnected while all three health checks were up.
- **Fix:** a connector that is up again marks its old disconnect notices read (`closeDownNotices`).
- **Status:** fixed in 3.5.3.

## L46. Context that never reached the Claude sessions (audit 14 Dec, 19 gaps)
- **Seen:** the Claude-led flow was added beside the step pipeline; rules, criteria, answers and accepted failures the pipeline passed on were missing, and Jira / Figma / link updates only landed between steps (the lead is one long step). A major Jira edit restarted the ticket from setup.
- **Fix:** standing area rules, accepted failures and the other repositories' instruction files in every lead context; parts carry criteria and answers; the fix session gets CI facts, Brain and machine limits; live context updates (`engine/contextUpdates.ts`) pushed into the running session or kept for its next start, decided by the skill `aiw-context-update` – no restart; acceptance-criteria edits detected; every new Jira comment passed on; Figma retried on reconnect; Jira account refreshed on reconnect; full documents kept in a context file; `doc_get_page` lookup; a failed chat turn keeps the message; Jira status on start / PR (opt-in `jira.moveOnStart` / `jira.moveOnPr`); whole-suite guard for make, tox, nox, manage.py, mvn, gradle, dotnet, rspec, phpunit; reviewer and ci-fixer get the rules card.
- **Guard:** `release360a.test.ts` – a CONTRACT of what every lead prompt carries; a new context item or session is added there.
- **Status:** fixed in 3.6.0-A.
