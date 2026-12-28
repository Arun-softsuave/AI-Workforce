---
name: aiw-model
description: Show which model access AI Workforce is using now (Claude login or a labelled API key), the reset time if the login hit its usage limit, and today's spend on the key. Use when the user asks about the model, usage limits, API keys or key spend.
---

# AI Workforce model access

1. Run `aiw model --json` (no other flags – flags change settings). Report in two or three short lines:
   - `current`: `claude-login`, or `api-key:<label>` while a labelled key covers the login's usage limit; with `resetAt` say when it switches back.
   - `keySpendTodayUsd` of `keyDailyCapUsd` (at 100% work pauses until the login resets or tomorrow).
   - `keys`: the stored key labels and `onLimit` (`api-key` or `pause`).
2. List keys with `aiw model keys --json`. Never print, ask for or paste a key value in the chat.
3. To add a key, tell the user to run it themselves in a terminal (the key is read hidden and kept only in the OS vault):
   `aiw model add-key <label> --key-stdin`. To remove: `aiw model remove-key <label>`.
4. Settings: `workflow.v39.limitFallback` (`api-key` | `pause`) and `workflow.v39.keyDailyCapUsd` (default 20).
