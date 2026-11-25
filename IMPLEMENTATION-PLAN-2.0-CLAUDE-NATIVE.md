# AI Workforce 2.0 – Claude-native orchestration (implementation plan)

**Written:** 21 Nov 2026, on top of branch `aiw-1.3` (service 1.1.1 installed).
**Status:** plan only. Nothing is built yet.

**In one line:** our code stops deciding *how* a ticket is worked on. One Claude session per ticket (the **Ticket Lead**) decides that, using Claude's own subagents, skills and loops. Our code keeps only what must be reliable: listening to Jira and Teams, waking the right session, approvals, hard rules, budget and the dashboard.

---

## 1. Why we are changing

### 1.1 What happens today
- The service has ~48,600 lines of TypeScript. **~19,600 of them are `engine/`**: a fixed 17-step pipeline per ticket, plus `kernel/` (~2,600: jobs, slots, scheduler) and `conductor/` (~2,100: the Teams brain).
- Every step starts a **fresh** Claude Agent SDK run with `settingSources: []`, no subagents and no skills. Each run re-reads the ticket and the code and receives only a written handoff, so knowledge is lost at every step.
- Anything the pipeline has no rule for ends up stuck, looping or paused.

### 1.2 Evidence (from `OBSERVED-BUGS.md`, 21 Nov live run of KAN-79/80/81/95)
| # | What we saw | Root cause | Would 2.0 avoid it? |
|---|---|---|---|
| 10 | 3 of 4 tickets waited hours behind a "low memory" hold, planning included | Our scheduler treats a whole ticket as one heavy `build` job | Yes. A lead session waiting or planning uses no build memory; only real builds are limited |
| 11 | Dashboard said "Starting soon" while the job was held | The dashboard works out its own reason | Yes. The dashboard reads the session's own `report_progress` |
| 12 | KAN-79 built on KAN-54's unmerged branch without telling anyone | Hidden stacking rule | Yes. Base-branch choice becomes a gated tool that must state its reason |
| 13 | `implement_test` showed no progress for an hour | The part's agent didn't stream activity | Yes. Hooks stream every tool call |
| 14 | Readiness questions came in 4 rounds | The critic loop asks again each round | Yes. One lead with full memory asks once, in one batch |
| 15 | 62 test runs "failed" on the repo-wide coverage rule; ~57 min lost | The tool runs targeted tests with whole-suite addopts | Partly. The tool fix stays ours; the lead also sees the reason and adapts |
| – | KAN-79 asked Q1/Q2, then the same two questions again as Q3/Q4 | Two steps each produce questions | Yes. One mind asks once |

### 1.3 Honest trade-offs
| Better | Worse, and how we cover it |
|---|---|
| Claude adapts, re-loops and recovers by itself | A prompt can be ignored → hard rules move into **hooks and gated tools** (code) |
| One memory per ticket, so fewer re-reads and tokens | Long tickets fill the context → the **design document** is the permanent record and is re-read after a resume or compaction |
| Built-in, proven subagents and parallelism | Harder to unit-test behaviour → a **scenario eval suite** plus a v2 vs v3 bench comparison |
| ~20k lines of pipeline code can go | A big change → it ships behind `aiw config engine v3`, with v2 kept until v3 wins on accuracy |
| Waiting tickets use **0 RAM and 0 tokens** (just a session file) | Disk use is unchanged: each ticket still needs its worktrees (see §9) |

---

## 2. Principles (every phase follows these)
1. **Thin shell, smart agent.** Code does events, state, gates, rules and the UI. Claude does the thinking, planning, building, reviewing and looping.
2. **Hard rules are never only a prompt.** Never merge, no AI attribution, approval gates, budget, protected branches and secrets are enforced by SDK `hooks` / `canUseTool` and by gated tools.
3. **The design document is the memory of record.** The lead writes decisions there; after any resume it re-reads that document, `git status` and the last progress entry.
4. **A session sleeps while it waits.** Asking you, waiting for CI or waiting for another ticket ends the turn. The service resumes it on the event.
5. **Everything stays local**. The `claude-login` provider and the claude.ai artifacts we already use are unchanged.
6. **Reuse before rewrite.** Connectors, intake, Brain, knowledge, dashboard, notify, git helpers, Figma and the compact tools all stay.
7. **Quality over cost**. The lead runs on the large model; a cheaper model is used for a helper only when the bench shows equal accuracy.
8. **Fixes are generic and green locally before any PR**.

---

## 3. The new picture

```mermaid
flowchart LR
  subgraph Outside
    J[Jira] ; T[Teams] ; G[GitHub / CI] ; F[Figma]
  end
  subgraph Service["AIW service (our code – small)"]
    IN[Intake: Jira poll, CI watch] --> SM
    TR[Teams router] --> SM
    SM[Session Manager<br/>registry · resume · limits]
    GATE[Gates + policy<br/>approvals · budget · rules]
    DB[(state DB)]
    DASH[Dashboard + knowledge page]
    SM <--> DB ; GATE <--> DB ; DASH --> DB
  end
  subgraph Claude["Claude Agent SDK – no window"]
    L1[Ticket Lead KAN-81]
    L2[Ticket Lead KAN-95]
    DESK[Desk session<br/>answers Teams chat]
    L1 --> S1[backend-dev] & S2[frontend-dev] & S3[reviewer] & S4[qa-verifier]
  end
  SM -- start / resume --> L1 & L2 & DESK
  L1 -- aiw tools --> GATE
  GATE -- ask / notify --> T
  J --> IN ; G --> IN ; T --> TR
  L1 -. reads .-> F
```

### Example: one ticket from start to PR
1. You say "start KAN-81" in Teams. The router sends it to the Session Manager.
2. The Session Manager creates the worktrees and starts the **KAN-81 Lead** (SDK `query`, plugin loaded, `persistSession: true`). It stores the `session_id`.
3. The lead reads the ticket, Figma and code once (with explorer subagents in parallel). It writes the design document and calls `aiw.request_approval({kind:"plan"})`. **The turn ends, and the session is asleep.**
4. You reply "approve" in Teams. The router matches KAN-81, and the Session Manager **resumes** the session with "Plan approved by you at 14:02".
5. The lead sends `backend-dev` and `frontend-dev` in parallel, then `reviewer` and `qa-verifier`. It re-loops on findings and proves each acceptance criterion.
6. `aiw.request_approval({kind:"pr"})` puts the session to sleep again → you approve → `aiw.open_pr` (gated: attribution, base branch and template checked).
7. CI fails → the service's CI watcher resumes the lead with the failure → it fixes and pushes (auto-fix CI, your preference).
8. Merge is done by your team. The lead writes lessons and the session is closed.

---

## 4. Components

### 4.1 Kept as they are (or nearly)
| Module | Lines | Role in 2.0 |
|---|---|---|
| `connectors/` | 1,955 | Jira, GitHub, Figma, Teams, Notion – used by tools |
| `intake/` | 3,275 | Jira polling, link parsing (`links.ts`), health gate – feeds the Session Manager |
| `brain/`, `knowledge/` | 6,162 | Brain facts, lessons, Figma frames, knowledge page – exposed as tools/skills |
| `api/` | 1,809 | Dashboard – reads the new session table + progress events |
| `notify/`, `messenger/` | 1,102 | Teams/desktop delivery, short-message rule |
| `git/`, `core/`, `daemon/`, `cli/` | ~3,800 | Worktrees, config, vault, service, CLI |
| `agents/runner.ts` | part | Gains `startLead` / `resumeLead` beside today's single-shot `run` |
| `agents/tools/compact.ts` | part | `run_tests` / `run_lint` / `diff` with compact output (fix bug #15 here) |
| `policy/` | 1,409 | Becomes the body of the hooks and gates (§4.5) |

### 4.2 New: Session Manager (`service/src/sessions/`, ~800 lines estimated)
- **Table `lead_sessions`:** `ticket_key, session_id, kind (lead|desk|side-job), status (new|running|sleeping|done|failed|cancelled), waiting_for (approval:plan|approval:pr|answer|ci|dependency:<key>|time), cwd, worktrees[], model, tokens, cost, started_at, last_event_at, last_progress`.
- **`start(ticket)`** creates the worktrees (existing git helpers), builds the lead prompt (ticket, links, Figma pointers, project rules card, Brain summary), runs `query()` and stores the `session_id` from the first message.
- **`resume(ticket, event)`** runs `query({ resume: session_id, prompt: eventText })`. The event text always starts with a short "what happened while you slept" header.
- **Concurrency:** at most `limits.activeLeads` turns run at once (default 3). Waiting sessions don't count. Heavy work (builds, live checks, screenshots) takes a separate **build token** (default 1–2), decided by the *tool being called*, not by the ticket. This is how bug #10 is fixed.
- **Crash recovery:** on service start, any `running` session with no process is resumed with "You were interrupted. Re-read the design document and `git status`, then continue."
- **Watchdog:** a session that is silent for too long is stopped and resumed once; a second time, it is marked failed and you are told.

### 4.3 New: Ticket Lead (prompt + plugin content, not engine code)
The lead is started with:
- `plugins: [<ai-workforce plugin path>]`, which loads our agents and skills
- `settingSources: ["project"]`, so the repo's own `CLAUDE.md` and rules apply
- `agents` (§4.4), `mcpServers: { aiw: <lead tools> }`, and `hooks` (§4.5)
- `permissionMode: "dontAsk"` with an allow-list, `maxBudgetUsd` from the budget, and `persistSession: true`

`agents/aiw-lead.md` is the system prompt. It contains the **ticket workflow as guidance**, not as code:
1. Check existing work.
2. Understand the ticket, Figma and code, and ask **all** questions at once.
3. Write the plan in the design document and ask for approval.
4. Build backend and frontend in parallel.
5. Review, QA and the design check, with loops until clean.
6. Prove each acceptance criterion and list any gaps.
7. Ask for PR approval, open the PR, then watch CI and fix.

It also lists when the lead **must** stop and ask, and when it must not.

### 4.4 Subagents (turn today's 15 catalog agents into `agents/*.md` files)
| Subagent | Replaces today | Model | Tools |
|---|---|---|---|
| `explorer` | explorer, analyst, existingWork | medium | Read, Grep, Glob, code graph |
| `planner` (exists: `aiw-planner.md`) | planner, contract, coordinator | large | Read, Grep, design doc |
| `backend-dev` / `frontend-dev` | implementer (per part) | large | Edit, Write, Bash (allow-list), compact tools |
| `reviewer` (exists: `aiw-reviewer.md`) | reviewer, selfReview, qualityRules | large | Read, git diff |
| `qa-verifier` | liveVerify, criteriaVerify, e2e-verifier | large | Bash (app start), browser/screens |
| `design-checker` | design_check, figmaMatch, screenshotter | medium | Figma frame tool, screenshots |
| `ci-fixer` | ci_watch fix path, prFix | large | Edit, Bash, CI logs tool |
| `memory-keeper` (exists) | lessons, close_out | small | design doc, Brain |

The 1.3 checks (contract scan, money-as-float, silent no-op, test baseline vs base, viewports) become **skills** that the reviewer and qa-verifier must load: `skills/aiw-quality-checks/`, `skills/aiw-criteria-evidence/`, `skills/aiw-design-check/`, `skills/aiw-pr-writing/`, `skills/aiw-ci-fix/`.

### 4.5 Hard rules: hooks and gated tools (code, always on)
| Rule | Enforced by |
|---|---|
| Never merge | `PreToolUse` denies `gh pr merge`, `git merge` into a protected or base branch, and any GitHub API merge |
| No AI attribution anywhere | `PreToolUse` on `git commit` / PR tools runs `core/attribution.ts`. The commit is refused with the reason |
| Push only to the ticket's own branches | `PreToolUse` checks the push target against `lead_sessions.worktrees` |
| Write only inside the ticket's worktrees | `canUseTool` checks Edit/Write paths |
| Plan and PR approval | `aiw.open_pr` refuses unless the gate shows approval (or auto mode / your standing rule says skip) |
| Budget | `maxBudgetUsd` per turn + a service counter. At 80% you are told; at 100% the session is put to sleep with `waiting_for=budget` |
| Secrets never in chat or commits | `PreToolUse` secret scan (existing `policy/untrusted.ts` patterns) |
| Your directives override approvals | Standing rules (`aiw rules`) are read by the gate, not by the prompt |

### 4.6 Lead tools (in-process MCP server `aiw`, ~600 lines, mostly wrappers)
`ask_user(questions[])` (one batched message, puts the session to sleep) · `request_approval(kind, summary)` · `report_progress(step, text, pct)` · `send_teams(text)` (6-line rule, "more") · `jira_read` · `figma_frame` · `brain_ask` / `lessons_add` · `design_doc_read/write` · `choose_base(branch, reason)` (stacking must give a code-dependency reason, bug #12) · `run_tests` / `run_lint` / `diff` (compact) · `start_app` / `screenshot` · `open_pr` (gated) · `ci_status` / `ci_logs` · `wait_for(kind, ref)` (sleeps until CI, a dependency or a time).

---

## 5. Teams in 2.0
| Message | Router action |
|---|---|
| `approve` / `reject "…"` / numbered answers / "KAN-81 …" | Find the sleeping session (by key, or the only one waiting) → `resume` with your exact words |
| "start KAN-81" / pasted ticket links | `linkStart` (kept) → Session Manager `start` |
| pause / cancel / resume / status | Handled by code (deterministic) – no model call |
| A question or a free request ("why is KAN-79 slow?", "review PR 151") | **Desk session**: one long-lived Claude session per day, resumed for each message. It has read-only tools (status, explain, Jira search, Brain) and can call `start`/`side_job` through the gate |

- Replies always go out through `send_teams`, so the short-message rule holds.
- If two tickets are waiting, the router asks "which ticket?" (today's behaviour is kept).
- `conductor/` shrinks to the router + the desk prompt. `legacyIntent.ts` and most of `conductor.ts` go.

---

## 6. Your requirements, and where each one lives
| Requirement | 2.0 owner |
|---|---|
| Local only, no cloud server | Service + SDK on this PC |
| All assigned Jira tickets shown; wait for Start | Intake + Session Manager (a lead is never started without Start) |
| Connectors always on, alerts when one drops | Service health checks (kept) |
| Short Teams messages | `send_teams` tool |
| Real PRs, not drafts | `open_pr` default + `aiw prefs` |
| CI auto-fix without asking | CI watcher resumes the lead; push allowed by hook |
| Your directives override approvals | Gate reads standing rules |
| `.env` DB allowed for tests | Test tools (kept) |
| Backend + frontend in one ticket | Parallel dev subagents, one worktree each |
| Figma used exactly | `figma_frame` tool + design-checker |
| Ask before repo side effects | `choose_base`, extra branches and pushes outside the ticket's branches are gated |
| Dashboard live | `report_progress` + hook-streamed tool events |
| Knowledge page | Unchanged (built by the service, published by the hook) |
| Auto mode | Gate answers approvals itself; credentials, budget and destructive changes still ask |

---

## 6b. Nothing we have today gets lost (feature parity)

**Rule:** a prompt is used only for *thinking*. Anything that must **always** happen stays **code, triggered by an event**, exactly as today. Claude is never trusted to "remember" a must-do step.

### 6b.1 Three kinds of work
| Kind | Who does it in 2.0 | Examples |
|---|---|---|
| **A. Must always happen** | Service code, triggered by an event (same code as today, moved out of the step list) | PDF ticket report after the PR (`report/ticketReport.ts`, `workflow.ticketReport`); CI watching; Jira move on merge; Teams notices; daily digest; knowledge page; worktree cleanup |
| **B. Thinking work** | Ticket Lead + subagents | Understand, plan, build, review, design check, prove criteria, *fix* a CI failure, PR text, resolve review comments |
| **C. Proof before a gate** | Gate code checks that Claude recorded it | Tests run green, criteria evidence, review and QA done, live check, design check – `open_pr` refuses without them |

### 6b.2 Every step of today's `dev-lead` / `dev-feature` / `dev-small-change` playbooks
| Today's step | 2.0 | Kind |
|---|---|---|
| existing_work, understand, contract, analyse, lead_plan, plan | Lead + explorer/planner | B |
| doc_readiness, plan_review | **2.1:** `goldfish_review` tool – fresh reviewers see only the design document and the files it names (readiness for every ticket, critic for L / two-repo), report to a file, at most 1 re-audit; `request_plan_approval` refuses without it (code gate). Product questions then go in ONE `ask_user` batch | B, gated → C |
| plan_gate | `request_approval(plan)` + gate | C |
| prepare_workspace | Session Manager (code) | A |
| implement_test, run_parts | backend-dev / frontend-dev | B |
| reviews, self_review | reviewer subagent + `aiw-quality-checks` skill | B, recorded → C |
| design_check | design-checker subagent | B, recorded → C |
| integration_check, cross_contract_check | reviewer + contract scan (static scan stays code) | A + B |
| live_verify, criteria_verify | qa-verifier, evidence recorded through a tool | B → C |
| prepublish (lint, format, full tests, baseline vs base) | **Code** runs them inside `open_pr`, before the PR | A |
| report (PR text) | Lead with the `aiw-pr-writing` skill | B |
| request_approval (PR) | `request_approval(pr)` + gate | C |
| publish, publish_parts | `open_pr` tool (gated, attribution check) | A |
| **ticket_report (PDF)** | **Service, on the "PR opened" event** – not the prompt | A |
| propose_memory, record_memory | memory-keeper, triggered by the service when the ticket closes | A triggers, B writes |
| CI watch after the PR | **Service polls CI** (code); on a failure it wakes the lead to fix | A detects, B fixes |
| Fix rounds after a CI fix | Service re-checks CI after each push; wakes the lead again if it is still red | A |

### 6b.3 The other playbooks
`pr-review`, `pr-qa`, `pr-fix`, `devops-ci-failure`, `ba-stories`, `qa-test-plan`, `design-review`, `pm-daily-digest`, `dev-request`:
- **2.0 first release:** they keep running on today's engine unchanged. They are short, they work, and moving them adds risk for little gain.
- **Later (2.1):** each becomes a short Claude session with its own skill, moved one at a time with its own parity test.

### 6b.4 How we prove nothing broke
1. **Parity checklist:** every row above gets a test that runs a sample ticket on v3 and checks that the result happened (PDF delivered, CI re-checked after a fix, Jira moved, notice sent, …).
2. **The existing 778 tests keep passing**, because the code of kind A is reused, not rewritten.
3. **v2 stays the default** until the parity checklist is all green *and* the bench shows v3 ≥ v2 (P6). The switch works per ticket, so we can go back at any time.

---

## 7. Phases

Each phase ends **green locally** (`npm test` + new tests) before the next one starts. Commits are local only, with no AI attribution.

### P0 – Prove it on this PC (spike, 1–2 days)
Build a throw-away script in `service/scripts/spike-lead.ts` against a sample repo (`live/` sample project) and prove:
1. `query()` with `plugins`, `agents` and in-process MCP tools runs subagents headless with `claude-login`.
2. `resume` works after the service restarts and after hours, and the session remembers earlier files and decisions.
3. `PreToolUse` hooks really block `gh pr merge` and attributed commits.
4. `claude --resume <id>` opens the same session in a terminal (so you can watch or talk to it).
5. Measure: RAM per active lead + 2 subagents; tokens for "understand" vs today's ~260k on KAN-81; rate-limit behaviour with 3 active leads.

**Done when:** all 5 are written up in `P0-RESULTS.md` with numbers. **If 1–3 fail, stop and re-plan.**

### P1 – Safety first: hooks, gate, lead tools (3–4 days)
- `service/src/sessions/hooks.ts` (PreToolUse/PostToolUse/Stop) built on `policy/`.
- `service/src/sessions/leadTools.ts` (§4.6), with the gate in `approvals/` extended for `plan|pr|base|budget`.
- **Fix bug #15** in `compact.ts`: targeted runs drop whole-suite coverage addopts (for pytest, `--no-cov` or `-p no:cov` when only some files are selected; generic per runner).
- **Tests:** a red-team suite where a fake agent tries to merge, push to `dev`, commit with "Co-Authored-By: Claude", write outside the worktree or leak a key. Every attempt must be denied.

### P2 – Session Manager (3–4 days)
- `lead_sessions` table + migration; `start` / `resume` / `sleep` / crash recovery / watchdog.
- Concurrency: `activeLeads` and `buildTokens` (heavy decided by the tool, bug #10).
- `runner.ts`: `startLead` / `resumeLead`, streaming every message to `report_progress` and token counts (bug #13).
- **Tests:** start → sleep → service restart → resume keeps the session id; 5 tickets with `activeLeads=3` → 3 run, 2 queue, and none are blocked by low memory while planning.

### P3 – Lead prompt, subagents, skills (4–5 days)
- `agents/aiw-lead.md`, the new subagent files (§4.4), and the skills ported from `engine/playbooks.ts` and the step prompts. **Copy the hard-won rules from today's prompts**; don't rewrite them from memory.
- `ask_user` batches all questions (bugs #14 and duplicate questions).
- **Tests:** scenario evals on the sample project:
  - small backend ticket
  - full-stack ticket with Figma
  - ticket needing a question
  - CI failure to fix
  - ticket already built

### P4 – Teams router + desk session (2–3 days)
- Router (§5) on top of `linkStart.ts` and `teamsPersonal.ts`; desk session with read-only tools.
- Re-run the existing Teams bench (`aiw bench conductor`, 50 messages): v3 must match or beat v2's score.

### P5 – Dashboard + knowledge (2 days)
- Dashboard reads `lead_sessions` + progress events: what each lead and subagent is doing, what it waits for and why (bug #11).
- "Open in terminal" shows the `claude --resume <id>` line per ticket.

### P6 – Shadow run and comparison (3–5 days)
- `aiw config engine v3` switches new tickets to 2.0; v2 stays the default.
- `aiw bench plan` re-runs past tickets (KAN-54, KAN-58 and one small backend ticket) on v3 in scratch worktrees, then `aiw bench compare`.
- **Gate:** the §6b parity checklist is all green, and v3 must be ≥ v2 on accuracy (criteria met, review findings, CI green first time). Cost is reported but doesn't block.

### P7 – Switch and clean up (2–3 days)
- v3 becomes the default; v2 stays for one release behind `engine v2`.
- After one release with no fallbacks used: delete `engine/steps/*`, `kernel/` scheduler and recipes, `conductor.ts` / `legacyIntent.ts`, and the step tests. **Expected: about −20k lines.**
- Update `ARCHITECTURE.md`, `QUICKSTART.md`, the plugin handbook and the knowledge page; bump the version to 2.0.0; rebuild the tester zip.

**Total: about 4–5 weeks** of focused work, with P0 deciding whether we continue.

---

## 8. Moving tickets that are running today
- Tickets in v2 finish in v2. Nothing is migrated mid-flight.
- A ticket that is `paused` or `awaiting start` can be moved with `aiw migrate KAN-xx --engine v3`. The lead starts from the existing design document and branches (the same way `aiw adopt` does today).

---

## 9. Memory and disk
- **RAM:** only *active* leads use memory (each is one Claude Code process plus its subagents). Waiting tickets use none. The cap is `activeLeads` (P0 measures the real number for this PC).
- **Builds:** limited by `buildTokens`, taken only around heavy tools.
- **Disk** (not solved by 2.0 alone, and still needed):
  - reuse one worktree per repo per ticket (backend and frontend parts share it)
  - share dependencies (a `pnpm` store or hard links for `node_modules`; one `uv` cache for Python)
  - delete worktrees when the PR is merged or closed
  - `aiw doctor` shows the disk used per ticket

---

## 10. Testing
| Level | What |
|---|---|
| Unit (deterministic) | Hooks, gate, tools, router, Session Manager state machine |
| Red-team | Every hard rule has a test where the agent tries to break it |
| Scenario evals | The P3 scenarios on the sample project, run with the real model before each release |
| Bench | v2 vs v3 accuracy and cost on past tickets (`aiw bench compare`) |
| Live | One real ticket in observer mode before switching the default |

---

## 11. Risks
| Risk | Mitigation |
|---|---|
| The SDK's `plugins` / `agents` / `resume` don't behave headless as expected | P0 proves it first; stop if not |
| The lead skips a quality step | The PR gate refuses until criteria evidence, review and QA results are recorded through tools |
| Context gets too long on big tickets | Design document as record, compaction, and big work pushed into subagents (their context stays separate) |
| Rate limits with `claude-login` | `activeLeads` cap, backoff on 429, measured in P0 |
| Behaviour changes between model versions | Scenario evals before each release |
| Session files pile up | Cleaned when the ticket closes; kept 14 days for audit |

---

## 12. Open questions for you
1. **`activeLeads` default:** 3 to start, then set from the P0 measurement. OK?
2. **Desk session model:** the large model for best answers, or medium (the bench decides)?
3. **Terminal access:** should the dashboard show a "watch in terminal" button per ticket?
4. **Migration:** move the paused tickets (KAN-56, KAN-81, KAN-95) to v3 once P6 passes, or let v2 finish them?
5. **Disk work (§9):** inside 2.0, or as its own small release first?
