/**
 * 1.3 F2: what must be true before a PR is proposed – code only, no model, no engine imports (the gate reads it).
 *
 * A PR waits for you (in auto mode too) while any of these is open:
 *  - a blocker / major review finding that was neither fixed nor accepted;
 *  - an acceptance criterion that is not `met` (proven by a passed test or live step) and was not accepted;
 *  - a gap the change admits (data.gaps) that was not accepted;
 *  - a live click-through that ran and did not pass (data.liveVerify, F3).
 *
 * settings.workflow.evidenceGate = "list" turns the asking off (the findings are only listed in the PR) – the flow tests
 * use it to keep their old path; the default is "ask".
 */
import type { Settings } from "../core/config.js";
import { sha256, truncate } from "../core/util.js";

export type GapSource = "summary" | "assumption" | "outsideWork" | "review" | "diff";
/** One admitted gap (data.gaps[]). criterion: the acceptance criterion it touches (empty = outside the criteria). */
export interface Gap { id: string; text: string; source: GapSource; criterion?: string; accepted?: boolean; ref?: string }

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** A stable id for a gap (the same admission found again keeps its id, so an accepted gap stays accepted). */
export const gapId = (source: GapSource, text: string): string => `g-${sha256(`${source}:${norm(text)}`).slice(0, 8)}`;

/** Two criterion texts name the same criterion (same words, or one contains the other when long enough). */
export function sameCriterion(a: string | undefined, b: string | undefined): boolean {
  const x = norm(a ?? ""), y = norm(b ?? "");
  if (!x || !y) return false;
  if (x === y) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.length >= 12 && l.includes(s);
}

/** "ask" (default) or "list". */
export const evidenceGateMode = (settings?: Pick<Settings, "workflow"> | null): "ask" | "list" =>
  (settings?.workflow as { evidenceGate?: string } | undefined)?.evidenceGate === "list" ? "list" : "ask";

const SEVERE = new Set(["blocker", "major"]);
const q = (s: string, max = 90) => `"${truncate(String(s ?? "").replace(/\s+/g, " ").trim(), max)}"`;

/** The review findings still open: blocker / major in data.unresolvedIssues whose gap (source review) is not accepted. */
export function openReviewFindings(d: Record<string, any>): { severity: string; file?: string; description: string; reviewer?: string }[] {
  const gaps: Gap[] = Array.isArray(d?.gaps) ? d.gaps : [];
  return (Array.isArray(d?.unresolvedIssues) ? d.unresolvedIssues : [])
    // a failed live check (reviewer "live", F3) is counted once, through data.liveVerify
    .filter((x: any) => SEVERE.has(String(x?.severity)) && x?.reviewer !== "live")
    .filter((x: any) => !gaps.some((g) => g.source === "review" && g.accepted && g.id === gapId("review", reviewGapText(x))));
}

/** The gap text for a review finding ("[major] src/a.ts: message") – shared by gapsFrom and the gate. */
export const reviewGapText = (x: { severity?: string; file?: string; description?: string }): string =>
  truncate(`[${x?.severity ?? "major"}] ${x?.file ? `${x.file}: ` : ""}${String(x?.description ?? "")}`.replace(/\s+/g, " ").trim(), 300);

/**
 * Why a PR may not go ahead without you, one short line each with its evidence quoted. Empty: nothing open (or the
 * gate is in "list" mode).
 */
export function prEvidenceBlockers(d: Record<string, any> | undefined | null, settings?: Pick<Settings, "workflow"> | null): string[] {
  if (!d || evidenceGateMode(settings) === "list") return [];
  const out: string[] = [];
  const review = openReviewFindings(d);
  if (review.length) out.push(`${review.length} open blocker/major finding${review.length > 1 ? "s" : ""} (${review.slice(0, 2).map((x) => q(`${x.file ? `${x.file}: ` : ""}${x.description}`)).join("; ")})`);
  const accepted: string[] = Array.isArray(d.criteriaVerify?.accepted) ? d.criteriaVerify.accepted : [];
  // criteria count once they were checked (criteria_verify ran): before that every one is "unverified" by definition
  const criteria = (d.criteriaVerify?.at && Array.isArray(d.criteria) ? d.criteria : []).filter((c: any) => c && String(c.text ?? "").trim());
  const open = criteria.filter((c: any) => c.status !== "met" && !accepted.some((a) => sameCriterion(a, c.text)));
  if (open.length) out.push(`${open.length} acceptance criteri${open.length > 1 ? "a" : "on"} not proven (${open.slice(0, 2).map((c: any) => `${q(c.text, 70)} – ${c.status}`).join("; ")})`);
  // a review finding is also a gap (source "review") – it is counted once, in the findings line above
  const gaps = (Array.isArray(d.gaps) ? d.gaps : []).filter((g: Gap) => g && !g.accepted && g.text && g.source !== "review");
  if (gaps.length) out.push(`${gaps.length} admitted gap${gaps.length > 1 ? "s" : ""} not accepted (${gaps.slice(0, 2).map((g: Gap) => `${q(g.text, 70)}${g.ref ? ` at ${g.ref}` : ""}`).join("; ")})`);
  // F3 convention: ran:false + ok:true = not applicable; ran:false + ok:false = could not run (cause); ran:true + ok:false = a check failed
  const live = d.liveVerify;
  if (live && live.ok === false && !d.criteriaVerify?.liveAccepted) {
    const bad = (Array.isArray(live.checks) ? live.checks : []).filter((c: any) => c && !c.ok);
    out.push(`the live check ${live.ran ? "did not pass" : "could not run"}${bad.length ? ` (${bad.slice(0, 2).map((c: any) => `${c.path}: ${q(c.detail, 70)}`).join("; ")})` : live.cause ? ` (${q(live.cause)})` : ""}`);
  }
  return out;
}
