/**
 * 3.7 (G-07, G-09, G-11) – the ticket map (requirement traceability matrix).
 *
 * The LEAD (Claude, skill aiw-requirements) splits the ORIGINAL ticket into rows – use-case steps, UI expectations, edge
 * cases, rules, design frames – and links each row to the acceptance criteria that prove it (tool requirements_map).
 * Code only stores the map and refuses to go on while it is incomplete: a row with no criterion is open unless it is
 * out of scope AND the user (never a delegation) accepted that cut. The fresh plan reviewer checks the map against the
 * raw ticket text, so a row the lead forgot is found by someone who never saw the lead's reasoning.
 */
import { getTask, mergeData } from "./tasks.js";
import { v37On } from "../core/config.js";
import { parseFramePointers } from "../knowledge/figma.js";

export type RtmKind = "use_case" | "ui" | "edge_case" | "rule" | "design" | "data" | "other";
export interface RtmRow {
  id: string;
  /** the ticket's own words (a quote or a close paraphrase of one line) */
  text: string;
  kind: RtmKind;
  /** the acceptance criteria that prove this row (their exact text) */
  criteria: string[];
  /** 3.10: ids of the sources that decided this row (scout / required sources) */
  sources?: string[];
  /** the lead proposes to leave it out – only the user can accept that */
  outOfScope?: boolean;
  why?: string;
}
export interface Rtm { rows: RtmRow[]; criteria: string[]; at: string; version: number }
export interface RtmAcceptance { row: string; by: string; at: string; option?: string }

const KINDS: RtmKind[] = ["use_case", "ui", "edge_case", "rule", "design", "data", "other"];

/** Clean the lead's rows: ids unique (R1…), text required, criteria trimmed. Errors for what can't be used. */
export function cleanRtm(raw: unknown): { rows: RtmRow[]; errors: string[] } {
  const errors: string[] = [];
  const rows: RtmRow[] = [];
  const seen = new Set<string>();
  for (const [i, r] of (Array.isArray(raw) ? raw : []).entries()) {
    const text = String((r as any)?.text ?? "").trim();
    if (!text) { errors.push(`row ${i + 1} has no text`); continue; }
    let id = String((r as any)?.id ?? "").trim().toUpperCase() || `R${i + 1}`;
    if (seen.has(id)) { errors.push(`row id ${id} is used twice`); continue; }
    seen.add(id);
    const k = String((r as any)?.kind ?? "other").trim() as RtmKind;
    const criteria = (Array.isArray((r as any)?.criteria) ? (r as any).criteria : []).map((c: unknown) => String(c ?? "").trim()).filter(Boolean);
    rows.push({ id, text, kind: KINDS.includes(k) ? k : "other", criteria, ...(Array.isArray((r as any)?.sources) && (r as any).sources.length ? { sources: (r as any).sources.map((x: unknown) => String(x ?? "").trim()).filter(Boolean).slice(0, 12) } : {}), ...((r as any)?.out_of_scope || (r as any)?.outOfScope ? { outOfScope: true } : {}), ...((r as any)?.why ? { why: String((r as any).why).trim() } : {}) });
  }
  return { rows, errors };
}

/** The distinct acceptance criteria of the map, in row order – the ticket's "done when" (replaces bullet parsing). */
export function criteriaOf(rows: RtmRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) for (const c of r.criteria) if (!out.includes(c)) out.push(c);
  return out;
}

export function acceptedRows(taskData: any): Set<string> {
  return new Set(((taskData?.rtmAccepted ?? []) as RtmAcceptance[]).map((a) => String(a.row).toUpperCase()));
}

/**
 * What still blocks: rows with no criterion that are not an accepted cut, and cuts the user has not accepted.
 * Empty = the map is complete.
 */
export function rtmGaps(rtm: Rtm | undefined, taskData: any): string[] {
  if (!rtm?.rows?.length) return ["there is no ticket map yet – call requirements_map (skill aiw-requirements)"];
  const ok = acceptedRows(taskData);
  const gaps: string[] = [];
  for (const r of rtm.rows) {
    if (r.outOfScope) { if (!ok.has(r.id)) gaps.push(`${r.id} "${short(r.text)}" is left out, but the user has not accepted that – ask_user with an option marked [drops: ${r.id}]`); continue; }
    if (!r.criteria.length) gaps.push(`${r.id} "${short(r.text)}" has no acceptance criterion`);
  }
  // 3.7 (G-27): every Figma frame of the ticket is a design row (named or by node id) – coverage per frame, not per file
  for (const f of framesOf(taskData)) {
    const hit = rtm.rows.some((r) => r.text.includes(f.nodeId) || r.text.includes(f.nodeId.replace(":", "-")) || (f.name.length > 2 && r.text.toLowerCase().includes(f.name.toLowerCase())));
    if (!hit) gaps.push(`the Figma frame "${short(f.name)}" (node ${f.nodeId}) has no design row – add one (or ask_user to leave it out)`);
  }
  return gaps;
}

/** The ticket's Figma frames from its stored pointers ("- name → node (link)" lines or objects). */
function framesOf(taskData: any): { name: string; nodeId: string }[] {
  if (!v37On("figmaFull")) return [];
  const out: { name: string; nodeId: string }[] = [];
  for (const p of Array.isArray(taskData?.framePointers) ? taskData.framePointers : []) {
    if (p && typeof p === "object" && p.nodeId) out.push({ name: String(p.name ?? p.nodeId), nodeId: String(p.nodeId) });
    else for (const x of parseFramePointers(String(p ?? ""))) out.push({ name: x.name, nodeId: x.nodeId });
  }
  return out;
}

/** Criteria of the map that finish's criteria don't cover (matched loosely: same words, case and spaces ignored). */
export function unprovenCriteria(rtm: Rtm | undefined, finished: { criterion: string; evidence: string }[]): string[] {
  if (!rtm?.criteria?.length) return [];
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const done = finished.filter((c) => c.evidence.trim()).map((c) => norm(c.criterion));
  return rtm.criteria.filter((c) => { const n = norm(c); return !done.some((d) => d === n || d.includes(n) || n.includes(d)); });
}

/** The plan message's scope line (G-11): what the plan leaves out and whether the ticket's use case still works. */
export function scopeLine(rtm: Rtm | undefined, taskData: any): string {
  if (!rtm?.rows?.length) return "";
  const out = rtm.rows.filter((r) => r.outOfScope);
  const ok = acceptedRows(taskData);
  const useCaseCut = out.some((r) => r.kind === "use_case");
  const lines = [`**Ticket coverage:** ${rtm.rows.length - out.length} of ${rtm.rows.length} ticket lines are in this plan.`];
  if (out.length) {
    lines.push(`**This plan leaves out:**`, ...out.map((r) => `- ${r.id} ${r.text}${ok.has(r.id) ? " (you accepted this)" : ""}`));
    lines.push(`**Use case still works:** ${useCaseCut ? "NO – a use-case step is left out" : "yes"}`);
  }
  return lines.join("\n");
}

/** A short text block of the map, for checkers and reports. */
export function rtmBlock(rtm: Rtm | undefined, taskData?: any): string {
  if (!rtm?.rows?.length) return "(no ticket map)";
  const ok = acceptedRows(taskData);
  return rtm.rows.map((r) => `- ${r.id} [${r.kind}] ${r.text}${r.outOfScope ? ` – LEFT OUT${ok.has(r.id) ? " (accepted by the user)" : " (NOT accepted)"}` : ""}${r.criteria.length ? `\n  proven by: ${r.criteria.join(" | ")}` : ""}`).join("\n");
}

/** Store the map on the ticket (and its criteria as the ticket's requirements, which the report and checks read). */
export function saveRtm(taskId: string, rows: RtmRow[]): Rtm {
  const t = getTask(taskId);
  const prev = t?.data?.rtm as Rtm | undefined;
  const rtm: Rtm = { rows, criteria: criteriaOf(rows), at: new Date().toISOString(), version: (prev?.version ?? 0) + 1 };
  const cur = t?.data ?? {};
  mergeData(taskId, { rtm, requirements: { ...(cur.requirements ?? {}), acceptanceCriteria: rtm.criteria } });
  return rtm;
}

const short = (s: string) => (s.length > 90 ? `${s.slice(0, 87)}…` : s);

/** "tests/a/test_x.py::TestA::test_b" and "tests.a.test_x::test_b" style ids made comparable. */
const normId = (x: string): string => x.trim().replace(/\\/g, "/").replace(/\.(py|[cm]?[jt]sx?)(?=::|$)/, "").replace(/^\.\//, "").toLowerCase();

/**
 * 3.7 (G-33): the test ids named as evidence in finish that no recorded run passed. Only checked when the runner
 * wrote a report (ids known); a repository without one is "exit code only" and said so elsewhere.
 */
export function unprovenTestIds(criteria: { criterion?: string; evidence?: string }[], passedIds: string[]): string[] {
  if (!passedIds.length) return [];
  const known = passedIds.map(normId);
  const out: string[] = [];
  for (const c of criteria) {
    for (const tok of String(c?.evidence ?? "").match(/[\w./\-]+(?:::[\w\[\]\-.]+)+/g) ?? []) {
      const t = normId(tok);
      const file = t.split("::")[0].split("/").pop() ?? "";
      const name = t.split("::").pop() ?? "";
      const hit = known.some((k) => k === t || k.endsWith(t) || t.endsWith(k) || (k.endsWith(`::${name}`) && k.split("::")[0].endsWith(file)));
      if (!hit && !out.includes(tok)) out.push(tok);
    }
  }
  return out;
}
