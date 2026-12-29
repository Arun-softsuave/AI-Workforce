# AI Workforce – local-first AI team member for Claude Code

AI Workforce turns Claude Code into a persistent, role-based team member. You install the plugin, choose your
role(s), connect Jira / GitHub / Figma / Teams (and optionally Slack / Notion) and link your projects. A small **local
background service** then picks up the Jira tickets assigned to you, checks whether the work already exists, plans it
with a per-project **Brain**, builds and tests it in its own git worktree, checks it against the Figma design, raises
normal pull requests and keeps them green until they are merged. You talk to it in a personal Teams chat.
**Nothing is published without your approval (or your auto-mode choice), bound to the exact commit. Code is never
merged or deployed.**

Everything runs on your machine. There is no cloud server; work happens while your computer is on.

More detail: **QUICKSTART.md** (first steps), **ARCHITECTURE.md** (how it works), **SITUATIONS.md** (what it does in
each situation and what you can say).

## What it does, end to end

1. **Picks up work** – tickets assigned to you in Jira, "plan for KAN-12" in Teams, or a request with no ticket.
2. **Checks existing work** – is each acceptance criterion already in the code (done / partly / missing, with
   file:line evidence)? If it is all there, you choose: close it, add tests only, or build anyway.
3. **Understands and plans** – reads the ticket, links, product documents, the Brain, the code of every repository and
   the matching Figma frame; one plan (one part per repository) with a reuse list; one plan approval.
4. **Builds and tests** – in a separate worktree, with environments built from the branch's lockfiles; targeted tests,
   then one early run of the full CI on this computer; code, security and QA reviews; a design check against the frame.
   **Then it checks the change like a reviewer would (1.3):** the contract against the other repositories and the
   related tickets, a live click-through with both branches running (save, then read back), phone / tablet / desktop
   widths, evidence for every acceptance criterion, admitted gaps, money and number handling, and the tests compared
   with the base branch. It writes a **self-review report** – what was tested, what was NOT tested, findings with
   evidence, the criteria table and the fixes in order – and shows it when it asks to raise the PR.
5. **Raises the PR** – after your PR approval: one normal PR per repository, linked, merge order in each, screenshots of
   the live local app and a "Design vs app" table for frontends, a PDF report in Teams.
6. **Keeps the PR healthy** – CI failures fixed and pushed without asking, review comments fixed (shown first),
   conflicts brought in without force-push, stacked PRs rebased when their parent moves, closed out when merged.
7. **Learns** – each run's lessons go into the project's Handbook and are shown to the next planners and reviewers.

## Key features (1.3)

- **Build it right** – the plugin now produces the reviewer's report itself before a PR is proposed:
  - **Contracts across repositories and tickets** (`cross_contract_check`) – routes, fields and events compared with
    the other repositories AND the related tickets in the paired repositories, without a model; every finding quotes
    both sides' file:line. Our side is fixed; theirs gets a request or one question to you.
  - **Live check with both branches** (`live_verify`) – the frontend branch against the paired backend branch on a
    temporary database: click, type, save, then **read back** through the API. Plus a **responsive check** at phone,
    tablet and desktop widths (clipped tables, overflow, controls that disappear).
  - **Evidence per acceptance criterion** (`criteria_verify`) – `met` only with a passed test or live step. Gaps the
    agents admit in their own summaries wait for **"fix gaps KAN-12"** or **"accept gaps KAN-12"** – in auto mode too.
  - **Quality scans** – money and numbers kept as floats, edge cases and concurrency, and a **test baseline**: tests
    that already fail on the base branch (or are flaky) are named, not blamed on the change.
  - **Self-review report** (`self_review`) – verdict, how it was tested, **Not tested**, what works, findings with
    evidence, the criteria table and the fixes in order; saved as `reports/<ref>-review.md`, shown at "Raise PR?",
    added to the PR body and the knowledge page. While it is not *ready* the ticket shows **In review**, auto mode does
    not raise a PR with blockers, and Jira is not moved to done.

Still in 1.3, from 1.2:

- **Auto mode** – the plugin decides plans, PRs, conflicts and fixes itself and tells you each decision with "undo
  KAN-12". Credentials, already-built tickets, budget, destructive changes, starting tickets and merging stay yours.
  Turn it on in Teams ("auto mode on", "auto mode on for KAN-12"), on the dashboard, or with `workflow.mode: auto`.
- **Existing-work check** before any planning, with evidence; a partly built ticket is planned for the rest only.
- **Figma design per project** – `aiw project set <id> --figma <link>` or "design file for <project> is <link>"; frames
  matched to the ticket by words and a matcher agent; a **design check gate** ("fix design" / "accept design").
- **Pauses that resume by themselves** – every pause records what it waits for (a part, credentials, a retry time, a
  parent PR merged, the environment) and continues when that is done.
- **Fewer builds** – safe restart (`aiw service restart` lets running steps finish), checkpoints inside a build,
  retries that learn (same failure 3× → stop), an early CI dry run, a results cache keyed by the code, waits woken by
  events, memory- and disk-aware heavy work.
- **CI parity** – Python envs from the branch's lockfile with `uv` (never your `.venv`), Node packages from the
  lockfile, failures compared at the merge-base (also for stacked branches), recorded-result checks explained and
  accepted only with your OK ("accept results KAN-12 <check>").
- **Honest screenshots** – the live local app with a fresh sign-in, a temporary database with the branch's
  migrations when it adds any, cloud keys checked before asking, sign-in retried by cause; fake-data pictures are
  never put in a PR as real.
- **Big conflicts before the PR** stop once with an offer; "resume" means go ahead.
- **Readiness report** (`aiw ready`) – Figma file, paired backend, cloud keys, sign-in, CI jobs that run here vs on
  GitHub only, memory and disk, Docker / uv / Playwright.
- **One dashboard link** – `http://127.0.0.1:<port>/`, kept across restarts.
- **Knowledge page and lessons** – a knowledge page published privately to claude.ai by Claude Code, lessons per
  project in the Brain Handbook, and a plugin handbook the Teams assistant uses to explain itself.

## Install

```powershell
powershell -ExecutionPolicy Bypass -File <plugin folder>\scripts\install.ps1   # Windows
sh ./scripts/install.sh                                                          # macOS / Linux
```

The script builds the service, puts `aiw` on your PATH and registers the plugin
(`/plugin marketplace add <plugin folder>` → `/plugin install ai-workforce@ai-workforce-local`).
Restart Claude Code and run **`/ai-workforce:aiw-setup`**, or run `aiw setup` in a terminal. See **QUICKSTART.md**.

### Onboarding (resumable – `aiw setup` shows where you are)

| Step | Command |
|---|---|
| Prerequisites | `aiw doctor` |
| Background service (autostart at login, no admin) | `aiw service install` |
| Model access | `aiw model --provider claude-login` (your Claude Code login) · `--provider claude --key-stdin` (API key) · `--provider mock` (offline dry run) |
| Profile & roles | `aiw profile --name "Your Name" --roles backend-developer,qa-engineer --tz Asia/Kolkata` |
| Connectors (browser sign-in, no tokens) | `aiw connect jira` · `aiw connect github` · `aiw connect notion` |
| Figma (token first – stays connected when the app is closed) | `aiw connect figma` (personal access token in a local page) · optional `aiw connect figma --desktop` |
| Connectors that need an app token / URL | `aiw connect slack --browser` · `aiw connect teams --browser` |
| Teams (two-way bot) | `aiw connect teams-personal --bot` – sign in with a separate personal Microsoft account that acts as the bot |
| Notifications | `aiw notify --primary teams-personal --fallback desktop,inbox` then `aiw notify test` |
| Project | `aiw project add --id web-app --path D:/work/web-app --jira-keys KAN --group shop --figma <figma link>` (prints the quick readiness part) |
| Product documents | `aiw brain add-doc web-app "D:/docs/PRD.pdf"` (.pdf .docx .md .txt, `--private` keeps it out of the repo, `--replaces <id>` makes it the new version of a document) – or **Add knowledge** in the dashboard |
| Brain | `aiw brain onboard web-app` → review `.ai-workforce/knowledge/` → `aiw brain confirm web-app` |
| Team and reviewers | `aiw team detect web-app` → `aiw team add --github LOGIN` → `aiw team reviewers web-app --codeowners` |
| Preferences | `aiw prefs` (e.g. `--draft-pr no --auto-fix-ci yes --plan-approval ask`) |
| Readiness report | `aiw ready` (or `aiw ready web-app`) – setup gaps with their fixes, asked about once |
| Environment doctor | `aiw doctor web-app --smoke` (versions, packages, `.env` key names, database, services) |
| Dashboard | `aiw dashboard` (one link, this computer only) |
| Go live | `aiw live` |

`--browser` pages are served by the local service (127.0.0.1), so secrets go straight to the OS credential vault and
never pass through the chat.

## Daily use

| In Claude Code | CLI | What it does |
|---|---|---|
| `/ai-workforce:aiw-inbox` | `aiw inbox` | Approvals, questions and failures waiting for you |
| `/ai-workforce:aiw-approve KAN-12` | `aiw approve KAN-12` | Approve what waits – when decisions are Teams-only, reply in Teams instead |
| `/ai-workforce:aiw-reject KAN-12 "use RefundValidator"` | `aiw reject …` | Re-run with your feedback |
| `/ai-workforce:aiw-run KAN-12` | `aiw run KAN-12` | Start a ticket now |
| `/ai-workforce:aiw-status` | `aiw status` + `aiw items` | Health, connections and the work tree with blocked reasons and merge order |
| `/ai-workforce:aiw-tasks [KAN-12]` | `aiw items` / `aiw show KAN-12` | The work tree, or one ticket in detail |
| `/ai-workforce:aiw-explain KAN-12` | `aiw explain KAN-12` | Why it is where it is: plan, decisions (also auto mode's), your answers, holds, rules |
| `/ai-workforce:aiw-rules` | `aiw rules` / `aiw rules add …` / `aiw rules remove <id>` | Your standing orders ("no plan approval for KAN-12", "only backend") |
| `/ai-workforce:aiw-fix KAN-12` | `aiw fix …` | Fix CI (pushed without asking) and review comments (shown first) on your PR |
| `/ai-workforce:aiw-pr-review 90` | `aiw review …` | Review any PR; comments shown in Teams before posting |
| `/ai-workforce:aiw-adopt feature/KAN-12-x` | `aiw adopt <branch> --ticket KAN-12` | Finish your own branch on top of your commits |
| `/ai-workforce:aiw-doctor backend` | `aiw doctor backend --smoke` | Can this project's tests run here? |
| `/ai-workforce:aiw-dashboard` | `aiw dashboard [--new-token]` | Live local page; `--new-token` invalidates old links |
| `/ai-workforce:aiw-pause` | `aiw pause --until 2026-12-01` / `aiw resume-all` | Holiday mode |
| | `aiw resume KAN-12` | Continue a paused or stopped ticket |
| | `aiw service stop\|restart [--now]` | Stop or restart safely (running steps finish first; `--now` skips that) |
| | `aiw project set web-app --figma <link>` | The project's Figma design file(s) |
| | `aiw lessons web-app` | What the plugin learned in this project |
| | `aiw knowledge status\|build\|published <url>` | The knowledge page (built automatically, published by Claude Code) |
| `/ai-workforce:aiw-cost` | `aiw cost` | Tokens and cost by project, day, task |
| `/ai-workforce:aiw-bench` | `aiw bench` / `aiw bench compare A B` | Cost baseline and benchmark comparisons |

The plugin also adds an **MCP server** (`aiw_status`, `aiw_inbox`, `aiw_approve`, `aiw_brain_ask`, …) so you can ask
Claude "what is waiting for me?", a **SessionStart hook** that shows your inbox when a session opens (and publishes
the knowledge page when it changed), and skills for onboarding, the Brain and the knowledge page.
Optional status line: `"statusLine": { "type": "command", "command": "aiw statusline" }`.

## Working from Teams (two-way bot chat)

With the personal Teams bot as the primary channel, Teams is where you work. Write normally:

| You write | What happens |
|---|---|
| `plan for KAN-42` / `can you pick up KAN-42` | Starts the ticket: existing-work check, then the plan with numbered choices |
| `add a CSV export to the orders page` (no ticket) | Creates `TASK-n` and asks about the requirements until they are complete, then asks you to confirm |
| `1` / `yes` / `looks good` | Approves what is waiting (plan, requirements, "raise the PR?") |
| `2` / `no, use the existing validator` | Re-plans or reworks with your change |
| `status of KAN-42?` / `KAN-42 1` | Where it is now / answer for one ticket when several wait |
| `close it` / `add tests only` / `build anyway` (or `1` / `2` / `3`) | Your choice when the ticket looks already built |
| `auto mode on` / `auto mode off` / `auto mode status` / `auto mode on for KAN-42` | Switch auto mode (everywhere or for one ticket) |
| `undo KAN-42` | Take back auto mode's latest decision on that ticket |
| `resume KAN-42` | Continue a paused ticket; after a big-conflict offer it means "go ahead and resolve it" |
| `fix design KAN-42` / `accept design KAN-42` | After the design check: one more fix round, or go on (differences listed in the PR) |
| `fix gaps KAN-42` / `accept gaps KAN-42` | Gaps the change admits (criteria without evidence, "only on desktop"…): fix them, or go on with them listed in the PR |
| `accept results KAN-42@backend <check>` | Accept new recorded results (e.g. an eval baseline) – the repo's own accept command runs |
| `screenshots KAN-42@frontend` / `skip screenshots KAN-42@frontend` | Take the PR screenshots again now / raise the PR without them |
| `design file for web-app is <figma link>` | Set the project's Figma file |
| `SET NAME=value` lines, a demo account, `qa token …` | Credentials for the live local app – stored in the vault, never shown to a model |
| `pause KAN-42 until 14:30` / `pause everything until Monday` | Pauses; a timed pause resumes by itself |
| `review PR 90` / `resolve the comments on PR 90` / `QA PR 90` | Review, comment fixes, QA (results shown first) |
| any question ("how do refunds work?", "what does auto mode do?") | Answered by the read-only assistant from the code, the Brain and the plugin handbook |

Messages are short (about 10 lines, "details KAN-42" for the rest), go to Teams only, and a daily check-up arrives at
10:00 (`workflow.checkupTime`). Approvals and answers are accepted **only in Teams** (`workflow.decisionsVia: primary`);
Claude Code, the CLI and the dashboard show status and reports, and dashboard actions are echoed to Teams.

**Claude Code:** in a repository that is an AI Workforce project, a prompt hook makes Claude hand ticket work
(`aiw_run_ticket`) and new work without a ticket (`aiw_start_request`) to AI Workforce instead of coding it in your
session. Say "do it here" to opt out once.

**Settings** (`~/.ai-workforce/config/settings.yaml`): `workflow.mode` (`normal` | `auto`), `workflow.planApproval`
(`always` | `autonomy`), `workflow.decisionsVia` (`primary` | `any`), `workflow.checkupTime` (`"10:00"` | `"off"`),
`workflow.testDatabase` (`env` | `temp`), `workflow.qaAfterFix`, `workflow.ticketReport`, `limits.maxParallel` (3),
`limits.maxPerProject` (2), `limits.minFreeGbForHeavy` (2.5), `notifications.quietHours` (`"off"`).

## Testing on this computer

Every repository gets a **test profile**, detected once from its own files by a read-only agent (README, `.env.example`
key names – never values –, compose files, package files, CI workflows, E2E configs) and refreshed every 14 days: how
to start, build, migrate and test, the database variables, the backend address the frontend uses, the test-login
variables. Overrides go in `projects.yaml` under `qa.profile`.

| What | Where it runs |
|---|---|
| **Environments** | Python: built with `uv` from the branch's lockfile under `~/.ai-workforce/envs/` – your `.venv` is never used. Node: installed once per lockfile and linked in; a bundled web app (Next.js, Vite…) keeps its own install. |
| **Test suites** | The `.env` test database by default (`workflow.testDatabase: env`); `temp` uses a temporary database (local server first, Docker second). A shared test database runs one suite at a time. |
| **The running app** (QA checks, screenshots) | The backend from the change on a free port with the `.env` database when its login works; a branch that adds migrations gets a **temporary database with those migrations** (the `.env` database is never migrated). The frontend is pointed at that backend. |
| **Sign-in** | A fresh sign-in per run with one kept test account (`aiw qa account <project> <email> [--totp]`) or a session (`aiw qa token <project>`). MFA codes are never reused in the same 30-second window; throttling is retried with back-off. |
| **Cloud keys the backend needs** | `aiw qa env <project>` (hidden input, `SET NAME=value` lines) or the same lines in the Teams chat. Keys are checked (AWS STS) before you are asked again; you are asked only when they are proven expired or invalid. |
| **Local PostgreSQL login** | `aiw qa database <project>` – used only to create and drop temporary databases. |
| **Heavy work** | Waits when free memory is low; stops below 2 GB free disk and names the folder (`AIW_HOME` can move the data to a bigger drive). |

Without a test login or keys the work still goes on; the affected checks say "not tested in the live local app".

## Many developers

Every developer runs their own copy (own Teams chat, GitHub and Jira logins). Anyone can ask for a review, comment
fixes or QA on their own work or a teammate's; everything that would change GitHub is shown first.

| In Teams | What happens |
|---|---|
| `review PR 90`, a PR link, `review KAN-60's PR` | Review against the ticket, PRD and code; comments shown first; `post` posts them as a comment review (never approves, never merges) |
| `resolve the comments on PR 90` (your own PR) | Each comment: fix, answer, disagree with a reason, other repository, or ask you; `1` pushes to the same PR and replies under each thread |
| `QA PR 90` (also automatic after comment fixes) | Risk-based tests and browser checks; verdict and issue drafts; `create 1, 3` / `create all` / `report only` |
| `review KAN-12` (merged long ago), `review branch feat/x` | Reviews old or unmerged work against the ticket and today's code |

## Repository layout

```
.claude-plugin/        plugin.json + local marketplace.json
commands/              /aiw-* slash commands          skills/   aiw-onboarding, aiw-brain, aiw-knowledge
agents/                planner, reviewer, memory keeper (read and write the item's design document)
hooks/                 SessionStart inbox (+ knowledge page publish), prompt routing
.mcp.json              registers the aiw MCP server   bin/      aiw / aiw.cmd launchers
service/
  playbooks/*.yaml     build recipes (dev-lead, dev-part, dev-feature, dev-small-change, dev-request, pr-*, qa, ba, devops, pm)
  recipes/*.yaml       after-PR and other recipes (ci_watch, ci_fix, comment_fix, rebase, replan, close, pr_screenshots, adopt, audit, batch)
  web/                 the dashboard page (plain JS, works offline)
  test-fixtures/       sample PRD files and a small sample app for the opt-in live tests
  src/core             paths, SQLite + migrations, config, OS credential vault, roles, logging
  src/connectors       Jira, GitHub, Slack, Teams, Notion, Figma (+ project design files)
  src/intake           polling, events, health checks, Teams messages (teamsIntent)
  src/kernel           engine v2: items, events, reactions, mailbox, scheduler, runner, recipes, drain
  src/conductor        Teams messages → tools; directives        src/messenger  short messages, merging, digest
  src/knowledge        design documents, Figma values, your pictures and files
  src/policy           decision gate, auto mode, directives, untrusted text     src/live  dashboard activity
  src/engine           steps, existing-work check, local run (envs, databases, sign-in, screenshots, cloud keys),
                       auto resume, attempts, readiness, environment doctor, budget
  src/agents           agent catalog (tiered models) + Claude Agent SDK runner + offline mock runner
  src/brain            code map, Handbook (facts and lessons), FTS index, diary, onboarding, context packs
  src/approvals        approval binding (repo/branch/base/head/diff hash), first-decision-wins
  src/notify           channels + router + daily check-up       src/api   local API + dashboard (127.0.0.1)
  src/daemon           aiw-agentd main loop + autostart installers
  src/chat             the read-only Teams assistant          src/report  PDF ticket reports
  src/cli, src/mcp, src/hooks, src/bench, src/test
```

State lives in `~/.ai-workforce/` (or `AIW_HOME`): SQLite `aiw.db`, design documents, code maps, diaries, reports,
environments, worktrees, the knowledge page, logs. The shared Handbook and lessons live in each repository under
`.ai-workforce/knowledge/` and travel through PRs for team review.

## Tests

```
cd service && npm test            # more than 900 tests, including scenario tests for SITUATIONS.md
cd service && npm run test:live   # opt-in: the real paths against the sample app (Postgres, sign-in with MFA,
                                  # throttling, a real Playwright screenshot) – needs Docker, uv and Playwright
```

## Implementation decisions

| Topic | Decision |
|---|---|
| Runtime | TypeScript on Node ≥ 22.13; built-in `node:sqlite` (WAL) – no native DB dependency |
| Agents | Claude Agent SDK, headless, per-step tool allowlists; agents can never `git push` |
| Models | small / medium / large tiers (configurable via `aiw model`); a failure seen twice moves to the large tier |
| Model access | API key, opt-in `claude-login` (counts against your plan – check terms), or mock |
| Decisions | one decision gate for every "ask or go on" point; normal mode follows settings and rules, auto mode decides and records an undo |
| Product documents | PDF/Word/Markdown → sectioned markdown in `.ai-workforce/knowledge/docs/` (or private), indexed |
| Multi-repo products | projects sharing `--group` and a Jira key; one lead, one part per repository |
| Jira auth | browser sign-in via Atlassian's MCP server (OAuth 2.1 + PKCE); email + API token as fallback |
| Teams | personal Teams two-way via a bot account; work Teams via a one-way Workflows webhook |
| Project environment | Python and Node environments built from the branch's lockfiles in the plugin's own folder; the repository's own `.venv` / `node_modules` are not changed |
| No AI attribution (hard rule) | commits use the developer's git identity; commit messages, PR text, Jira comments and the diff never mention Claude/AI; `.ai-workforce/` local files are never committed |

## Known limitations

- Work only runs while the computer is on and awake. After sleep the service catches up.
- Work (company) Teams is a one-way webhook with links only; two-way chat needs personal Teams with a bot account.
- Background runs need an API key, an enterprise provider or the opt-in Claude Code login.
- CI jobs that need GitHub secrets or GitHub-only runners run only on GitHub; the readiness report lists them.
- Scanned (image-only) PDFs cannot be read; export them as text or .docx.
- Not supported yet: Jira Server/Data Center, GitLab, Bitbucket and Azure DevOps.

## License

Proprietary – internal use. See LICENSE.
