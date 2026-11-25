# AI Workforce – start here

AI Workforce is a plugin for Claude Code. It takes your Jira tickets to tested pull requests. Each ticket is led by its own Claude session, and you can ask about anything in Teams or on the live dashboard.

## 1. What you need
- **System:** Windows, macOS or Linux with Node.js **22.13 or newer** and git.
- **Claude Code**, signed in with your own Claude account. Run `claude` once and use `/login`.
- **Your own accounts** for Jira, GitHub, Figma and Microsoft Teams. Nothing from the team that built it is included: no tokens, settings or data.
- **Optional:**
  - Docker or a local PostgreSQL, so tests and the live app get a temporary database.
  - Edge or Chrome, for the PDF report.

## 2. Install (about 5 minutes)
1. Unzip to a permanent folder, for example `C:\tools\ai-workforce` (not Downloads).
2. Run the installer:
   ```
   powershell -ExecutionPolicy Bypass -File C:\tools\ai-workforce\scripts\install.ps1   # Windows
   sh ./scripts/install.sh                                                            # macOS / Linux
   ```
3. Restart Claude Code and open a new terminal.

## 3. Set it up
In Claude Code, run `/ai-workforce:aiw-setup` (or `aiw setup`). It asks only what it can't detect from your repositories:
- **Model access:** choose your Claude Code login (`aiw model --provider claude-login`) to use your Claude plan.
- **Connectors:** Jira, GitHub, Figma and Teams.
- **Projects:** one per repository. The plugin detects each repository's stack, test command, database and migrations, CI checks, and how the app signs in.
- **Live app, per project:**
  - Login for screenshots: `--screens-auth real|stub|skip`.
  - Database: `--live-db temp|env`.
  - Set them with `aiw project set <id> ...`.

**A new install already works like the team's own:**
- One Claude session leads each ticket (`orchestrator: claude`).
- Every test and live run gets a temporary database (`testDatabase: temp`).

Nothing else needs switching on.

## 4. Check it
```
aiw doctor --full     # this computer, every project's tests here and its live-run readiness – one fix per red line
aiw dashboard         # the live dashboard (works only on this computer)
```

## 5. Using it
- **In Teams**, ask anything: "status of kan 79 and kan 80", "why did CI fail on KAN-79?", "what is blocked?".
  - Questions are answered from live data.
  - Commands ("start KAN-79", "approve", "pause") act.
  - A change request for one ticket goes to that ticket's session.
- **Questions and approvals** appear in Teams and on the dashboard. Answer in either place.
- **Before the PR is raised** you get the PDF report: the design, what changed, screenshots, and proof for each criterion. Then the "PR raised" message.
- **PR checklists are ticked only from proof.** Every open box says why it's open.
- **It never merges.** It asks before plans and PRs (by your preferences).

## 6. Never share
The contents of `~/.ai-workforce`: your tokens and data.
