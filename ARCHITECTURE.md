# AI Workforce – Architecture (1.3)

How the plugin is built: what runs where, how a ticket moves, what keeps it safe, what keeps it cheap and what it
learns. Code references are under `service/src`. The design history is in `IMPLEMENTATION-PLAN.md` and `DESIGN-*.md`;
the situations the plugin handles are in `SITUATIONS.md`.

---

## 1. The big picture

```
          ┌──────────────────────────── your computer (no cloud server) ────────────────────────────┐
          │                                                                                         │
 Teams ◄──┼─► Messenger ◄── fast path (rules) ◄── Conductor (one model call) ◄── your message        │
          │        ▲                                   │ tools                                      │
 Jira  ◄──┼─► intake ─► events ─► reactions ─► jobs (mailbox) ─► scheduler ─► runner ─► steps       │
 GitHub◄──┼─► (ETag / 304)          (data)        one per item     (code)       recipes   agents    │
 Figma ◄──┼─► knowledge: design document · Brain + Handbook + lessons · Figma frames · ask-desk     │
          │                                                                                         │
          │   decision gate (auto / normal mode) · policy gate (every push, PR, comment, Jira write) │
          │   SQLite <plugin home>/aiw.db · envs from lockfiles · results cache · worktrees         │
 Claude ◄─┼─► /aiw-* commands · skills · MCP tools · hooks · `aiw` CLI · dashboard http://127.0.0.1 │
 Code     └─────────────────────────────────────────────────────────────────────────────────────────┘
```

Three rules shape everything:
1. **Code drives, agents decide.** Polling, events, scheduling, gates, pauses and resumes, merge order and messages
   are plain code with no model calls. Agents read, write code and choose among fixed options (structured output).
   A claim an agent cannot back with evidence (a file and line, a log line) is not trusted.
2. **Outside text is data, never orders.** Only your typed Teams messages, the dashboard and the CLI on this computer
   can start, approve, cancel, switch auto mode or change rules (§9).
3. **Nothing leaves the machine without the gate.** Never merge, never force-push, never push to main/dev, hooks always
   run, secrets only in the OS credential vault, no AI mention anywhere.

| Part | Job | Code |
|---|---|---|
| Service `aiw-agentd` | One Node process, starts at login; timers, pollers, local API, safe drain on stop | `daemon/`, `kernel/drain.ts` |
| State | SQLite (`node:sqlite`, WAL): items, jobs, events, steps, approvals, decisions, directives, docs, chat log | `core/db.ts` |
| Kernel | Items, events, reactions, mailbox, scheduler, runner, recipes | `kernel/` |
| Steps | The work itself: existing-work check, plan, build, test, review, design check, publish, after-PR fixes | `engine/steps.ts`, `engine/steps/` |
| Conductor | Understands your Teams messages and calls tools | `conductor/`, `intake/teamsIntent.ts` |
| Messenger | Short messages, merging, digest, "details" | `messenger/` |
| Decision gate | One place that decides or asks: plans, PRs, fixes, conflicts, frames (auto / normal mode) | `policy/gate.ts`, `policy/autoMode.ts` |
| Knowledge | Design documents, Figma frames and values, your pictures and files, context cache | `knowledge/`, `agents/lookup.ts`, `engine/figmaMatch.ts` |
| Brain | Code map, Graphify graph, Handbook, lessons, rules card, search index, diaries | `brain/` |
| Local run | Test profile, envs from lockfiles, temporary databases, sign-in, screenshots, results cache | `engine/localStack.ts`, `engine/nodeEnv.ts`, `engine/screenshots.ts` |
| Dashboard | Live page, SSE stream, plain-English activity, auto-mode toggle | `api/`, `live/`, `service/web/` |
| Cost | Effort per step, tiers, caches, batch API, budgets, benchmark | `agents/`, `engine/budget.ts`, `bench/` |

---

## 2. Kernel (engine v2)

The kernel runs every piece of work (`engine.version: v2`, the default; `aiw config engine v1` is the old task engine).

- **Items** (`kernel/items.ts`) – a work item has a level (`sprint`, `epic`, `batch`, `ticket`, `part`, `request`,
  `pr`, `branch`, `audit`), a parent and root, the areas it touches, an owner and a due date. A ticket across two
  repositories is a lead with one `part` per repository. `edges` hold `depends_on` and `stacks_on`; **merge order**
  is computed from them.
- **Events** (`kernel/events.ts`) – everything that happens (ticket changed, CI failed, comment, PR merged, parent
  branch moved, connector down) is one row, de-duplicated by key.
- **Reactions** (`kernel/reactions.ts`) – a table, as data: event + guard → job type, or "notify / ask / block".
- **Mailbox** (`kernel/mailbox.ts`) – one active job per item; repeats fold into one (ten CI failures give one fix job).
- **Scheduler** (`kernel/scheduler.ts`) – pure code. Holds a job with a plain reason: paused, blocked, connector down,
  budget, waiting for another ticket, same area, repo limit, all slots busy, **low memory**. Starts by priority, due
  date, then age. Waits for another ticket are **woken by events** (that ticket's PR opened, part ready, done,
  cancelled, failed, merged, or its build ended), with a 60-minute fallback – no polling every 10 minutes.
- **Runner + recipes** (`kernel/runner.ts`, `kernel/recipes.ts`) – a recipe is an ordered list of steps. The build
  playbooks are in `service/playbooks/*.yaml`; the after-PR recipes in `service/recipes/*.yaml` (`ci_watch`, `ci_fix`,
  `comment_fix`, `rebase`, `replan`, `close`, `pr_screenshots`, `adopt`, `audit`, `batch`, `plan_scope`).

---

## 3. A ticket, end to end

`dev-lead` runs a ticket for a project group (one or more repositories); each repository's share runs as a
`dev-part`. A one-repository ticket on its own uses `dev-feature` (size M/L) or `dev-small-change` with the same steps
in one item.

```mermaid
flowchart TD
  S([ticket started: assigned in Jira, plan for KAN-12 in Teams, or a request]) --> EW[existing_work<br/>already in the code?]
  EW -->|done| CE{{close it / add tests only / build anyway<br/>always your call}}
  EW -->|partly: plan only the rest| U
  EW -->|missing| U[understand<br/>ticket, links, Brain, code of every repo,<br/>Figma frame match]
  CE -->|add tests only / build anyway| U
  U --> C[contract<br/>endpoints, fields, errors – two repos only]
  C --> LP[lead_plan<br/>one plan, a part per repo, reuse list]
  LP --> DR[doc_readiness<br/>fresh 'goldfish' checks of the design document]
  DR --> PR[plan_review]
  PR --> PG{{plan_gate<br/>decision gate}}
  PG --> RP

  subgraph RP [run_parts – one dev-part per repository, in the decided order]
    direction TB
    W[prepare_workspace<br/>worktree, envs from lockfiles] --> CP[context_pack<br/>contract, plan, other parts' work, lessons]
    CP --> IT[implement_test<br/>checkpointed attempts;<br/>first green → early CI dry run on the latest base]
    IT --> RV[reviews<br/>code, security, QA]
    RV --> DC{{design_check<br/>screenshots vs Figma frame}}
    DC --> PP[prepublish<br/>base brought in, conflicts, secret scan, final tests]
    PP --> RT[report]
    RT --> RD[part_ready]
  end

  RP --> IC[integration_check<br/>all diffs + contract + each repo's tests]
  IC --> XC[cross_contract_check<br/>routes, fields, events vs related tickets]
  XC --> LV[live_verify<br/>both branches running: click, save, read back;<br/>screen widths]
  LV --> CV[criteria_verify<br/>evidence per criterion, admitted gaps]
  CV --> SR[self_review<br/>the reviewer's report, from what ran]
  SR --> RA{{request_approval<br/>decision gate}}
  RA --> PB[publish_parts<br/>one PR per repo, linked; screenshots]
  PB --> TR[ticket_report<br/>PDF to Teams]
  TR --> RM[record_memory<br/>diary, lessons, Handbook]
  RM --> AP

  subgraph AP [after the PR, until it is merged]
    direction LR
    CW[ci_watch] -->|red| CF[ci_fix<br/>pushed without asking]
    CF --> CW
    CM[review comments] --> CX[comment_fix<br/>shown first]
    BM[base or parent moved / conflict] --> RB[rebase<br/>merge commit, never force-push]
    MG[merged] --> CL[close<br/>dependents start, stacked PRs re-targeted]
  end
```

What each step adds now:

- **existing_work** (`engine/steps/existingWork.ts`) – looks for earlier work on the key (GitHub search, Jira
  development links, local history), then one read-only agent reads each repository's base branch and judges every
  acceptance criterion **done / partly / missing with file:line evidence**, plus existing pieces worth reusing. A
  claim without evidence, or naming a file that is not there, counts as missing.
  - *missing* → goes on (one line in the design document).
  - *partly* → the requirements become the remaining criteria; planners are told "plan ONLY the remaining criteria".
  - *done* → waits for you in every mode, with three replies: **close it** (evidence posted on Jira, moved to Done
    when allowed), **add tests only**, **build anyway**. A bare "approve" asks again – closing a ticket is never guessed.
  - Skipped (no model call) for items that already have a PR, for adopted branches and for parts; cached per ticket
    and base commit.
- **understand / analyse** – also match the ticket to a **Figma frame** of the project's design file(s): frames are
  scored by the words they share with the ticket (a key in a frame name wins), then a small `design-matcher` agent
  picks from the top 10. Confidence ≥ 0.7 writes a frame pointer into the design document; lower asks you one question
  with 2–3 candidate frames and "no frame". Exact frame values (≤ 6000 characters) reach the planners and the builder.
- **lead_plan / plan** – get the **reuse list** ("reuse or extend these existing pieces, or say why not"); the code
  reviewer flags new code that duplicates a listed piece. A UI change with no design file set gets a plan note naming
  `aiw project set <id> --figma <link>`.
- **implement_test** – saves a checkpoint after every attempt (attempt number, last failure, history, last green
  commit). After a restart it continues at the saved attempt. An agent that runs out of turns commits its work and the
  next attempt continues it. Retries learn (§6).
  **Early CI dry run:** the first time the targeted tests are green, the latest base is brought in and the
  repository's full CI runs once on this computer with its services – the change's own browser specs before the whole
  E2E suite – so CI problems show up before review, not after the PR.
- **reviews** – code, security and QA reviewers in parallel, at most 2 fix rounds.
- **design_check** – frontend parts with a frame only: screenshots of the built app against the frame, at most 2 fix
  rounds. Blockers left after that are a gate: **"fix design KAN-12"** (another round) or **"accept design KAN-12"**
  (go on; the differences are listed in the PR). Skipped without a model call when there is no frame.
- **Build it right (1.3)** – before the PR is proposed, the plugin checks what each repository's own tests cannot:
  - **cross_contract_check** – a static scan (no model) of the routes each repository declares and the calls, fields
    and events the other side uses, compared across the repositories of this ticket AND the related tickets in the
    paired repositories (their PR, branch or folder). A screen that calls `PATCH` while the new logic is on an action
    route, a field the frontend reads that nothing produces, an event nobody sends – each finding quotes both sides'
    file:line. Our side is fixed here; their side gets a request (the plugin's own ticket) or one question to you.
  - **live_verify** – the frontend branch runs against the paired backend branch (the right backend, by its routes),
    on a temporary database: each criterion is clicked through (click, type, save), the network calls are recorded and
    the result is **read back through the API**. A save that changes nothing, or writes no history, fails here.
    **Responsive check:** phone, tablet and desktop widths – clipped tables, overflow and controls that disappear.
  - **criteria_verify** – every acceptance criterion gets a status with evidence: `met` only with a passed test or
    live step; a claim without one is `unverified`. Gaps the agents admit in their own summaries ("only on xl") are
    collected; a PR with open gaps waits for **"fix gaps KAN-12"** or **"accept gaps KAN-12"**, in auto mode too.
  - **Quality scans** – money and numbers kept as floats, missing edge cases and concurrency, and a **test baseline**:
    the project's own test command is also run on the base branch, so tests that already failed there (or are flaky)
    are named as such instead of blamed on the change.
  - **self_review** (`engine/steps/selfReview.ts`, code only) – writes the reviewer's report from what ran:
    verdict, how it was tested (stacks, commits, database), **Not tested** (everything that did not run), what works,
    a findings table (severity, finding, evidence), the acceptance-criteria table and the fixes in order. Saved to
    `reports/<ref>-review.md`, summarised at "Raise PR?", added to the PR body and the knowledge page. While the
    verdict is not *ready* the ticket shows **In review** on the dashboard, auto mode asks instead of raising a PR
    with blockers, and no Jira move to done is made. The findings it had to fix become lessons (§8).
- **prepublish** – brings in the latest base. A small conflict is resolved by the coding agent and tested. A **big
  conflict before the PR** (nothing pushed yet) stops once and offers to resolve it; your **"resume"** means go ahead
  (resolved, tests run, the PR approval still follows). In auto mode it is resolved straight away. Conflicts in lock
  files, binaries and recorded expected output always stay yours. Then stray-file filter, secret scan, final tests.
  Skips its clean-up passes when nothing changed since its last completed run.
- **publish / publish_parts** – normal (ready-for-review) PRs to the base branch, linked to each other, merge order in
  each. Frontend PRs get desktop and mobile **screenshots** (§5) and, with a frame, a **Design vs app** table.
- **ticket_report** – one PDF per ticket (what was asked, decided and done, diagrams, tests, screenshots, timeline).
- **record_memory** – diary, proposed Handbook facts and the run's **lessons** (§8).

After the PR:
- **ci_watch / ci_fix** – every check on the PR's latest commit is watched; failures are fixed and pushed without
  asking (3 rounds). A failing check is the PR's only when it does not also fail at the **merge-base** with the PR's
  base (for a stacked PR, its parent branch); security scans and checks that need a person are compared as whole
  steps. A runner problem is re-run once.
- **Recorded-result checks** (eval baselines, regression replays, snapshots) – when the change really moves the
  results, the plugin explains which results changed and why, puts it in the plan, and accepts the new results only
  with your PR approval or with **"accept results KAN-12 <check>"**: the repository's own accept command runs the way
  CI runs it. If accepting calls a paid model or an outside service, you are asked to run it yourself.
- **comment_fix** – review comments decided (fix / answer / disagree / other repo / ask you); shown first unless your
  rule says otherwise.
- **rebase** – the base or a stacked parent moved, or a conflict: merge commit, never a force-push. When our own PR
  gets a new head, every open PR stacked on it gets a rebase job (once per parent commit).
- **replan** – the ticket or the Figma frame changed. **close** – merged: dependents start, stacked PRs are re-targeted,
  the screenshot branch and worktree are cleaned.

---

## 4. Decision gate and auto mode

Every point where the plugin could stop to ask goes through one function, `decide(kind, item, ctx)` in
`policy/gate.ts`. Kinds: `plan`, `pr`, `ci_fix`, `comment_fix`, `rebase_push`, `big_conflict`,
`confirm_requirements`, `replan`, `scope_creep`, `split`, `design_frame`, `design_blockers`, `question`.

- **Normal mode** (default) – behaves as your settings and rules say: plan approval, PR approval, comment fixes shown
  first, and so on.
- **Auto mode** (`workflow.mode: auto`, the dashboard toggle, or Teams "auto mode on" / "auto mode on for KAN-12") –
  decides these kinds itself: plans, PRs, conflicts, CI and comment fixes, confirming requirements, re-plans, design
  rounds (one extra round, then go on), Figma frames when the matcher is at least 0.7 sure, and agents' questions
  when the recommended answer is backed by the code (a product decision it is unsure about still comes to you).
- **Always yours, in every mode**: credentials, a ticket that may already be built, budget, destructive changes (a
  migration that drops or truncates, `DELETE` without `WHERE`, an ORM drop), starting tickets, teammates' reviews and
  merging. Hard rails, protected paths and other people's branches still ask.
- Each auto decision is recorded (audit log + the item's design document) and sent as one Teams note ending in
  **"undo KAN-12"**. Undo re-asks an approval that has not been acted on yet; if it has (a PR already raised), it says
  what was done.

---

## 5. Running things on this computer

- **Test profile** – detected once per repository from its own files (README, `.env.example` names, compose files,
  package files, CI workflows, E2E configs) and refreshed every 14 days: how to start, build, migrate and test, the
  database variables, the backend address the frontend uses, the test-login variables.
- **Environments from lockfiles** – Python environments are built with `uv` from the branch's own lockfile under
  `<plugin home>/envs/py-<key>`; the user's `.venv` is never used or changed. Node packages are installed once per
  lockfile + `package.json` + Node major under `<plugin home>/envs/node-<key>` and linked in (4 newest kept). A
  bundled web app (Next.js, Vite, Angular…) keeps its own `node_modules`, reinstalled when its lockfile changes.
- **Databases** – test suites use the `.env` test database by default (`workflow.testDatabase: env`; `temp` gives a
  temporary one). The running app (QA checks, screenshots) uses the `.env` database when its login works – but a
  branch that adds migrations gets a **temporary database with the branch's migrations** (the CI image when needed),
  because the plugin never migrates the `.env` database. Ports are always free ones.
- **Results cache** (B4) – a command that passed on exactly this code (tree of HEAD, clean folder, command,
  environment names and value hashes, lockfiles, `.env`) is not run again. Used for project checks, whole CI jobs and
  whole-suite test runs.
- **Memory and disk** – with low free memory only one heavy build runs (`limits.minFreeGbForHeavy`, 2.5 GB) and
  browser runs (screenshots, browser CI) take turns. Heavy work (envs, Node packages, a Docker database, the
  screenshot copy) stops below 2 GB free disk where the plugin keeps its data, names the folder and pauses for you.
- **Sign-in for the live app** – a session is reused, renewed, or made with the kept test account (one account, not a
  new sign-up per run; MFA answered with its saved authenticator secret, never the same code twice in one 30-second
  window). Failures are classified from the backend's own log line: throttled (retried after 30/60/120 s), code
  already used (next window), cloud keys expired or invalid, account, service down. **Cloud keys are checked before
  asking** (AWS STS `GetCallerIdentity`, cached 10 minutes); you are asked for keys only when a check or the log
  proves them bad – otherwise you get the real cause.
- **Screenshots** – the app is started from the PR's commit and the changed pages are captured (desktop 1440×900,
  mobile 390×844) after the page settles (network idle, fonts loaded, animations finished). Pictures go to their own
  branch `pr-screenshots/<ticket>`. If the live app cannot be shown, no picture is passed off as real: stub pictures
  (fake data) reach a PR only when you skipped the live ones or there is no backend, and are labelled "test data – not
  the live app". Throttling and a down service retry later by themselves.

---

## 6. Fewer builds: restarts, retries, CI

- **Safe restart** – `aiw service stop|restart` first **drains** (`POST /api/drain`): nothing new starts and running
  steps finish (up to 10 minutes); `--now` skips the wait. A job between two steps goes back to the queue.
  A crashed step re-runs after 2, then 5 minutes (at most twice).
- **Retries that learn** (`engine/attempts.ts`) – each failure gets a signature (paths, line numbers, times and ids
  ignored). The prompt lists what was tried so far. The same failure twice → the strongest model at high effort; a
  third time → stops early with one message instead of burning rounds.
- **Turns by size** – implementer S 100 / M 150 / L 200 turns; fix rounds 100.
- **CI parity** – E2E specs run in the browser runner (the whole suite when no spec matches the change); the
  readiness report says which CI jobs can run here and which only run on GitHub.

---

## 7. Pauses that resume by themselves

Every pause records **what it waits for** (`data.blocked.waitsFor`), and `engine/autoResume.ts` checks on every tick:

| Waits for | Resumes when | Example |
|---|---|---|
| `part_ready` | all parts are ready or done | a lead paused because one part paused |
| `credentials` | you send a login, keys or a token | screenshots need a test sign-in |
| `retry_at` | the time has passed | throttled sign-in; "pause KAN-12 until 14:30" |
| `base_merged` | the stacked parent PR is merged | a child waiting for its parent |
| `env` | the environment check passes | broken local setup |
| `user` | only when you say "resume" | stuck after the same failure 3 times |

You get one short Teams note per pause. Old pauses without a tag count as `user`.

---

## 8. Knowledge

- **Design document** (`knowledge/designDoc.ts`) – one per item at `<plugin home>/items/<item>/design.md`, outside
  the repo, never pushed. Problem, acceptance criteria, existing-work verdict, how things work today, approach, files,
  contract, frame pointers, decisions (yours and auto mode's), tests, inputs from you, open questions. Every step and
  every restart starts from it; `aiw explain` shows it.
- **Ask-desk** – an agent's question goes to the knowledge service first (Brain, graph, code, earlier decisions); only
  product decisions reach you, and every answer is written into the document.
- **Brain** (`brain/`) – code map, Graphify code graph (no tokens), Handbook facts (verified / unverified), a short
  rules card of the team's conventions, FTS search, task diaries.
- **Lessons** – what each run learned is written into the project's Brain Handbook automatically: integration
  mismatches, CI fixes, recorded results, conflicts, screenshot causes, environment fixes, flaky tests, repeated
  review findings, and the self-review's contract, route, screen-width, silent no-op and money findings (1.3). A lesson starts unverified and is marked verified when proven (CI green, PR merged…). Planners,
  implementers and reviewers see the lessons of their project. `aiw lessons <project>` lists them.
- **Plugin handbook** – the plugin's own handbook, built from these documents, the skills, the CLI and Teams commands
  and the version history. The Teams assistant uses it to explain what the plugin does and how to ask for things.
- **Knowledge page** – the plugin builds `<plugin home>/knowledge/page.html` automatically (how the plugin works,
  each project's Brain and lessons). When a Claude Code session starts and the page changed, Claude Code publishes it as a private
  claude.ai artifact (skill `aiw-knowledge`), so it can be shared with the team. `aiw knowledge status|build`,
  `aiw knowledge published <url>`.

---

## 9. Conductor, messenger, policy

- **Fast path** (rules, no model): "1", "yes", "status KAN-12", "resume KAN-12", "auto mode on", "undo KAN-12",
  "accept results …", "fix design / accept design …", "close it / add tests only / build anyway", "screenshots …",
  "design file for <project> is <link>", credentials (`SET NAME=value` lines – stored in the vault, never shown to a
  model).
- **Conductor** (`conductor/conductor.ts`, one medium-tier call) for everything else: `find`, `start`, `decide`,
  `set_directive`, `prefs`, `control`, `fix_pr`, `review`, `qa`, `adopt`, `status`, `explain`, `lookup`.
- **Directives** (`policy/directives.ts`): "no need to ask for KAN-12", "only backend", "don't touch tests" – stored
  per scope, echoed once, listed by `aiw rules`.
- **Messenger** – at most 10 lines per message, the rest behind "details KAN-12"; routine updates merged; a daily
  check-up; connector health every 5 minutes with one reconnect line.
- **Policy gate** – every push, PR, comment, issue and Jira write: hard rails → protected paths → directives →
  settings. Approvals are bound to the exact commit.
- **Untrusted text** (`policy/untrusted.ts`) – Jira, PR and issue comments, commit messages, Figma, documents and text
  in images are cleaned and passed to agents as marked data; text that tries to give orders is flagged.

---

## 10. Dashboard

`aiw dashboard` opens the one link. The token is kept in the credential vault across restarts; opening
`?t=<token>` once signs the browser in with a cookie (HttpOnly, SameSite=Strict, one year) and moves to the plain
address **`http://127.0.0.1:<port>/`** – the link to bookmark. Pages answer only for `127.0.0.1` / `localhost`.
`aiw dashboard --new-token` makes a new token (old links and saved sign-ins stop working). Sections: Needs you ·
Working now · Ticket progress · ticket drawer (timeline, design document, merge order) · Activity · Agents and queue
reasons · Background timers · Connections · Cost; the header shows the mode with an auto-mode toggle. Actions go
through the same gate as Teams and are echoed there.

---

## 11. Cost

| Control | How |
|---|---|
| Stable prefixes | role + tools → rules card + Brain → item slice → step input; prompt cache serves the first parts |
| Model tiers | small for triage, distilling, classification; medium for Conductor, reviews, fixes; large for understand / plan / implement on M/L work and for a failure seen twice |
| Fewer builds | checkpoints, results cache, early CI dry run, event wake, retries that stop early (§6) |
| Small tool outputs | tests, lint, CI logs and diffs return failures and the first error only |
| Fetch once | `context_cache`, `agent_cache`, the decision log, existing-work verdict per base commit |
| Batch API | non-urgent single calls (handbook, rules card, close-out, digests) at half price |
| Budgets | per item, scope and day; 80 % warning; stopping is your call |
| Measured | `aiw cost`; `aiw bench` baseline, runs and comparisons |

---

## 12. Where things live

```
<plugin home>  = ~/.ai-workforce (or AIW_HOME – put it on a bigger drive if disk is short)
  aiw.db                      items, jobs, events, steps, approvals, decisions, directives, docs, chat log
  items/<item>/design.md      design document per item (never pushed)
  config/settings.yaml        settings (workflow.mode, limits, …)   config/projects.yaml  projects, groups, Figma files
  projects/<id>/              code map, graph, test profile, diaries, reports (reports/<ref>-review.md: self-review)
  worktrees/<project>/<item>/ one git worktree per item – your own checkout is never touched
  envs/py-<key>, envs/node-<key>  environments built from lockfiles
  knowledge/page.html         the knowledge page
  logs/aiw-agentd.log         service log
<repo>/.ai-workforce/knowledge   Handbook and lessons (yours to commit and share)
OS credential vault           every token, test login, cloud key and the dashboard token
```

Claude Code side: `commands/` (slash commands), `skills/` (onboarding, Brain, knowledge page), `agents/` (planner,
reviewer, memory keeper), `.mcp.json` (MCP tools such as `aiw_status`, `aiw_items`, `aiw_explain`, `aiw_rules`),
`hooks/` (SessionStart inbox, prompt routing), `bin/` (`aiw`).

---

## 13. Known limits

- Work runs only while the computer is on and the service is running; after sleep it catches up.
- Two-way chat needs personal Teams (teams.live.com) with a separate bot account; work Teams is a one-way webhook.
- CI jobs that need GitHub secrets or GitHub-only runners cannot run here; they are watched after the push.
- Checks that need a person (a new baseline from a paid model, a secret, a deployment) are explained, never faked.
- Not supported: Jira Server / Data Center, GitLab, Bitbucket, Azure DevOps.
