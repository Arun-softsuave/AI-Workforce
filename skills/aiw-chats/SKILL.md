---
name: aiw-chats
description: Show or change which team chats (Teams group chats, Slack channels) the AI Workforce shared-brain reader reads, pause or resume it, and see its last run. Use when the user runs /aiw-chats, asks which chats are read, or wants to add, remove or stop a chat.
---

# Team chats read into the brain

The reader turns what the team decides in the chosen chats into brain notes. It is read-only (it can never send, reply or
react), reads ONLY the chosen chats, and saves notes automatically with no prompts (wrong ones are fixed with "brain wrong").

1. **Show** – `aiw chats` (or `--json`): per project the Teams chats and Slack channels read, the reader state
   (on / paused / nothing chosen / off) and the last run. Say it in a few short lines.
   If it says switched off, tell the user (`workflow.v39.brainChatsStep`) and stop.
2. **Add** (`aiw chats add <project>`) – the chat picker:
   - Teams: `aiw chats add <project> --list --json` lists the group chats from the Teams Personal MCP (the user must be
     signed in to it). With no address yet, ask for the MCP address and add `--teams-mcp-url <https://…>`.
     Offer the chats with AskUserQuestion (multiSelect, up to 4 per question; list more in plain text for typing).
   - Slack: only if `aiw chats check --json` shows `slackConnected` – ask for the channel ids to read.
   - Save and do the first read: `aiw chats add <project> --teams-chats <id1,id2> [--slack-channels <c1,c2>]`
     (run it in the background; the first read can take a minute). After that the service reads on its timer.
   - Remind the user the team should know these chats are summarised.
3. **Remove** – `aiw chats remove <project> <chat id>`.
4. **Pause / resume** – `aiw chats pause <project>` keeps the choice but stops reading; `aiw chats resume <project>`.
