/**
 * The evidence model (1.3 F0). Every claim the plugin makes about a ticket – "this criterion is met", "the two
 * repositories fit together" – carries evidence, and code (never an agent) decides what the evidence is worth:
 *
 *  test    a test id that ran and passed (or failed)          ref = the test id
 *  live    a step of a live click-through (F3)                ref = the step / request
 *  static  a static scan finding (contractScan)               ref = file:line
 *  read    an agent read the code and cites where              ref = file:line – it must exist
 *
 * Criteria live in data.criteria[] = { text, status, evidence[] } with the statuses of the Auditor (audit.ts) plus
 * "unverified": claimed, but nothing ran that proves it. `met` needs a passed test or live step; a cited file:line
 * that does not exist is dropped (the same rule as the existing-work check, existingWork.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { truncate } from "../core/util.js";
import { CRITERION_STATUS, verdictOf } from "./steps/audit.js";
import { cleanEvidence } from "./steps/existingWork.js";

export type EvidenceKind = "test" | "live" | "static" | "read";
export interface Evidence { kind: EvidenceKind; ref: string; ok: boolean; detail: string }

/** The Auditor's statuses plus "unverified" (claimed, not proven by anything that ran). */
export const EVIDENCE_STATUS = [...CRITERION_STATUS.filter((s) => s !== "regressed"), "unverified"] as const;
export type CriterionState = (typeof EVIDENCE_STATUS)[number];
export interface Criterion { text: string; status: CriterionState; evidence: Evidence[] }

const KINDS: EvidenceKind[] = ["test", "live", "static", "read"];

/** "src/a.ts:12" → { file, line }; undefined when the ref is not a file:line. Windows paths and "repo:path:line" too. */
export function parseRef(ref: string): { file: string; line: number } | undefined {
  const m = /^(.+?):(\d+)(?::\d+)?$/.exec(String(ref ?? "").trim().replace(/\\/g, "/"));
  if (!m) return undefined;
  const line = Number(m[2]);
  return line >= 1 ? { file: m[1].replace(/^\.\//, ""), line } : undefined;
}

/**
 * Does a cited file:line exist in one of these folders? The file must be inside the folder and have at least that many
 * lines. "<label>:path:line" (contractScan refs) and "<repo id>/path:line" (several repositories) are understood.
 */
export function refExists(ref: string, dirs: string[] | Record<string, string>): boolean {
  const p = parseRef(ref);
  if (!p) return false;
  const roots = Array.isArray(dirs) ? dirs.map((d) => ["", d] as const) : Object.entries(dirs);
  const candidates = (file: string): [string, string][] => {
    const out: [string, string][] = [];
    for (const [label, dir] of roots) {
      out.push([dir, file]);
      if (label && file.startsWith(`${label}/`)) out.push([dir, file.slice(label.length + 1)]);
      if (label && file.startsWith(`${label}:`)) out.push([dir, file.slice(label.length + 1)]);
    }
    const colon = /^[^/:]+:(.+)$/.exec(file);
    if (colon) for (const [, dir] of roots) out.push([dir, colon[1]]);
    return out;
  };
  // reuse the existing-work rule for the file part (inside the folder, really there), then check the line count
  for (const [dir, rel] of candidates(p.file)) {
    const ok = cleanEvidence([{ file: rel, line: p.line, why: "" }], (f) => {
      const abs = path.resolve(dir, f);
      return abs.startsWith(path.resolve(dir)) && fs.existsSync(abs) && fs.statSync(abs).isFile();
    });
    if (!ok.length) continue;
    try { if (fs.readFileSync(path.resolve(dir, ok[0].file), "utf8").split(/\r?\n/).length >= p.line) return true; } catch { /* unreadable */ }
  }
  return false;
}

/** Clean one evidence list: known kinds only, text trimmed, and a read / static ref that does not exist is dropped. */
export function checkEvidence(raw: unknown, dirs?: string[] | Record<string, string>): Evidence[] {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((e: any) => ({
    kind: (KINDS.includes(e?.kind) ? e.kind : "read") as EvidenceKind,
    ref: truncate(String(e?.ref ?? "").trim(), 300),
    ok: e?.ok !== false,
    detail: truncate(String(e?.detail ?? "").trim(), 300),
  })).filter((e) => e.ref && (!dirs || (e.kind !== "read" && e.kind !== "static") || refExists(e.ref, dirs)));
}

/** Proven by something that ran: a passed test or a passed live step. */
export const proven = (ev: Evidence[]) => ev.some((e) => e.ok && (e.kind === "test" || e.kind === "live"));

/**
 * One criterion, judged by code: evidence is checked first; `met` without a passed test / live step becomes
 * `unverified`; a failed test or live step for it makes it `partial` at best.
 */
export function judgeCriterion(c: { text?: string; criterion?: string; status?: string; evidence?: unknown }, dirs?: string[] | Record<string, string>): Criterion {
  const text = truncate(String(c.text ?? c.criterion ?? "").trim(), 300);
  const evidence = checkEvidence(c.evidence, dirs);
  let status: CriterionState = (EVIDENCE_STATUS as readonly string[]).includes(String(c.status)) ? (c.status as CriterionState) : c.status === "regressed" ? "missing" : "unverified";
  const failed = evidence.some((e) => !e.ok && (e.kind === "test" || e.kind === "live"));
  if (status === "met" && !proven(evidence)) status = "unverified";
  if (status === "met" && failed) status = "partial";
  return { text, status, evidence: evidence.slice(0, 8) };
}

/** data.criteria of a task (or its lead) with the verdict worked out from the statuses (audit.ts verdictOf). */
export function criteriaStatus(task: { data: Record<string, any> }): { criteria: Criterion[]; verdict: ReturnType<typeof verdictOf>; open: Criterion[] } {
  const criteria: Criterion[] = (Array.isArray(task.data?.criteria) ? task.data.criteria : []).map((c: any) => judgeCriterion(c)).filter((c: Criterion) => c.text);
  return { criteria, verdict: verdictOf(criteria.map((c) => c.status)), open: criteria.filter((c) => c.status !== "met") };
}

/** Static scan findings as evidence (contractScan issues → static evidence, not ok). */
export function staticEvidence(issues: { message: string; producerRef?: string; consumerRef?: string }[]): Evidence[] {
  return issues.map((x) => ({ kind: "static" as const, ref: x.consumerRef ?? x.producerRef ?? "", ok: false, detail: truncate(x.message, 300) })).filter((e) => e.ref);
}
