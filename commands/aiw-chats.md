---
description: Show or change which team chats (Teams chats, Slack channels) are read into the project's shared brain
argument-hint: "[login | add <project> | remove <project> <chat> | pause <project> | resume <project>]"
allowed-tools: Bash(aiw:*)
---
Follow the aiw-chats skill. With no arguments run `aiw chats` and summarise per project what is read, the reader state and the last run. Otherwise run `aiw chats $ARGUMENTS` (for `add`, use the skill's chat picker).
