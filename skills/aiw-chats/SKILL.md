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
   - Teams sign-in first: if `aiw chats check --json` shows `teamsSignedIn: false`, or a command says "needs a sign-in", run
     `aiw chats login` in the background (a browser page opens; the URL is printed too). It takes the user's PERSONAL Microsoft
     account; work or school Teams is not supported, and the service may only accept invited people. The sign-in lasts until it
     is unused for a long time or removed; then one message asks to sign in again and no messages are skipped.
   - Teams: `aiw chats add <project> --list --json` lists the chats. With no address yet (no `teamsSignedIn` in the check), ask
     for the chat service's address and add `--teams-mcp-url <https://…>`.
     Offer the chats with AskUserQuestion (multiSelect, up to 4 per question; list more in plain text for typing).
   - Slack: only if `aiw chats check --json` shows `slackConnected` – ask for the channel ids to read. The answer of
     `aiw chats add` says when the bot cannot read a channel and what to do.
   - Save and do the first read: `aiw chats add <project> --teams-chats <id1,id2> [--slack-channels <c1,c2>]`
     (run it in the background; the first read can take a minute). After that the service reads on its timer.
   - Remind the user the team should know these chats are summarised.
3. **Remove** – `aiw chats remove <project> <chat id>`.
4. **Pause / resume** – `aiw chats pause <project>` keeps the choice but stops reading; `aiw chats resume <project>`.
