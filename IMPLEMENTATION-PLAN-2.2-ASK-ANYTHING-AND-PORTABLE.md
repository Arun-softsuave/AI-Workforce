# Plan 2.2 – Teams answers anything, honest PRs, safe live runs, and it works the same for every developer

**Base:** branch `aiw-2.1`.

**Constraint:** don't disturb running tickets. Build on the branch, and restart only when nothing is running.

**Rule for every item:** nothing is fixed for our projects or our computer. Every value is read from the repository, the project's config or this computer, at run time.

---

## Why (checked in the code and the logs, 23 Nov)

1. **Teams can't answer everything.**
   - The Teams assistant is one Sonnet call, at most 2 turns, picking from fixed tools.
   - "kan 79 and kan 80" isn't recognised as two tickets (the pattern needs `KAN-79`), so the message went to KAN-79's session, which sees only its own ticket.
   - There is no tool for "why did CI fail", "what is KAN-80 doing right now", "what did the reviewer find" or "which tickets are blocked and why".
2. **PR checkboxes are decided by a small model** that never sees most of the proof (checks, secret scan, screenshots). Claude-session evidence never reaches the repository parts. KAN-79 ticked 1 box out of 25.
3. **Workspace folders:**
   - every frontend folder does its own full `npm ci`;
   - rebase and fix jobs use the older install that waits for `npm ci`;
   - one extra base folder is kept;
   - leftover test-result files pile up.
4. **Live runs:**
   - The expired-SSO message (`ssoProblem()`) is never sent.
   - Screenshots and the live check use the shared `.env` database when no migration is added.
   - When a port is taken, nothing retries.
   - The ports and database used are not recorded (bug #6).
5. **Another developer gets a different plugin:**
   - The default orchestrator is `pipeline`.
   - Some behaviour depends on our setup (an AWS SSO profile, Postgres and Alembic, Next.js).
   - Nothing checks on a new computer that the full flow works.

---

## A. Teams answers any question – a live "Ask" desk run by Claude

### A1. Understand which tickets a message means (code, no AI)
- **Formats:** recognise `KAN-79`, `kan 79`, `kan79`, `#79`, and "79 and 80" when a prefix was named just before. Prefixes are read from the configured projects (`knownPrefixes`).
- **Checked against real tickets:** a key counts only if a task with that key exists, so "port 80" is not a ticket.
- **Also understood:** "all running", "my tickets", "the blocked ones" and "the last one".

### A2. One router decides who answers (`conductor/router.ts`, replaces today's focus fallback)

| Message | Answered by |
|---|---|
| A command or decision ("yes", "approve", "start KAN-x", "pause") | The existing fixed paths (unchanged) |
| An answer to a waiting question | The existing answer path |
| **A question about any number of tickets or the system** ("status of 79 and 80", "why did CI fail on 79", "what is blocked", "how much did KAN-80 cost") | **Ask desk (A3)** |
| A change request or a question about one ticket's own design or code ("why did you put it on that route?", "also handle the empty state") | That ticket's session |
| No ticket and not a command | Ask desk |

The router is code: intent first from fast rules, and one small model call only when unclear. Sending to a session only happens when the message is clearly about that ticket's own work.

### A3. The Ask desk – Claude with read-only tools over live state
- **One long-lived Claude session per day** (from the 2.0 plan §5, not built yet).
  - It is resumed for each question, so it keeps context within the day ("and the other one?").
  - It is read-only; actions still go through A2's command path.
- **Its tools** are read-only, built from existing code, and work for any project:

| Tool | Returns | Built on |
|---|---|---|
| `tickets_overview(filter)` | Every matching ticket: state, live phase and progress, current step, wait reason, open question or approval, PRs, CI | `taskNow`, `heldReason`, `stageOf`, `data.lead.livePhase` |
| `ticket_detail(key)` | Timeline, decisions, plan summary, criteria evidence, gaps, tokens | design document, `itemTimeline`, `leadResult` |
| `ci_status(key, repo?)` | Checks per PR, failing ones with their first real error line and class (base, human, flaky, auto, code), fix rounds done | GitHub client, `ciClass`, `data.ciFailures` |
| `review_findings(key)` | Reviewer, integration and self-review findings, open or fixed | `data.reviews`, `data.integration`, `data.selfReview` |
| `session_activity(key)` | What the ticket's Claude session is doing now (last activity lines) | `activity` table |
| `ask_session(key, question)` | Forwards a design or code question to that ticket's session and returns the answer (chat turn; queued if busy) | `leadTurn(..., "chat")` |
| `jira_get_issue`, `github_get_pr`, `prd`, `ask` (Brain), `code_query` (Graphify), `history` | Existing lookups | `agents/lookup.ts` |
| `plugin_help` | How the plugin works | existing |
| `cost(scope)` | Tokens and cost by ticket, project or day | `costSummary` |

- **The answer is structured:** one section per ticket, facts first, then "what happens next".
- **It never invents.** If a tool has no data, it says so and names the command that would get it.

### A4. Always one conversation
- The Ask desk's replies also appear in the dashboard's chat box (`dashboardMessage` already uses the same handler).
- Long answers are split, never cut (2.1 structured messages).

### A5. Tests
- The exact message "what is the status of the two tickets?kan 79 and kan 80" gets both tickets, from live data.
- "why did CI fail on KAN-79" gets the failing check and its error line.
- "and the other one?" reuses the context.
- A change request still goes to the ticket's session.
- Commands are unchanged.

---

## B. PR descriptions tick boxes from evidence, in code

### B1. One evidence record per repository (`engine/evidence.ts`)
- **Checks:** lint, type and format pass/fail; tests run and passed; tests added; the comparison with the base.
- **Scans:** secret, money and attribution.
- **Reviews**, **screenshots** (live or stub), and the **live check**.
- **Criteria evidence:** for Claude-session tickets, `claude_handback` copies the session's `leadResult.criteria` and the checks it ran onto each part.

### B2. Match the template's boxes to evidence
- **Read the repository's own PR template** (`prTemplateText`).
- **Rules first**, by meaning: "lint/ESLint/ruff" → lint, "tests added" → tests added, "secret" → secret scan, "screenshot" → screenshots.
- **One small model call** maps the remaining lines to evidence keys only (it may cite only keys that exist).
- **The mapping is saved per repository** in the Brain, so the next PR needs no AI for it.

### B3. Code writes the boxes
- `[x]` when the evidence passed.
- `[ ] – not run: <reason>` when nothing checked it.
- `[ ] – failed: <what>` when it failed.
- The reporter model writes only the prose sections.

### B4. Tests
A real template from each kind of repository: every box has a state and a reason, and nothing is ticked without evidence.

---

## C. Workspace folders

1. **Package installs by lockfile hash.**
   - Try a shared install once per framework and save the result in the project's test profile.
   - Next.js stays a per-folder install (it broke with links on 19 Nov), but uses `npm ci --prefer-offline` from a warm cache, so it's fast.
2. **Rebase and fix jobs use the same install path as tickets** (`ensureNodePackages`), instead of the older install that waits for `npm ci`.
3. **Cleanup by rule:**
   - job folders (rebase, fix, screenshots, live check) are removed when the job ends;
   - ticket folders as today (7 days after merge or cancel);
   - base folders keep N (fix the off-by-one);
   - `.qa` test-result files older than 7 days are removed.
4. **Disk view:** the dashboard and `aiw doctor` show the space per folder kind.

---

## D. Live runs (screenshots and live check)

1. **`credentialsReady(project)` before every live run.** It works out what the app needs from the repository and the project config, not from our setup:
   - **Cloud keys:** an AWS SSO profile, keys in the vault, or none needed. If SSO has expired, send ONE Teams message with the exact command (`ssoProblem()`), then wait or skip, by your choice.
   - **Test account:** the saved account and its authenticator; otherwise create one through the app's sign-up, as today.
   - **Result:** ready, or one specific question.
2. **Login mode per project:** `real` (default), `stub` (fake sign-in, every picture labelled "test data"), or `skip`.
   - Set with `aiw project set <id> --screens-auth`, or in Teams ("skip login for screenshots on KAN-79" becomes a rule for that ticket).
3. **Database:**
   - Live runs follow `workflow.testDatabase` like the tests: `temp` creates a temporary database, migrates it, the app creates its own data, and it is dropped afterwards.
   - The shared database is used only with an explicit `liveDatabase: env`, and never when the branch adds migrations.
   - With no local server or Docker: one question (use the shared database this time, skip, or start Docker).
4. **Ports:**
   - **Start, check, retry:** start on a free port. On "address in use" or no response within N seconds, pick a new free port and retry (3 times).
   - **Frontend wiring:** the backend's *actual* port is written into the frontend's variables after it is up.
   - **Recorded:** `data.liveVerify.db` and `.ports`, shown in the self-review and the report (closes bug #6).

---

## E. Works the same for every developer

1. **Same defaults for everyone:**
   - New installs default to `orchestrator: claude`, `testDatabase: temp`, structured messages, and the goldfish gate.
   - Setup still lets each choice be changed.
   - Existing users keep their settings.
2. **Nothing assumed, everything detected** at `aiw project add` and refreshed every 14 days:
   - stack, test command, CI map and checks (already in `conventions detect` and the test profile);
   - **plus:** database kind and migration tool, how the app signs in (cloud keys, test account, none), the frontend framework and its install mode.
   - Stored in the project's profile, shown in `aiw doctor`, and editable with `aiw project set`.
3. **The setup wizard asks only what can't be detected:**
   - cloud sign-in method;
   - a test account (or let the plugin create one);
   - shared or temporary database for live runs;
   - login mode for screenshots.

   Every answer is one command, also possible later from Teams.
4. **Platform-neutral:**
   - Windows, macOS and Linux paths;
   - hidden processes on Windows (the test that already guards this);
   - Edge or Chrome for PDFs;
   - Docker optional;
   - no paths to our folders anywhere (extend the existing `no-project-specifics` test to config and docs).
5. **Fresh-computer check (`aiw doctor --full`):**
   - Node, git, Claude Code login, connectors, and each project's tests and live-run readiness.
   - Ends with a green/red list and one exact fix per red line.
6. **Release check:**
   - Build the zip from the commit.
   - Install it in an empty folder with an empty `AIW_HOME`.
   - Run the full test suite **plus a mock end-to-end ticket**: intake → plan → goldfish → build → checks → PR text with evidence ticks → report → messages.
   - The zip is shared only if that passes.
7. **Docs:** `START-HERE.md` and `QUICKSTART.md` are generated from the same settings defaults, so they can't drift.

---

## Order of work
1. **A** (Teams router and Ask desk): what you use every day.
2. **B** (PR boxes from evidence).
3. **E1–E3** (same defaults and detection), so A–D work for others too.
4. **D** (live-run readiness, database, ports).
5. **C** (folders).
6. **E4–E7** (platform, doctor, release check, docs).

## Verification
- **`npm test` all green**, plus the new tests in A5 and B4, and for D (busy port, expired SSO, no Docker) and E (fresh `AIW_HOME` install).
- **Live, with your OK, after running tickets finish:**
  1. Ask Teams "status of kan 79 and kan 80" and "why did CI fail on KAN-79".
  2. Raise one PR and check that every box has a state and a reason.
  3. Take screenshots on a temporary database with a busy port.
  4. Install the zip into a clean folder and run `aiw doctor --full`.
