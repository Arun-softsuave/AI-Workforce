# Pending fix: give the agent EVERY CI failure at once

Status: **DONE in 3.3.3** (built 8 Dec 2026, while KAN-141 was stopped). Everything below is in place:

- `engine/steps.ts` runChecks runs every CI job and collects every failure (`engine/ciFailures.ts`). A failed step is not
  repeated by a later job (that job is named as blocked).
- ci_checks lists them all, writes the complete list to `%TEMP%\claude\aiw-ci\<ticket>-<repo>.md`, and says: fix ALL in one
  round, then `ci_checks failed_only` (only the failed tests, each job's own command), then one full run. The jobs that
  failed last time run first.
- `ci_checks background: true`: the lead keeps working, the result arrives as a message, that repository takes no edit or
  commit meanwhile, and finish waits.
- The watchdog's limits are paused while ci_checks runs; a time-limit stop with new commits continues the same session
  (at most twice).
- OBSERVED-BUGS #17 (stale lock after a reboot) fixed too.
- Guard tests: `service/src/test/release333.test.ts`.

Not done (separate work): running several test jobs at the same time (they share one test database).

## The rule the plugin must keep (the owner's rule)

When CI fails, the agent fixes what CI reports – so the next run passes. That only works when CI reports **all** of
its failures. Today it reports only the first failing job's.

## What happened (KAN-141, 8 Dec 2026)

- The backend's CI has 6 test jobs from one matrix (role isolation, hard-fail invariants, shards 1–4) with
  `strategy.fail-fast: false` – "every shard reports, so one red shard doesn't hide a second failure".
- `ci_checks` ran "Tests (role isolation)", got 120 failed / 3,506 passed and **stopped**. The other 5 test jobs never
  ran (`engine/steps.ts` runChecks: `return { ok: false, … }` inside the job loop, ~line 1163).
- The 120 were fixed and passed on the next run (16:02). Every failure after that was a test CI never showed: the
  helpers found them folder by folder – 1 → 6 → 2 → 14 → 41 → 22 → 34 → 2 failed; `tests/admin`, `tests/review` and
  `tests/user` each ran 3+ times at 3–5 min. 18+ test runs in ~65 min, most of it waiting for tests.
- Estimated cost of this gap on KAN-141: 30–60 min (much more on bigger tickets), plus the tokens of re-reading.

## The fix (generic – read from each repository's workflows, no project names)

1. **Collect, don't stop.** In runChecks, when a test-kind job fails and its workflow job has
   `strategy.fail-fast: false` (or is one combination of such a matrix), record its failures and go on with the
   remaining test jobs. Code-only jobs (lint / format / types) keep stopping early – they are quick and fixed first.
   Keep `strategy.fail-fast` (default true on GitHub) in `CiJob` from `parseWorkflow`.
2. **One complete list.** ci_checks returns every failing job with its failing test ids (deduplicated, grouped by
   file), not only the first job's – capped in size, with the full list in a file the helper can read by section.
3. **Fix in one round.** The lead's brief to the builder: fix every listed failure, re-run ONLY the failed test ids
   (`run_tests` with the files / `-k`), commit, then `ci_checks` once. No folder-by-folder discovery.
4. **Re-run only what can change.** The next ci_checks re-runs the failed jobs and the jobs whose tests touch changed
   files; jobs that passed on unchanged code are reused (already in place – keep it).
5. **Memory.** Several test jobs with Docker services run one after another (memory limit) – unchanged; only the
   early stop goes.

## Guard tests to add

- A workflow with a 3-combination matrix and `fail-fast: false`, two combinations failing → ci_checks output names
  both jobs and all their failing tests; the third job still ran.
- The same with `fail-fast: true` (or unset) → stops at the first failing job, as GitHub does.
- A lint failure still stops before the test jobs run.

## Also pending (seen on KAN-141, 8 Dec 18:42 IST): the lead's 3-hour cap fails a working ticket

- `agents/runner.ts` AGENT_MAX_MS = 3 h is a hard stop on one lead run, counted from the resume at 15:42. At 18:42 it
  aborted the lead while it waited inside `ci_checks` (run #3, just after fixing the last hard-fail failure) → the
  ticket went FAILED ("lead stopped: max") and needs a person's "resume KAN-141". Nothing was lost (all committed).
- The abort also made every later tool call answer "The user doesn't want to take this action right now" – the
  runtime's cancel text, not the user.
- Fix (generic): time spent inside the plugin's own long tools (ci_checks, run_tests) does not count toward the cap;
  a "max" stop of a session that was still making progress (commits, tool results in the last N minutes) continues
  the same session by itself (like the usage-limit wait), and only an idle or looping session stops for a person.
  Guard test: a lead run that passes 3 h inside ci_checks is continued, not failed.

## Related

- 3.3.1 / 3.3.2 (8 Dec): matrix expansion, "never a pass on set-up alone", lockfile Python, report files excluded.
- OBSERVED-BUGS.md #17 (service not back after reboot) is also still open.
