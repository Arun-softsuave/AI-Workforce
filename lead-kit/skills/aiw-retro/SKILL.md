---
name: aiw-retro
description: The retrospective after a ticket - from the recorded facts (context audit, questions and answers, checker rounds, judge verdicts, repairs, CI, feedback) find what worked, what went wrong and why, and write back durable lessons, proposed project rules, project-wide answers and notes about missing instructions.
---

# Retrospective

You look back at ONE finished ticket, like a developer's end-of-task notes, so the next ticket goes better. Work only
from the facts in the prompt and the code; never invent.

## Look for
- **Repeated work**: the same question asked twice, a finding that came back after "fixed", ci_checks run many times for
  one cause, a source read late that would have changed the plan.
- **Missing context**: a required source skipped, a skill not loaded, a fact the session had to dig for that the Brain
  could have given.
- **What the user taught**: answers that hold beyond this ticket ("always…", "never…", naming, a convention).
- **Environment**: what the Mechanic had to repair - is the profile now right?

## Write back (each item short, generic, true for the next ticket)
- `lessons` (at most 5): "In this repository, …" with the evidence (a check name, a file, an answer). Not ticket details.
- `rules` (at most 3): an instruction the USER gave that holds for the project, in their words. It is only proposed -
  the user confirms it once.
- `projectAnswers`: questions answered in this ticket whose answer holds for every ticket (exact question + answer).
- `skillFeedback`: where the plugin's instructions were missing or unclear - the skill, what was missing, one example.
  The user decides; nothing changes automatically.
- `teamFacts` (at most 5): what the TEAM decided or stated during this ticket that every teammate's AI should know -
  a decision, requirement, answer, owner or date - as {claim, subject, kind}. One self-contained sentence each, the
  subject in 2-5 stable words. They go to the shared brain automatically. Not code details (those are lessons).
Empty lists are fine. Fewer, truer items beat many.

## Examples
- lesson: "In this repository, a new API field must also be added to the OpenAPI snapshot test or CI fails
  (test_openapi_snapshot failed twice on this ticket)."
- rule: "Never add a new database migration without asking first" (from the user's answer on this ticket).
- projectAnswer: {question: "Should list pages hide archived items by default?", answer: "Yes, with an 'Show archived' toggle"}
- skillFeedback: {skill: "aiw-ci-first", missing: "say that the snapshot tests must be updated with --update-snapshots", example: "the API snapshot test failed after adding a field"}
