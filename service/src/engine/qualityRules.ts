/**
 * Quality rules shared by the planner, the implementer and (later) the criteria check: which edge cases a change's tests
 * must cover, and when a REAL concurrent test is required. Pure – no I/O.
 */

/** Words in an acceptance criterion that mean two things can happen at the same time. */
const CONCURRENCY = /\b(concurren(t|cy|tly)|in parallel|parallel|simultaneous(ly)?|at the same time|race( condition)?s?|queue[ds]?|queuing|queueing|conflict(s|ing)?|optimistic lock(ing)?|row lock(s|ing)?|version(s|ed|ing)?|etag|if-match|stale|retr(y|ies|ied)|idempoten(t|cy)|double[- ]submit|deadlock)\b/i;

/** The criterion words that need a real concurrent test (for messages and evidence), or [] when none. */
export function concurrencyWords(criteria: string[]): string[] {
  const out = new Set<string>();
  for (const c of criteria ?? []) { const m = CONCURRENCY.exec(String(c ?? "")); if (m) out.add(m[0].toLowerCase()); }
  return [...out];
}

/** True when the criteria talk about concurrency, queues, conflicts, versions, races or retries. */
export function needsConcurrencyTest(criteria: string[]): boolean {
  return concurrencyWords(criteria).length > 0;
}

/** The named test-design techniques every change derives its edge cases with. */
export const EDGE_CASE_TECHNIQUES = [
  "boundary values (the limit, one below, one above, zero, empty, the maximum length)",
  "equivalence classes (one valid and one invalid value per class of input)",
  "idempotent re-submit (the same request twice gives one result, no duplicate row or event)",
  "missing dependent field (a field that only makes sense with another one, sent without it)",
  "stale-version replay (an old version / ETag / updated_at sent again after someone else's change)",
] as const;

/** The edge-case and concurrency guidance text for agent prompts. */
export function edgeCaseGuidance(): string {
  return [
    `Edge cases: derive them with named techniques – ${EDGE_CASE_TECHNIQUES.join("; ")}. Name each edge case and the test that covers it.`,
    "Concurrency: when a criterion mentions concurrent, parallel, simultaneous, queue, conflict, version, race or retry, add a REAL concurrent test – two requests in parallel or interleaved operations against the real code – not only mocks. Say which test it is.",
    "A request that carries a field (a reason, a note, metadata) must not be dropped by a \"nothing changed\" or dedupe short-circuit that only compares the other fields.",
  ].join("\n");
}
