import { getMeta, setMeta } from "../core/db.js";

/**
 * 3.4.0: how long each CI job of a project took on THIS computer – the median of its last 5 complete runs (not reused,
 * not a failed-only run, not stopped by a time limit). Used for time limits (the whole suite's limit is the sum of the
 * test jobs' minutes), for the expected end of a running check and for the CI summary the lead and builders get.
 * Kept in the meta table per project; jobs are named as CI names them (matrix combinations included).
 */
export interface JobTime { minutes: number; test: boolean; runs: number[]; at: string }
const KEY = (projectId: string) => `ci.jobMinutes:${projectId}`;
const KEEP = 5;

export function ciJobMinutes(projectId: string): Record<string, JobTime> {
  try { return JSON.parse(getMeta(KEY(projectId)) ?? "{}"); } catch { return {}; }
}

export function recordJobMinutes(projectId: string, job: string, minutes: number, test: boolean, now = new Date()): void {
  if (!projectId || !job || !(minutes >= 0)) return;
  const all = ciJobMinutes(projectId);
  const runs = [...(all[job]?.runs ?? []), Math.round(minutes * 10) / 10].slice(-KEEP);
  const sorted = [...runs].sort((a, b) => a - b);
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  all[job] = { minutes: median, test, runs, at: now.toISOString() };
  try { setMeta(KEY(projectId), JSON.stringify(all)); } catch { /* timings never break a check */ }
}

/** "~35 min" for a set of jobs, or "" when none of them has a recorded time. */
export function expectedMinutes(projectId: string, jobs?: string[]): number | undefined {
  const all = ciJobMinutes(projectId);
  const names = jobs ?? Object.keys(all);
  const known = names.map((j) => all[j]?.minutes).filter((m): m is number => typeof m === "number");
  return known.length ? Math.round(known.reduce((a, b) => a + b, 0)) : undefined;
}
