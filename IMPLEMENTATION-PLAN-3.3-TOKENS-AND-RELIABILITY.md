# AI Workforce 3.3: fewer tokens and fewer stops

**Status:** ✅ built and released as 3.3.0 (2 Dec 2026). Everything in steps 1–3 and 8 below is built; B2 (a lower helper cap) waits for a bench run.

**What was built (all tests green: 1,087 passed, 0 failed):**
- **A1:** no claude.ai connectors in any plugin agent (`ENABLE_CLAUDEAI_MCP_SERVERS=false` in `agents/runner.ts` `agentEnv`).
  - Verified live: the transcript went from 1,975 KB with 2,344 claude.ai tool names to 45 KB with none.
  - Verified in production: the one-time session-script agent ran with a peak context of 58k and no claude.ai tools.
- **C1:** `engine/screenshotNeeds.ts` decides whether a ticket needs the real sign-in, cloud keys, mobile pictures, or any pictures at all.
  - On KAN-127 itself: no sign-in, no cloud, no mobile.
- **C2:** `engine/localSession.ts`, a per-repo "test user + session" script.
  - Written once by an agent from the backend's own code (nue: Python, 11 roles), verified with "who am I", saved in `projects/<backend>/local-session.json` and reused with no AI.
  - Dry run on nue: Finance Reviewer and Owner sessions in 12 s after the backend started, with no AWS, Cognito or MFA. Writing the script once cost 0.55M tokens.
- **C3:**
  - Keys need at least 45 minutes left: the cached role keys are dropped and exported again (`ssoKeys.ts`).
  - The AWS sign-in link and code are sent in Teams (`engine/ssoLogin.ts`).
  - Resume checks the AWS sign-in first and sends the link instead (`chat/operator.ts`).
- **C4/C5:**
  - Each picture proves one criterion: the `proof()` helper waits for its text, a `MISSING` line becomes "No picture for …".
  - At most 6 pictures, desktop only unless mobile is needed, no tablet, cropped to the block around the text.
  - The same set goes into the PDF, the PR and Teams.
  - "Retake screenshots" also works while the PR approval is pending.
- **C6:** the sign-up fills fields from the backend's code constants and reads the code that runs (done earlier, 3.2 hotfixes).
- **D1:** a test file that timed out on its own is not run again in the ticket (`compact.ts`).
- **D3:** two Alembic heads after the rebase are re-chained from the files alone (`engine/migrationHeads.ts`).
- **E1:** the operator never promises an action no tool does.
- **E2:** a new sign-in cause `signup_outdated`; "tries again by itself" only when a retry is really scheduled.
- **E3:** budgets scaled to the 3.2 counting (old defaults read as the new ones), and the note says the real %.
- **B1:** builders get the repo's rules card.
- **F2:** a live token count in the drawer while the lead runs.
**Source:** the KAN-127 rerun on 3.2.0 with every efficiency switch on, 2 Dec 2026 from 13:19 to 18:52 IST, measured from the Claude session files (`~/.claude/projects/**.jsonl`, usage deduped by message id).

---

## 1. Where we are

| | Old KAN-127 (1 Dec, 3.1) | KAN-127 rerun (2 Dec, 3.2) |
|---|---|---|
| Tokens read (up to the PR question) | ~155M (whole ticket) | **~99M** |
| Peak context of one helper | 481k | ~210k |
| Refused calls ("user doesn't want to take this action") | ~30 | **0** |
| 5-hour limit hit mid-ticket | yes | no |

3.2 worked: a fresh helper per task, the read and test rules, and the open session input. The 99M is still too high, and most of the rest is avoidable.

### Where the 99M went

| # | Area | Tokens | Share |
|---|---|---|---|
| 1 | Builders (backend-dev ×3, frontend-dev ×3, Opus) | 47.0M | 47% |
| 2 | Screenshots (14 agent sessions over 5 attempts) | 20.9M | 21% |
| 3 | Reviewer ×2 | 8.1M | 8% |
| 4 | Final-check fixes (rebase conflicts, migration-number clash) | 7.7M | 8% |
| 5 | Teams assistant and sign-in diagnosis | 7.2M | 7% |
| 6 | Planning (lead + 2 explorers) | 2.9M | 3% |
| 7 | Lead during the build | 2.4M | 2% |
| 8 | Repo-fit check | 2.1M | 2% |
| 9 | Criteria check (qa-verifier) | 0.7M | 1% |

### Rule of thumb

> **Tokens ≈ number of calls × size of the context**, because every call re-reads the whole conversation so far.

Every saving below makes the context smaller or the calls fewer, without removing a check.

---

## 2. Finding A: 28.8M spent on tools nobody uses

**What happens**
- The plugin runs on the user's Claude login (`claude-login`). Claude Code then adds **every connector switched on in the claude.ai account** to every session the plugin starts. The plugin never asks for them.
- On this account that is **292 tools**:

  | Connector | Tools | Size |
  |---|---|---|
  | Adobe | 113 | 421k characters |
  | Notion | 77 | 251k |
  | Figma | 50 | 128k |
  | Atlassian | 28 | 83k |
  | Claude Data / Docs / Meetings | 24 | 43k |

- **The lead and its helpers** have tool search: they get the names and load a definition only when needed, so they carried about 6 definitions.
- **The short step agents** have a fixed tool list without tool search:
  - screenshots;
  - prepublish conflict and fix rounds;
  - integration reviewer;
  - Teams operator;
  - sign-in diagnosis.

  Claude Code sends them **all 292 definitions in full**: about 360k tokens added after the first tool call (logged as the `deferred_tools_delta` attachment, `toolSearchAbsent: true`) and re-read on every later call.
- **Measured: 28.8M of the step agents' 42.4M tokens were these definitions.** No agent called any claude.ai connector tool in the whole ticket; every log was searched.

**Fix A1** (high confidence, no quality risk, about −29M per ticket)
- Every agent the plugin starts runs **without the account's claude.ai connectors**: set `ENABLE_CLAUDEAI_MCP_SERVERS=false` in the env passed to the SDK (the switch exists in the installed SDK) or an equivalent option.
- The plugin's own MCP servers stay: aiw_ops, aiw_lead, compact, lookup, code graph, and Atlassian or Figma when the plugin itself connects them.
- Where an agent needs one of those connectors, the plugin names it explicitly.
- **Where:** `agents/run.ts` (step agents), `engine/steps/claudeLead.ts` (lead env), `chat/operator.ts` (Teams), the screenshot agent in `engine/screenshots.ts`. Ideally one shared `agentEnv()`.
- **Test:**
  - a step agent's session log has no `mcp__claude_ai_*` names and no `deferred_tools_delta` over 50k;
  - the plugin's own tools still work.
- **Proof on the next ticket:** a step agent's peak context of about 20–60k instead of 370–426k.

---

## 3. Finding B: why the builders cost 47M

| Builder | Calls | Context start → end | Average | Tokens |
|---|---|---|---|---|
| backend-dev #1 | 69 | 43k → 208k | 142k | 9.8M |
| backend-dev #2 | 97 | 43k → 187k | 128k | 12.4M |
| frontend-dev #1 | 83 | 41k → 210k | 138k | 11.5M |

What fills a builder's context (backend-dev #1):
- **43k before any work:** instructions, tool list, task note, repo rules (CLAUDE.md and skill files). This is re-read on every call.
- **~75k of code read:** Read 56k, Grep 17k.
- **~12k of code written** (Edit/Write).
- **~80k of its own reasoning and messages** (Opus thinks before each step).

Also: helper #1 filled its 200k cap in **6 minutes**, mostly by reading the repo's skill files and design sections up front. It stopped before running any test.

**B1. Smaller starting context, 43k → about 20k** (medium confidence, about −8M)
- A **per-repo cheat sheet** of about 3k tokens: the rules from the repo's skill files and CLAUDE.md that matter for building, plus where things live (layers, test helpers, naming).
- Built once from the Brain and code notes, refreshed when those files change, and handed to every builder instead of "read these skill files".
- Builders get only the tools they use (Read, Edit, Write, Grep, Bash, run_tests, code graph, design_doc_section), not every MCP tool of the lead session.

**B2. Lower helper cap, 200k → 150k** (hard cap; soft cap 120k → 100k), about −5–8M
- A lower average context; each handover costs one new start at the smaller B1 base.
- Gate it with an A/B bench run (`aiw bench replay`); keep it only if quality holds.

**B3. Fewer calls** (about −5M)
- Builders read one file per call and edit one place per call: 69–97 calls each.
- Prompt rule: read related files in **one call** (parallel tool calls), batch edits to one file.
- The guard counts single-file Read calls in a row and nudges after 5.

**B4. Keep Opus for builders on L tickets.** Quality first. Sonnet builders stay for S/M only (as in 3.2).

**Target:** builders 47M → about 30M.

---

## 4. Finding C: screenshots cost 20.9M and gave one empty picture

| Attempt (IST) | What went wrong |
|---|---|
| 16:46 | The AWS SSO login for `nue-dev` had expired, so it fell back to fake data |
| 16:59 | Resumed from a Teams message a few minutes **before** the AWS login finished, so the keys were still expired |
| 17:08 | Saved test account refused (401: the fresh database doesn't know it); new account refused (422: new required fields `industry`, `company_size`) |
| 17:39 | Same 422: the first fix read the project's main folder, which was on an old branch from 27 Nov |
| 18:31 | ✅ Signed in (fixes `1737c84` and `97c1141`), but captured **only the empty approvals list**: the fresh database has no approval at the finance stage. At 18:49 the backend's AWS keys (about 20 minutes of life left when it started) expired too. |

### What was really wrong (7 problems, only 2 fixed so far)

| # | Problem | Cause | Status |
|---|---|---|---|
| 1 | AWS sign-in expired | The `nue-dev` SSO login had run out | ❌ fixed by hand (`aws sso login`) |
| 2 | Resumed too early | A Teams message resumed before the AWS login finished | ❌ |
| 3 | Saved test account refused (401) | Fresh database: the backend looks the user up in its own database first and finds nothing | ❌ worked around by #4 |
| 4 | New test account refused (422) | Sign-up now needs `industry` and `company_size` | ✅ `1737c84` |
| 5 | Fix #4 read the wrong folder | It read the project's main folder (old branch) instead of the running copy | ✅ `97c1141` |
| 6 | AWS keys expired mid-run | The backend got role keys with about 20 minutes left | ❌ |
| 7 | **Empty picture** | No approval at the finance stage in the fresh database, so the changed screens couldn't be opened | ❌ the biggest one |

Side effect of the #4 workaround: **every screenshot run creates a new test user in the team's shared Cognito dev pool**. Six `qa-demo-…@example.com` users exist already.

**MFA itself never failed.**
- The plugin computes the authenticator code itself, corrects the PC clock (it was 51 s off) and waits when a code was already used.
- At 18:35 the sign-in with MFA worked, and it was also verified directly.

The weak point is that the login depends on many outside things: AWS SSO, Cognito, a user row in a fresh database, an up-to-date sign-up form.

### The new screenshot flow (agreed 2 Dec)

**Main idea:** sign-in and AWS are needed only when the ticket is about sign-in, or when the changed screen itself uses AWS. Otherwise the plugin skips the whole sign-in. Credentials are asked for **in Teams only when needed**.

Skipping only MFA is not enough: the password check itself goes to Cognito and needs AWS keys. So the whole sign-in is skipped, and the local backend issues the session.

```
1. Decide what's needed (from the ticket and the diff)
     login needed?  → only if the change touches sign-in / MFA / sessions
     cloud needed?  → only if the changed screens call AWS (upload, email, AI…)
2. Start the local backend + a fresh database (as today)
3. Get a signed-in user
     login not needed → the local backend issues a session itself   (no AWS, no MFA, no asking)
     login needed     → real sign-in, MFA answered automatically
                        AWS keys missing or expiring → login link + code in Teams, wait, continue by itself
4. Create the data the screens need (e.g. an approval at the finance stage)
5. Take ONLY the needed pictures (one per acceptance criterion, checked)
6. The same small set goes into the PDF, the PR question and the PR
```

| Situation | What the plugin does | Asks for AWS? |
|---|---|---|
| The ticket doesn't touch login / MFA / sessions (e.g. KAN-127) | Skip the sign-in: the local backend issues a session for the test user; real backend, real data | **No** |
| The ticket changes login, MFA, sign-up or sessions | Real sign-in (password + MFA answered automatically): that's the feature under test | Only if the keys are missing or expired, with the link in Teams |
| The changed screen calls an AWS service itself (S3 upload, email, Bedrock AI…) | Real AWS keys for that screen | Yes, once, with the link |
| The backend has no way to issue a session the plugin can find | Real sign-in if keys exist; otherwise ask once; otherwise labelled test data | Only then |

**C1. The decision: `screenshotNeeds(ticket, diff)`** (new, no AI)
- **Login needed** when a changed file or acceptance criterion is about auth: login, MFA, session, token, password, sign-up, Cognito/Auth0/Firebase.
- **Cloud needed** when the changed screens' API code calls a cloud service, read from the backend's code and `.env`.
- Setting `screenshots.login: auto | real | local-session`, default `auto`, for teams that always want a real login.
- KAN-127 → login not needed, cloud not needed.

**C2. Local session: a "test user + session" script per repo** (the main new part)
- The first time for a repo, a cheap agent (Sonnet, no connectors, about 1–2M tokens once) writes a small script that uses **the backend's own code** to:
  1. create a user with a given role in the local database;
  2. print a valid session for it (cookies or token, as the frontend expects).

  In nue the backend has `issue_session` (`app/components/user/api/v1/auth.py`) and `create_access_token` (`app/core/security/tokens.py`).
- **Verified before saving:** the backend's "who am I" endpoint must answer 200 with the right role for that session.
- **Saved in the repo's test profile** (like `proofCommand` today) and reused every run with no AI. Rewritten only when it stops working, for example when the user model changes. A team can give its own command instead.
- Works for any stack (Python, Node, Java…) because the script is written from that repo's own code. Nothing is hard-coded for nue.
- **Safety:**
  - only ever run against the plugin's own local backend with its temporary database, never dev, staging or anything shared;
  - nothing changes in the app's code;
  - the PDF and the PR say *"signed in with a local session – the sign-in screen is not part of this change"*.

**C3. Real sign-in only when needed** (mostly exists; three improvements)
- **One fixed test account** created in the fresh database by the C2 script, instead of a new Cognito sign-up every run. Fixes #3 and stops filling the team's pool.
- **AWS keys with time left:** refresh the SSO role keys if they have less than 45 minutes left (fixes #6).
- **Expired SSO login:** the plugin runs `aws sso login --profile <p> --use-device-code --no-browser` itself and sends **the link and code to Teams** (F1). The user opens it on any device and clicks Allow; it continues by itself.
- **Resume checks the login first** and says "still expired" instead of starting a run that will fail (fixes #2).
- Keep the started stack and session between capture attempts of one run; restart only what failed.

**C4. Create the screen's data** (a new step before capture; fixes #7)
- From the acceptance criteria and the API contract in the design document, a short setup script creates the records through the **real API**, reusing the repo's e2e helpers and factories where they exist.
- For KAN-127: an Owner, a Finance Reviewer without the grant, and an approval at the finance stage.
- **Verified:** each record must be readable through the API before any picture is taken. Saved and reused when the screenshots are retaken.
- If a state still can't be reached, the PR question names it.

**C5. Only the needed pictures** (user requirement, 2 Dec: "only the needed screenshots, not lots")
- **A shot list from the acceptance criteria.** Each shot has the criterion, the page, the state, the part of the screen, and **the text that must be visible** (e.g. "Restricted", "Finance review").
- **Desktop only by default.** Mobile only if the change touches the mobile layout or the ticket mentions mobile. No tablet unless asked.
- **Cropped to the changed part** of the screen, not the whole long page.
- **Checked:** a picture is kept only if its expected text is on screen. An empty list, a spinner, an error or the sign-in page is dropped, and the question names the criterion that has no picture.
- **At most 6 pictures** in the PDF, the PR question and the PR description. Anything more is a link, never in the PDF.
- **No screenshots for a backend-only change.**
- For KAN-127 that is about 4:
  - "Restricted" on the approval detail (AC1);
  - the Finance review panel with Clear and Not cleared (AC3);
  - the "Not cleared" history entry (AC3/AC6);
  - the Owner's "Commercial access" switch (Q1).
- Today: the agent picked 4 pages × desktop, tablet and mobile = 12 files, the PDF showed desktop + mobile of each, and Teams got all 12.

**C6. The sign-up follows the backend that runs** (✅ done 2 Dec, commits `1737c84` and `97c1141`)
- Fields whose allowed values only the backend's code lists are filled from those constants.
- The code is read from the folder the backend runs from.
- It stays as a fallback for real sign-in on a backend without the C2 script.

**C7. Fix A1** (no claude.ai connectors) cuts this area's tokens from about 21M to 2–3M.

**Expected for a ticket like KAN-127:**
- today: about 2 hours, 5 attempts, waiting for the user, one useless picture;
- after: **one attempt of about 10–15 minutes, no question to the user**, about 4 pictures that each prove a criterion.

**Tests**
- The decision picks real sign-in for a login ticket and the local session for KAN-127.
- The session script is saved only after the "who am I" check passes.
- The local session is refused against anything but the plugin's own local backend.
- A picture without its expected text is dropped.
- At most 6 pictures; desktop only unless mobile is needed.
- A backend-only diff gets no screenshots.
- Plus one end-to-end run on a finished ticket before `auto` becomes the default.

---

## 5. Finding D: time lost waiting (not tokens, but it doubled the wall-clock)

- **Slow backend tests.**
  - The whole suite takes **29.8 minutes**, right under the 30-minute limit, every run.
  - One file (`tests/buyer/test_cross_tenant_endpoints.py`) didn't finish in 15 minutes, 3 times: **45 minutes** lost.
  - A normal batch of changed test files took 9–11 minutes.

**D1. Don't rerun a test file that already timed out.** `run_tests` remembers it for the ticket and tells the helper: "leave it to the final suite". About −30–45 minutes.

**D2. Find out why the backend tests are slow here.** Likely the database setup per test or migrations per session. Measure with `pytest --durations=30`. If the repo supports it, run with `-n auto` (xdist) or reuse one migrated template database. Raise the full-suite limit (30 minutes) or warn when a run takes more than 90% of it.

**D3. Spot a migration-number clash early.**
- Today a teammate's `0132_notifications` / `0133_mfa_reset_requests` landed on `dev` during the build. That cost a rebase and a fix round in the final check.
- The lead checks the base branch's newest migration before its last commit; the final check runs `alembic heads` right after the rebase.

---

## 6. Finding E: wrong or misleading Teams messages

| Seen on 2 Dec | Fix |
|---|---|
| The Teams assistant promised "I'll send the sign-in link and code here". The plugin has no way to do that. | **E1.** The operator may only promise actions its tools can do. Add a rule plus a test with that exact message. |
| "Live sign-in failed: **the reason is not clear**… **nothing is needed from you**, it tries again by itself". The 422 named the two missing fields, and a retry would fail the same way. | **E2.** A 4xx from the app's own sign-up is classified as "the plugin's test-account sign-up is out of date", never "not clear". No "tries again by itself" when the cause wouldn't change. |
| "Token budget 80% used – 10,491,158 of 1,500,000" | **E3.** The budget uses the old limits (lead turns only). 3.2 counts every helper. Rescale `cost.taskBudgetTokens` to the new counting or turn the warning off; never send a percentage the numbers contradict. |
| The operator said "it will pause again at the same place" after the sign-up fix was installed | **E4.** The operator reads the installed version and the last change, or doesn't predict. |

---

## 7. New enhancements

**F1. AWS SSO login from Teams (device code).**
- When the SSO sign-in has expired, the plugin runs `aws sso login --profile <p> --use-device-code --no-browser` itself and sends the **link and code to Teams**.
- The user opens it on any device, clicks Allow, and the ticket continues by itself. No terminal is needed.
- Tested manually on 2 Dec: it works.

**F2. Live token count in the dashboard.** The build phase's tokens only appear when the phase ends (the dashboard showed 3.5M while about 43M had been read). Show the running total from the session files every minute.

**F3. Token report per ticket.** At the end of a ticket, one block in the PDF and in the dashboard: tokens by area (as the table in section 1), calls, peak context, minutes waiting on tests, retries. Compare with the last ticket of the same size.

**F4. Bench before defaults.** Every change here gets one `aiw bench replay` A/B on a finished M ticket before its default changes, gated by `aiw bench gate` (cheaper **and** no quality field worse).

**F5. Knowledge page publish.** The automatic publish to claude.ai is refused by the Claude Code permission check ("sensitive information"). Either publish only a page without personal details, or have the user publish it with one command.

---

## 8. Order of work

| Step | What | Expected saving | Confidence | Quality risk |
|---|---|---|---|---|
| 1 | **A1** no claude.ai connectors in plugin agents | ~29M | High (measured) | None |
| 2 | **D1** no rerun of a timed-out test file, **E1–E4** message fixes | 30–45 min, fewer wrong asks | High | None |
| 3a | **C1 + C2** the decision + local session script (no AWS / MFA / question when the ticket doesn't touch sign-in) | ~1.5 h and the AWS wait | Medium (new) | None: labelled, local only |
| 3b | **C4 + C5** create the screen's data + only the needed pictures (≤6, desktop, checked) | useful evidence, a small PDF | Medium | Better evidence |
| 3c | **C3 + F1** real sign-in only when needed: fixed account, keys with time left, link in Teams, resume checks login | minutes per day | High | None |
| 5 | **B1** cheat sheet + smaller builder tool list | ~8M | Medium | Low (bench first) |
| 6 | **B2 / B3** lower cap, fewer calls | ~10M | Medium | Low (bench first) |
| 7 | **D2 / D3** faster backend tests, early migration-clash check | time | Medium | None |
| 8 | **F2 / F3** live token count, token report | — | — | — |

**Target for a ticket like KAN-127:** ~99M → **~55–60M**, with the same checks.

**What never changes:**
- the reviewer;
- the criteria check;
- the final checks (whole suite, lint, CI jobs);
- the PR approval with the PDF and screenshots.

Every step: generic (derived from the repo, not hard-coded for nue), all plugin tests green, built and restarted only when no ticket is running.

---

## 9. Your additions

_Add more ideas here. I'll put them into the order above._

-
