---
name: aiw-ci-first
description: Work like a careful developer who knows the repository's CI before writing code - read what CI checks and the guard tests, satisfy their rules while building, run the right tests in CI's own form, and fix a CI failure list in one round. Use when planning, briefing builders, building, before ci_checks, and when fixing a red GitHub CI job.
---

# CI first

The brief has a section "What CI checks" per repository, computed from the repository itself: the jobs that run on this
computer (ci_checks, minutes), the jobs that run only on GitHub's CI after the PR, how the test jobs run, and the GUARD
TESTS. Read it before you plan or write code. Never guess what CI runs; it is there.

## 1. Before coding: know the rules the change must meet
- A guard test checks the WHOLE codebase (an inventory of routes or contexts, an architecture or layering rule, the
  migration chain, a registry that must list everything). A change breaks it without touching it.
- For each guard test near the change, open it at the line given and name the rule it enforces in one sentence. Put
  that rule in the design document (Tests, or a "CI impact" line) and in the builder's brief.
- Satisfy the rule the way the codebase already does: register the new thing where the others are registered, extend
  the matrix or inventory, chain the migration after the base's newest one. Never add an exclusion, a skip or an
  allow-list entry to make a guard test pass, unless the plan says so and the person approved it.
- Before adding a route, model, migration, permission, setting, environment variable or event: search for the
  registry or list the existing ones live in, and add the new one there too.

## 2. While building: quick checks, in CI's own form
- Run the tests of the files you changed and their direct tests, plus the guard tests whose rule the change touches.
  Never the whole suite, coverage or E2E here: GitHub's CI runs them on the PR, on its own machines.
- Run them the way the CI test job does (the command in "Test jobs run as": its folder, its environment, its
  markers or groups), with the worker limit of "This computer". Keep the lint, format and type rules and the commit
  hooks ("Commit hooks") from the first line you write.
- A test that fails and is not yours: check it fails on the base branch too before calling it unrelated. Name it in
  your report; never weaken or delete it.

## 3. ci_checks before the PR, GitHub's CI after it
- ci_checks runs the quick checks on committed code (minutes): the CI jobs' lint / format / type work, the team's
  checks, the change's tests and the guard tests. It lists EVERY failure: group them by root cause, fix each cause
  once, commit, call ci_checks again. A failing check names its failure file: give that path to the helper that
  fixes it; the helper first reproduces with run_tests({ failed: true }) (same tests, same test database).
- A failure the user accepts after ask_user (e.g. it fails only on this computer): record it with accept_failures,
  then finish – never ask twice, never re-run the same check hoping it changes.
- The jobs under "Runs on GitHub CI after the PR" run only there. Write the code so they pass the first time (that is
  what section 1 is for); never fake one as passed here.
- After the PR, a red GitHub job comes back as a fix turn with its log: the same rule – group by cause, fix once,
  re-run exactly the failing tests here, then the push is checked by GitHub again.
- A refused connection, a missing service or a killed process is the environment, not the code; say so with the line
  that shows it.

## 4. Evidence
Every claim of "passes" is a command that ran, its result, and the commit it ran on (the head sha). finish is refused
until ci_checks passed on every changed repository's current commit; what only GitHub's CI checks is named as such.

## 5. Repo-wide rules
- Quick CI runs every guard test found and every test importing a module you changed. Read what the guard tests
  enforce before coding (enum mappings, component boundaries, registries).
- Say "quick CI passed (n of N test files)", never "CI passed". "Pre-existing" needs the base-commit run.

## Examples
- CI runs `ruff check` and `mypy` on the backend: run both on the changed files before ci_checks; fix every finding in one round.
- A guard test checks the migration chain: a new migration takes the next free revision after the base AND every open sibling branch.
