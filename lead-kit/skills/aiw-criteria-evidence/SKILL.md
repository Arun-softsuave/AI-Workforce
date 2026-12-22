---
name: aiw-criteria-evidence
description: How to prove each acceptance criterion with evidence (a passed test, a live check, a cited file:line), how statuses are judged, and how to report gaps honestly. Use before calling finish.
---

# Proving every acceptance criterion

Every claim about a ticket carries evidence, and the evidence decides – never the wording of a summary.

## Evidence kinds
- **test** – a test id that RAN in this round and passed (or failed). Copy the id exactly (`tests/test_x.py::test_name`,
  `src/a.test.ts > name`). Never cite a test that did not run or did not pass.
- **live** – a step of a live click-through or a request against the running app, with what it returned (and, after a
  save, what a reload / read-back showed).
- **read** – file:line in the code where you SAW it. The file must exist inside the repository and have that line;
  a ref that does not exist is dropped.
- **static** – a static contract-scan finding (file:line); it shows a problem, it never proves a criterion.

## Status per criterion
- **met** – proven by a passed test or a passed live step. A read alone is never enough.
- **partial** – only part is built or proven, or a test / live step for it failed.
- **missing** – not built.
- **unverified** – built, but nothing that ran proves it. "met" without a passed test or live step becomes unverified.

## How to get there
1. Take the criteria exactly as written (the ticket's acceptance criteria). Map each to the tests and the live path
   from the plan's criteria map.
2. For each criterion add or fix a focused test that proves it – named after the behaviour – and make sure it runs with
   the project's own test command. Run it and keep the test id and result.
3. With a UI or API: drive it live where you can (open page → click → type → save → reload shows it).
4. Write per criterion: status, evidence list (kind, ref, ok, one sentence quoting what it shows).
5. Open criteria: build what is missing and finish every shortcut (TODO, "for now", "only on …"), up to two more
   rounds. Do not weaken, skip or delete existing tests or checks to get there. Keep the change minimal.

## Gaps – report them honestly
A gap is anything the change admits it left out. Look for it in:
- your own and the builders' summaries: TODO, FIXME, not implemented / supported / handled / tested, only on …,
  for now, placeholder, stub, left out, skipped, follow-up, out of scope, could not, unable to, hard-coded, workaround;
- assumptions made because nobody answered a question;
- outside work a person must do (infrastructure, another team's service, a secret);
- blocker / major review findings that were not fixed;
- added lines with TODO / FIXME / XXX / HACK / "not implemented" / "for now" (lock files and generated files aside).

Name the criterion each gap touches (or "outside the criteria"). Never round up: a criterion with an open gap is not
met. The person decides to fix or accept gaps – list them plainly in finish, one line each, with where they are.

The change waits for the person while any of these is open: a blocker / major finding neither fixed nor accepted, a
criterion not met and not accepted, an admitted gap not accepted, a live check that ran and failed.

## Examples
- Good evidence: "tests/orders/test_export.py::test_csv_has_header passed in ci_checks at 9f8e7d6".
- Not evidence: "the code looks right", "covered by existing tests" without naming one that ran.
