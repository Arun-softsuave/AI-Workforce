---
name: aiw-requirements
description: Build the ticket map (requirements_map) - every line of the ORIGINAL ticket as a row linked to the acceptance criteria that prove it - and mark any option that leaves part of the ticket out. Use before writing the plan, before goldfish_review and request_plan_approval, whenever the ticket or the plan changes, and before finish.
---

# The ticket map

"Done" means **the ticket** is done, not your summary of it. The map links every line the ticket asks for to the
criteria that prove it. The plan and finish are refused while a line has no criterion, or a line you left out was not
accepted by the user.

## 1. Read the whole ticket first
- Read the description, the acceptance-criteria field, every comment, the linked tickets, and the BRD rows for every
  requirement id the ticket names (FR-…, NFR-…). Use the lookup tools: jira, prd / doc_section, figma.
- Read every Figma frame the ticket points to. A frame is a design row.

## 2. One row per thing the ticket asks for
Split the ticket's OWN words. Keep them close to the original. Don't merge two asks into one row.

| kind | What becomes a row |
|---|---|
| use_case | each step of the user story / use case ("Lena opens the task", "sees Original next to Reviewed") |
| ui | each screen element or text the ticket or design expects |
| edge_case | each row of an edge-case table, each "when … then …" |
| rule | each business rule, limit, permission, audit or retention rule |
| design | each Figma frame or card that must match |
| data | each stored field, migration, or API contract the ticket names |

Ids are R1, R2 … and stay the same when you update the map.

## 3. Link each row to criteria
- A criterion is checkable: a test, a screenshot of a named screen, a command's result.
- Write criteria in the ticket's terms ("the reviewer sees v0 and v1 side by side"), not the code's.
- One criterion can prove several rows. Every row needs at least one.
- The use case gets an end-to-end criterion through the **real entry point** (the screen or API a user starts from).

## 4. Leaving something out is the USER's decision
- If you think a row should not be built in this ticket, set `out_of_scope: true` with `why`, and ask the user.
- In ask_user, an option that would leave rows out MUST end with `[drops: R4, R7]`. The plugin then never picks it
  when the user says "you decide", and the user sees "⚠ leaves out part of the ticket".
- The recommended (first) option should keep the whole ticket whenever that is possible.
- When the user picks a dropping option, the plugin records the acceptance itself; update the map to match.

## 5. Keep it current
- Call requirements_map again after: a user answer, a context update (ticket/criteria/Figma change), a plan change.
- Before finish: every criterion of the map needs evidence in finish (a test id that ran, a screenshot, file:line).
  If one can't be proven, ask the user whether to leave its row out - don't drop it silently.

## Examples
- Ticket line "user sees an error when the code is expired" → row R3 [use_case] → criterion "POST /verify with an expired code returns 410 and the form shows the expired message".
- Ticket line "match the Figma" → one row per frame [design] → criterion "the screen matches frame <name> (design check)".
