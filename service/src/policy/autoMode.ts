import { db, audit } from "../core/db.js";
import { truncate } from "../core/util.js";
import { loadSettings, updateSettings } from "../core/config.js";
import { getTask, mergeData, transition, updateTask, canTransition, type Task } from "../engine/tasks.js";
import { notify } from "../notify/router.js";
import { setDirective, clearDirective, effective } from "./directives.js";
import { isAutoMode, type DecideKind } from "./gate.js";

/**
 * 21 Nov (Phase D): auto mode. When it is on, the plugin decides plans, PRs, conflict pushes and fixes itself
 * (policy/gate.ts decide()) and only stops for what needs you: credentials, already-built tickets, budget and
 * destructive changes. Start stays yours, nothing is ever merged.
 *
 * This file: switching it (Teams, dashboard, Conductor), recording every auto decision (audit + design document +
 * one short Teams note with "undo KAN-x"), and "undo KAN-x".
 */

export type Mode = "auto" | "normal";

/** What auto mode changes, in one Teams-sized sentence. */
export const AUTO_ON_TEXT = "I'll decide plans, PRs, conflicts and fixes myself; I still ask you for credentials, already-built tickets, budget and anything destructive; Start stays yours and I never merge.";
export const AUTO_OFF_TEXT = "Back to the normal flow: plans, PRs, conflict pushes and fixes wait for you as your settings say.";

/** The global mode (settings.workflow.mode). */
export function globalMode(): Mode {
  try { return loadSettings().workflow.mode === "auto" ? "auto" : "normal"; } catch { return "normal"; }
}

export interface AutoDecisionRecord {
  key: string;
  kind: DecideKind;
  what: string;
  why: string;
  at: string;
  approvalId?: string;
  action?: string;
  undoneAt?: string;
}

const refOf = (t: Pick<Task, "id" | "source_ref">) => t.source_ref ?? t.id;

/** Default "what I did" per kind, when the caller doesn't say. */
const WHAT: Partial<Record<DecideKind, string>> = {
  plan: "went ahead with the plan", pr: "raising the PR", ci_fix: "pushing the CI fix", comment_fix: "pushing the review fixes",
  rebase_push: "pushing the update from the base branch", big_conflict: "resolving the bigger conflict myself",
  confirm_requirements: "took the requirements as summarised", replan: "adapting the work to the change", scope_creep: "doing the extra request in this PR",
  split: "kept it as one PR", design_frame: "picked the design frame", design_blockers: "went on with the remaining design differences", question: "answered a question myself",
};

/**
 * Record one auto decision: an audit row, a line in the design document's decision log and ONE short Teams note
 * ("🤖 KAN-x: … because … – reply 'undo KAN-x' to take it back"). Deduped per item + kind + approval / sha.
 * Never throws (the decision itself already happened).
 */
export async function recordAutoDecision(item: string | Pick<Task, "id">, kind: DecideKind, why: string,
  o: { what?: string; approvalId?: string; action?: string; sha?: string; quiet?: boolean } = {}): Promise<void> {
  try {
    const t = getTask(typeof item === "string" ? item : item.id);
    if (!t) return;
    const key = `${kind}:${o.approvalId ?? o.sha ?? ""}`;
    const list: AutoDecisionRecord[] = Array.isArray(t.data.autoDecisions) ? t.data.autoDecisions : [];
    if (list.some((d) => d.key === key)) return;
    const what = o.what ?? WHAT[kind] ?? kind.replace(/_/g, " ");
    const rec: AutoDecisionRecord = { key, kind, what, why, at: new Date().toISOString(), approvalId: o.approvalId, action: o.action };
    mergeData(t.id, { autoDecisions: [...list, rec].slice(-30) });
    audit("policy:auto_mode", "auto.decided", t.id, { kind, what, why, approvalId: o.approvalId ?? null });
    try {
      const dd = await import("../knowledge/designDoc.js");
      if (dd.readDoc(t.id)) dd.addDecision(t.id, `Auto mode: ${kind.replace(/_/g, " ")}`, `${what} – ${why}`, "auto mode");
    } catch { /* no design document */ }
    if (o.quiet) return;
    const ref = refOf(t);
    await notify({ kind: "info", taskId: t.id, taskRef: ref, dedupeKey: `auto:${t.id}:${key}`,
      title: `🤖 ${ref}: ${String((what) ?? "")} because ${String((why) ?? "")} – reply 'undo ${ref.split("@")[0]}' to take it back`, body: "" });
  } catch { /* recording is best effort */ }
}

// ------------------------------------------------------------------ switching

/**
 * Turn auto mode on / off – for everything (settings.workflow.mode) or for one ticket (an item directive).
 * Returns the reply for Teams / the dashboard. `owner` is false for anything that did not come from you.
 */
export function setAutoMode(mode: Mode, o: { ref?: string; who: string; channel: string; owner?: boolean }): { ok: boolean; reply: string } {
  if (o.owner === false) return { ok: false, reply: "Only your own messages can switch auto mode." };
  const ref = o.ref?.trim();
  if (ref) {
    const t = getTask(ref);
    const label = t ? refOf(t).split("@")[0] : ref.toUpperCase();
    const r = setDirective({ scope: "item", scopeId: t?.id ?? ref.toUpperCase(), rule: "auto_mode", value: mode === "auto" }, { channel: o.channel, owner: true });
    if (!r.ok) return { ok: false, reply: r.message };
    return { ok: true, reply: mode === "auto" ? `🤖 Auto mode on for ${label}. ${AUTO_ON_TEXT}` : `👤 Auto mode off for ${label}. ${AUTO_OFF_TEXT}` };
  }
  const before = globalMode();
  updateSettings((s) => { s.workflow.mode = mode; });
  // a global "auto mode" directive would override the setting – the switch is the one place that decides
  try { clearDirective({ scope: "global", rule: "auto_mode" }, { channel: o.channel, owner: true }); } catch { /* none */ }
  audit(`user:${o.who}`, "settings.mode", undefined, { mode, before, channel: o.channel });
  return { ok: true, reply: mode === "auto" ? `🤖 Auto mode is on. ${AUTO_ON_TEXT} Say "auto mode off" to go back.` : `👤 Auto mode is off. ${AUTO_OFF_TEXT}` };
}

/** "auto mode status": the global mode and the tickets with their own setting. */
export function autoModeStatus(): string {
  const g = globalMode();
  const own = (db().prepare("SELECT scope_id, value FROM directives WHERE active=1 AND rule='auto_mode' AND scope='item'").all() as any[])
    .map((r) => { const t = getTask(r.scope_id); return `${t ? refOf(t).split("@")[0] : r.scope_id} ${String(r.value) === "true" ? "on" : "off"}`; });
  return `${g === "auto" ? "🤖 Auto mode is on." : "👤 Auto mode is off (normal flow)."}${own.length ? ` Per ticket: ${own.join(", ")}.` : ""}${g === "auto" ? ` ${AUTO_ON_TEXT}` : ""}`;
}

/** The mode line for a ticket ("Auto mode: on – …"), or "" in normal mode. */
export function modeLine(item: string | Pick<Task, "id">): string {
  try {
    if (!isAutoMode(typeof item === "string" ? item : item.id)) return "";
    const e = effective(typeof item === "string" ? item : item.id, "auto_mode");
    return `Auto mode: on${e.source === "directive" && e.scope === "item" ? " for this ticket" : ""} – I decide plans, PRs, conflicts and fixes myself; credentials, already-built tickets, budget and destructive changes still come to you.`;
  } catch { return ""; }
}

/** Teams: "auto mode on", "turn on auto mode", "auto mode off", "auto mode on for KAN-60", "auto mode status". */
export const AUTO_MODE_MSG = /^\s*(?:please\s+)?(?:(turn|switch|set)\s+(on|off)\s+(?:the\s+)?(?:auto[\s-]?mode|autopilot)|(?:the\s+)?(?:auto[\s-]?mode|autopilot)\s*(on|off|status|\?)?)(?:\s+(?:for|on)\s+([A-Za-z][A-Za-z0-9]*-\d+(?:@[\w.-]+)?))?\s*[.!?]*\s*$/i;

/** The reply to an auto-mode message, or undefined when the message is something else. */
export function autoModeMessage(text: string, who: string, channel = "teams"): string | undefined {
  const m = AUTO_MODE_MSG.exec(text);
  if (!m) return undefined;
  const word = (m[2] ?? m[3] ?? "status").toLowerCase();
  if (word === "status" || word === "?") return autoModeStatus();
  return setAutoMode(word === "on" ? "auto" : "normal", { ref: m[4], who, channel, owner: true }).reply;
}

// ------------------------------------------------------------------ undo

/** Where each approval-kind decision waits when you take it back (the step that asks). */
const GATE_STEP: Partial<Record<DecideKind, string>> = {
  plan: "plan_gate", pr: "request_approval", confirm_requirements: "requirements_confirm",
  ci_fix: "fix_gate", comment_fix: "fix_gate", rebase_push: "rebase_publish", big_conflict: "rebase_publish",
};
const ITEM_LEVEL = new Set<DecideKind>(["plan", "pr", "confirm_requirements"]);

/** Did the approval already lead to something outside (a PR raised, a push)? Measured, never guessed. */
function actedOn(t: Task, d: AutoDecisionRecord): string | undefined {
  const pr = t.data.pr?.url || t.data.pr?.number ? `PR #${t.data.pr?.number ?? ""}`.trim() : (t.data.prs ?? []).length ? "its PRs" : undefined;
  if (ITEM_LEVEL.has(d.kind)) {
    if (pr || ["PUBLISHING", "PR_OPEN", "MERGED", "DONE"].includes(t.state)) return `the PR is already raised (${pr ?? t.state})`;
    return undefined;
  }
  const rows = db().prepare("SELECT action, details FROM audit_log WHERE target=? AND ts>=? AND action IN ('fix.published','rebase.pushed') ORDER BY ts").all(t.id, d.at) as any[];
  const hit = rows.find((r) => r.action === "rebase.pushed" || (d.approvalId && String(r.details ?? "").includes(d.approvalId)));
  if (!hit) return undefined;
  let sha = "";
  try { const x = JSON.parse(hit.details ?? "{}"); sha = String(x.sha ?? x.pushed ?? "").slice(0, 7); } catch { /* none */ }
  return `it is already pushed${sha ? ` (${sha})` : ""}`;
}

/** Steps of a job's recipe (or the item's playbook). */
async function stepNames(recipe: string | null | undefined): Promise<string[]> {
  if (!recipe) return [];
  try { const { getRecipe } = await import("../kernel/recipes.js"); return getRecipe(recipe).steps.map((s: any) => s.name); } catch { /* not a recipe */ }
  try { const { getPlaybook } = await import("../engine/playbooks.js"); return getPlaybook(recipe).steps.map((s) => s.name); } catch { return []; }
}

/**
 * "undo KAN-x": take back the item's latest auto decision.
 *  - an approval that has not caused anything outside yet: the approval is asked again (pending, the usual message)
 *    and the item / its job waits for it; auto mode no longer decides that kind for this item;
 *  - already raised / pushed: says exactly what was done and the normal way back – nothing is forced.
 * Returns undefined when the item has no auto decision to undo (the usual "undo" handling then applies).
 */
export async function undoAutoDecision(ref: string, who: string): Promise<string | undefined> {
  const t = getTask(ref);
  if (!t) return undefined;
  const list: AutoDecisionRecord[] = Array.isArray(t.data.autoDecisions) ? t.data.autoDecisions : [];
  const idx = list.map((d, i) => ({ d, i })).reverse().find((x) => !x.d.undoneAt)?.i;
  if (idx === undefined) return undefined;
  const d = list[idx];
  const name = refOf(t).split("@")[0];
  const acted = actedOn(t, d);
  if (acted) {
    const back = ITEM_LEVEL.has(d.kind)
      ? `To change it: tell me what to change ("fix PR … <what>"), or close the PR on GitHub – I never close or merge it myself.`
      : `To change it: tell me what to change on the PR, or revert that commit – I never force-push.`;
    return `↩️ ${name}: I already ${d.what} – ${acted}, so I can't take it back by myself. ${back}`;
  }
  const marks = { ...(t.data.autoUndone ?? {}), [d.kind]: true, ...(ITEM_LEVEL.has(d.kind) ? { pr: true } : {}) };
  const decisions = list.map((x, i) => (i === idx ? { ...x, undoneAt: new Date().toISOString() } : x));
  mergeData(t.id, { autoUndone: marks, autoDecisions: decisions });
  audit(`user:${who}`, "auto.undone", t.id, { kind: d.kind, approvalId: d.approvalId ?? null });
  const old = d.approvalId ? (db().prepare("SELECT * FROM approvals WHERE id=?").get(d.approvalId) as any) : undefined;
  if (!old) return `↩️ ${name}: taken back – "${d.what}" is yours to decide from now on for this ticket (nothing went out). Tell me what you want instead.`;
  const { isRunning } = await import("../engine/engine.js");
  const { activeJob } = await import("../kernel/mailbox.js");
  const { isJobLive } = await import("../kernel/runner.js");
  const job = activeJob(t.id);
  if (isRunning(t.id) || (job && isJobLive(job.id))) {
    return `↩️ ${name} is in the middle of a step right now, so I can't stop it mid-way. Nothing has gone out: ${ITEM_LEVEL.has(d.kind) ? "the PR" : "the push"} now waits for your OK (auto mode no longer decides that for ${name}). Say "pause ${name}" to stop it after this step.`;
  }
  // the approval is asked again, bound to the same commit, and the work waits for it at its gate step
  const { requestApproval } = await import("../approvals/approvals.js");
  db().prepare("UPDATE approvals SET state='superseded', reason='taken back by you (undo)' WHERE id=?").run(old.id);
  const ap = requestApproval(t.id, old.action, { repo: old.repo ?? undefined, branch: old.branch ?? undefined, baseSha: old.base_sha ?? undefined, headSha: old.head_sha ?? undefined, diffHash: old.diff_hash ?? undefined });
  const gate = GATE_STEP[d.kind];
  const ctxKey = old.action === "push_fixes" ? "fixApprovalId" : old.action === "push_rebase" ? "rebaseApprovalId" : undefined;
  if (job) {
    const names = await stepNames(job.recipe);
    // a fix push waits at its publish step (the fixes are checked and ready); the others at their gate
    const at = names.indexOf(old.action === "push_fixes" ? "fix_publish" : gate ?? "");
    const data = { ...job.data, approvalId: ap.id, ctx: ctxKey ? { ...(job.data?.ctx ?? {}), [ctxKey]: ap.id } : job.data?.ctx };
    db().prepare("UPDATE jobs SET state='waiting', step_index=?, data=?, activity='waiting for your approval (undo)', updated_at=? WHERE id=?")
      .run(at >= 0 ? at : job.step_index, JSON.stringify(data), new Date().toISOString(), job.id);
  }
  if (ctxKey && !job) mergeData(t.id, { [ctxKey]: ap.id });
  if (ITEM_LEVEL.has(d.kind)) {
    const names = await stepNames(t.playbook);
    const at = names.indexOf(gate ?? "");
    if (at >= 0) updateTask(t.id, { step_index: at });
    const now = getTask(t.id)!;
    if (now.state !== "AWAITING_APPROVAL" && canTransition(now, "AWAITING_APPROVAL")) transition(t.id, "AWAITING_APPROVAL", `approval ${ap.id} (auto decision taken back)`);
  }
  await notify({ kind: "approval_needed", taskId: t.id, taskRef: refOf(t), approvalId: ap.id, approvalAction: old.action, dedupeKey: ap.id,
    title: `↩️ ${name}: taken back – ${d.what}?`, body: `You took back my decision (${d.what}). Nothing went out. It waits for your OK now.`, url: t.data.ticket?.url }).catch(() => {});
  return `↩️ ${name}: taken back – nothing went out. It waits for your OK now (${old.action.replace(/_/g, " ")}), and auto mode no longer decides that for ${name}.`;
}

/** Teams: "undo KAN-60". */
export const UNDO_MSG = /^\s*undo\s+([A-Za-z][A-Za-z0-9]*-\d+(?:@[\w.-]+)?)\s*[.!]*\s*$/i;
