# AI Workforce – Quick Start

AI Workforce is a Claude Code plugin plus a small background service that runs **on your own computer**.
It picks up your Jira tickets, checks whether the work already exists, plans it with the project's "Brain", builds and
tests it in a separate git worktree, checks it against the Figma design and raises normal pull requests. You approve
and answer in a personal Teams chat (or let auto mode decide). It never merges or deploys anything.

## 1. What you need

| Requirement | Check |
|---|---|
| Windows 10/11 (macOS/Linux work too) | |
| Node.js **22.13 or newer** | `node --version` |
| Git **2.30+** | `git --version` |
| Claude Code (signed in) | `claude --version` |
| Optional: GitHub CLI signed in | `gh auth status` |
| A Jira Cloud account | you sign in in the browser (an API token is only a fallback) |
| The project repo(s) cloned locally | |
| Recommended: **Docker Desktop** | `docker --version` – temporary databases when a branch adds migrations, or when no local server works |
| Recommended for Python projects with a `uv.lock`: **uv** | `uv --version` |
| For frontend screenshots: Playwright's Chromium | `npx playwright install chromium` in the frontend repo |
| Free disk: 10 GB+ where the plugin keeps its data | below 2 GB heavy work stops; set `AIW_HOME` to a bigger drive |

## 2. Install (5 minutes)

1. Unzip `ai-workforce.zip` to a permanent folder, e.g. `C:\tools\ai-workforce` (not Downloads).
2. In **PowerShell**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\tools\ai-workforce\scripts\install.ps1
   ```
   This installs dependencies, builds the service, adds `aiw` to your PATH and registers the plugin in Claude Code.
   If it can't register the plugin, run inside Claude Code:
   `/plugin marketplace add C:\tools\ai-workforce` and `/plugin install ai-workforce@ai-workforce-local`.
3. Close and reopen your terminal, then **restart Claude Code**.

## 3. Onboarding – `aiw setup` (15–25 minutes)

In Claude Code run **`/ai-workforce:aiw-setup`** (or `aiw setup` in a terminal to see where you are). The steps:

1. **Prerequisites** – `aiw doctor`
2. **Background service** – `aiw service install` (starts at login; no admin rights)
3. **Model** – Claude Code login · API key · or Mock (free dry run)
4. **Your role(s)**
5. **Connect** – GitHub (`aiw connect github`), Jira (*Sign in with Atlassian*: `aiw connect jira`), **Figma with a
   token** (`aiw connect figma` opens a local page for a personal access token, so Figma works when the app is closed)
6. **Notifications** – the Teams bot (section 4)
7. **Projects** – one per repository; repositories of one product share a `--group`. Give each frontend its Figma
   design file:
   ```
   aiw project add --id backend  --path D:/work/backend  --jira-keys KAN --group shop
   aiw project add --id frontend --path D:/work/frontend --jira-keys KAN --group shop --figma https://www.figma.com/design/<key>/…
   aiw project set frontend --figma <link or key>[,<another>]     # later, or in Teams: "design file for frontend is <link>"
   ```
8. **Team and reviewers**, **product documents** (PRD/BRD, can stay private), **Brain** (you review and confirm the Handbook)
9. **Preferences** – `aiw prefs`; auto mode can be switched on later (section 6)
10. **Readiness report** – `aiw ready` (section 5)
11. **Go live** – `aiw live`

## 4. Teams with a bot account (recommended)

Two-way chat needs a **second personal Microsoft account** that acts as the bot:

1. Create it at https://signup.live.com – normal window, **no VPN** (sign-ups from VPNs/office networks may be blocked).
2. Sign in once at https://teams.live.com with the bot account (incognito window).
3. Bot account: **Chat → New chat →** your own Teams email → send "hi". In your own Teams, accept and reply "hi".
4. In onboarding choose *Teams – two-way with a bot* (`aiw connect teams-personal --bot`) and sign in with the **bot**
   account at https://login.microsoft.com/device.
5. The bot greets you. Try `help`, `status`, "what does auto mode do?".

Only **personal** Teams (teams.live.com) supports two-way chat. Work Teams gets a one-way webhook.

## 5. Readiness report – find the gaps once

`aiw ready` (or `aiw ready <project>`) checks what would otherwise fail in the middle of a ticket, each with its fix:

- GitHub push access, lint / format tools, the test runner and its database
- **Figma** – a frontend without a design file while Figma is connected
- **Paired backend** – a frontend with no backend in its group gets screenshots on fake data (labelled)
- **Cloud keys** the backend needs to sign anyone in – valid / expired / invalid / not checkable, with the evidence
- **Test sign-in** for the live local app
- **CI jobs** – which run here before the PR, which run only on GitHub (secrets, special runners)
- **Docker** when a backend has migrations, **uv** when it has a `uv.lock`, **Playwright** for screenshots
- **Free memory and disk** where the plugin keeps its data (folder sizes; under 10 GB warns, under 2 GB blocks)

`aiw project add` prints the quick part; onboarding asks about the gaps once. `aiw doctor <project> --smoke` checks
that the project's tests can run here.

### Giving test logins and cloud keys

Run these in **your own terminal** (input is hidden), never as plain chat text in a Claude session:

- `aiw qa env <backend>` – settings the backend needs locally, e.g. fresh cloud keys, as `SET NAME=value` lines
- `aiw qa account <frontend> <test email> --totp` – one test account with its authenticator secret (MFA answered
  automatically), or `aiw qa token <frontend>` – a signed-in session
- `aiw qa database <backend>` – only if your local PostgreSQL doesn't accept the `.env` login

When the plugin asks for a login in Teams, you may also reply there with `SET NAME=value` lines, a test account
(email, `password: …`, `authenticator secret: …`) or `qa token …`; the values go straight to the credential vault and
waiting work resumes. Cloud keys are checked before you are asked again – you are asked only when they are proven
expired or invalid.

## 6. Daily use

**Dashboard** – `aiw dashboard`. Open it once from the command; after that bookmark the plain address
`http://127.0.0.1:<port>/` (the browser stays signed in, also after restarts). `aiw dashboard --new-token` makes old
links and saved sign-ins stop working.

**In Teams** (write normally):

| You write | What happens |
|---|---|
| `plan for KAN-42` | Existing-work check, then the plan with choices 1 / 2 / 3 |
| `1` / `yes` | Approves what waits (plan, requirements, "raise the PR?") |
| `2`, then what to change | Re-plans or reworks |
| `close it` / `add tests only` / `build anyway` | Your choice when the ticket looks already built |
| `auto mode on` · `auto mode off` · `auto mode status` · `auto mode on for KAN-42` | Let the plugin decide plans, PRs, conflicts and fixes |
| `undo KAN-42` | Take back auto mode's latest decision on that ticket |
| `resume KAN-42` | Continue a paused ticket (after a big-conflict offer: go ahead and resolve it) |
| `skip screenshots KAN-42@frontend` | Raise the frontend PR without screenshots (the PR says so) |
| `screenshots KAN-42@frontend` | Take the PR screenshots again now |
| `accept results KAN-42@backend <check>` | Accept new recorded results of a check (eval baseline, regression replay) |
| `fix design KAN-42` / `accept design KAN-42` | After the design check: one more round / go on with the differences listed |
| `fix gaps KAN-42` / `accept gaps KAN-42` | Gaps the change admits (a criterion without evidence, "only on desktop"): one more round / go on with them listed |
| `pause everything until Monday` / `resume` | Holiday mode |
| `status of KAN-42?` / `details KAN-42` / `why did you …?` | Where it is, the long version, the reasons |

**Before "raise the PR?"** (1.3) the plugin checks the contract with the other repositories and related tickets, runs
a live click-through with both branches (save, then read back), checks phone / tablet / desktop widths, needs
evidence for every acceptance criterion, and writes a **self-review report** (`reports/<ticket>-review.md`): what was
tested, what was **not** tested, findings with evidence and the fixes in order. The "raise the PR?" message starts with
its verdict; while it is not *ready* the dashboard shows the ticket as **In review**.

**Auto mode** decides plans, PRs, conflict pushes, CI and comment fixes, requirement confirmations, re-plans, design
rounds and Figma frames it is sure about. Each decision comes as one Teams note with "undo KAN-42". It **always asks**
for credentials, a ticket that may already be built, budget, destructive database changes, other people's branches
and product questions it is unsure about. It never starts tickets for you and never merges. Switch it also on the
dashboard or with `workflow.mode: auto` in `settings.yaml`.

**In Claude Code**: `/ai-workforce:aiw-inbox`, `/ai-workforce:aiw-status`, `/ai-workforce:aiw-explain KAN-42`, or ask
"what is waiting for me?". When a session starts and the knowledge page changed, Claude Code publishes it as a private
claude.ai page you can share (`aiw knowledge status`).

## 7. Useful commands

```
aiw status · aiw inbox · aiw items · aiw show <ticket> · aiw explain <ticket> · aiw rules
aiw approve <ticket> · aiw reject <ticket> "reason" · aiw run <ticket> · aiw resume <ticket> · aiw cancel <ticket>
aiw pause [--until ISO] · aiw resume-all · aiw dashboard [--new-token] · aiw cost · aiw ask "question"
aiw ready [project] · aiw doctor [project] [--smoke] · aiw project set <id> --figma <link>
aiw lessons <project> · aiw knowledge status|build
aiw service start|stop|restart|status (stop and restart take --now) · aiw uninstall [--purge]
```

`aiw service stop` and `restart` let running steps finish first (up to 10 minutes); `--now` stops at once. A build that
is cut off continues from its last checkpoint.

Your own checkout is never touched – all work happens in separate git worktrees (`~/.ai-workforce/worktrees`).

## 8. Reporting problems

Send what you did, what you expected and what happened, plus
- `aiw status --json` output
- the last lines of `~/.ai-workforce/logs/aiw-agentd.log`

Never share tokens, API keys or the contents of `~/.ai-workforce`.

## 9. Remove everything

```
aiw uninstall --purge
```
Then in Claude Code: `/plugin uninstall ai-workforce`.
