# Plan: one Claude session owns each ticket (AIW 2.0 completion)

## Context
Today, in Claude mode, one Claude session owns only the middle of the ticket: understand, plan, build and review. Fresh, memory-less fixed-pipeline agents do everything around it:
- final-check fixes, the integration review and screenshots;
- rebases and re-plans;
- the PR text and the PDF report.

Each of them re-reads the ticket, the design document and the code.

What the measurements and code show:
- **Token use:** 25–47 AI sessions per ticket, design documents of 107–132 KB copied into every prompt, and the contract, findings and plan repeated 2–3 times.
- **Work thrown away or repeated:** 3–15 failed or interrupted runs per ticket.
- **The goldfish check was dropped:** the 2.0 plan removed the independent review of the plan before the build ("the planner self-checks").
- **The Brain only flows one way:** the session can read it but never writes lessons or facts back.
- **The session starts with too little:** a 2,500-character Brain summary of mostly counts.
- **The saved code note is unused:** `writeCodeNote` / `noteForPrompt` are never used by the session, so it re-reads code.
- **The report lacks the session's work:** the PDF ignores the session's result and the design document (`buildTicketReport` only loads parts for `dev-lead`). It is also sent *after* the "PR raised" message.
- **The dashboard misses some questions:** questions 5–8 of a batch are dropped, a batch has no option buttons, part and side-job questions and the Conductor's choices are not shown, and `POST /api/answer` does not echo to Teams.
- **The dashboard shows the wrong stage:** `claude_setup`, `claude_lead`, `claude_handback`, `cross_contract_check`, `live_verify` and `criteria_verify` are missing from `STEP_STAGE`, so a ticket sits in "plan". The session's tokens and phase are saved only at the end of a turn (L2, L18), and "Starting soon" hides the real reason (#11).
- **Teams messages are cut by line count:** `send_teams` cuts at 6 lines with "…" and the text is lost. Templates make every section one 200-character line.
- **The session's prompts are long and repeat themselves:** "end your turn" and "max 6 lines" appear 3 times each, attribution 3 times, edge-case guidance in 4 agents, and the reviewer has about 10 rules and over 5k characters.

**Goal:** Claude runs the ticket and the fixed steps become its tools and guards, with fewer tokens, clear prompts, a good report, a live dashboard and readable messages.

**Constraint:** two tickets are running now. **Nothing is changed, built or restarted until they finish.** The work happens on a branch, and the service is restarted only after `aiw status` shows no running Claude-led ticket.

## Design

### 1. The session owns the ticket from start to close
- **Its turns:** the same session (`leadTurn` in `steps/claudeLead.ts`) does:
  - the final-check fixes (today `prepublish` → `greenOrFix` calls a fresh implementer);
  - integration fixes (today `reworkPart` restarts the final checks);
  - rebase conflicts (`steps/rebase.ts:243`);
  - re-plans after a Jira change (the `replan` recipe);
  - CI and review fixes (`claudeFix`, which already exists);
  - the PR text and the report text.
- **When it has slept a long time** (cache gone cold): it resumes with a short handover note (design-document summary, `git status`, last progress) instead of re-reading its full history. A fresh agent is used only when the session is gone.
- **Older work stays the same:** `dev-lead` / `dev-feature` tickets that are already running keep their path.

### 2. The fixed steps become tools (code runs them and returns short results)
- **New lead tools** in `agents/tools/leadTools.ts`:
  - `run_final_checks(repo)`, reusing the `prepublish` checks: lint, format, the full test run compared with the base, and the secret, money and attribution scans;
  - `contract_scan`, reusing `crossContract.staticAcross`;
  - `capture_screenshots`, reusing `screenshots.captureScreenshots`;
  - `ci_status`.
- **Each tool returns failures with file:line only**, like the compact tools do.
- **Publish stays code** (`publish_parts`). It runs only after your PR approval.

### 3. Elephant and goldfish, as in Google's EGM
1. **The session is the elephant.** It writes a **short** design document, with a "Detailed plan" heading that separates the feature part from the build steps.
2. **Goldfish run before `request_plan_approval`.** Fresh subagents see only the design document and the files it names: no lead brief, no chat.
   - Comprehension for every ticket.
   - Implementation readiness for M, L and two-repo tickets.
   - Critic for L and two-repo tickets.
   - Small tickets get comprehension only ("Lite").
3. **How findings are handled:**
   - Reports go to files.
   - The session fixes or contests each finding, with one re-check. Anything left over becomes an accepted trade-off.
   - You get the plan, the trade-offs and **one batch** of product questions.
4. **Enforced in code:** `request_plan_approval` refuses until a goldfish report is recorded.
5. **After the build:** one independent reviewer that sees only the design document and the diff. Code still proves the tests pass.

### 4. Knowledge in, knowledge out, and no needless re-reading (your point 5)
- **A fuller start:**
  - `projectKnowledge` gives the Handbook facts (overview, architecture, standards, decisions, glossary) from `brain/handbook.ts activeFacts`, not the counts in `brainSummary`;
  - the rules card and lessons;
  - the code-map outline from `brain/codemap.ts loadCodeMap`.
- **The code note is saved and reused:**
  - The explorer's report is saved with `knowledge/codeNote.ts writeCodeNote`.
  - `noteForPrompt` / `driftCheck` are added to the resume, fix and handover prompts, so unchanged code is not re-read. Only changed files are listed.
- **Helpers start from what the session already knows.** The lead passes the design document, the code note and file:line pointers, not "read the code".
- **No duplicates in prompts:** each fact (contract, findings, plan, decisions) appears once.
- **Writing back:**
  - `finish` gets `lessons[]` and `facts[]`;
  - a new `brain_note` tool saves facts and lessons, marked unverified, through `brain/lessons.ts` / `handbook.ts`;
  - `record_memory` stores them with the ticket summary.

### 5. A clear and neat set of prompts (your point 2)
- **Rewrite** `LEAD_SYSTEM`, `MODE_RULE`, `CONTINUE_LEAD`, `briefOf`, `resumePrompt` and the subagent prompts in `agents/leadAgents.ts` with one fixed structure: **Role → Goal → Inputs you have → Steps → Done when → Never**.
- **Each rule is stated once, in one place:** the system prompt for the session, the tool descriptions for tool behaviour, and skills for checklists.
- **Long checklists move into lead-kit skills** (the money, concurrency, silent no-op and AI-mention checks). The reviewer prompt keeps only its role and the severity rules.
- **Contradictions are removed:** "read every repo yourself" vs "use the explorer", and "run tests yourself" vs qa-verifier.
- **Prompt tests** check that each rule appears exactly once, and that sizes stay under a budget.

### 6. The report PDF, sent before the PR message and written by the session (your point 1)
- **New order after your PR approval:**
  1. screenshots;
  2. push and open the PRs;
  3. **the report**;
  4. send the **PDF to Teams**;
  5. **then** the "🚀 PR raised" message, linking the PDF.

  This changes `publish_parts` / `publish` (`engine/steps.ts` ~2395 and ~2690) and the playbook order. The PR message moves out of `publish_parts` into a step after `ticket_report`.
- **The content comes from the session** (a `report` turn), not the separate `report-writer` agent:
  - what was asked and the design explanation, from the design document's Approach, Contract and Decisions;
  - what was done per repo, and the criteria with evidence (`leadResult`, `criteriaEvidence`);
  - the screenshots of the implementation (`data.screenshots.pages`, already embedded by `report/ticketReport.ts`);
  - the tests and reviews, the PR links and the follow-ups.
- **The layout stays in `report/ticketReport.ts`** (HTML → Edge or Chrome → PDF, the SVG diagrams and screenshots), with a neater layout.
- **Bug to fix:** it loads parts for `dev-claude` too, not only `dev-lead`.

### 7. A live dashboard that's always right (your point 3)
- **Stages:** add `claude_setup` → "plan", `claude_lead` → stage from `data.lead.phase` (understand / plan / build / review), and `claude_handback`, `cross_contract_check`, `live_verify`, `criteria_verify` → "review", in `api/dashboardData.ts STEP_STAGE`.
- **Stage by state:** `stageOf` maps `PR_OPEN` and `AWAITING_APPROVAL` by state, not by step (#1).
- **Live session progress:**
  - `report_progress` sets `data.lead.phase` and a percentage at once;
  - tokens are added as the run goes (`addUsage` with deltas, L2);
  - the phase changes to `build` when the approval is read.
- **The real hold reason:** the queue shows the scheduler's hold reason (job `activity` or `decide().held`) instead of "Starting soon" (#11).
- **The building step reports while it works:** `implement_test` streams activity and tokens (#13).
- **Every state change already publishes an `item` event (SSE).** Add a `phase` event so the card updates without a full reload.

### 8. Questions answered in the dashboard, always in step with Teams (your point 4)
- **Where it's built:** `needsYou()` (`api/dashboardData.ts:194`) becomes one list built from tasks **and**:
  - parts in `ASKING_LEAD`;
  - side jobs that asked;
  - pending approvals;
  - the Conductor's waiting choices (`conductor.ts setAwaiting` state).
- **Questions:**
  - all of a batch are kept (no cut to 4: `engine.ts:411`, `runner.ts:448`);
  - the session's options are kept (`claudeLead.ts:391` drops them today);
  - the drawer and the "Needs you" card show **every question with its own options and answer box**, answered one by one or all at once.
- **One path for all answers:**
  - Teams, the dashboard and Claude Code all go through `answerTask` / `decideAndApply`.
  - **Every** dashboard answer is echoed to Teams. `POST /api/answer` is merged into `/api/act` so nothing skips the echo.
  - A Teams answer removes the item from the dashboard at once (a `needs` event).
- **The same question shows the same text in both places**, using one shared key (`question_key`).

### 9. Messages in a proper format (your point 6)
- **No fixed line counts.** Each message kind has a **structure**:
  - a bold title line;
  - 1–3 short sections with a heading, bullets and a link;
  - a "details" reply for the long version.
- **Length follows the content:** short for status updates, complete for questions, plans and results. Long text is split with `splitMessage`, never cut with "…".
- **What changes:**
  - `send_teams` loses its 6-line cut (`leadTools.ts:45,71`, `sessionRoute.ts:77`);
  - `messenger/templates.ts` keeps lists and line breaks instead of one 200-character line per section;
  - Teams markdown (bold, lists, links) is checked against the personal Teams client and used consistently.

### 10. Rules stay in code
- **Approvals:** for the plan (plus the goldfish report) and for the PR.
- **Never push or merge on its own.** No `gh`.
- **The tests must pass,** proven by code through `run_final_checks`.
- **No secrets and no AI mention.**
- **Writes only in the ticket's folders.**
- **Usage limits.**

This uses the existing hooks (`agents/leadHooks.ts`) and the gated tools.

## Order of work (after the running tickets finish)
1. **Dashboard and messages** (§7, §8, §9): low risk, and you see the benefit at once.
2. **Prompts** (§5) and **knowledge in and out** (§4).
3. **Goldfish before the plan** (§3).
4. **Fixed steps → tools, the session owns the after-steps** (§1, §2).
5. **The report before the PR message** (§6).
6. **Compare and switch:** run the same ticket on the old and new paths with `aiw bench` (tokens, time, criteria met, review findings, CI green first time). Make it the default only if it's at least as good.

Bugs already in `OBSERVED-BUGS.md` (#1, #2, #3, #10, #11, #13, #14, #15, #16) and `CLAUDE-LEAD-BUGS.md` (L2, L3, L4, L18) are fixed in the step that touches their code.

## Critical files
- **Session:** `service/src/engine/steps/claudeLead.ts`, `agents/tools/leadTools.ts`, `agents/leadAgents.ts`, `agents/leadHooks.ts`, `engine/steps/claudeFix.ts`, `lead-kit/skills/*`, `service/playbooks/dev-claude.yaml`, `claude-part-finish.yaml`.
- **Steps and tools:** `engine/steps.ts` (prepublish, integration_check, publish_parts, ticket_report, record_memory), `engine/steps/rebase.ts`, `engine/screenshots.ts`, `engine/steps/crossContract.ts`.
- **Knowledge:** `brain/brain.ts`, `brain/handbook.ts`, `brain/lessons.ts`, `brain/codemap.ts`, `knowledge/codeNote.ts`, `knowledge/designDoc.ts`.
- **Report:** `report/ticketReport.ts`, `notify/files.ts`.
- **Dashboard:** `api/dashboardData.ts`, `api/actions.ts`, `api/server.ts`, `api/stream.ts`, `live/activity.ts`, `web/app.js`, `web/index.html`.
- **Messages:** `messenger/templates.ts`, `messenger/details.ts`, `notify/channels.ts`, `conductor/sessionRoute.ts`.
- **Plan document:** update `IMPLEMENTATION-PLAN-2.0-CLAUDE-NATIVE.md` §6b.2 with the goldfish row and the new step mapping.

## Verification
- **Unit and situation tests** (`npm test` in `service/`, all green):
  - goldfish gate: a plan without a goldfish report is refused, and the goldfish prompt contains no lead brief;
  - prompts: each rule appears once, and sizes stay under budget;
  - knowledge: `projectKnowledge` includes the Handbook facts, the code note is written after the explorer runs and reused on resume, and `finish` lessons reach the Brain;
  - dashboard: all 8 questions with options are shown, a dashboard answer echoes to Teams, a Teams answer clears the dashboard item, every playbook step maps to a stage, and `PR_OPEN` shows in "PR open";
  - messages: there is no "…" cut, and long text is split into several messages;
  - report: the PDF contains the design, screenshots and criteria evidence, and its message is sent **before** "PR raised".
- **Live check, with your OK after the running tickets finish:**
  1. Restart the service.
  2. Run one small ticket.
  3. Watch the dashboard update at each phase.
  4. Answer the questions once in the dashboard and once in Teams.
  5. Get the PDF, then the PR message.
  6. Compare tokens and time with `aiw bench` against KAN-79.
