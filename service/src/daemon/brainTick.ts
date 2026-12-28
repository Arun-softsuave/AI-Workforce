import { v39On, v39Num } from "../core/config.js";
import { logger } from "../core/log.js";
import { runTimed } from "../core/timers.js";

/**
 * 3.9 Shared Brain (M6): one tick of the team-talk reader timer, called from the service loop. Every
 * workflow.v39.brainReadMin minutes (default 20) it starts the reader (in the background); the reader itself skips
 * while work is paused for the usage limit and for projects with no sources. Returns the new "last run" time.
 * `read` is replaceable so tests drive the real tick.
 */
export function brainReaderTick(now: number, last: number, read?: () => Promise<unknown>): number {
  if (!v39On("brainTimer") || now - last <= v39Num("brainReadMin", 20) * 60_000) return last;
  const run = read ?? (async () => (await import("../brain/shared/reader.js")).readAllProjects());
  void runTimed("Brain reader", () => run()).catch((e: any) => logger.warn("brain reader failed", { error: e?.message }));
  return now;
}
