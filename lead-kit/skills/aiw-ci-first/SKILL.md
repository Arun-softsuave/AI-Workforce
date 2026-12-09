---
name: aiw-ci-first
description: Work like a careful developer who knows the repository's CI before writing code - read what CI checks and the guard tests, satisfy their rules while building, run the right tests in CI's own form, and fix a CI failure list in one round. Use when planning, briefing builders, building, and before ci_checks.
---

# CI first

The brief has a section "What CI checks" per repository, computed from the repository itself: the jobs that run on this
computer (with how long they took here), the jobs only GitHub CI runs and why, how the test jobs run, and the GUARD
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

## 2. While building: the right tests, in CI's own form
- Run the tests of the files you changed and their direct tests, plus the guard tests whose rule the change touches.
  Never the whole suite: ci_checks runs every CI job once.
- Run them the way the CI test job does (the command in "Test jobs run as": its folder, its environment, its
  markers or groups), with the worker limit of "This computer".
- A test that fails and is not yours: check it fails on the base branch too before calling it unrelated. Name it in
  your report; never weaken or delete it.

## 3. The CI run: one complete list, one fix round
- ci_checks runs every job and lists EVERY failure at once. Before fixing, group the failures by root cause (one
  missing registration can fail 40 tests). Fix each cause once, for all its failures.
- Then ci_checks with failed_only (only those tests, minutes), then one full run. A full run is refused until
  failed_only passes; the latest base is merged in before a full run, and a conflict comes back to you to resolve.
- A job "stopped by its time limit" is unproven, not failed: no fix round for it. A refused connection, a missing
  service or a killed process is the environment, not the code; say so with the line that shows it.
- A job only GitHub CI runs is named in the PR, never faked as passed.

## 4. Evidence
Every claim of "passes" is a command that ran, its result, and the commit it ran on (the head sha). finish is refused
until ci_checks passed on every changed repository's current commit; if a repository cannot be proven here, say
exactly what is missing as a gap.
