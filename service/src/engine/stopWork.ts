import { audit } from "../core/db.js";
import { logger } from "../core/log.js";
import { v310On } from "../core/config.js";
import { stopProcessesIn } from "../core/procs.js";
import { partsOf, type Task } from "./tasks.js";

/**
 * 3.10 (part 1): the ONE way to stop what a ticket is doing right now – its Claude session, its parts' sessions and the
 * checks / tests running in its folders. Pause, "I'll do it myself" and cancel all use it, so "stop" always stops.
 * It changes no state and deletes nothing.
 */
export async function stopWork(tasks: Task[], who: string): Promise<{ sessions: number; processes: number }> {
  const out = { sessions: 0, processes: 0 };
  if (!tasks.length) return out;
  const seen = new Map<string, Task>();
  for (const t of tasks) for (const x of [t, ...partsOf(t.id)]) seen.set(x.id, x);
  const all = [...seen.values()];
  try {
    const { abortLead } = await import("./steps/claudeLead.js");
    for (const x of all) if (abortLead(x.id)) out.sessions++;
  } catch (e: any) { logger.warn("stop: could not end the running session", { error: e?.message }); }
  try { out.processes = stopProcessesIn(all.map((x) => x.worktree)); }
  catch (e: any) { logger.warn("stop: could not stop the running commands", { error: e?.message }); }
  if (out.sessions || out.processes) audit(who, "task.processes_stopped", tasks[0].id, { stopped: out.processes, sessions: out.sessions });
  return out;
}

/** Take over and cancel stopped only a part of the work before 3.10. */
export const fullStopOn = (): boolean => v310On("control");
