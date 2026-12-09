import type { DatabaseSync } from "node:sqlite";
import { db } from "../core/db.js";
import { nowIso, newId } from "../core/util.js";

/**
 * Phase 0.5 (5.30): measure first. A baseline from the recorded `steps` rows, benchmark runs of chosen past tickets
 * (re-run on throwaway local branches, never pushed, no Teams or Jira writes) stored in `benchmarks`, and a
 * comparison between two runs so every later change can prove it kept or improved cost and accuracy.
 */

// ------------------------------------------------------------------ baseline from the steps table

export interface UsageGroup {
  key: string;            // step name or agent
  runs: number;
  tokensIn: number;       // total input as recorded (fresh + cache mixed in older rows)
  freshIn: number;        // only rows where the split was recorded
  cacheRead: number;
  cacheWrite: number;
  splitRuns: number;      // how many runs have the fresh / cache split filled
  tokensOut: number;
  cost: number;
  avgIn: number;
  avgOut: number;
  avgCost: number;
}

export interface CostlyStep { stepId: number; name: string; agent: string | null; ticket: string; taskId: string; tokensIn: number; tokensOut: number; cost: number }

export interface BaselineReport {
  totals: { runs: number; tokensIn: number; tokensOut: number; cost: number };
  byStep: UsageGroup[];
  byAgent: UsageGroup[];
  top: CostlyStep[];
}

interface Row { id: number; task_id: string; name: string; agent: string | null; tokens_in: number | null; tokens_out: number | null; cost_usd: number | null;
  fresh_in: number | null; cache_read: number | null; cache_write: number | null; source_ref: string | null; ticket_key: string | null }

function group(rows: Row[], keyOf: (r: Row) => string): UsageGroup[] {
  const m = new Map<string, UsageGroup>();
  for (const r of rows) {
    const key = keyOf(r);
    const g = m.get(key) ?? { key, runs: 0, tokensIn: 0, freshIn: 0, cacheRead: 0, cacheWrite: 0, splitRuns: 0, tokensOut: 0, cost: 0, avgIn: 0, avgOut: 0, avgCost: 0 };
    g.runs++;
    g.tokensIn += r.tokens_in ?? 0;
    g.tokensOut += r.tokens_out ?? 0;
    g.cost += r.cost_usd ?? 0;
    const f = r.fresh_in ?? 0, cr = r.cache_read ?? 0, cw = r.cache_write ?? 0;
    if (f || cr || cw) { g.splitRuns++; g.freshIn += f; g.cacheRead += cr; g.cacheWrite += cw; }
    m.set(key, g);
  }
  const out = [...m.values()];
  for (const g of out) { g.avgIn = Math.round(g.tokensIn / g.runs); g.avgOut = Math.round(g.tokensOut / g.runs); g.avgCost = g.cost / g.runs; }
  return out.sort((a, b) => b.cost - a.cost || b.tokensIn - a.tokensIn);
}

const ticketOf = (r: Row): string => r.ticket_key || (r.source_ref ?? "").split("@")[0] || r.task_id;

/** Cost and token use by step name and by agent, plus the 10 costliest single steps with their ticket. */
export function baselineReport(d: DatabaseSync = db(), opts: { since?: string; limit?: number } = {}): BaselineReport {
  const since = opts.since ?? null;
  const rows = d.prepare(`SELECT s.id, s.task_id, s.name, s.agent, s.tokens_in, s.tokens_out, s.cost_usd, s.fresh_in, s.cache_read, s.cache_write,
      t.source_ref, json_extract(t.data, '$.ticket.key') AS ticket_key
    FROM steps s LEFT JOIN tasks t ON t.id = s.task_id
    WHERE (s.tokens_in > 0 OR s.tokens_out > 0 OR s.cost_usd > 0) AND (? IS NULL OR s.started_at >= ?)`)
    .all(since, since) as unknown as Row[];
  const top = [...rows]
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || (b.tokens_in ?? 0) - (a.tokens_in ?? 0))
    .slice(0, opts.limit ?? 10)
    .map((r) => ({ stepId: r.id, name: r.name, agent: r.agent, ticket: ticketOf(r), taskId: r.task_id, tokensIn: r.tokens_in ?? 0, tokensOut: r.tokens_out ?? 0, cost: r.cost_usd ?? 0 }));
  return {
    totals: {
      runs: rows.length,
      tokensIn: rows.reduce((s, r) => s + (r.tokens_in ?? 0), 0),
      tokensOut: rows.reduce((s, r) => s + (r.tokens_out ?? 0), 0),
      cost: rows.reduce((s, r) => s + (r.cost_usd ?? 0), 0),
    },
    byStep: group(rows, (r) => r.name),
    byAgent: group(rows, (r) => r.agent || "(none)"),
    top,
  };
}

// ------------------------------------------------------------------ text rendering

/** 1234567 -> "1.2M", 45200 -> "45k". */
export function fmtTokens(n: number): string {
  const a = Math.abs(n), sign = n < 0 ? "-" : "";
  if (a >= 1_000_000) return `${sign}${(a / 1_000_000).toFixed(1)}M`;
  if (a >= 1_000) return `${sign}${Math.round(a / 1_000)}k`;
  return `${sign}${a}`;
}
export const fmtUsd = (n: number): string => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;

function table(head: string[], rows: string[][]): string {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ").trimEnd();
  return [line(head), ...rows.map(line)].join("\n");
}

function groupTable(title: string, first: string, gs: UsageGroup[]): string {
  const rows = gs.map((g) => [
    g.key, String(g.runs), fmtTokens(g.tokensIn),
    g.splitRuns ? `${fmtTokens(g.freshIn)}/${fmtTokens(g.cacheRead)}/${fmtTokens(g.cacheWrite)}` : "-",
    fmtTokens(g.tokensOut), fmtUsd(g.cost), fmtTokens(g.avgIn), fmtUsd(g.avgCost),
  ]);
  return `${title}\n${table([first, "Runs", "In", "Fresh/cache read/write", "Out", "Cost", "Avg in", "Avg cost"], rows)}`;
}

/** Short plain-text tables for the terminal or a Teams "details" reply. */
export function renderBaseline(r: BaselineReport): string {
  if (!r.totals.runs) return "No recorded steps yet, so there is no baseline.";
  return [
    `Baseline: ${r.totals.runs} step runs, ${fmtTokens(r.totals.tokensIn)} in, ${fmtTokens(r.totals.tokensOut)} out, ${fmtUsd(r.totals.cost)}.`,
    groupTable("By step", "Step", r.byStep),
    groupTable("By agent", "Agent", r.byAgent),
    `Costliest steps\n${table(["Step", "Ticket", "In", "Out", "Cost"], r.top.map((t) => [t.name, t.ticket, fmtTokens(t.tokensIn), fmtTokens(t.tokensOut), fmtUsd(t.cost)]))}`,
  ].join("\n\n");
}

// ------------------------------------------------------------------ benchmark rows

export interface BenchRow {
  runId: string;
  ticket: string;
  version: string;
  freshIn?: number | null;
  cacheRead?: number | null;
  tokensOut?: number | null;
  costUsd?: number | null;
  questions?: number | null;
  reviewRounds?: number | null;
  ciFirstGreen?: boolean | number | null;
  prAcceptedUnchanged?: boolean | number | null;
  /** 3.2: what the model really read (lead + helpers, from the transcripts), its calls and the biggest context */
  tokensRead?: number | null;
  calls?: number | null;
  peakContext?: number | null;
  /** 3.2 quality: acceptance criteria, how many have evidence from a test that ran, all final checks green, fix rounds, gaps */
  criteriaTotal?: number | null;
  criteriaProven?: number | null;
  finalGreen?: boolean | number | null;
  fixRounds?: number | null;
  gaps?: number | null;
  /** the settings under test (JSON) */
  settings?: string | null;
  notes?: string | null;
  createdAt?: string;
}

const b2i = (v: boolean | number | null | undefined): number | null => (v === null || v === undefined ? null : v ? 1 : 0);

/** Insert or replace one ticket result of a benchmark run. */
export function recordBenchmark(row: BenchRow, d: DatabaseSync = db()): void {
  d.prepare(`INSERT OR REPLACE INTO benchmarks (run_id, ticket, version, fresh_in, cache_read, tokens_out, cost_usd, questions, review_rounds,
      ci_first_green, pr_accepted_unchanged, notes, created_at, tokens_read, calls, peak_context, criteria_total, criteria_proven, final_green,
      fix_rounds, gaps, settings) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.runId, row.ticket, row.version, row.freshIn ?? null, row.cacheRead ?? null, row.tokensOut ?? null, row.costUsd ?? null,
      row.questions ?? null, row.reviewRounds ?? null, b2i(row.ciFirstGreen), b2i(row.prAcceptedUnchanged), row.notes ?? null, row.createdAt ?? nowIso(),
      row.tokensRead ?? null, row.calls ?? null, row.peakContext ?? null, row.criteriaTotal ?? null, row.criteriaProven ?? null, b2i(row.finalGreen),
      row.fixRounds ?? null, row.gaps ?? null, row.settings ?? null);
}

/** Your once-per-ticket mark: would the PR be accepted unchanged. */
export function markAccepted(runId: string, ticket: string, accepted: boolean, d: DatabaseSync = db()): boolean {
  return Number(d.prepare("UPDATE benchmarks SET pr_accepted_unchanged=? WHERE run_id=? AND ticket=?").run(accepted ? 1 : 0, runId, ticket).changes) > 0;
}

interface DbBench { run_id: string; ticket: string; version: string; fresh_in: number | null; cache_read: number | null; tokens_out: number | null; cost_usd: number | null;
  questions: number | null; review_rounds: number | null; ci_first_green: number | null; pr_accepted_unchanged: number | null; notes: string | null; created_at: string;
  tokens_read?: number | null; calls?: number | null; peak_context?: number | null; criteria_total?: number | null; criteria_proven?: number | null;
  final_green?: number | null; fix_rounds?: number | null; gaps?: number | null; settings?: string | null }

export function benchmarkRows(runId: string, d: DatabaseSync = db()): BenchRow[] {
  return (d.prepare("SELECT * FROM benchmarks WHERE run_id=? ORDER BY ticket").all(runId) as unknown as DbBench[]).map((r) => ({
    runId: r.run_id, ticket: r.ticket, version: r.version, freshIn: r.fresh_in, cacheRead: r.cache_read, tokensOut: r.tokens_out, costUsd: r.cost_usd,
    questions: r.questions, reviewRounds: r.review_rounds, ciFirstGreen: r.ci_first_green, prAcceptedUnchanged: r.pr_accepted_unchanged, notes: r.notes, createdAt: r.created_at,
    tokensRead: r.tokens_read ?? null, calls: r.calls ?? null, peakContext: r.peak_context ?? null, criteriaTotal: r.criteria_total ?? null,
    criteriaProven: r.criteria_proven ?? null, finalGreen: r.final_green ?? null, fixRounds: r.fix_rounds ?? null, gaps: r.gaps ?? null, settings: r.settings ?? null,
  }));
}

/** Benchmark runs, newest first. */
export function listBenchmarkRuns(d: DatabaseSync = db()): { runId: string; version: string; tickets: number; cost: number; createdAt: string }[] {
  return (d.prepare(`SELECT run_id, MAX(version) AS version, COUNT(*) AS tickets, COALESCE(SUM(cost_usd),0) AS cost, MIN(created_at) AS created_at
      FROM benchmarks GROUP BY run_id ORDER BY created_at DESC`).all() as any[])
    .map((r) => ({ runId: r.run_id, version: r.version, tickets: Number(r.tickets), cost: Number(r.cost), createdAt: r.created_at }));
}

// ------------------------------------------------------------------ compare two runs

export const METRICS = ["costUsd", "freshIn", "cacheRead", "tokensOut", "questions", "reviewRounds", "ciFirstGreen", "prAcceptedUnchanged",
  "tokensRead", "calls", "peakContext", "criteriaProven", "finalGreen", "fixRounds", "gaps"] as const;
export type Metric = typeof METRICS[number];
/** Lower is better for these; higher is better for the rest. */
const LOWER_BETTER: ReadonlySet<Metric> = new Set<Metric>(["costUsd", "freshIn", "cacheRead", "tokensOut", "questions", "reviewRounds",
  "tokensRead", "calls", "peakContext", "fixRounds", "gaps"]);

export type Deltas = Record<Metric, number | null>;
export interface TicketDelta { ticket: string; a?: BenchRow; b?: BenchRow; delta: Deltas; worse: Metric[] }
export interface RunComparison { runA: string; runB: string; tickets: TicketDelta[]; totalA: Deltas; totalB: Deltas; total: Deltas; worse: Metric[] }

const val = (r: BenchRow | undefined, m: Metric): number | null => {
  const v = r?.[m];
  return v === null || v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v;
};

function worseOf(d: Deltas): Metric[] {
  return METRICS.filter((m) => d[m] !== null && Math.abs(d[m]!) > 1e-9 && (LOWER_BETTER.has(m) ? d[m]! > 0 : d[m]! < 0));
}

/** Per ticket and total deltas (B minus A) for cost and accuracy fields. Totals use only tickets where both runs have the value. */
export function compareRuns(runA: string, runB: string, d: DatabaseSync = db()): RunComparison {
  const A = new Map(benchmarkRows(runA, d).map((r) => [r.ticket, r]));
  const B = new Map(benchmarkRows(runB, d).map((r) => [r.ticket, r]));
  const tickets = [...new Set([...A.keys(), ...B.keys()])].sort();
  const empty = (): Deltas => Object.fromEntries(METRICS.map((m) => [m, null])) as Deltas;
  const totalA = empty(), totalB = empty();
  const out: TicketDelta[] = tickets.map((t) => {
    const a = A.get(t), b = B.get(t);
    const delta = empty();
    for (const m of METRICS) {
      const va = val(a, m), vb = val(b, m);
      if (va !== null && vb !== null) {
        delta[m] = vb - va;
        totalA[m] = (totalA[m] ?? 0) + va;
        totalB[m] = (totalB[m] ?? 0) + vb;
      }
    }
    return { ticket: t, a, b, delta, worse: worseOf(delta) };
  });
  const total = empty();
  for (const m of METRICS) if (totalA[m] !== null && totalB[m] !== null) total[m] = totalB[m]! - totalA[m]!;
  return { runA, runB, tickets: out, totalA, totalB, total, worse: worseOf(total) };
}

const LABEL: Record<Metric, string> = { costUsd: "Cost", freshIn: "Fresh input", cacheRead: "Cache read", tokensOut: "Output", questions: "Questions",
  reviewRounds: "Review rounds", ciFirstGreen: "Checks green first time", prAcceptedUnchanged: "PR accepted unchanged",
  tokensRead: "Tokens read", calls: "Calls", peakContext: "Peak context", criteriaProven: "Criteria proven", finalGreen: "Final checks green",
  fixRounds: "Fix rounds", gaps: "Gaps" };

function fmtDelta(m: Metric, v: number | null): string {
  if (v === null) return "-";
  if (m === "costUsd") return v >= 0 ? `+${fmtUsd(v)}` : fmtUsd(v);
  const s = v > 0 ? "+" : "";
  if (m === "freshIn" || m === "cacheRead" || m === "tokensOut") return s + fmtTokens(v);
  return s + String(v);
}

export function renderComparison(c: RunComparison): string {
  // 3.2: tokens read (lead + helpers) and the quality of the result come first when a run has them
  const rich = c.tickets.some((t) => t.a?.tokensRead != null || t.b?.tokensRead != null);
  const head = rich ? ["Ticket", "Tokens read", "Calls", "Peak ctx", "Cost", "Criteria", "Final green", "Fix rounds", "Gaps", "Questions"]
    : ["Ticket", "Cost", "Fresh in", "Out", "Questions", "Reviews", "Green 1st", "Accepted"];
  const cols: Metric[] = rich ? ["tokensRead", "calls", "peakContext", "costUsd", "criteriaProven", "finalGreen", "fixRounds", "gaps", "questions"]
    : ["costUsd", "freshIn", "tokensOut", "questions", "reviewRounds", "ciFirstGreen", "prAcceptedUnchanged"];
  const rows = c.tickets.map((t) => [t.ticket + (!t.a ? " (new)" : !t.b ? " (missing)" : ""), ...cols.map((m) => fmtDelta(m, t.delta[m]))]);
  rows.push(["Total", ...cols.map((m) => fmtDelta(m, c.total[m]))]);
  const verdict = c.worse.length ? `Worse than ${c.runA} on: ${c.worse.map((m) => LABEL[m].toLowerCase()).join(", ")}.` : `At least as good as ${c.runA}.`;
  return `${c.runB} compared with ${c.runA}\n${table(head, rows)}\n${verdict}`;
}

// ------------------------------------------------------------------ quality gate for savings (§8 "Quality gate", §9.1.8)

/**
 * Accuracy and cost of one setting, measured on the same sample. Every field is optional; only fields both sides have
 * are compared. Rates are 0..1. Cost is judged per finished task, not per call.
 */
export interface AccuracySummary {
  tickets?: number;
  /** total cost of the sample (USD); with `tickets` it gives the cost per finished task */
  costUsd?: number;
  /** average questions asked per ticket (lower is better) */
  questions?: number;
  /** average review rounds per ticket (lower is better) */
  reviewRounds?: number;
  /** share of tickets whose checks were green the first time */
  ciFirstGreen?: number;
  /** share of PRs accepted unchanged */
  prAcceptedUnchanged?: number;
  /** share of review passes (plan or code review said pass first time) */
  reviewPassRate?: number;
  /** replay or eval accuracy for a classifier / single-call agent (§9.1.8) */
  evalAccuracy?: number;
  /** 3.2: share of acceptance criteria proven by a test or check that ran (higher is better) */
  criteriaProven?: number;
  /** 3.2: share of runs whose final checks all passed (higher is better) */
  finalGreen?: number;
  /** 3.2: average fix rounds of the final checks (lower is better) */
  fixRounds?: number;
  /** 3.2: average gaps the result admits (lower is better) */
  gaps?: number;
  /** 3.2: total tokens read (lead + helpers) – with costUsd it decides "cheaper" */
  tokensRead?: number;
}

const ACC_LOWER_BETTER = ["questions", "reviewRounds", "fixRounds", "gaps"] as const;
const ACC_HIGHER_BETTER = ["ciFirstGreen", "prAcceptedUnchanged", "reviewPassRate", "evalAccuracy", "criteriaProven", "finalGreen"] as const;
type AccField = typeof ACC_LOWER_BETTER[number] | typeof ACC_HIGHER_BETTER[number];
const ACC_LABEL: Record<AccField, string> = { questions: "questions", reviewRounds: "review rounds", ciFirstGreen: "checks green first time",
  prAcceptedUnchanged: "PRs accepted unchanged", reviewPassRate: "review pass rate", evalAccuracy: "eval accuracy",
  criteriaProven: "criteria proven", finalGreen: "final checks green", fixRounds: "fix rounds", gaps: "gaps" };

/** The accuracy summary of benchmark rows (averages and rates over the rows that have each value). */
export function accuracyOf(rows: BenchRow[]): AccuracySummary {
  const avg = (m: Metric): number | undefined => {
    const v = rows.map((r) => val(r, m)).filter((x): x is number => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : undefined;
  };
  const costs = rows.map((r) => r.costUsd).filter((x): x is number => typeof x === "number");
  return {
    tickets: rows.length,
    costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : undefined,
    questions: avg("questions"),
    reviewRounds: avg("reviewRounds"),
    ciFirstGreen: avg("ciFirstGreen"),
    prAcceptedUnchanged: avg("prAcceptedUnchanged"),
    // 3.2: proven share over all criteria of the sample; final green, fix rounds and gaps as averages (left out when unknown)
    ...defined({
    criteriaProven: (() => {
      const r = rows.filter((x) => typeof x.criteriaTotal === "number" && x.criteriaTotal! > 0 && typeof x.criteriaProven === "number");
      return r.length ? r.reduce((a, x) => a + x.criteriaProven!, 0) / r.reduce((a, x) => a + x.criteriaTotal!, 0) : undefined;
    })(),
    finalGreen: avg("finalGreen"),
    fixRounds: avg("fixRounds"),
    gaps: avg("gaps"),
    tokensRead: (() => { const v = rows.map((x) => x.tokensRead).filter((x): x is number => typeof x === "number"); return v.length ? v.reduce((a, b) => a + b, 0) : undefined; })(),
    }),
  };
}

/** The fields of an object that have a value (3.2 quality fields are left out of older summaries). */
function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export interface SavingVerdict {
  /** keep the cheaper setting: it is cheaper AND no accuracy field is lower */
  keep: boolean;
  cheaper: boolean | null;
  /** cost per finished task, before and after (null when unknown) */
  costPerTask: { before: number | null; after: number | null };
  worse: string[];
  compared: string[];
  text: string;
}

const EPS = 1e-9;

/**
 * The quality gate: a cheaper setting (lower effort, Haiku instead of Sonnet, batch, advisor) is kept only if no
 * accuracy field measured on both sides is lower. At least one accuracy field must be measured – a saving with no
 * accuracy evidence is not kept. Pure.
 */
export function acceptSaving(before: AccuracySummary, after: AccuracySummary): SavingVerdict {
  const per = (s: AccuracySummary): number | null =>
    typeof s.costUsd === "number" ? (s.tickets && s.tickets > 0 ? s.costUsd / s.tickets : s.costUsd) : null;
  const cb = per(before), ca = per(after);
  const cheaper = cb === null || ca === null ? null : ca < cb - EPS;
  const worse: string[] = [], compared: string[] = [];
  const has = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  for (const f of ACC_LOWER_BETTER) {
    if (!has(before[f]) || !has(after[f])) continue;
    compared.push(ACC_LABEL[f]);
    if (after[f]! > before[f]! + EPS) worse.push(ACC_LABEL[f]);
  }
  for (const f of ACC_HIGHER_BETTER) {
    if (!has(before[f]) || !has(after[f])) continue;
    compared.push(ACC_LABEL[f]);
    if (after[f]! < before[f]! - EPS) worse.push(ACC_LABEL[f]);
  }
  const keep = !!cheaper && compared.length > 0 && worse.length === 0;
  const money = cb !== null && ca !== null ? ` (${fmtUsd(cb)} → ${fmtUsd(ca)} per task)` : "";
  const text = !compared.length ? "Not kept: no accuracy was measured on both sides."
    : worse.length ? `Not kept: ${worse.join(", ")} got worse.`
    : cheaper === null ? "Not kept: the cost was not measured on both sides."
    : !cheaper ? `Not kept: it is not cheaper${money}.`
    : `Kept: cheaper${money} and ${compared.join(", ")} held.`;
  return { keep, cheaper, costPerTask: { before: cb, after: ca }, worse, compared, text };
}

/** The gate over two recorded benchmark runs (same tickets): A = current setting, B = the cheaper one. */
export function acceptSavingRuns(runA: string, runB: string, d: DatabaseSync = db()): SavingVerdict {
  const A = benchmarkRows(runA, d), B = benchmarkRows(runB, d);
  const common = new Set(A.map((r) => r.ticket).filter((t) => B.some((b) => b.ticket === t)));
  return acceptSaving(accuracyOf(A.filter((r) => common.has(r.ticket))), accuracyOf(B.filter((r) => common.has(r.ticket))));
}

// ------------------------------------------------------------------ plan and run

export interface BenchPlan { tickets: string[]; rules: string[]; text: string }

/** What a benchmark run will do, shown before it starts. */
export function benchmarkPlan(tickets: string[]): BenchPlan {
  const rules = [
    "Each ticket runs on a new local branch that is thrown away afterwards.",
    "Nothing is pushed and no pull request is opened.",
    "Nothing is posted to Teams and nothing is changed in Jira.",
    "Cost (fresh input, cache read, output, dollars) and accuracy (questions, review rounds, checks green first time, PR accepted unchanged) are recorded.",
  ];
  const text = tickets.length
    ? [`Benchmark of ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}: ${tickets.join(", ")}.`, ...rules.map((r) => `- ${r}`)].join("\n")
    : "No tickets chosen for the benchmark.";
  return { tickets: [...tickets], rules, text };
}

/** What one isolated ticket run returns. Accuracy fields may be left out and marked later. */
export interface IsolatedResult {
  freshIn?: number; cacheRead?: number; tokensOut?: number; costUsd?: number;
  questions?: number; reviewRounds?: number; ciFirstGreen?: boolean; prAcceptedUnchanged?: boolean; notes?: string;
}

export interface BenchDeps {
  /** Runs one ticket on a throwaway local branch: never pushed, no Teams or Jira writes. */
  runTicketIsolated: (ticket: string) => Promise<IsolatedResult>;
  version: string;
  runId?: string;
  db?: DatabaseSync;
  onProgress?: (line: string) => void;
}

export interface BenchRunResult { runId: string; version: string; ok: string[]; failed: { ticket: string; error: string }[]; rows: BenchRow[] }

/** Runs the tickets one after another and records each result; a failed ticket is recorded with a note and does not stop the run. */
export async function runBenchmark(tickets: string[], deps: BenchDeps): Promise<BenchRunResult> {
  const d = deps.db ?? db();
  const runId = deps.runId ?? newId("bench");
  const res: BenchRunResult = { runId, version: deps.version, ok: [], failed: [], rows: [] };
  for (const ticket of tickets) {
    deps.onProgress?.(`Running ${ticket}`);
    let row: BenchRow;
    try {
      const r = await deps.runTicketIsolated(ticket);
      row = { runId, ticket, version: deps.version, ...r, notes: r.notes ?? null };
      res.ok.push(ticket);
    } catch (e) {
      const error = (e as Error)?.message ?? String(e);
      row = { runId, ticket, version: deps.version, notes: `failed: ${error.slice(0, 300)}` };
      res.failed.push({ ticket, error });
    }
    recordBenchmark(row, d);
    res.rows.push(row);
  }
  deps.onProgress?.(`Done: ${res.ok.length} ran, ${res.failed.length} failed.`);
  return res;
}

// ------------------------------------------------------------------ 3.4.5: how a ticket's CI went (R1, R5, R9)

export interface CiStats {
  ticket: string;
  repos: { repo: string; fullRuns: number; failedFullRuns: number; failedOnlyRuns: number; stoppedUnproven: number; ciMinutes: number }[];
  /** pauses of the ticket or its parts, and those that named failing tests */
  pauses: number;
  testPauses: number;
  /** from the first recorded event to the last step end (or now) */
  wallClockHours: number;
  tokensByAgent: { agent: string; tokensIn: number; tokensOut: number }[];
  tokensIn: number;
}

/**
 * 3.4.5: one ticket's CI record from what is already stored (no new runs): the lead's ci_checks per repository (full runs,
 * failing full runs = fix rounds, failed_only runs, runs stopped unproven, minutes), its pauses, wall-clock and tokens
 * per agent. Compare two tickets (before and after a release) with `aiw bench ci <KEY> [<KEY2>]`.
 */
export function ciStats(ticket: string, d: DatabaseSync = db(), now = Date.now()): CiStats {
  const tasks = d.prepare("SELECT id, project_id, source_ref FROM tasks WHERE source_ref = ? OR source_ref LIKE ?").all(ticket, `${ticket}@%`) as { id: string; project_id: string; source_ref: string }[];
  const ids = tasks.map((t) => t.id);
  const repos: CiStats["repos"] = [];
  let first = Infinity, last = 0, pauses = 0, testPauses = 0;
  for (const t of tasks) {
    const rows = d.prepare("SELECT ts, action, details FROM audit_log WHERE target = ? ORDER BY ts").all(t.id) as { ts: string; action: string; details: string | null }[];
    let fullRuns = 0, failedFullRuns = 0, failedOnlyRuns = 0, stopped = 0, minutes = 0;
    for (const r of rows) {
      const at = Date.parse(r.ts);
      if (Number.isFinite(at)) { first = Math.min(first, at); last = Math.max(last, at); }
      let x: any = {};
      try { x = r.details ? JSON.parse(r.details) : {}; } catch { /* not JSON */ }
      if (r.action === "lead.ci_checks") {
        if (x.failedOnly) failedOnlyRuns++;
        else { fullRuns++; if (!x.ok) failedFullRuns++; }
        if (Array.isArray(x.timedOut) && x.timedOut.length) stopped++;
        minutes += Number(x.minutes) || 0;
      }
      if (r.action === "task.transition" && x.to === "PAUSED") { pauses++; if (/tests? fail|stuck/i.test(String(x.note ?? ""))) testPauses++; }
    }
    if (t.source_ref.includes("@")) repos.push({ repo: t.project_id, fullRuns, failedFullRuns, failedOnlyRuns, stoppedUnproven: stopped, ciMinutes: minutes });
  }
  const tokensByAgent: CiStats["tokensByAgent"] = [];
  let tokensIn = 0;
  if (ids.length) {
    const marks = ids.map(() => "?").join(",");
    const agg = d.prepare(`SELECT COALESCE(agent, '(none)') AS agent, SUM(tokens_in) AS i, SUM(tokens_out) AS o, MIN(started_at) AS s, MAX(ended_at) AS e FROM steps WHERE task_id IN (${marks}) GROUP BY COALESCE(agent, '(none)') ORDER BY i DESC`).all(...ids) as { agent: string; i: number; o: number; s: string; e: string }[];
    for (const a of agg) {
      if (a.i || a.o) tokensByAgent.push({ agent: a.agent, tokensIn: a.i ?? 0, tokensOut: a.o ?? 0 });
      tokensIn += a.i ?? 0;
      const s = Date.parse(a.s), e = Date.parse(a.e);
      if (Number.isFinite(s)) first = Math.min(first, s);
      if (Number.isFinite(e)) last = Math.max(last, e);
    }
  }
  const end = last || now;
  return { ticket, repos, pauses, testPauses, wallClockHours: Number.isFinite(first) ? Math.round(((end - first) / 3600_000) * 10) / 10 : 0, tokensByAgent, tokensIn };
}

export function renderCiStats(list: CiStats[]): string {
  return list.map((s) => [
    `${s.ticket}: ${s.wallClockHours} h · ${fmtTokens(s.tokensIn)} tokens read · ${s.pauses} pause${s.pauses === 1 ? "" : "s"} (${s.testPauses} on failing tests)`,
    ...s.repos.map((r) => `  ${r.repo}: ${r.fullRuns} full CI run${r.fullRuns === 1 ? "" : "s"} (${r.failedFullRuns} failing = fix rounds), ${r.failedOnlyRuns} failed-only run${r.failedOnlyRuns === 1 ? "" : "s"}, ${r.stoppedUnproven} stopped unproven, ${r.ciMinutes} CI min`),
    ...(s.tokensByAgent.length ? [`  tokens by agent: ${s.tokensByAgent.slice(0, 8).map((a) => `${a.agent} ${fmtTokens(a.tokensIn)}`).join(" · ")}`] : []),
  ].join("\n")).join("\n\n");
}
