---
name: aiw-quality-checks
description: What to check before calling a ticket's work done - edge cases with named techniques, real concurrent tests, silent no-ops, unused routes, money as float, and the static contract checks between backend and frontend. Use before the final review and before finish.
---

# Quality checks before the work is done

Run these on the full diff of every repository (git diff against the base branch). Each finding gets a severity
(blocker / major / minor) and file:line. Fix every blocker and major, or report it as a gap.

## 1. Edge cases – named techniques, each with its test
Derive the edge cases with these techniques and name the test that covers each one:
- boundary values (the limit, one below, one above, zero, empty, the maximum length)
- equivalence classes (one valid and one invalid value per class of input)
- idempotent re-submit (the same request twice gives one result, no duplicate row or event)
- missing dependent field (a field that only makes sense with another one, sent without it)
- stale-version replay (an old version / ETag / updated_at sent again after someone else's change)

## 2. Concurrency needs a REAL concurrent test
When a criterion mentions concurrent, parallel, simultaneous, at the same time, queue, conflict, version, ETag,
If-Match, stale, race, retry, idempotent, double submit, lock or deadlock: add a real concurrent test – two requests in
parallel or interleaved operations against the real code, not only mocks. No such test = major gap.

## 3. Silent no-op
An equality, "same edit", unchanged or dedupe short-circuit that returns early while ignoring a field the request
carries (a reason, notes, metadata) is a major issue – quote the comparison and the ignored field.

## 4. Unused path / one route per behaviour
New behaviour added on a route or handler that the callers in this diff (or the contract) do not use, while the route
they do call is unchanged, is a major issue – name both. When several routes do the same job (a plain PATCH of a field
and an action endpoint), the behaviour lives on one of them and every caller is moved to it (or it is on all of them).

## 5. Money as a float
A money-like name (price, amount, total, subtotal, fee, balance, tax, discount, payment, refund, invoice, cost …;
not counts or measures like totalCount, costMs) typed float, stored in a Float column, parsed with parseFloat /
Number / float(), or rounded with round(x, 2). Major when the repository already keeps money exactly (Decimal, Numeric
columns, integer cents, a money library); minor otherwise. Tests, fixtures and docs are not counted.

## 6. Static contract checks between repositories
Compare what the backend declares (routes with their router prefixes, response fields, emitted events) with what the
frontend uses (fetch / axios / API-client calls, the fields its types expect, the events it listens for). Path
templates compare normalised ({id}, :id, ${id}, <int:id>, [id] are the same). Report with file:line on both sides:
- **no_route** – the UI calls METHOD /path but no backend route matches it.
- **method_mismatch** – the path exists, but with another method.
- **orphan_field** – the UI expects a field the backend never produces (required field: blocker; optional: major).
- **orphan_event** – the UI listens for an event the backend never emits.
- **route_mismatch** – "new logic is not on the route the UI uses": the backend change is on one route, the UI saves
  through a different route of the same resource. Move the logic or the call so both use one route.

Then look for what a scan cannot see: meaning, enum values, units, error shapes, nullability, a route that exists but
skips the new logic. Report a finding only with strong evidence (e.g. a field name that appears NOWHERE in the producer).

## 7. Also before finish
- Tests prove the behaviour, not only that code runs; for a bug, a test that failed before the fix.
- No TODO / FIXME / "for now" / "only on …" / placeholder / hard-coded workaround left in added lines – or say it as a gap.
- No unrelated test changed, skipped or deleted to make a run pass.
- A database change has its migration in the repository's migration tool.
- No secrets, no authorship notes naming a tool or assistant, commit messages in the team's format.
- The project's tests, lint and type checks pass in every repository.

## Examples
- A limit of 100: tests for 99, 100 and 101 (boundary values).
- A submit that can be clicked twice: a test that the second request does not create a duplicate (idempotent re-submit).
