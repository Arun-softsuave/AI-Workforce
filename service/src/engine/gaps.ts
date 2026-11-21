/**
 * Admitted gaps (1.3 F2). Agents say what they left out – "only on xl for now", "TODO: history", an assumption they
 * had to make, a finding the review rounds did not fix – and before 1.3 nothing read it: the PR went out with it.
 *
 * gapsFrom(task, diff) reads, code only:
 *  summary      the implementer's summary / notes (sentences that admit something: TODO, not implemented, only on …,
 *               for now, placeholder, skipped, could not …);
 *  assumption   data.assumptions (questions nobody answered – a default was chosen);
 *  outsideWork  data.plan.outsideWork (work a person must do outside the repository);
 *  review       data.unresolvedIssues that are blocker / major;
 *  diff         `+` lines of the change with TODO / FIXME / "not implemented" / "only on …" / "for now" (file:line).
 *
 * classifyGaps() lets a small agent map each gap to the acceptance criterion it touches (or none). A gap that touches a
 * criterion goes into the criteria_verify fix loop; the others are listed for "accept gaps".
 */
import { truncate } from "../core/util.js";
import { untrusted } from "../agents/runner.js";
import { gapId, reviewGapText, sameCriterion, type Gap, type GapSource } from "../policy/evidenceGate.js";
import type { StepCtx } from "./steps.js";

export type { Gap, GapSource };

/** A sentence of an agent's own words that admits something is left out. */
export const ADMIT_TEXT = /\b(TODO|FIXME)\b|\bnot (yet )?(implemented|supported|handled|wired( up)?|covered|done|tested)\b|\bonly (on|works on|shown on|visible on|available on)\b|\bfor now\b|\bplaceholder\b|\bstub(bed)?\b|\bleft (out|for later)\b|\bskipp(ed|ing)\b|\bfollow[- ]up\b|\bout of scope\b|\bcould ?n[o’']?t\b|\bunable to\b|\bhard-?coded\b|\bworkaround\b/i;
/** An added line of code that admits something is left out. */
export const ADMIT_DIFF = /\b(TODO|FIXME|XXX|HACK)\b|\bnot (yet )?implemented\b|\bonly (on|works on|shown on|visible on|available on)\b|\bfor now\b/i;
/** Generated files whose lines say nothing about the work. */
const SKIP_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|go\.sum)$|\.min\.[a-z]+$|\.snap$|\.map$/i;

const clean = (s: string, max = 300) => truncate(String(s ?? "").replace(/\s+/g, " ").trim(), max);

/** The sentences of a text (bullets and line breaks split too). */
export function sentences(text: string): string[] {
  return String(text ?? "").split(/\r?\n+|(?<=[.!?])\s+(?=[A-Z(“"'`])/)
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim()).filter((s) => s.length > 3);
}

/** `+` lines of a unified diff that admit a gap, with the file and the line number in the new file. */
export function admittedInDiff(diff: string, max = 20): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  let file = "";
  let n = 0;
  for (const l of String(diff ?? "").split(/\r?\n/)) {
    const plus = /^\+\+\+ (?:b\/)?(.+)$/.exec(l);
    if (plus) { file = plus[1] === "/dev/null" ? "" : plus[1].trim(); continue; }
    if (l.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) { n = Number(hunk[1]); continue; }
    if (/^diff --git /.test(l)) { file = ""; n = 0; continue; }
    if (l.startsWith("+")) {
      if (file && !SKIP_FILE.test(file) && ADMIT_DIFF.test(l)) out.push({ file, line: n, text: clean(l.slice(1), 200) });
      n++;
    } else if (l.startsWith(" ")) n++;
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Every gap this change admits (code only). Gaps found before keep their id, their criterion and whether you accepted
 * them. `prefix` names the repository for a lead's parts ("backend: src/a.ts:4").
 */
export function gapsFrom(t: { data: Record<string, any> }, diff: string, prefix = ""): Gap[] {
  const d = t.data ?? {};
  const found: Gap[] = [];
  const add = (source: GapSource, text: string, ref?: string) => {
    // a review finding's text is already cleaned (reviewGapText) – the gate finds its id from the same text
    const x = source === "review" ? text : clean(text);
    if (!x) return;
    const id = gapId(source, `${prefix}${x}${source === "diff" ? ` ${ref ?? ""}` : ""}`);
    if (!found.some((g) => g.id === id)) found.push({ id, text: prefix && source !== "diff" ? `${prefix}${x}` : x, source, ...(ref ? { ref } : {}) });
  };
  const impl = d.implementation ?? {};
  for (const text of [impl.summary, impl.notes, ...(Array.isArray(impl.notes) ? impl.notes : [])].filter((x) => typeof x === "string")) {
    for (const s of sentences(text)) if (ADMIT_TEXT.test(s)) add("summary", s);
  }
  for (const a of Array.isArray(d.assumptions) ? d.assumptions : []) add("assumption", `Assumed (nobody answered): ${a}`);
  for (const o of Array.isArray(d.plan?.outsideWork) ? d.plan.outsideWork : []) add("outsideWork", String(o));
  for (const x of Array.isArray(d.unresolvedIssues) ? d.unresolvedIssues : []) {
    // a failed live check (reviewer "live", F3) is not a gap here: it is judged through data.liveVerify
    if ((x?.severity === "blocker" || x?.severity === "major") && x?.reviewer !== "live") add("review", reviewGapText(x), x.file ? `${prefix}${x.file}` : undefined);
  }
  for (const h of admittedInDiff(diff)) add("diff", h.text, `${prefix}${h.file}:${h.line}`);
  return keepKnown(found, d.gaps);
}

/** Gaps found again keep what was known: the criterion they touch and your acceptance. One entry per id, at most 40. */
export function keepKnown(found: Gap[], before: unknown): Gap[] {
  const old: Gap[] = Array.isArray(before) ? before : [];
  const seen = new Set<string>();
  const out: Gap[] = [];
  for (const g of found) {
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    const o = old.find((b) => b?.id === g.id);
    out.push(o ? { ...g, ...(o.criterion !== undefined ? { criterion: o.criterion } : {}), ...(o.accepted ? { accepted: true } : {}) } : g);
  }
  return out.slice(0, 40);
}

/**
 * A small agent maps each gap not yet mapped to the criterion it touches (or none). Best effort: on any failure the gaps
 * stay unmapped (listed for "accept gaps", never dropped). The criterion is written as its exact text.
 */
export async function classifyGaps(ctx: Pick<StepCtx, "agent">, gaps: Gap[], criteria: string[]): Promise<Gap[]> {
  const todo = gaps.filter((g) => g.criterion === undefined);
  if (!todo.length || !criteria.length) return gaps;
  try {
    const r = await ctx.agent("gap-classifier", [
      `## Acceptance criteria\n${criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`,
      `## Gaps the change admits\n${untrusted("gaps", todo.map((g) => `${g.id}: [${g.source}] ${g.text}`).join("\n"))}`,
      "For each gap id: the criterion number it touches, or 0 for none.",
    ].join("\n\n"));
    const map = new Map<string, number>((Array.isArray(r.data?.gaps) ? r.data.gaps : []).map((x: any) => [String(x?.id ?? ""), Math.floor(Number(x?.criterion))]));
    return gaps.map((g) => {
      if (g.criterion !== undefined || !map.has(g.id)) return g;
      const n = map.get(g.id)!;
      return { ...g, criterion: n >= 1 && n <= criteria.length ? criteria[n - 1] : "" };
    });
  } catch { return gaps; }
}

/** The gaps that touch one criterion. */
export const gapsOf = (gaps: Gap[], criterion: string): Gap[] => gaps.filter((g) => g.criterion && sameCriterion(g.criterion, criterion));
