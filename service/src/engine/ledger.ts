import { db } from "../core/db.js";
import { nowIso } from "../core/util.js";

import { v38On, loadProjects } from "../core/config.js";

/** 3.8 (F2): every action AIW takes outside this computer – push, PR, comment, transition, Teams message, review request. */
export type LedgerTarget = "github" | "jira" | "teams" | "figma" | "git" | "other";
export interface LedgerRow { id: number; at: string; task_id: string | null; actor: string; target: LedgerTarget; action: string; ref: string | null; result: string; shadow: number }

export function ledgerWrite(e: { taskId?: string; actor?: string; target: LedgerTarget; action: string; ref?: string; result: "done" | "failed" | "would do"; shadow?: boolean }): void {
  if (!v38On("ledger")) return;
  try {
    db().prepare("INSERT INTO ledger (at, task_id, actor, target, action, ref, result, shadow) VALUES (?,?,?,?,?,?,?,?)")
      .run(nowIso(), e.taskId ?? null, e.actor ?? "aiw", e.target, e.action, e.ref ?? null, e.result, e.shadow ? 1 : 0);
  } catch { /* the ledger never stops the work */ }
}

export function ledgerOf(taskId?: string, limit = 200): LedgerRow[] {
  return (taskId
    ? db().prepare("SELECT * FROM ledger WHERE task_id=? ORDER BY id DESC LIMIT ?").all(taskId, limit)
    : db().prepare("SELECT * FROM ledger ORDER BY id DESC LIMIT ?").all(limit)) as unknown as LedgerRow[];
}

/** 3.8 (F3): is this project in shadow mode (everything runs locally, outward actions are only recorded as "would do")? */
export function isShadow(projectId?: string): boolean {
  if (!projectId || !v38On("shadow")) return false;
  try { return (loadProjects().find((p: any) => p.id === projectId) as any)?.autonomy === "shadow"; } catch { return false; }
}

/**
 * Run one outward action through the ledger: in shadow mode it is NOT executed and is recorded as "would do";
 * otherwise it runs and its outcome is recorded. Returns undefined when skipped by shadow mode.
 */
export async function outward<T>(e: { taskId?: string; projectId?: string; target: LedgerTarget; action: string; ref?: string }, run: () => Promise<T>): Promise<T | undefined> {
  if (isShadow(e.projectId)) { ledgerWrite({ ...e, result: "would do", shadow: true }); return undefined; }
  try { const r = await run(); ledgerWrite({ ...e, result: "done" }); return r; }
  catch (err) { ledgerWrite({ ...e, result: "failed" }); throw err; }
}

/** 3.8 (F3): is the target of a write (a GitHub "owner/repo", a Jira key "ABC-12") in a shadow-mode project? */
export function shadowForRef(ref: string): boolean {
  if (!v38On("shadow") || !ref) return false;
  try {
    const r = ref.toLowerCase();
    return loadProjects().some((p: any) => p.autonomy === "shadow" && (
      (p.github?.repo && r === String(p.github.repo).toLowerCase())
      || (Array.isArray(p.jira?.keys ?? p.jiraKeys) && (p.jira?.keys ?? p.jiraKeys).some((k: string) => r.startsWith(`${String(k).toLowerCase()}-`)))));
  } catch { return false; }
}
