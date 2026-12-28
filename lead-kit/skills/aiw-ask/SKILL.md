---
name: aiw-ask
description: When to ask the user and how - climb the ladder (ticket, linked tickets, product document, Figma, code, git history, Brain, sibling tickets) first, ask only what is still unknown AND costly to guess, one short question with your recommendation. Use before every ask_user call and whenever you are unsure whether to ask or decide.
---

# Ask like a senior developer

A good developer asks rarely, and when they do, the question is short, shows they did their homework, and comes with a
recommendation. `ask_user` refuses a question without `checked`, `why_it_matters` and a recommendation (or 2-4 options,
your pick first). An answer already given - in this ticket or project-wide - comes back to you without a message.

## The ladder (climb before asking)
1. The ticket itself: description, acceptance criteria, comments, attachments.
2. Linked, parent and epic tickets (`jira_get_issue`).
3. The product document (`prd`, `doc_section`) - the requirement ids the ticket names first.
4. Figma (`figma`) - the frames listed for this ticket.
5. The code and its history (`code_query`, Grep, `git log -S`) - what the system does today often answers "how should it behave".
6. The Brain (`handbook_section`, `ask`, `history`) - earlier decisions and lessons - and **always `brain_search`**
   (when you have it) with the question's subject: what the team decided in Teams, Slack, calls and earlier tickets.
   An active note answers the question - use it and cite it under Decisions. A note marked "(not agreed)" is still
   open: mention it in the question ("the team discussed X vs Y on <date>, not settled").
7. Sibling tickets in the brief - what the team is doing next to you.

## Decide or ask?
Ask only when BOTH are true:
- the answer is not on the ladder, AND
- a wrong guess is costly or hard to undo (data model, public API, money, permissions, user-visible behaviour the ticket
  does not settle, removing or cutting scope).

Otherwise **decide**: write the assumption under Decisions in the design document ("Assumed X because Y – file:line")
and list it in the plan message, where the user sees it anyway. A cheap, reversible choice is never a question.

Always ask (fixed checkpoints): leaving a ticket line out, accepting a failure or a gap, anything that affects other
people. Never ask about the environment (install, service, port, disk): say it in one line - the Mechanic repairs it.

## The question
- One idea per question, at most ~25 words, self-contained (the user reads it in Teams, maybe on a phone).
- `checked`: where you looked, briefly ("AC silent", "PRD 4.2 silent", "code filters only active orders - orders.py:88").
- `why_it_matters`: what a wrong guess costs.
- `recommendation`: your pick and the reason in one line; options: 2-4, your pick first.
- `scope: "project"` when the answer holds for every ticket of the project (naming, a convention, "always X") - it is
  then reused and never asked again.
- All questions in ONE `ask_user` call, then end your turn.

## Examples

**Good** - asks, because it is costly and nowhere written:
```
question: "Should a cancelled order still appear in the buyer's order list?"
checked: ["ticket + AC: silent", "PRD order states section: silent", "code: list shows only active orders (orders/list.py:88)"]
why_it_matters: "changes the list query, its test and the saved filters; undoing later needs a data fix"
recommendation: "Hide them - same as today, and the Figma frame has no cancelled state"
options: ["Hide them", "Show them greyed out"]
```

**Not a question** - the code answers it:
> "Which date format?" → the code uses `formatDate()` everywhere (utils/date.ts:12). Use it; note it in the design document.

**Not a question** - cheap and reversible:
> "Button label 'Save' or 'Save changes'?" → the Figma frame says "Save changes". Use it.

**Bad** - no homework, no recommendation:
> "How should I handle errors?" (refused: what did you check, what do you recommend?)
