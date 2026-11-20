/**
 * B1 (21 Nov): a safe restart. Measured on 3 tickets: 14 steps were "interrupted" by service restarts (one after 147
 * minutes) and ran again from the start – `aiw service stop` killed the service and every agent it had started at once.
 * Now a stop first DRAINS: no new job or step starts, the steps already running finish (up to a time limit), and only
 * then is the service stopped. A job between two steps goes back to the queue at its next step.
 */

let draining = false;
const counters: (() => number)[] = [];

/** Each engine registers how many steps it is running right now (kernel jobs, v1 tasks). */
export function registerRunningCounter(fn: () => number): void { counters.push(fn); }

/** Steps running in this process right now. */
export function runningSteps(): number {
  let n = 0;
  for (const c of counters) { try { n += c(); } catch { /* a counter that fails counts nothing */ } }
  return n;
}

/** Stop starting new jobs and steps (until undrain() or the process ends). */
export function startDrain(): void { draining = true; }
export function undrain(): void { draining = false; }
export const isDraining = (): boolean => draining;

/** Default time a stop waits for running steps. */
export const DRAIN_TIMEOUT_MS = 10 * 60_000;

/**
 * Drain and wait until no step runs, or until timeoutMs. idle: true when nothing runs any more; running: how many still
 * run at the time limit.
 */
export async function drain(timeoutMs = DRAIN_TIMEOUT_MS, pollMs = 500): Promise<{ idle: boolean; running: number; waitedMs: number }> {
  startDrain();
  const start = Date.now();
  for (;;) {
    const n = runningSteps();
    if (n === 0) return { idle: true, running: 0, waitedMs: Date.now() - start };
    if (Date.now() - start >= timeoutMs) return { idle: false, running: n, waitedMs: Date.now() - start };
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, timeoutMs - (Date.now() - start)))));
  }
}
