/**
 * 3.8 (F4): "waiting on you" – every open question, approval or decision with how long it has waited. Shown on the
 * dashboard and in the daily digest; after workflow.v38.remindAfterH hours (working hours only) ONE reminder goes to
 * Teams per waiting item (never repeated for the same wait). The ticket keeps working on whatever the wait does not block.
 */
import { listTasks, mergeData, type Task } from "./tasks.js";
import { loadSettings, v38On, v38Num } from "../core/config.js";
import { inTimeWindow } from "../core/util.js";
import { db } from "../core/db.js";
import { handledOutside } from "./outside.js";

export interface Waiting { taskId: string; ref: string; title: string; kind: "question" | "approval" | "blocked"; since: string; hours: number; what: string }

const WAIT_STATES = ["NEEDS_INFO", "AWAITING_APPROVAL", "BLOCKED"] as const;

/**
 * When this wait began: the moment the ticket entered its state. 3.10.2: not updated_at – every saved detail moves that,
 * also the note "reminded", so one question was sent again every few hours for days.
 */
export function waitingSince(t: Task): string {
  const r = db().prepare("SELECT ts FROM audit_log WHERE action='task.transition' AND target=? AND json_extract(details,'$.to')=? AND COALESCE(json_extract(details,'$.from'),'')<>? ORDER BY id DESC LIMIT 1")
    .get(t.id, t.state, t.state) as { ts: string } | undefined;
  return r?.ts ?? t.created_at;
}

export function waitingOnYou(now = Date.now()): Waiting[] {
  const out: Waiting[] = [];
  for (const t of listTasks({ states: [...WAIT_STATES] as any, limit: 500 })) {
    if (t.kind === "part" || handledOutside(t)) continue;
    const since = waitingSince(t);
    const hours = Math.max(0, (now - Date.parse(since)) / 3_600_000);
    const kind = t.state === "NEEDS_INFO" ? "question" : t.state === "AWAITING_APPROVAL" ? "approval" : "blocked";
    const qs = Array.isArray(t.data.questions) ? t.data.questions : [];
    const what = kind === "question" ? `${qs.length || 1} question${qs.length === 1 ? "" : "s"}: ${String(qs[0]?.question ?? qs[0] ?? "").slice(0, 120)}`
      : kind === "approval" ? "approval" : String(t.data.blocked?.reason ?? "blocked");
    out.push({ taskId: t.id, ref: t.source_ref ?? t.id, title: t.title ?? "", kind, since, hours: Math.round(hours * 10) / 10, what });
  }
  return out.sort((a, b) => b.hours - a.hours);
}

/** The digest / dashboard block. */
export function waitingBlock(list = waitingOnYou()): string {
  if (!list.length) return "";
  return `Waiting on you (${list.length}):\n${list.slice(0, 10).map((w) => `- ${w.ref} – ${w.what} (${w.hours < 1 ? "<1" : Math.round(w.hours)} h)`).join("\n")}`;
}

/** One reminder per waiting item after remindAfterH hours, inside working hours. Returns the reminded refs. */
export async function remindWaiting(now = new Date(), send?: (w: Waiting) => Promise<void>): Promise<string[]> {
  if (!v38On("waiting")) return [];
  const s = loadSettings();
  if (!inTimeWindow(s.profile.workingHours, now, s.profile.timezone)) return [];
  const after = v38Num("remindAfterH", 4, s);
  const done: string[] = [];
  for (const w of waitingOnYou(now.getTime())) {
    if (w.hours < after) continue;
    const t = (await import("./tasks.js")).getTask(w.taskId) as Task | undefined;
    if (!t || String(t.data.waitReminded ?? "") >= w.since) continue;
    mergeData(t.id, { waitReminded: now.toISOString() });
    if (send) await send(w);
    else {
      const { notify } = await import("../notify/router.js");
      await notify({ kind: "info", taskId: t.id, taskRef: w.ref, title: `⏳ ${w.ref} is waiting on you (${Math.round(w.hours)} h)`, body: `${w.what}\nReply here when you can – the rest of the work goes on meanwhile.`, dedupeKey: `wait:${t.id}:${w.since}` });
    }
    done.push(w.ref);
  }
  return done;
}
