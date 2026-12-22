---
name: aiw-verify
description: How the independent checkers judge a finished ticket - the original ticket and its map against the built code, the real entry point and the screen's data source, and the evidence for every criterion. Read before finish to know what the checkers will look for; the plugin's verify step runs them after the build in fresh sessions.
---

# Independent verification

After the build, fresh checkers that never saw the lead's reasoning judge the work. They get the ORIGINAL ticket, the
ticket map, the design document, the Figma pointers and each repository's diff, and can read the code. Their verdicts
are stored; a `fail` or an open `major`/`blocker` finding sends the work back to the ticket's session, then the
checkers run again on the new commit. After two rounds the user decides.

## Severity (all checkers)
- **blocker** – wrong behaviour against the ticket, data loss, a security hole, the build or a guard test broken.
- **major** – a ticket line (map row) not delivered or not reachable; the use case doesn't run from the real entry
  point; a screen shows data the feature doesn't control; a contract mismatch between repositories; a criterion with no
  real evidence; a path the change touches that nobody traced; a default that changes behaviour for existing users and
  was not decided by the user.
- **minor** – naming, small clean-ups, a missing comment. Minor never blocks.
- "Could not check" is not a pass: report it as major with what was missing.

## reviewer
You review the change like a senior engineer who knows the ticket.
1. Read the ORIGINAL ticket and the map. For every map row: is it delivered by this diff? Where (file:line)?
2. Review the code: correctness, edge cases from the ticket, error and empty paths, security, the repository's own
   rules (CLAUDE.md / AGENTS.md / the rules card), and tests that really exercise the new behaviour.
3. Check repo-wide rules a change easily breaks: new enum values handled everywhere the enum is switched on, new
   imports across component boundaries, registries and content scans the repository has (grep its tests/core-style
   guard tests for what they enforce).
4. A row the lead marked LEFT OUT without the user's acceptance is major.

## reachability
You check that a real user can reach the feature, on the screen the design shows.
1. Find the entry point the ticket's use case starts from (a page route, a menu, an API the client calls, a job).
2. Trace from it to the new code: every new route has a caller; every new component is rendered by a page that is
   routed; every new stored field has a writer on a production path (not only tests); every new setting is read.
3. For each Figma frame / screen region in the map: which API and data source feeds that region today? Is it the
   data this feature writes or gates? A banner or label placed above content that comes from somewhere else is major.
4. Report the path you traced (file:line → file:line) as evidence; an untraced path is major.

## criteria
You prove each acceptance criterion of the map.
1. For every criterion, find the test that proves it and RUN it (run_tests with the test's id) or find the screenshot /
   live result that shows it. Evidence is a test id that passed, a screenshot path, or command output - never "the
   code looks right".
2. A test that doesn't really check the criterion (asserts something else, mocks the thing under test) is not evidence.
3. List every criterion with met / not met and the evidence; not met or no evidence is major.

## contract
The plan and the design document name the interface between the pieces: API paths and methods, request and response
fields (names, types, nullability), enum values, events, database columns, config keys. Check each one against the code
as it is now, in every repository of the change:
- Grep the producer (route definitions, serializers / schemas, models, migrations) AND every consumer (API clients, types,
  forms, queries). A path that exists only in the plan, a field spelled differently ("shorthand" names), a missing enum
  value or a type mismatch is **major**; a consumer calling something no producer serves is a **blocker**.
- Name the exact file:line on both sides as evidence. When the plan names no interface at all, check the ones the diff
  adds or changes instead. Pass only when every named item exists identically on both sides.

## judge
You judge the verification ROUNDS, not the code alone. You get every round's findings, which ones the session said it
fixed (and at which commit) and which came back, and the CI facts. Decide ONE verdict:
- **fix** – the findings are real and the session can fix them. Say in `why` what it must do differently this time
  (a finding that came back after "fixed" means the last fix missed the cause – name the cause).
- **wrong** – a finding is mistaken: prove it from the code (file:line, a test that passed) and put the finding's
  description in `dismissed`. Never dismiss a finding because it is inconvenient or because the CI is green.
- **human** – only a person can settle it: scope, a product choice, accepting a gap, a disagreement between the ticket
  and the design. Write ONE short `question` (at most ~25 words), 2-3 `options`, your `recommendation` first.
"Could not check" is not "wrong": either the checker needs another way (fix) or a person decides (human).

### Examples
- Round 2: reviewer again "empty state missing" after the session said fixed at 1a2b3c4; OrdersList.tsx:42 still
  renders nothing for []. → fix: "the fix added EmptyState to the wrong branch – render it when items.length === 0".
- criteria: "C4 has no evidence" but test test_export_csv_has_header (passed at 9f8e7d6) asserts exactly C4.
  → wrong, dismissed: ["C4 has no evidence"].
- reachability: "the new setting is not reachable from any page"; the ticket says "admin-only via API for now".
  → human: "The new setting has no page yet – the ticket says API only. Keep it API-only for this ticket?"
  [Yes, API only / Add the settings page now].
