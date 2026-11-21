# AI Workforce – situations and what the plugin does

Two parts:
1. **Common situations today** – what the plugin does and what you can say (Teams unless noted).
2. **The full list** – every situation from the requirements (16 Nov 2026), with its status in the current version
   (1.3, updated 21 Nov 2026). Most rows are covered by scenario tests in `service/src/test/situations/` and
   `service/src/test/nov21-*.test.ts`.

Words used below: a *work item* is anything the plugin works on (epic, ticket, a part per repository, a PR job). A
*directive* is a standing instruction you gave ("no plan approval for KAN-12", "only backend"). *Auto mode* lets the
plugin decide most approvals itself (see P6).

---

## Part 1 – Common situations today

### P1. CI fails on my PR
**What the plugin does:** watches every check on the PR's latest commit. A failing check is fixed and pushed without
asking (up to 3 rounds), then one "CI green" line. Before blaming the PR it compares with the **merge-base** of the PR's
base (for a stacked PR, its parent branch): a check that fails there too is "not this PR's fault" and left alone. A
runner problem is re-run once. The same failure twice switches to the strongest model; a third time it stops and tells
you what was tried. Checks that compare **recorded results** (eval baselines, regression replays) are explained –
which results changed and why – and never faked.
**You can say:** "fix the CI on KAN-12", "backend PR 134 failed, fix it", "accept results KAN-12@backend <check>"
(runs the repository's own accept command as CI runs it; if that calls a paid model, you are asked to run it
yourself), `aiw prefs --auto-fix-ci no` to see fixes first.

Most CI problems are caught earlier: after the first green targeted tests the plugin brings in the latest base and
runs the repository's full CI once on this computer (the early CI dry run). `aiw ready` lists the CI jobs that can
only run on GitHub.

### P2. Screenshots can't be taken
**What the plugin does:** screenshots come from the live local app (backend from the change, a fresh sign-in with the
kept test account, a temporary database with the branch's migrations when it adds any). When sign-in fails it reads
the backend's own log line and acts by cause:
- throttled or the service down → retries after a back-off (30 / 60 / 120 s), later by itself;
- an MFA code already used → waits for the next 30-second window;
- cloud keys → checks them (AWS STS) first and asks for new keys only when they are proven expired or invalid;
- an account problem → tells you the real cause, with the evidence.
The ticket pauses waiting for credentials or a retry time and **resumes by itself** when that is done. Pictures made
on fake data are never put in a PR as real; they appear only when you skipped the live ones or there is no backend,
labelled "test data – not the live app".
**You can say:** `SET NAME=value` lines (cloud keys) or a test account in reply to the question, "screenshots
KAN-12@frontend" (take them again now), "skip screenshots KAN-12@frontend" (raise the PR without them). In a terminal:
`aiw qa env <backend>`, `aiw qa account <frontend> <email> --totp`, `aiw qa token <frontend>`.

### P3. A conflict before the PR
**What the plugin does:** before raising the PR it brings in the latest base. A small conflict is resolved by the
coding agent and the tests run again. A **big** conflict (nothing pushed yet) stops **once** with an offer. In auto
mode it is resolved straight away and recorded with "undo". Conflicts in lock files, binaries and recorded expected
output always stay yours. After the PR, conflicts are brought in with a merge commit – never a force-push – and PRs
stacked on ours are rebased when their parent moves.
**You can say:** "resume KAN-12" (go ahead: resolve, test, then the PR approval follows as usual), or resolve it
yourself on the branch and then say "continue KAN-12".

### P4. The ticket is already built
**What the plugin does:** before planning, it checks each acceptance criterion on the base branch: done / partly /
missing, with file:line evidence (claims without evidence count as missing). Partly built → it plans only the remaining
criteria. Everything done → it waits for you, in every mode, with the evidence.
**You can say:** "close it" (evidence posted on Jira, moved to Done when allowed), "add tests only", "build anyway" –
or 1 / 2 / 3. A bare "approve" is not enough: it asks again which one you mean.

### P5. Auto mode decided something I don't want
**What the plugin does:** every auto decision is written into the ticket's design document and sent as one short
Teams note ending in "undo KAN-12".
**You can say:** "undo KAN-12" – if the approval has not been acted on yet it is asked again the normal way; if it has
(for example the PR is already raised), the plugin says what was done so you can decide. "auto mode off" (everywhere)
or "auto mode off for KAN-12"; "no need to …" / "ask me before the PR for KAN-12" as directives. `aiw explain KAN-12`
shows every decision.

### P6. What auto mode does and doesn't do
**Decides itself:** plans, raising PRs, conflict resolution and pushes, CI and comment fixes, confirming requirements,
re-plans, scope questions, one extra design round, a Figma frame when the matcher is at least 0.7 sure, and agents'
questions whose answer is backed by the code.
**Always asks you:** credentials, an already-built ticket, budget, destructive changes (dropping tables, deleting
data), other people's branches, protected paths, and product questions it is unsure about. It never starts tickets
and never merges.
**You can say:** "auto mode on", "auto mode on for KAN-12", "auto mode status", "auto mode off" – or use the toggle in
the dashboard header, or `workflow.mode: auto`.

### P7. The plugin is paused, waiting
**What the plugin does:** every pause records what it waits for and continues by itself when that is done:
- a part of the ticket → when all parts are ready;
- credentials → when you send them;
- a retry time (throttling, "pause until 14:30") → when the time has passed;
- a parent PR → when it is merged;
- the local environment → when the environment check passes.
Only a pause that waits for **you** (for example the same failure three times) needs your word. You get one short note
per pause; `aiw explain KAN-12` and the dashboard show the reason.
**You can say:** "resume KAN-12", "status of KAN-12?", "cancel KAN-12", "stop, I'll do it".

### P8. The design doesn't match Figma
**What the plugin does:** a frontend part with a matched Figma frame gets a design check (screenshots vs the frame, at
most 2 fix rounds). Differences still left pause the ticket. Without a design file for the project, the plan says how
to add one.
**You can say:** "fix design KAN-12" (one more round), "accept design KAN-12" (go on; the differences are listed in
the PR's "Design vs app" table), "design file for frontend is <figma link>" (or `aiw project set frontend --figma <link>`).
If the frame match was unsure you get one question with 2–3 candidate frames and "no frame".

### P9. The dashboard link
**What the plugin does:** `aiw dashboard` opens the page once with its token; the browser keeps a sign-in cookie and
moves to the plain address `http://127.0.0.1:<port>/`. That link keeps working after restarts. Pages answer only on
this computer.
**You can say / run:** bookmark `http://127.0.0.1:<port>/`; `aiw dashboard --new-token` if a link leaked (old links
and saved sign-ins stop working).

### P10. I need to restart the service or the computer
**What the plugin does:** `aiw service stop` / `restart` drain first: nothing new starts, running steps finish (up to
10 minutes). A build that is interrupted anyway continues from its last checkpoint (attempt and history kept); an
agent that ran out of turns continues where it stopped.
**You can say / run:** `aiw service restart`, or `aiw service restart --now` to skip the wait.

### P11. Low memory or disk
**What the plugin does:** with low free memory only one heavy build runs at a time and browser runs take turns. Below
2 GB free disk where the plugin keeps its data, heavy work stops with the folder named and the ticket pauses for you.
**You can do:** free space, or move the plugin's data with `AIW_HOME`; then "resume KAN-12". `aiw ready` shows folder
sizes.

### P12. What did the plugin learn?
**What it does:** lessons from each run (integration mismatches, CI fixes, recorded results, conflicts, screenshot
causes, environment fixes, flaky tests, repeated review findings, and the self-review's contract, route, screen-width,
silent no-op and money findings) go into the project's Brain Handbook, are marked
verified when proven (CI green, PR merged), and are shown to the next planners, implementers and reviewers. The
knowledge page (`<plugin home>/knowledge/page.html`) is published privately to claude.ai by Claude Code when it
changed.
**You can say / run:** `aiw lessons <project>`, `aiw knowledge status`, or ask in Teams "what have you learned about
the backend?".

### P13. Each repository passes on its own, but together they don't
**What the plugin does (1.3):** before it asks to raise the PR it compares the routes, fields and events of this
change with the other repositories and with the related tickets in the paired repositories (`cross_contract_check`,
no model). A screen that calls `PATCH` while the new logic is on an action route, or reads a field nothing produces,
is a finding with both sides' file:line. Our side is fixed here; a teammate's ticket gets one question to you (wait,
change it on our side, or accept). Then `live_verify` runs the frontend branch against the paired backend branch:
click, save, and read the result back through the API – a save that writes nothing fails here. Phone, tablet and
desktop widths are checked for clipped tables and missing controls.
**You can say:** "accept" or "change it on our side" when asked about another ticket's contract.

### P14. The change admits gaps
**What the plugin does:** every acceptance criterion needs evidence (a passed test or live step); a claim without one
is "unverified". Gaps an agent wrote in its own summary ("only on desktop", "history not written for edits") are
collected, and the PR waits for you – in auto mode too.
**You can say:** "fix gaps KAN-12" (another round on them) or "accept gaps KAN-12" (go on; they are listed in the PR).

### P15. The self-review says "blocked" or "needs you"
**What the plugin does:** the `self_review` step writes the reviewer's report from what ran: verdict, how it was
tested (branches, commits, database), **Not tested** (everything that did not run – CI-only jobs, the full suite,
other roles, real concurrency, screen widths, the live check, related tickets), what works, findings with evidence,
the criteria table and the fixes in order. It is saved as `<plugin home>/projects/<project>/reports/<ticket>-review.md`,
summarised in the "Raise PR?" message and added to the PR body. While it is not *ready* the dashboard shows
**In review** (never Done), auto mode asks you instead of raising a PR with blockers, and the ticket is not moved to
done in Jira.
**You can say:** "reject KAN-12 fix the blockers" (another round with the report's fixes), or approve the PR anyway –
the report goes with it.

---

## Part 2 – The full list

Status: ✅ handled · 🟡 partly handled · ❌ not handled.

## A. Setup and environment

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| A1 | First-time onboarding | `/aiw-setup` | Guided steps: connectors, Teams, projects (with Figma file), team, preferences, Brain, rules card, readiness report | ✅ |
| A2 | A new repository is added to an existing project | "add the admin-panel repo" | Learn it, group it with its siblings, run the ready check | ✅ |
| A3 | Repo conventions change (new lint, new CI job, new CLAUDE.md) | daily refresh | Re-learn only what changed; rebuild the rules card; tell you if CI rules changed | 🟡 conventions re-detected daily |
| A4 | Broken local environment (Python env, node_modules, Docker off) | ready check or mid-task | Use environments built from lockfiles; otherwise pause as *Blocked: environment* with the fix, resume by itself when fixed | ✅ |
| A5 | Tests need a database | tests need a DB | The .env (test) database by default; a temporary one with `workflow.testDatabase: temp`, and for the running app when a branch adds migrations | ✅ |
| A6 | Jira, GitHub or Figma disconnected or sign-in expired | health check / API 401 | Checked every 5 minutes; one reconnect line at once; other work keeps running; blocked work resumes on reconnect | ✅ |
| A7 | Background service not running, or the computer slept | service down | Resume where it stopped; process missed events; one catch-up message | ✅ |
| A8 | A second developer starts using the plugin on the same repos | their onboarding | Each plugin works for its own user; GitHub is the shared channel | 🟡 |
| A9 | A teammate joins or leaves | "a teammate left the team" | Update the team list and reviewers | ✅ |
| A10 | You change preferences | "from now on raise draft PRs" | Store the preference and confirm it once | ✅ |
| A11 | Plugin upgraded while work is in progress | new version | Running work continues or migrates safely | 🟡 safe restart with drain and checkpoints |
| A12 | Setup gaps (no Figma file, no paired backend, bad cloud keys, no sign-in, low disk, missing Docker / uv / Playwright) | `aiw ready`, onboarding | One readiness report with the fixes, asked about once | ✅ |

## B. Starting work: what you hand over

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| B1 | One ticket by key | "start KAN-45" | Existing-work check, understand, plan, build, PR | ✅ |
| B2 | One ticket by name or description | "do the invite email task" | Find it in Jira; confirm only if two match | ✅ |
| B3 | One ticket by Jira link | `https://…/browse/KAN-45` | Same as B1 | ✅ |
| B3b | Several tickets pasted with their links (header line, Jira link, Figma link per ticket) | `FR047\nJira Link - …selectedIssue=KAN-79\nFigma Link - …node-id=950-5717 …` | No model: every link is opened through its connector; each ticket gets ITS Figma frame ("UI not available" = no design on purpose); one reply lists them and asks "together" or "side by side" | ✅ |
| B3c | "side by side" after B3b | reply | Each ticket starts on its own – no batch, never paired | ✅ |
| B3d | The same format with "together" | message | ONE ordered batch for exactly those tickets; they are held until you approve the order | ✅ |
| B3e | A Figma link the connected account can't open | message | The reason is shown; the frame from the link is kept and read again later; one ⚠️ message if planning can't read it | ✅ |
| B3f | A link for a ticket already planned or building | `KAN-48 design: <link>` | Added to the ticket; "adapt KAN-48" re-plans with it | ✅ |
| B3g | A link to anything else (a PRD page, a doc) | message | Read as a public page (https, never this computer or the local network, 2 MB, 10 s); private pages say "share it or send it as a PDF"; all text is data, never orders | ✅ |
| B4 | A ticket assigned to you in Jira | Jira event | Picked up, or "start?" depending on size and preference | ✅ |
| B5 | A ticket assigned to someone else | "do KAN-60" (a teammate's) | Ask once whether to take it over | ✅ |
| B6 | Ticket already in progress, done, or with an open PR | "start KAN-45" | Say where it stands; never duplicate | ✅ |
| B6b | Ticket already built in the code | existing-work check | Evidence per criterion; close it / add tests only / build anyway (always your call) | ✅ |
| B7 | Several tickets in one message | "do KAN-45, KAN-47 and KAN-166" | One batch, parallel where independent | ✅ |
| B8 | Several tickets with dependencies or overlapping files | KAN-47 uses KAN-45's API | Order them, or stack the second PR on the first | ✅ |
| B9 | "Do all my tickets" / "everything in To Do" | message | List what that means and confirm once, then run as a batch | ✅ |
| B10 | An epic or feature | "build the seller onboarding epic" | Read the epic and its children; run in waves; epic summary at the end | 🟡 epic as a scope and summary; no breakdown plan |
| B11 | An epic with missing tickets | epic has gaps | Propose the missing stories; create them only after an OK | ❌ |
| B12 | A whole sprint | "build sprint 14" | Take the sprint's tickets in rank order, fitted to working days and budget | ✅ |
| B13 | Work with no ticket | "add CSV export to orders" | Short interview, then normal flow | ✅ |
| B14 | A bug from a description, log or screenshot | "login fails with 500 since today" | Reproduce, find the cause, fix with a test | 🟡 |
| B15 | From a PRD, Figma frame or Notion page | link plus "build this" | Treat it as a feature and break it down | 🟡 starts the right work; no breakdown |
| B16 | A ticket spanning two repos | backend + frontend | One lead, one contract, parts per repo, linked PRs | ✅ |
| B17 | A ticket in a project that isn't configured | "do OPS-12" | Say it isn't set up and give the command | ✅ |
| B18 | Very large or vague request | "rebuild the dashboard" | Ask scoping questions first; never start a huge blind change | 🟡 never started blind |
| B19 | A priority or deadline is given | "KAN-47 first, it's urgent" | Move it ahead; say what it delays | ✅ |
| B20 | An instruction comes with the work | "no need to ask", "only backend", "don't touch tests" | Store it as a directive, echo it once | ✅ |

## C. Understanding and clarity

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| C1 | Ticket is clear | – | No questions | ✅ |
| C2 | The answer is in the code, PRD or Figma | agent has a question | The ask-desk answers it and records where | ✅ |
| C3 | Real product decision needed | pricing, copy, behaviour | One message with all questions, options and a recommendation | ✅ |
| C4 | "You decide" / "check the code" | reply | The agent decides and states its choice in the plan | ✅ |
| C5 | Ticket, PRD and Figma disagree | conflict | Point it out; recommend which source wins; ask once | ✅ |
| C6 | No design for a UI ticket | no Figma frame | Follow existing UI patterns; the plan names `aiw project set <id> --figma <link>` when no file is set | ✅ |
| C6b | Unsure which Figma frame | match below 0.7 | One question with 2–3 candidate frames and "no frame" | ✅ |
| C7 | Ticket changes in Jira during work | Jira update | Before the PR: re-plan. After: say what changed and offer "adapt KAN-x" | ✅ |
| C8 | Ticket reassigned, cancelled or moved to Done | Jira update | Pause, tell you, offer resume or cancel | ✅ |
| C9 | Needs a database migration | plan | In the plan as a risk; never run on the .env database; destructive changes always ask | ✅ |
| C10 | Needs a secret or config value | plan | Ask for it the safe way (vault command); a pasted secret is never taken | ✅ |
| C11 | Needs work outside the repos | plan | Do the code part; list the outside work in the PR and Teams | ✅ |

## D. Planning and approval

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| D1 | Plan ready, approval wanted | – | One short plan message with "details KAN-x" for the rest | ✅ |
| D2 | You approve | "yes", "1" | Start building | ✅ |
| D3 | You reject with changes | "use the existing validator" | Re-plan with cached context | ✅ |
| D4 | You approve with a small change | "yes but skip the email part" | Approve + change, no extra round | ✅ |
| D5 | "No approval needed" | directive or auto mode | Plan is sent as information; work starts | ✅ |
| D6 | Approval goes stale (code changed or 72 h passed) | binding check | Refresh and ask again | ✅ |
| D7 | One approval for an epic or batch | epic plan | Approve the breakdown once | ❌ |
| D8 | Several approvals waiting at once | 3 plans ready | Each names its ticket; "approve all" is read back first | ✅ |
| D9 | Auto mode decided an approval | auto mode on | One note with "undo KAN-x"; undo re-asks if not yet acted on | ✅ |

## E. Building and testing

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| E1 | Build and targeted tests pass | – | Early CI dry run on the latest base, then reviews | ✅ |
| E2 | Tests fail | – | Fix rounds with the failing output; same failure twice → strongest model; three times → stop and tell you | ✅ |
| E3 | A flaky test | passes on retry | Retry once; note it (also as a lesson); don't "fix" unrelated tests | 🟡 |
| E4 | Tests can't run here | env or DB | Continue as "not tested locally", marked in Teams and the PR | ✅ |
| E5 | Lint, format or type errors | checks | Fix with the repo's own tools | ✅ |
| E6 | Docstrings missing or in the wrong style | standards guard | Found for new public functions; one pass in the repo's style | 🟡 |
| E7 | Stray files (debug scripts, scratch tests, logs, .env) | file filter | Removed from the commit and listed | ✅ |
| E8 | Base branch moved; conflict before the PR | prepublish | Small: resolved and tested. Big: one offer, "resume" = go ahead; auto mode resolves. Lock files, binaries, recorded output stay yours | ✅ |
| E9 | Very large change or protected paths | prepublish | Warn in the approval message; protected paths always ask | ✅ |
| E10 | A new dependency is needed | plan or build | Added the repo's way (lockfile updated) | ✅ |
| E11 | A git hook rejects the commit | hook | Fix what it reports; never `--no-verify` | ✅ |
| E12 | Budget for the item runs out | tokens | Warn at 80 %; stop only if you chose budget stops | ✅ |
| E13 | An agent is stuck | rounds used up | One message: what failed, what it tried, options | ✅ |
| E14 | The service restarts mid-build | restart / crash | Drain first; otherwise continue from the last checkpoint | ✅ |
| E15 | Low memory or disk | heavy work | One heavy build at a time; below 2 GB disk pause for you with the folder named | ✅ |

## F. Raising the PR

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| F1 | PR approval wanted | – | One message: files, tests, reviews, screenshots | ✅ |
| F2 | "No approval" for the PR | directive, preference or auto mode | Raise it straight away (protected paths still ask) | ✅ |
| F3 | A normal PR, not a draft | preference | Ready-for-review PR; never merged | ✅ |
| F4 | Reviewers should be asked | team settings or CODEOWNERS | Requested on the PR; never the author | ✅ |
| F5 | Frontend PR | – | Desktop and mobile screenshots of the live local app, "Design vs app" table with a frame; never fake pictures passed off as real | ✅ |
| F6 | A PR already exists for the branch | – | Update it | ✅ |
| F7 | Two repos | lead | Two PRs linked, one message | ✅ |
| F8 | Depends on an unmerged PR | B8 | Stacked PR on the parent branch; rebased when the parent moves; re-targeted after it merges | ✅ |
| F9 | Push not allowed | push fails | Clear message naming the missing access | ✅ |
| F10 | Two repos or two tickets that don't join up | 1.3 | Contract compared across repositories and related tickets; live click-through with both branches and read-back | ✅ |
| F11 | Gaps admitted in the change's own summary | 1.3 | PR waits for "fix gaps" / "accept gaps", in auto mode too | ✅ |
| F12 | What was not tested | 1.3 | Self-review report: Not tested list, findings with evidence, criteria table; ticket shown "In review" while blockers remain | ✅ |

## G. After the PR (until it is merged)

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| G1 | CI passes | checks green | One message "CI green on PR #N" | ✅ |
| G2 | CI fails: lint, format or types | check failed | Fix, push without asking, report | ✅ |
| G3 | CI fails: tests | check failed | Fix the code, never weaken tests; push; report | ✅ |
| G4 | CI fails on a check that needs a person (baseline, paid eval, secret, deploy) | check failed | Explain exactly what is needed; recorded results accepted only with your OK | ✅ |
| G5 | CI fails on the base too | merge-base comparison | Not this PR's fault; tell you | ✅ |
| G6 | CI flaky or a runner problem | infra error | Re-run once, then treat as real | ✅ |
| G7 | CI still running for a long time | pending | Keep watching; tell you after 3 h | ✅ |
| G8 | "The PR failed, recheck and resolve" | message | CI first, then comments | ✅ |
| G9 | A reviewer comments | GitHub event | Tell the author; offer "resolve the comments" | ✅ |
| G10 | Changes requested | review | Same as G9, marked as blocking | ✅ |
| G11 | "Resolve the comments" | message | Fix, push, reply on each thread | ✅ |
| G12 | A comment needs a product decision or is wrong | comment | Answer or disagree with a reason; ask you only for product decisions | ✅ |
| G13 | Someone else pushes to the PR branch | new commits | Rebase local work on top; never overwrite | ✅ |
| G14 | The PR conflicts with the base | mergeable = false | Rebase job: merge commit, never force-push | ✅ |
| G15 | QA requested | "QA PR 140" | Test it; issues after your OK | ✅ |
| G16 | The PR is approved by reviewers | review approved | "Ready to merge"; never merge | ✅ |
| G17 | The PR is merged | merged | Close the item, unblock dependents, re-target stacked PRs, clean up, learn | ✅ |
| G18 | The PR is closed without merge | closed | One question: drop or reopen | ✅ |
| G19 | The reviewer asks for something outside the ticket | comment | Point it out; suggest a new ticket | ✅ |

## H. Reviewing work: yours, a teammate's, old or new

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| H1 | Review a teammate's open PR | "review PR 140" | Review against ticket and PRD; comments shown first | ✅ |
| H2 | You are asked to review | GitHub event | Tell you with the link | ✅ |
| H3 | Re-review after the author's fixes | new commits | "Re-review?"; check what changed | ✅ |
| H4 | Review a ticket done long ago | "review KAN-12" | Find its PRs and commits; review against the criteria and today's code; follow-up issues on your OK | ✅ |
| H5 | Review a branch with no PR, or a commit range | "review branch feat/x" | Diff against its base; same review | ✅ |
| H6 | Review a whole epic | "check the onboarding epic is complete" | Each child ticket checked; missing pieces listed | ✅ |
| H7 | QA an old feature | "QA the refunds feature" | Tests run on the code; result in the message | ✅ |
| H8 | Review your own PR | "review my PR 140" | Issues offered as fixes | ✅ |

## I. Taking over and handing back

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| I1 | You started; the plugin finishes | "finish my branch feat/KAN-45/x" | Gap analysis; plan the rest; build on top of your commits | ✅ |
| I2 | You edit the plugin's branch while it works | your commits appear | Only its unpushed commits go on top of yours | ✅ |
| I3 | You want to take over | "stop, I'll do it" | Stop; leave branch and worktree ready | ✅ |
| I4 | You hand back | "continue KAN-45" | Your commits become the new base | ✅ |
| I5 | Fix your own PR the plugin didn't raise | "fix PR 150" | Same fix flow | ✅ |
| I6 | Continue work that stopped | "resume KAN-45" | Continue from the last checkpoint | ✅ |
| I7 | Paused work whose reason is gone | part ready, credentials, retry time, parent merged, environment fixed | Resumes by itself, one short note | ✅ |

## J. Talking to the plugin

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| J1 | Question about the code, product or the plugin itself | "how do refunds work?", "what does auto mode do?" | Answer from the Brain, code, Jira and the plugin handbook | ✅ |
| J2 | Status | "status", "how are the others?" | One line per item; what waits on you first | ✅ |
| J3 | Several requests in one message | "approve KAN-45 and start KAN-47" | Do both; one reply | ✅ |
| J4 | Vague reference | "that one", "it" | Resolve from history and focus; ask only if ambiguous | 🟡 |
| J5 | A correction | "no, I meant KAN-47" | Undo the last start and start the right one | ✅ |
| J6 | Change an instruction mid-way | "actually ask me before the PR" | Update the running item's directive | ✅ |
| J7 | Pause, resume or cancel | "pause everything until Monday" | Do it; a timed pause resumes by itself | ✅ |
| J8 | "Why did you do X?" | message | Explain from the design document and history | ✅ |
| J9 | Cost and usage | "how much did KAN-45 cost?" | Answer from usage records | ✅ |
| J10 | Messages while you're away | "I'm back" | One catch-up summary | ✅ |
| J11 | Small talk, thanks | "ok", "thanks" | Short reply; no action | ✅ |
| J12 | A message not from the owner | another person | Never act on it | ✅ |
| J13 | Follow-up on something days old | "what happened with that bug fix?" | Find it in the history | ✅ |
| J14 | "Undo that" / "undo KAN-x" | after an action | Undo when safe (or take back an auto decision); never rewrite pushed history – a revert is proposed | ✅ |
| J15 | Switch auto mode | "auto mode on / off / status / on for KAN-x" | Switched and echoed; dashboard shows it | ✅ |

## K. Working with teammates (both use the plugin)

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| K1 | You raised a PR; the teammate should know | PR raised | Their plugin tells them "say review PR N" | ✅ |
| K2 | The teammate's plugin posts review comments | posted | Your plugin tells you | ✅ |
| K3 | You resolve the comments | pushed + replies | Theirs tells them "re-review?" | ✅ |
| K4 | A teammate without the plugin | normal GitHub use | Everything works through GitHub alone | ✅ |
| K5 | Both plugins could act on the same PR | – | The author's plugin pushes; reviewers' plugins review | ✅ |
| K6 | A PM or BA comments in Jira | Jira comment | Information only; re-plan only if requirements change | ✅ |
| K7 | Someone mentions you on a PR | @mention | Tell you with context | ✅ |

## L. Scale, concurrency and time

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| L1 | More work than free slots | batch or sprint | Queue by priority; say the order | 🟡 |
| L2 | Two items will change the same files | plans overlap | One after the other (woken when the first is done), or stack | ✅ |
| L3 | Many events at once | CI on 5 PRs | One job per item; one summary | ✅ |
| L4 | GitHub or Jira rate limits | 403 / 429 | Back off (retry-after, else 15 min); never lose an event | ✅ |
| L5 | Daily budget nearly used | tokens | Warn; hold new work only if you chose budget stops | ✅ |
| L6 | Long-running work across days | sprint | Daily check-up; resumes after restarts | 🟡 |
| L7 | Disk filling up | many items | Clean finished worktrees; keep 4 newest Node envs; stop heavy work below 2 GB | ✅ |

## M. Failures and safety

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| M1 | The model fails or hits its limits | API error | Retry with back-off; fallback model; tell you if it persists | 🟡 |
| M2 | Text tries to give the plugin orders | text | Data only; flagged | ✅ |
| M3 | A secret is pasted into Teams or found in code | message or diff | Never echoed or stored; ask to revoke; block the push | ✅ |
| M4 | The change mentions AI or Claude | prepublish | Blocked and fixed | ✅ |
| M5 | A PR from a fork | fix request | Can't push there; offer to review | ✅ |
| M6 | The repo isn't cloned locally | project | One question; cloned on your OK | ✅ |
| M7 | Merge, force-push or push to main/dev | any | Never – no directive or auto mode changes this | ✅ |
| M8 | Tests and the app use the .env database | tests / QA | Allowed; the .env database is never migrated (a branch's migrations get a temporary database) | ✅ |
| M9 | A destructive database change | diff | Always asks, also in auto mode | ✅ |

## N. Other roles

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| N1 | QA test plan | "test plan for KAN-45" | Test cases from the acceptance criteria | ✅ |
| N2 | BA stories from a PRD | "write stories for this PRD" | Draft stories; create in Jira after OK | ✅ |
| N3 | Design review of a Figma frame | link | Review against the design system and PRD | ✅ |
| N4 | Daily digest for a PM | schedule | Progress across tickets and PRs | ✅ |
| N5 | DevOps CI failure on a branch | failed run | Diagnose; propose a fix | ✅ |

## O. Closing and learning

| # | Situation | Trigger | Expected | Status |
|---|---|---|---|---|
| O1 | Ticket done (merged) | merge | Close the item; update Jira if allowed; report | 🟡 |
| O2 | Epic done | last item merged | One summary | ✅ |
| O3 | The same review comment keeps coming back | pattern | A rule idea for the rules card ("add rule R1" / "skip rule R1") | ✅ |
| O4 | Answers given once | decisions | Never asked again for the same scope | ✅ |
| O5 | A run learned something | CI fix, conflict, screenshot cause, environment fix, flaky test… | Written as a lesson into the project's Handbook; verified when proven; shown to later planners and reviewers | ✅ |

---

## Standing requirements (apply to every situation)

| # | Requirement |
|---|---|
| R-DB | The `.env` database may be used, including by tests; it is never migrated by the plugin. |
| R-CONN | Jira, GitHub and Figma must always be connected; checked continuously, with a reconnect line at once. |
| R-MSG | Teams messages are short and neatly formatted: a title line, a few lines, one decision per message, details behind "details KAN-x". |
| R-PR | Normal (ready-for-review) PRs; never merged by the plugin. |
| R-CI | CI failures on the plugin's PRs are fixed and pushed without asking; you get the result. |
| R-DIR | Your explicit instructions (and auto mode) override the default approvals – never the hard rails. |
| R-STD | Follow the repo's docstrings and coding standards; never push stray test or debug files. |
| R-LOCAL | Everything runs on your computer; secrets only in the OS vault; nothing mentions AI in code, commits or PRs. |
| R-EVID | Failure reasons and "already built" verdicts are based on evidence (log lines, file:line), never guessed. |
