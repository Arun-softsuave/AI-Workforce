import { sha256, truncate } from "../core/util.js";
import { compact as compactOutput } from "../agents/tools/compact.js";

/**
 * B2 (21 Nov): retries that learn. Measured on 3 tickets: an E2E failure was retried 3 times the same way (26–40
 * minutes each) – every attempt saw only the latest failure, never what the earlier attempts had already tried, and
 * nothing noticed that the failure did not change. Now each attempt records a normalised failure signature and its diff
 * stat; the next prompt shows the whole history; the same failure twice escalates to the strongest model, a third time
 * stops early and asks you.
 */

/** One finished attempt of a build / fix loop. */
export interface Attempt {
  n: number;
  /** Normalised failure fingerprint (undefined: not comparable, e.g. ran out of turns). */
  failureSig?: string;
  /** The failing tests / checks with their first error line, short. */
  failure: string;
  diffStat?: string;
  /** What the agent said it did. */
  summary?: string;
  escalated?: boolean;
}

/** The saved state of a loop (job / item data), so a restart continues instead of starting at attempt 1. */
export interface LoopState {
  attempt: number;
  lastFailure: string;
  attempts: Attempt[];
  lastGreenSha?: string;
  /** The tree that already passed the early full CI run (B3). */
  dryRunSha?: string;
}

/** Remove what differs between two runs of the same failure: paths, line numbers, times, ids, numbers in durations. */
export function normaliseLine(s: string): string {
  return String(s ?? "")
    .replace(/\x1b\[[0-9;]*m/g, "")                                        // colours
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?\b/g, "<time>")   // ISO times
    .replace(/\b\d{1,2}:\d{2}:\d{2}(\.\d+)?\b/g, "<time>")
    .replace(/(?:[A-Za-z]:)?[\w.@~+-]*(?:[\\/][\w.@~+-]+)+[\\/]?/g, (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? "")   // paths → file name
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, "<hex>")                  // shas, ids (with at least one digit)
    .replace(/[:(](\d+)(?::(\d+))?\)?/g, "")                               // :12:5 line / column
    .replace(/\b\d+(\.\d+)?\s?(ms|s|sec|seconds|m|min)\b/gi, "<dur>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * The failure's fingerprint: the failing test ids (or the CI check's name) with the first error line of each,
 * normalised and sorted – the same failure gives the same signature even when paths, line numbers and times differ.
 */
export function failureSignature(output: string): { sig: string; items: string[]; summary: string } {
  const text = String(output ?? "");
  const items = new Set<string>();
  for (const m of text.matchAll(/CI check "([^"]+)" fails/g)) items.add(`ci:${normaliseLine(m[1])}`);
  for (const m of text.matchAll(/^\$ (.+)$/gm)) items.add(`check:${normaliseLine(m[1]).slice(0, 120)}`);
  let failures: { name: string; message: string }[] = [];
  try { failures = compactOutput(text, 1).failures; } catch { failures = []; }
  for (const f of failures) {
    const first = String(f.message ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
    items.add(`${normaliseLine(f.name)} :: ${normaliseLine(first).slice(0, 160)}`);
  }
  if (!failures.length) {
    // no test runner output it knows: the first lines that say what is wrong
    const errs = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /error|fail|✖|✘|expected|assert|not found|cannot|exception/i.test(l) && !/^CI check "/.test(l)).slice(0, 3);
    for (const e of errs) items.add(normaliseLine(e).slice(0, 160));
    if (!items.size) items.add(normaliseLine(text.split(/\r?\n/).find((l) => l.trim()) ?? "").slice(0, 160));
  }
  const list = [...items].filter(Boolean).sort();
  return { sig: sha256(list.join("\n")).slice(0, 16), items: list, summary: truncate(list.slice(0, 6).join("; "), 600) };
}

/** How many of the last attempts in a row failed with this signature (the newest included). */
export function sameInARow(attempts: Attempt[], sig: string | undefined): number {
  if (!sig) return 0;
  let n = 0;
  for (let i = attempts.length - 1; i >= 0 && attempts[i].failureSig === sig; i--) n++;
  return n;
}

/**
 * "## What was tried so far" for the next prompt: per earlier attempt its diff stat, what it did and how it failed –
 * not only the last failure. At most `max` characters (the oldest are cut first).
 */
export function historyBlock(attempts: Attempt[], max = 8000): string {
  if (!attempts.length) return "";
  const rows = attempts.map((a) => [
    `### Attempt ${a.n}${a.escalated ? " (strongest model)" : ""}`,
    a.summary ? `Did: ${truncate(a.summary, 400)}` : "",
    a.diffStat ? `Changed: ${truncate(a.diffStat, 600)}` : "",
    `Result: ${truncate(a.failure, 1200)}`,
  ].filter(Boolean).join("\n"));
  const head = "## What was tried so far (do not repeat an approach that already failed – find the real cause)";
  let out = rows;
  while (out.length > 1 && [head, ...out].join("\n\n").length > max) out = out.slice(1);
  return truncate([head, ...(out.length < rows.length ? [`(${rows.length - out.length} older attempt${rows.length - out.length === 1 ? "" : "s"} left out)`] : []), ...out].join("\n\n"), max);
}

/** Implementer turns by size: a large change needs more steps before it is done (S 100 / M 150 / L 200). */
export function implementTurns(size: string | null | undefined): number {
  const s = String(size ?? "").toUpperCase();
  return s === "L" || s === "XL" ? 200 : s === "M" ? 150 : 100;
}

/** Turns of a fix round (greenOrFix, review fixes): 60 ran out three times on real tickets. */
export const FIX_TURNS = 100;
