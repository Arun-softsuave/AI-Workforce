import { db } from "../core/db.js";
import { loadSettings, type ProjectConfig, type Size } from "../core/config.js";
import type { Task } from "./tasks.js";
import { effective, chainOf, scopeLabel } from "../policy/directives.js";

/** Budget Guard: token limits per task (by size) and per project per day. */
export interface BudgetCheck { ok: boolean; warn: boolean; reason?: string; used: number; limit: number }

/**
 * 3.3 (E3): budgets for the 3.2 counting. Since 3.2 a ticket's tokens include every helper of the lead (read from the
 * session files), not only the lead's own turns – KAN-127's rerun was at 10.5M billable when the old L budget (1.5M) said
 * "80 % used". Budgets equal to the OLD defaults were never chosen by anyone (they were written into projects.yaml at
 * set-up), so they mean "the default" and get the new one; a budget someone set stays as it is.
 */
export const OLD_DEFAULT_PER_TASK: Record<Size, number> = { S: 150_000, M: 600_000, L: 1_500_000 };
export const OLD_DEFAULT_DAILY = 4_000_000;
export const DEFAULT_PER_TASK: Record<Size, number> = { S: 2_000_000, M: 6_000_000, L: 15_000_000 };
export const DEFAULT_DAILY = 40_000_000;
const isOldDefault = (p: Partial<Record<Size, number>> | undefined) => !!p && (["S", "M", "L"] as Size[]).every((k) => p[k] === OLD_DEFAULT_PER_TASK[k]);

export function taskBudget(project: ProjectConfig, size: string | null): number {
  const s = (size ?? "M") as Size;
  const per = isOldDefault(project.budget.perTaskTokens) ? DEFAULT_PER_TASK : project.budget.perTaskTokens;
  return per[s] ?? per.M;
}

export function dailyBudget(project: ProjectConfig): number {
  return project.budget.dailyTokens === OLD_DEFAULT_DAILY ? DEFAULT_DAILY : project.budget.dailyTokens;
}

/**
 * 3.3 (E3): the budget note from the real numbers – never "80 %" when the numbers say otherwise (KAN-127: "80 % used –
 * 10,491,158 of 1,500,000").
 */
export function budgetNote(ref: string, used: number, limit: number, stops = loadSettings().workflow.stopForBudget): { title: string; body: string } {
  const pct = limit > 0 ? Math.floor((used / limit) * 100) : 0;
  if (used >= limit) return {
    title: `💰 ${ref}: over its token budget`,
    body: `${fmtTokens(used)} of ${fmtTokens(limit)} tokens (${pct}%). ${stops ? "Paused – say resume to allow more." : "I keep going (budget stops are off)."}`,
  };
  return { title: `💰 ${ref}: ${pct}% of its token budget used`, body: `${fmtTokens(used)} of ${fmtTokens(limit)} tokens. ${stops ? "At 100% I pause and ask you." : "I keep going."}` };
}

/**
 * 2.4 (F1): tokens as they are BILLED – fresh input + output at full weight, cache writes at 1.25 and cache reads at 0.1
 * (what they cost). A long Claude session is mostly cache reads; counting them as fresh input made the daily budget
 * look several times used up and cut the parallel slots to 1. Rows without the split count all input as fresh.
 */
export const BILLABLE_SQL = "(CASE WHEN COALESCE(s.fresh_in, 0) + COALESCE(s.cache_read, 0) + COALESCE(s.cache_write, 0) = 0 THEN s.tokens_in "
  + "ELSE COALESCE(s.fresh_in, 0) + 1.25 * COALESCE(s.cache_write, 0) + 0.1 * COALESCE(s.cache_read, 0) END) + s.tokens_out";

export function tokensToday(projectId: string): number {
  const since = new Date(); since.setHours(0, 0, 0, 0);
  const r = db().prepare(
    `SELECT COALESCE(SUM(${BILLABLE_SQL}), 0) AS n FROM steps s JOIN tasks t ON t.id = s.task_id
     WHERE t.project_id = ? AND s.started_at >= ?`,
  ).get(projectId, since.toISOString()) as { n: number };
  return Math.round(r.n);
}

/** One task's billable tokens (its steps rows), for the per-task budget; falls back to the task's raw total. */
export function taskTokens(task: Pick<Task, "id" | "tokens_used">): number {
  try {
    const r = db().prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(${BILLABLE_SQL}), 0) AS n FROM steps s WHERE s.task_id = ?`).get(task.id) as { c: number; n: number };
    return r.c ? Math.round(r.n) : task.tokens_used;
  } catch { return task.tokens_used; }
}

/** Called before every AI step. Pauses at 80% of the task budget (once) and hard-stops at 100% / daily cap. */
export function checkBudget(project: ProjectConfig, task: Task): BudgetCheck {
  // Default: budgets never stop work – the cost is shown in Teams instead (settings.workflow.stopForBudget).
  if (!project?.budget) return { ok: true, warn: false, used: task.tokens_used, limit: Infinity };
  const limit = taskBudget(project, task.size) * (task.data.budgetExtensions ?? 1);
  const used = taskTokens(task);
  // E12: without budget stops (the default) the work never stops – but you are still told once at 80 %
  if (!loadSettings().workflow.stopForBudget) return { ok: true, warn: used >= 0.8 * limit && !task.data.budgetWarned, used, limit };
  const day = tokensToday(project.id);
  if (day >= dailyBudget(project)) return { ok: false, warn: false, used: day, limit: dailyBudget(project), reason: `daily token budget for ${project.id} reached` };
  if (used >= limit) return { ok: false, warn: false, used, limit, reason: "task token budget exhausted" };
  const warn = used >= 0.8 * limit && !task.data.budgetWarned;
  return { ok: true, warn, used, limit };
}

/** 2.6 (G6): the phase a steps row belongs to (by its step name). */
export function phaseOfStep(name: string): string {
  const n = String(name ?? "");
  if (n === "triage") return "triage";
  if (n.startsWith("goldfish")) return "fresh-eyes review";
  if (n === "claude_lead" || n === "claude_setup" || /^(understand|analy|plan|lead_plan|contract|implement|explore|doc_)/.test(n)) return "plan & build";
  if (/^(prepublish|report|claude_handback|self_review|review)/.test(n)) return "final checks";
  if (n.startsWith("integration")) return "integration check";
  if (/^(request_approval|publish|ticket_report|record_memory|close|pr_)/.test(n)) return "publish & report";
  if (n === "lead:fix" || /fix/.test(n)) return "fixes";
  if (n === "lead:chat" || /chat|askdesk|knowledge/.test(n)) return "questions & chat";
  return "other";
}

/** Tokens (billable), cost and minutes per phase for these tasks (a ticket and its repository parts). */
export function phaseCost(taskIds: string[]): { phase: string; tokens: number; cost: number; minutes: number }[] {
  if (!taskIds.length) return [];
  try {
    const rows = db().prepare(`SELECT s.name AS name, ${BILLABLE_SQL} AS tokens, s.cost_usd AS cost, s.started_at AS a, s.ended_at AS b FROM steps s WHERE s.task_id IN (${taskIds.map(() => "?").join(",")})`).all(...taskIds) as any[];
    const by = new Map<string, { tokens: number; cost: number; minutes: number }>();
    for (const r of rows) {
      const p = phaseOfStep(r.name);
      const cur = by.get(p) ?? { tokens: 0, cost: 0, minutes: 0 };
      cur.tokens += Number(r.tokens) || 0; cur.cost += Number(r.cost) || 0;
      if (r.a && r.b) cur.minutes += Math.max(0, (Date.parse(r.b) - Date.parse(r.a)) / 60_000);
      by.set(p, cur);
    }
    const order = ["triage", "plan & build", "fresh-eyes review", "final checks", "integration check", "publish & report", "fixes", "questions & chat", "other"];
    return order.filter((p) => by.has(p)).map((p) => ({ phase: p, tokens: Math.round(by.get(p)!.tokens), cost: Math.round(by.get(p)!.cost * 100) / 100, minutes: Math.round(by.get(p)!.minutes) }));
  } catch { return []; }
}

export interface CostRow { scope: string; tasks: number; tokens: number; cost: number }

export function costReport(days = 7): { byProject: CostRow[]; byDay: CostRow[]; topTasks: CostRow[] } {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const q = (sql: string) => db().prepare(sql).all(since) as unknown as CostRow[];
  return {
    byProject: q(`SELECT t.project_id AS scope, COUNT(DISTINCT t.id) AS tasks, SUM(s.tokens_in+s.tokens_out) AS tokens, ROUND(SUM(s.cost_usd),4) AS cost
                  FROM steps s JOIN tasks t ON t.id=s.task_id WHERE s.started_at >= ? GROUP BY t.project_id ORDER BY tokens DESC`),
    byDay: q(`SELECT substr(s.started_at,1,10) AS scope, COUNT(DISTINCT s.task_id) AS tasks, SUM(s.tokens_in+s.tokens_out) AS tokens, ROUND(SUM(s.cost_usd),4) AS cost
              FROM steps s WHERE s.started_at >= ? GROUP BY scope ORDER BY scope DESC`),
    topTasks: q(`SELECT COALESCE(t.source_ref, t.id) AS scope, 1 AS tasks, t.tokens_used AS tokens, ROUND(t.cost_usd,4) AS cost
                 FROM tasks t WHERE t.created_at >= ? ORDER BY t.tokens_used DESC LIMIT 10`),
  };
}

// ---------------------------------------------------------------------------------------------
// Budgets per item, per scope (batch / epic / sprint) and per day, with the 80% warning (§9).

export type BudgetState = "ok" | "warn" | "over";
export interface BudgetLine { scope: "item" | "batch" | "epic" | "sprint" | "day"; id: string; label: string; used: number; limit: number; state: BudgetState; text: string }

export const WARN_AT = 0.8;

export function budgetState(used: number, limit: number): BudgetState {
  if (!Number.isFinite(limit) || limit <= 0) return "ok";
  return used >= limit ? "over" : used >= WARN_AT * limit ? "warn" : "ok";
}

export function fmtTokens(n: number): string {
  return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n));
}

/** Short plain text: "KAN-45 has used 82% of its token budget (490k of 600k)." / "KAN-45 reached its token budget (600k)." */
export function budgetText(label: string, used: number, limit: number, stops = loadSettings().workflow.stopForBudget): string {
  const st = budgetState(used, limit);
  if (st === "ok") return "";
  const who = label || "Today";
  if (st === "warn") return `${who} has used ${Math.floor((used / limit) * 100)}% of its token budget (${fmtTokens(used)} of ${fmtTokens(limit)}).`;
  return stops ? `${who} reached its token budget (${fmtTokens(limit)}). Paused – resume it to allow more.`
    : `${who} went over its token budget (${fmtTokens(used)} of ${fmtTokens(limit)}). Still running.`;
}

/** Tokens used by an item and everything under it (children, parts), by the steps table. */
export function treeTokens(itemId: string): number {
  const r = db().prepare(
    `WITH RECURSIVE tree(id) AS (SELECT id FROM tasks WHERE id = ? UNION SELECT t.id FROM tasks t JOIN tree ON t.parent_id = tree.id)
     SELECT COALESCE(SUM(tokens_used), 0) AS n FROM tasks WHERE id IN (SELECT id FROM tree)`,
  ).get(itemId) as { n: number };
  return r.n;
}

/**
 * Every budget that applies to an item, nearest first: the item (directive budget_tokens, else the size budget),
 * any batch/epic/sprint above it with a budget_tokens directive, and the project's day.
 */
export function budgetLines(project: ProjectConfig, task: Pick<Task, "id" | "size" | "tokens_used" | "data">): BudgetLine[] {
  const stops = loadSettings().workflow.stopForBudget;
  const out: BudgetLine[] = [];
  const chain = chainOf(task.id);
  const own = effective(task.id, "budget_tokens");
  const ownLimit = (own.source === "directive" && own.scope === "item" && own.directive?.scope_id === task.id ? Number(own.value) : taskBudget(project, task.size)) * (task.data?.budgetExtensions ?? 1);
  const label0 = scopeLabel("item", task.id) || task.id;
  const used0 = chain.length ? treeTokens(task.id) : task.tokens_used;
  out.push({ scope: "item", id: task.id, label: label0, used: used0, limit: ownLimit, state: budgetState(used0, ownLimit), text: budgetText(label0, used0, ownLimit, stops) });
  for (const n of chain.slice(1)) {
    if (n.level !== "batch" && n.level !== "epic" && n.level !== "sprint") continue;
    const row = db().prepare("SELECT value FROM directives WHERE active=1 AND rule='budget_tokens' AND scope=? AND scope_id=? AND (until_at IS NULL OR until_at > ?) ORDER BY created_at DESC LIMIT 1")
      .get(n.level, n.id, new Date().toISOString()) as { value: string } | undefined;
    if (!row) continue;
    const limit = Number(JSON.parse(row.value)) * (n.data?.budgetExtensions ?? 1);
    const used = treeTokens(n.id);
    const label = scopeLabel(n.level as any, n.id);
    out.push({ scope: n.level as any, id: n.id, label, used, limit, state: budgetState(used, limit), text: budgetText(label, used, limit, stops) });
  }
  const day = tokensToday(project.id);
  const dayLabel = `${project.id} today`;
  out.push({ scope: "day", id: project.id, label: dayLabel, used: day, limit: dailyBudget(project), state: budgetState(day, dailyBudget(project)), text: budgetText(dayLabel, day, dailyBudget(project), stops) });
  return out;
}

export interface ScopeBudgetCheck { ok: boolean; warnings: BudgetLine[]; over?: BudgetLine; text: string }

/**
 * The scope-aware check: stops only when settings.workflow.stopForBudget is on and a budget is used up;
 * 80% warnings are returned once per budget (keys kept in task.data.budgetWarnings by markBudgetWarned).
 */
export function checkScopeBudget(project: ProjectConfig, task: Pick<Task, "id" | "size" | "tokens_used" | "data">): ScopeBudgetCheck {
  const lines = budgetLines(project, task);
  const seen: string[] = task.data?.budgetWarnings ?? [];
  const over = lines.find((l) => l.state === "over");
  const warnings = lines.filter((l) => l.state === "warn" && !seen.includes(warnKey(l)));
  const stops = loadSettings().workflow.stopForBudget;
  const ok = !(stops && over);
  const text = over ? over.text : warnings.map((w) => w.text).join(" ");
  return { ok, warnings, over, text };
}

export const warnKey = (l: Pick<BudgetLine, "scope" | "id">) => `${l.scope}:${l.id}:${l.scope === "day" ? new Date().toISOString().slice(0, 10) : ""}`;

/** Remember that these warnings were sent (so each 80% warning is sent once). */
export function markBudgetWarned(taskId: string, lines: BudgetLine[]): void {
  const r = db().prepare("SELECT data FROM tasks WHERE id=?").get(taskId) as { data: string } | undefined;
  if (!r) return;
  const data = JSON.parse(r.data || "{}");
  data.budgetWarnings = [...new Set([...(data.budgetWarnings ?? []), ...lines.map(warnKey)])];
  db().prepare("UPDATE tasks SET data=? WHERE id=?").run(JSON.stringify(data), taskId);
}
