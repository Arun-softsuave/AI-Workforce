import { audit, db } from "../core/db.js";
import { getProject, loadProjects, loadSettings, type EfficiencySettings } from "../core/config.js";
import { newId, nowIso, truncate } from "../core/util.js";
import { createTask, getTask, mergeData, partsOf, transition, updateTask, type Task } from "../engine/tasks.js";
import { recordBenchmark, type BenchRow } from "./benchmark.js";
import { VERSION } from "../core/runtime.js";
import * as G from "../git/git.js";

/**
 * 3.2 (Step 7): a bench run – the SAME ticket built again with the settings under test, so a token saving is kept only
 * when it is measured on equal work and no quality number got worse (`aiw bench gate`).
 *
 * Equal work:
 *  - every run of a bench starts from the same frozen commit of each repository's base branch (data.bench.base);
 *  - the questions are answered the same way: the answers recorded for the ticket (or by the first run of the bench)
 *    first, else the recommended (first) option – never a person, so no run waits;
 *  - the plan is approved by policy "bench".
 * Isolated: own item (source "bench", ref KEY~label), own branches bench/<run>/<label>/<KEY>, never pushed (the playbook has
 * no publish step and the lead's hooks refuse git push), no message to Teams or anywhere else (notify/router.ts
 * isBenchItem), no Jira write. At the end the result is recorded in `benchmarks` and the worktrees and branches are removed.
 */

export const BENCH_PLAYBOOK = "dev-claude-bench";

export interface BenchAnswer { question: string; answer: string; from: "recorded" | "recommended" | "default" }

const words = (s: string) => new Set(String(s ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2));
function overlap(a: string, b: string): number {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

/**
 * Answers for the questions a bench run's lead asked: a recorded answer to a similar question first (two runs of a bench
 * get the same answers), else the first option (the lead lists its recommended option first), else a fixed default that
 * tells the lead to choose what fits the code and say so.
 */
export function benchAnswers(asked: { question: string; options?: string[] }[], recorded: { question: string; answer: string }[]): BenchAnswer[] {
  return asked.map((q) => {
    let best: { a: string; s: number } | undefined;
    for (const r of recorded) { const s = overlap(q.question, r.question); if (s >= 0.6 && (!best || s > best.s)) best = { a: r.answer, s }; }
    if (best) return { question: q.question, answer: best.a, from: "recorded" as const };
    const first = (q.options ?? []).map((o) => String(o ?? "").replace(/\s*⭐.*$/, "").trim()).find(Boolean);
    if (first) return { question: q.question, answer: first, from: "recommended" as const };
    return { question: q.question, answer: "No answer is available in this run: choose what fits the existing code best and record the assumption in the design document.", from: "default" as const };
  });
}

/** Recorded answers of a ticket's earlier work (its clarifications), as question → answer pairs. */
export function recordedAnswers(t: Pick<Task, "data"> | undefined): { question: string; answer: string }[] {
  const out: { question: string; answer: string }[] = [];
  for (const c of (t?.data?.clarifications ?? []) as any[]) {
    const qs: string[] = Array.isArray(c.questions) ? c.questions.map((q: any) => (typeof q === "string" ? q : q?.question)).filter(Boolean) : [];
    const answer = String(c.answer ?? c.reply ?? "").trim();
    if (!answer) continue;
    // one reply may answer several numbered questions: keep it for each (the lead reads the whole reply)
    for (const q of qs.length ? qs : ["(any)"]) out.push({ question: q, answer });
  }
  return out;
}

/** The newest task for a Jira key that is not itself a bench run (the source of the ticket text and answers). */
export function sourceTask(key: string): Task | undefined {
  const rows = db().prepare("SELECT id FROM tasks WHERE kind != 'part' AND (source_ref = ? OR json_extract(data,'$.ticket.key') = ?) AND source != 'bench' ORDER BY created_at DESC").all(key, key) as any[];
  for (const r of rows) { const t = getTask(r.id); if (t?.data?.ticket) return t; }
  return rows.length ? getTask(rows[0].id) : undefined;
}

/** The current commit of each repository's base branch for the projects that share the ticket's Jira key or group. */
export function frozenBases(projectId: string, resolve: (dir: string, branch: string) => { sha: string } = G.resolveBase): Record<string, string> {
  const all = loadProjects();
  const me = all.find((p) => p.id === projectId);
  const peers = all.filter((p) => p.id === projectId || (me?.group && p.group === me.group));
  const out: Record<string, string> = {};
  for (const p of peers) {
    try { out[p.id] = resolve(p.local.path, p.github?.baseBranch ?? "main").sha; } catch { /* repository not available here */ }
  }
  return out;
}

export interface StartBenchOpts {
  label: string;
  /** another bench run of the same ticket: its frozen bases and answers are reused (fair comparison) */
  sameAs?: string;
  runId?: string;
  efficiency?: Partial<EfficiencySettings>;
}

/** Create a bench run of a ticket. It is triaged and run by the service like any item, but in isolation (see above). */
export function startBench(key: string, opts: StartBenchOpts): { runId: string; task: Task } {
  const label = String(opts.label ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12);
  if (!label) throw new Error("A bench run needs a label (e.g. A or B).");
  const src = sourceTask(key);
  if (!src) throw new Error(`No ticket ${key} is known here yet – it has to arrive from Jira first (assign it, then wait for the next check).`);
  const runId = opts.runId ?? newId("bench");
  const ref = `${key}~${label}`;
  if (db().prepare("SELECT 1 FROM tasks WHERE source='bench' AND source_ref=? AND state NOT IN ('DONE','CANCELLED','FAILED')").get(ref))
    throw new Error(`A bench run ${ref} is still running.`);
  let base: Record<string, string>; let answers = recordedAnswers(src);
  const twin = opts.sameAs ? db().prepare("SELECT id FROM tasks WHERE source='bench' AND json_extract(data,'$.bench.runId')=? ORDER BY created_at DESC").get(opts.sameAs) as any : undefined;
  if (opts.sameAs && !twin) throw new Error(`No bench run ${opts.sameAs}.`);
  if (twin) {
    const t = getTask(twin.id)!;
    base = t.data.bench.base;
    // the first run's answers (recorded and auto) are the second run's answers
    answers = [...recordedAnswers(t), ...(t.data.bench.answers ?? [])];
  } else base = frozenBases(src.project_id);
  const bench = { runId, label, of: key, sourceId: src.id, base, answers, efficiency: opts.efficiency ?? {}, startedAt: nowIso(), asked: 0 };
  const t = createTask({
    projectId: src.project_id, source: "bench", sourceId: `bench:${runId}:${label}:${key}`, sourceRef: ref, title: src.title ?? key, kind: src.kind,
    role: src.role ?? undefined, priority: 4, state: "DETECTED",
    data: { ticket: src.data.ticket, ...(src.data.triage ? { triage: src.data.triage } : {}), bench, userStarted: true },
  });
  audit("user", "bench.started", t.id, { runId, label, key, sameAs: opts.sameAs, efficiency: opts.efficiency ?? {} });
  return { runId, task: t };
}

/** Criteria with evidence from a test or check that ran (a claim, "not run" or a gap is not proven). */
export function provenCriteria(criteria: any[]): { total: number; proven: number } {
  const list = Array.isArray(criteria) ? criteria : [];
  const proven = list.filter((c) => {
    const e = String(c?.evidence ?? c?.proof ?? "");
    return /\b(pass(ed|es)?|green|✓|ran|\d+\/\d+)\b/i.test(e) && !/\b(not (run|tested|verified)|unverified|skipped|gap|failed)\b/i.test(e);
  }).length;
  return { total: list.length, proven };
}

/** The benchmark row of a finished bench run: real tokens (transcripts + the steps' agents) and the quality of the result. */
export function benchRow(lead: Task): BenchRow {
  const parts = partsOf(lead.id);
  const ids = [lead.id, ...parts.map((p) => p.id)];
  const ph = ids.map(() => "?").join(",");
  const usage = lead.data.lead?.usage ?? {};
  // agents the steps ran themselves (final checks' fixes, the reporter, the integration reviewer) – the lead's own turns
  // are in the transcript usage already
  const other = db().prepare(`SELECT COALESCE(SUM(tokens_in),0) AS tin, COALESCE(SUM(tokens_out),0) AS tout, COUNT(*) AS n FROM steps WHERE task_id IN (${ph}) AND COALESCE(agent,'') NOT IN ('lead','')`).get(...ids) as any;
  const cost = db().prepare(`SELECT COALESCE(SUM(cost_usd),0) AS c FROM tasks WHERE id IN (${ph})`).get(...ids) as any;
  const fixRounds = (db().prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action='build.fix_round' AND target IN (${ph})`).get(...ids) as any).n;
  const changed = parts.filter((p) => p.data.finalChecks || p.playbook === "claude-part-finish");
  const finalGreen = changed.length > 0 && changed.every((p) => !!p.data.finalChecks?.passed);
  const c = provenCriteria(lead.data.criteriaEvidence ?? lead.data.leadResult?.criteria ?? []);
  const b = lead.data.bench ?? {};
  return {
    runId: b.runId, ticket: b.of ?? lead.source_ref ?? lead.id, version: VERSION,
    freshIn: null, cacheRead: null, tokensOut: Number(usage.out ?? 0) + Number(other.tout ?? 0) || null,
    costUsd: Number(cost.c ?? 0),
    questions: Number(b.asked ?? 0),
    reviewRounds: null, ciFirstGreen: finalGreen && fixRounds === 0, prAcceptedUnchanged: null,
    tokensRead: Number(usage.tokensIn ?? 0) + Number(other.tin ?? 0),
    calls: Number(usage.calls ?? 0) + Number(other.n ?? 0),
    peakContext: Number(usage.peakContext ?? 0) || null,
    criteriaTotal: c.total, criteriaProven: c.proven,
    finalGreen, fixRounds: Number(fixRounds), gaps: (lead.data.leadResult?.gaps ?? []).length,
    settings: JSON.stringify(b.efficiency ?? {}),
    notes: truncate(`${b.label ?? ""} ${lead.source_ref ?? ""} base ${Object.entries(b.base ?? {}).map(([k, v]) => `${k}@${String(v).slice(0, 8)}`).join(" ")}${lead.state === "FAILED" ? " (failed)" : ""}`, 500),
  };
}

/** Remove a bench run's worktrees and its local bench/ branches (never pushed). */
export function cleanBench(lead: Task): string[] {
  const done: string[] = [];
  for (const p of partsOf(lead.id)) {
    const pr = getProject(p.project_id);
    if (!pr) continue;
    try { if (p.worktree) G.removeWorktree(pr.local.path, p.worktree); } catch { /* best effort */ }
    if (p.branch && p.branch.startsWith("bench/")) G.git(pr.local.path, ["branch", "-D", p.branch], { allowFail: true });
    updateTask(p.id, { worktree: null });
    done.push(p.project_id);
  }
  return done;
}

/** The last step of a bench run: record the row, clean up, and end the run (parts too). */
export function collectBench(lead: Task): BenchRow {
  const row = benchRow(lead);
  recordBenchmark(row);
  if (!loadSettings().bench?.keepWorktrees) cleanBench(lead);
  for (const p of partsOf(lead.id)) { try { if (!["DONE", "CANCELLED"].includes(p.state)) transition(p.id, "DONE", "bench run recorded"); } catch { /* already ended */ } }
  mergeData(lead.id, { bench: { ...lead.data.bench, finishedAt: nowIso(), row } });
  audit("service", "bench.recorded", lead.id, { runId: row.runId, tokensRead: row.tokensRead, criteria: `${row.criteriaProven}/${row.criteriaTotal}`, finalGreen: row.finalGreen });
  return row;
}
