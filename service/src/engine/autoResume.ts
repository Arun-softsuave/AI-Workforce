import { handledOutside } from "./outside.js";
import { audit, db } from "../core/db.js";
import { logger } from "../core/log.js";
import { listTasks, partsOf, getTask, mergeData, type Task } from "./tasks.js";
import { resumeTask } from "./engine.js";
import { waitsForReason } from "./stepRun.js";
import type { WaitsFor } from "./steps.js";
import { notify } from "../notify/router.js";
import { ssoKeys, _resetSsoCache } from "./ssoKeys.js";

/**
 * Paused work comes back by itself once what it waits for is done (21 Nov: a lead stayed paused for hours with "the
 * frontend part is paused: Stuck: project checks failed" although its parts were both ready by then – the part had been
 * resumed by hand and passed, and nothing resumed the lead).
 *
 * Every pause records what it waits for in data.blocked.waitsFor (engine/stepRun.ts pause):
 *   part_ready  – a lead whose part paused: all its parts are ready (PART_READY / DONE) again → resumed here
 *   retry_at    – "pause until Monday": the time has passed → resumed here
 *   base_merged – the item it is stacked on: that one is merged → resumed here
 *   env         – the local setup: engine/envResume.ts checks it again every few minutes
 *   credentials – a test login: resumed when the login arrives in Teams (engine/qaCredentials.ts)
 *   pr_green    – the PR's CI: no stored CI result is cheap enough to read here, so nothing is resumed for it
 *   user        – you (stuck, a check only a person decides, a refused push, a change after your approval): never
 * Rows paused before this existed have no tag and count as "user" (their old markers still map: environment → env).
 */

export type { WaitsFor };

/** What a paused item waits for. */
export function waitsForOf(t: Pick<Task, "data">): WaitsFor {
  const b = t.data?.blocked;
  if (b && typeof b === "object" && b.waitsFor) return b.waitsFor as WaitsFor;
  const legacy = waitsForReason(b?.reason);
  if (legacy) return legacy;
  if (t.data?.pausedUntil) return "retry_at";                     // J7 rows: "paused until Monday"
  return "user";
}

const READY = ["PART_READY", "DONE"];
const MERGED = (t: Task | undefined) => !!t && (t.state === "MERGED" || t.state === "DONE" || !!t.data?.pr?.merged);

/** 2.8: how often a paused item's SSO profile is checked again (the AWS CLI call takes a moment). */
export const SSO_RECHECK_MS = 3 * 60_000;
let ssoProbe: (profile: string) => boolean = (profile) => {
  _resetSsoCache();
  return !!ssoKeys(profile);
};
/** Tests: replace the SSO check. */
export function setSsoProbe(f: (profile: string) => boolean): void { ssoProbe = f; }
const ssoChecked = new Map<string, { at: number; ok: boolean }>();
/** The SSO profile a paused item waits for signs in again → why it may go on, else undefined (checked every few minutes, one check per profile for every item waiting on it). */
export function ssoSignedInAgain(t: Pick<Task, "data">, now = Date.now()): string | undefined {
  const profile = t.data?.blocked?.ssoProfile;
  if (!profile || typeof profile !== "string") return undefined;
  let c = ssoChecked.get(profile);
  if (!c || now - c.at >= SSO_RECHECK_MS) {
    let ok = false;
    try { ok = ssoProbe(profile); } catch { ok = false; }
    c = { at: now, ok };
    ssoChecked.set(profile, c);
  }
  return c.ok ? `the AWS sign-in (${profile}) works again` : undefined;
}
/** 3.3: does the profile's SSO sign-in work right now (checked now, not from the cache)? */
export function ssoSignedInNow(profile: string): boolean {
  let ok = false;
  try { ok = ssoProbe(profile); } catch { ok = false; }
  ssoChecked.set(profile, { at: Date.now(), ok });
  return ok;
}
/** Tests: forget the cached SSO checks. */
export function _resetSsoChecks(): void { ssoChecked.clear(); }

/** Why the pause is over (a short phrase for the note), or undefined while it still waits. */
export function clearedBecause(t: Task, kind: WaitsFor = waitsForOf(t), now = Date.now()): string | undefined {
  // 2.8: paused for an expired AWS SSO sign-in (screenshots / live checks) – "aws sso login" was run: continue by itself
  { const sso = ssoSignedInAgain(t, now); if (sso) return sso; }
  switch (kind) {
    case "part_ready": {
      const parts = partsOf(t.id);
      if (!parts.length || !parts.every((p) => READY.includes(p.state))) return undefined;
      return `${parts.map((p) => p.project_id).join(" + ")} ${parts.length === 1 ? "is" : "are"} ready now`;
    }
    case "retry_at": {
      const until = t.data?.blocked?.until ?? t.data?.pausedUntil;
      const at = until ? new Date(until).getTime() : NaN;
      return Number.isFinite(at) && at <= now ? "the pause time is over" : undefined;
    }
    case "base_merged": {
      const ids: string[] = Array.isArray(t.data?.blocked?.ids) && t.data.blocked.ids.length ? t.data.blocked.ids
        : (db().prepare("SELECT to_id FROM edges WHERE from_id=? AND type='stacks_on'").all(t.id) as any[]).map((r) => r.to_id);
      if (!ids.length) return undefined;
      const parents = ids.map((id) => getTask(id));
      return parents.every(MERGED) ? `${parents.map((p) => p?.source_ref ?? "its base").join(", ")} merged` : undefined;
    }
    // env (envResume.ts), credentials (qaCredentials.ts) have their own checks; pr_green and user are never resumed here
    default:
      return undefined;
  }
}

/**
 * Resume every PAUSED item whose wait is over and say so in one short line (once per pause). `trigger` "parts" only
 * looks at leads waiting for their parts (engine.ts wakeLeads, after any part moved); "tick" looks at every kind.
 * Code only, one query over the paused rows. Returns the items it resumed.
 */
export function resumeWhenCleared(trigger: "tick" | "parts" = "tick", now = Date.now()): Task[] {
  const out: Task[] = [];
  for (const t of listTasks({ states: ["PAUSED"] })) {
    if (handledOutside(t)) continue;
    const kind = waitsForOf(t);
    if (trigger === "parts" && kind !== "part_ready") continue;
    let why: string | undefined;
    try { why = clearedBecause(t, kind, now); } catch (e: any) { logger.warn("auto-resume check failed", { task: t.id, error: e.message }); continue; }
    if (!why || getTask(t.id)?.state !== "PAUSED") continue;      // a part may have been resumed with its lead just now
    const at = t.data?.blocked?.at ?? t.updated_at;
    if (kind === "retry_at") mergeData(t.id, { pausedByUser: null, pausedWith: null, pausedUntil: null });
    const r = resumeTask(t.id);
    if (r?.state !== "QUEUED") continue;
    out.push(r);
    audit("service", kind === "retry_at" ? "task.resumed_on_time" : "task.auto_resumed", t.id, { waitsFor: kind, why });
    if (t.kind === "part") continue;                               // the lead speaks for the ticket
    const ref = t.source_ref ?? t.id;
    notify({ kind: "info", taskId: t.id, taskRef: t.source_ref ?? undefined, dedupeKey: `auto-resume:${t.id}:${kind}:${at}`,
      title: `▶️ ${ref}: ${why} – continuing.`, body: "" }).catch(() => {});
  }
  return out;
}

// ------------------------------------------------------------------ stacked children follow their parent

const NOT_FOLLOWING = new Set(["DONE", "CANCELLED", "MERGED", "FAILED", "CLOSED"]);

/**
 * An item's branch moved (a new head on its open PR – its own push or anyone's): the open PRs stacked on it bring the
 * new commits in, through the rebase job a moved base already starts ("new_base" → rebase recipe, a normal push, never
 * forced). Only stacked items with a PR of their own that are still being looked after; once per parent commit.
 */
export async function followParent(parentId: string, sha: string): Promise<string[]> {
  if (!parentId || !sha) return [];
  const { emit } = await import("../kernel/events.js");
  const { prOf } = await import("./steps/common.js");
  const queued: string[] = [];
  const rows = db().prepare("SELECT from_id FROM edges WHERE to_id=? AND type='stacks_on'").all(parentId) as any[];
  for (const r of rows) {
    const child = getTask(r.from_id);
    if (!child || NOT_FOLLOWING.has(child.state)) continue;
    const pr = prOf(child);
    if (!pr) continue;                                             // still building: it starts from the parent's branch anyway
    const e = emit({ type: "new_base", idemKey: `parent_moved:${child.id}:${parentId}:${sha}`, itemId: child.id,
      payload: { parent: parentId, parentSha: sha, repo: pr.repo, num: pr.num, ours: true, why: "parent_moved" } });
    if (e) queued.push(child.id);
  }
  if (queued.length) audit("service", "stack.follow_parent", parentId, { sha, children: queued });
  return queued;
}
