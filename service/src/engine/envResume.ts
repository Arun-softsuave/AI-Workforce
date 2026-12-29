import { notOutside } from "./outside.js";
import { getProject } from "../core/config.js";
import { logger } from "../core/log.js";
import { listTasks, mergeData, type Task } from "./tasks.js";
import { resumeTask } from "./engine.js";
import { checkEnvironment, type EnvResult } from "./envDoctor.js";
import { notify } from "../notify/router.js";
import { waitsForOf } from "./autoResume.js";
import { verifyLessons } from "../brain/lessons.js";

/**
 * Auto-resume for "Blocked: environment" (W2 12a). A task the environment check paused keeps
 * data.blocked = { reason: "environment", report }. Every few minutes the daemon checks those repositories again
 * (no cache); when the setup is fixed the task goes back in the queue with one short message.
 */
export function environmentBlocked(): Task[] {
  // 21 Nov: the same tag every pause carries (data.blocked.waitsFor "env"; older rows: reason "environment")
  return listTasks({ states: ["PAUSED"] }).filter((t) => waitsForOf(t) === "env" && notOutside(t));
}

/**
 * 21 Nov: work paused with a time to try again (data.blocked.retryAfter – e.g. PR screenshots after the sign-in
 * service throttled or did not answer) goes back in the queue once that time has passed. Generic: any pause that sets
 * retryAfter. The blocked record stays (without retryAfter) so the next failure knows how many tries were made; a
 * two-repository part resumes its lead too (the lead waits at its publish).
 */
export function resumeRetryDueTasks(now = Date.now()): string[] {
  const refs: string[] = [];
  for (const t of listTasks({ states: ["PAUSED"] })) {
    if (!notOutside(t)) continue;
    const b = t.data?.blocked;
    if (!b?.retryAfter || Number.isNaN(Date.parse(b.retryAfter)) || Date.parse(b.retryAfter) > now) continue;
    mergeData(t.id, { blocked: { ...b, retryAfter: null, retriedAt: new Date(now).toISOString() } });
    if (t.data.leadId) { try { resumeTask(t.data.leadId); } catch { /* already moving */ } }
    try { resumeTask(t.id); } catch (e: any) { logger.warn("retry-after resume failed", { task: t.id, error: e.message }); continue; }
    refs.push(t.source_ref ?? t.id);
  }
  return refs;
}

export async function resumeEnvironmentBlockedTasks(
  check: (repo: string, project: any) => Promise<EnvResult> = (repo, project) => checkEnvironment(repo, { project, force: true }),
): Promise<number> {
  const blocked = environmentBlocked();
  if (!blocked.length) return 0;
  const results = new Map<string, EnvResult>();          // one check per project, however many tasks wait on it
  let resumed = 0;
  for (const t of blocked) {
    const p = getProject(t.project_id);
    if (!p?.local?.path) continue;
    try {
      let env = results.get(p.id);
      if (!env) { env = await check(p.local.path, p); results.set(p.id, env); }
      if (!env.ok) continue;
      // 21 Nov (lessons): the setup this repository's tests need is proven by the passing check
      try { verifyLessons(p, { source: t.source_ref ?? t.id, kinds: ["environment"] }); } catch { /* best effort */ }
      mergeData(t.id, { blocked: null });
      const r = resumeTask(t.id);
      if (r?.state !== "QUEUED") continue;
      resumed++;
      const ref = t.source_ref ?? t.id;
      await notify({ kind: "info", taskId: t.id, taskRef: t.source_ref ?? undefined, title: `${ref}: environment fixed, continuing.`, body: "", dedupeKey: `env-fixed:${t.id}:${t.data?.blocked?.at ?? ""}` });
    } catch (e: any) { logger.warn("environment re-check failed", { task: t.id, error: e.message }); }
  }
  return resumed;
}
