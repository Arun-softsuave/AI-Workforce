---
name: aiw-context-update
description: Decide what a change to the ticket's facts means for the work in progress - a Jira description or acceptance-criteria edit, new Jira comments, a changed Figma frame, a link the user added later, or a connector that came back. Use whenever a message starting "Context update" arrives, when the resume prompt lists "Context updates since you last worked", and before request_plan_approval and finish (re-check that nothing changed).
---

# Context updates

The plugin does not restart the ticket when its facts change. It writes the full current text to a file
(items/<ticket>/context/…) and tells you. YOU decide what it means. Do this in order.

## 1. Read what changed
- Open the file named in the update. Compare it with what your design document says (Problem, Criteria, Decisions).
- A Figma update: read the named frame again with the figma lookup tool; compare its exact values with what was built.
- A new link: read it (lookup tools) before deciding.
- Name the difference in one sentence. If you cannot find one, it is "no effect".

## 2. Decide - exactly one of these
| Decision | When | What you do |
|---|---|---|
| **No effect** | wording, typo, formatting, a comment that only confirms the plan, a comment for someone else | Note it in the design document's Decisions ("Jira edit <time>: no effect – why"). Do not message the user. |
| **Adjust** | a small addition or correction that fits the approved plan (a label, a field, a message text, a value in the frame) | Do it. Add it to the design document. Tell the user in ONE send_teams line what you changed and why. |
| **Ask** | it is unclear, or two sources now disagree (ticket vs comment vs design vs the user's earlier answer) | ask_user once, with options, quoting both sources. Keep working on the parts it does not touch. |
| **Re-plan** | a criterion added, removed or changed in meaning; a different screen, flow, API or repository; the plan no longer fits | Stop building the affected parts. Update the design document (Criteria, Approach, Plan). Run goldfish_review on it, then request_plan_approval again with "What changed and why" at the top. |

## 3. Rules
- The user's own answers and approved changes outrank a later edit by someone else. When they conflict: Ask.
- Never silently drop work already built. If a re-plan makes built code unneeded, say so in the plan request.
- Never widen the scope beyond the user's standing rules ("only …", "don't touch …") because of an update.
- A plan approval given before a criteria change does not cover the new criteria: Re-plan.
- Before request_plan_approval and before finish: if any update arrived since the design document was last written,
  make sure step 2 was done for it.

## 4. Tell helpers
A helper working on an affected part does not see updates. Send it the decision and the new facts (the file path and the
exact values), or stop it and brief a fresh one.

## Examples
- A Jira comment changes the limit from 50 to 100 mid-build: update the ticket map row and the design document, adjust the test, say it in report_progress.
