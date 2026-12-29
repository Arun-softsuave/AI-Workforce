/**
 * The `aiw` help text. 21 Nov: in its own module so the plugin handbook (knowledge/pluginHandbook.ts) can list the
 * CLI commands without loading the whole CLI.
 */
export const HELP = `AI Workforce – local AI team member

Setup
  aiw setup                         Show onboarding progress and the next step (resumable)
  aiw doctor                        Check prerequisites (Node, git, disk, network, proxy)
  aiw doctor <project> [--smoke] [--verbose]   Can this project's tests run here? (versions, packages, .env names, database)
  aiw service install|start|stop|restart|status|uninstall   (stop/restart let running steps finish first; --now skips that)
  aiw model --provider claude|claude-login|mock [--key-stdin] [--small ID --medium ID --large ID]
  aiw model add-key <label> --key-stdin | aiw model keys | aiw model remove-key <label>   (fallback keys for the login's usage limit)
                                    claude = API key · claude-login = your Claude Code login · mock = offline dry run
  aiw profile --name N --roles r1,r2 [--tz Area/City] [--hours 09:00-18:00]
  aiw roles                         List roles and recommended connectors
  aiw connect jira   [--site host] [--relogin]   Sign in with your Atlassian account in the browser (no API token)
  aiw connect notion [--relogin]                 Sign in with your Notion account in the browser (no integration token)
  aiw connect github [--relogin]                 Sign in to GitHub in the browser with a one-time code (no token)
  aiw connect figma                              Paste a Figma personal access token in a local page (recommended)
  aiw connect figma --desktop                    Use the Figma desktop app's MCP server instead (no token; app must be open)
  aiw connect <tool> --browser      Fallback: enter a token / URL in a local page (secrets never pass through the chat)
  aiw connect <jira|github|slack|teams|notion|figma> [--site --email --token-stdin --from-gh --user-id --webhook-stdin]
                                    Slack and work Teams always need an app token / webhook URL (no browser sign-in exists)
  aiw connect teams-personal [--chat "name" | --chat-id ID | --list-chats | --relogin]
  aiw connect teams-personal --bot [--owner "your name"] [--relogin]
                                    sign in as a separate bot account; notifications come from the bot, only you can command
                                    Two-way personal Teams (teams.live.com): notifications + "aiw approve …" replies
  aiw disconnect <tool>             aiw connections
  aiw notify --primary slack|teams|teams-personal|desktop|inbox [--fallback desktop,inbox] [--quiet 20:00-08:00] [--digest 09:00] [--jira-comments on|off]
  aiw notify test
  aiw project add --id ID --path DIR [--jira-site S --jira-keys PAY,CORE] [--repo owner/name --base main]
                  [--roles r1,r2] [--autonomy observe|plan|prepare|publish-drafts] [--test-cmd CMD] [--install-cmd CMD] [--related a,b]
                  [--group NAME]  repos with the same group share one Jira project; triage picks backend/frontend/both
                  [--figma <figma link or key>[,<another>]]  the frontend's Figma design file(s)
  aiw project list|show <id>|remove <id>|set <id> --autonomy X | --figma <figma link or key>[,<another>]
  aiw brain onboard <project> [--no-ai] [--full] | confirm <project> | show <project> | ask <project> "question" | rebuild <project>
  aiw brain shared setup <project> | status [project] | sync <project> | search <project> <words> | read <project>   the team's shared brain (server / git / local)
  aiw brain view [project] [--no-open]   see the project's whole brain in the browser: graph, notes, search (this computer only)
  aiw chats [check] | login | logout | add <project> [--list] [--teams-chats a,b] [--slack-channels c1,c2] | remove <project> <chat> | pause|resume <project>   team chats read into the brain
  aiw conventions detect|show|confirm <project>   team rules: base branch, branch/commit style, rule files, PR template, checks
  aiw graph [status|install|build [project]|query <project> "<q>"]   code graphs (Graphify, code only, no AI tokens) the agents search first
  aiw conventions set <project> [--base dev] [--branch "{type}/{key}/{slug}"] [--commit "{type}({scope}): {summary} {key}"] [--checks "a;;b"]
  aiw brain add-doc <project> <file.pdf|.docx|.md|.txt> [--title T] [--private]   store a PRD / requirements doc in the Brain
  aiw brain docs <project>          list stored documents
  aiw lessons <project> [--all]     What earlier work in the repo taught (CI checks, conflicts, flaky tests…) – verified first
  aiw setup skip <step>             mark an optional onboarding step as skipped
  aiw team detect <project>         suggest teammates (GitHub contributors, git history) and CODEOWNERS
  aiw team add --github LOGIN [--name N --email E] | remove <login> | me --github LOGIN | list
  aiw team reviewers <project> --codeowners | --list login1,org/team | --none
  aiw prefs [--draft-pr yes|no] [--auto-fix-ci yes|no] [--plan-approval ask|skip] [--pr-approval ask|skip] [--start always|large]
            [--auto-review yes|no] [--auto-post-review yes|no] [--auto-qa-issues yes|no] [--parallel N]
  aiw ready [project]               ready check: GitHub access, lint/format tools, test runner + temporary database, screenshots, CI
  aiw tickets refresh | find "text" open Jira tickets by name (what Teams uses for "the invite email task")

Daily use
  aiw status | inbox [--all] | tasks [--state S] | show <ticket>
  aiw approve <ticket> | reject <ticket> "reason" | answer [<ticket>] "answer" | run <ticket> | start <ticket|all>
  aiw cancel <ticket> | resume <ticket> | refresh <ticket> | pause [--until ISO] | resume-all
  aiw poll | cost [--days 7] | dashboard | statusline | uninstall [--purge]
  aiw dashboard [--no-open] [--new-token]   Open the live dashboard (one fixed link, this computer only); --new-token
                                    makes a fresh token (old links and saved sign-ins stop working)
  aiw bench [report]                Token and cost baseline: costly steps, agents and tickets
  aiw bench ci <KEY> [<KEY2>…]       How a ticket's CI went: full runs, fix rounds, pauses, hours, tokens
  aiw bench runs | plan <tickets…> | compare <runA> <runB> | mark <runId> <ticket> yes|no
  aiw items [--all] [<ticket>]      Work items as a tree (epic → ticket → parts), with the job each one runs
  aiw explain <ticket>              Why it is where it is: design document, decisions, merge order, holds, last steps, rules
  aiw design <ticket> [path|show]   The item's design document (summary, file path, or the whole text)
  aiw adopt <branch|PR> --ticket KEY [--project id]   Finish your own branch: your commits stay, mine go on top (engine v2)
  aiw learned [<project>] | add|skip|remove <project> R1   Rule ideas from repeated review comments (rules card)
  aiw bench gate <runA> <runB> | overrides   Keep a cheaper model / effort only when accuracy holds
  aiw bench replay <KEY> --label A [--same-as <runId>] [--with freshHelpers=true,…]   Build a ticket again in isolation
                                    (frozen base, same answers, never pushed, no messages) to measure a setting
  aiw rules                         Standing rules in force ("no plan approval for KAN-45", "only backend"…)
  aiw rules add <rule> <value> [--ref KAN-45 | --scope global|item|batch|epic|sprint] [--until ISO]
                                    rules: plan_approval|pr_approval|start_approval|create_issues|create_tickets (skip|ask),
                                    auto_fix_ci|auto_resolve|post_review|no_questions (yes|no), only|dont_touch (area), budget_tokens (N)
  aiw rules remove <id>             Back to normal for that rule
  aiw config engine v1|v2           Which engine runs the work (v2: the kernel – items, events, jobs, recipes)
  aiw ask "question"                Ask the project assistant (same one that answers in Teams)
  aiw chat [--daily-tokens N] [--new]   Chat assistant budget / start a fresh conversation
  aiw knowledge [status] | build | published <artifact url>   The knowledge page (how it works, projects, tickets,
                                    lessons): its local file, whether it changed, and its claude.ai link. Claude Code
                                    publishes it as a private artifact; "published" records the link
Add --json to any command for machine-readable output.`;
