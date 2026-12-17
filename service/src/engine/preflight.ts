/**
 * 3.7 (G-30) – the environment checked before a ticket starts, and watched while it runs.
 *
 * KAN-145 and KAN-155 both ran out of disk half-way (ENOSPC), with two tickets building at once and no check before.
 * Data only: free disk where workspaces live vs. what the running tickets plus this one need (measured from the
 * existing workspaces, not guessed per project), and the tools the build needs on PATH. The watch is a cheap check the
 * lead's tools run (throttled); below the floor the session is told to stop and ask the user.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { machine, GB, gb, HEAVY_MIN_FREE_BYTES, MOVE_DATA_FIX } from "./machine.js";
import { paths } from "../core/paths.js";
import { listTasks } from "./tasks.js";

/** A workspace of a repository, measured once per process (a few seconds at most per folder). */
const measured = new Map<string, number>();
/** Without a measured workspace: this much per repository part (a checkout plus its packages / environment). */
export const DEFAULT_PART_BYTES = 1.5 * GB;

const ACTIVE = new Set(["QUEUED", "RUNNING", "PLANNING", "WAITING_PARTS", "PART_READY", "ASKING_LEAD", "NEEDS_INFO", "AWAITING_APPROVAL", "PAUSED"]);

/** The typical size of one workspace of this repository: the median of its existing ones, else the default. */
export function partBytes(projectId: string, worktrees: string[]): number {
  const sizes: number[] = [];
  for (const wt of worktrees) {
    if (!fs.existsSync(wt)) continue;
    let b = measured.get(wt);
    if (b === undefined) { b = machine().folderBytes(wt, 3000); if (b !== undefined) measured.set(wt, b); }
    if (b) sizes.push(b);
  }
  if (!sizes.length) return DEFAULT_PART_BYTES;
  sizes.sort((x, y) => x - y);
  return Math.max(sizes[Math.floor(sizes.length / 2)], 256 * 2 ** 20);
}

export interface Preflight { ok: boolean; freeBytes?: number; needBytes: number; running: number; problems: string[] }

/**
 * Before a ticket builds: is there room for it next to the tickets already running, and are the tools there?
 * `repos`: the repositories this ticket builds in. Unknown free space never blocks (an unsupported file system).
 */
export function preflight(repos: string[], deps: { tools?: string[]; tasks?: { project_id: string; state: string; worktree: string | null; kind: string }[] } = {}): Preflight {
  const tasks = deps.tasks ?? listTasks({ limit: 2000 });
  const active = tasks.filter((t) => ACTIVE.has(t.state) && t.worktree);
  const sizeOf = (pid: string) => partBytes(pid, tasks.filter((t) => t.project_id === pid && t.worktree).map((t) => t.worktree!));
  // what is still to be written: this ticket's repositories, plus a margin for builds and test databases
  const needBytes = repos.reduce((n, r) => n + sizeOf(r), 0) + HEAVY_MIN_FREE_BYTES;
  const freeBytes = machine().freeDiskBytes(paths.worktrees());
  const problems: string[] = [];
  if (freeBytes !== undefined && freeBytes < needBytes) {
    problems.push(`not enough free disk: ${gb(freeBytes)} free where workspaces live (${paths.worktrees()}), this ticket needs about ${gb(needBytes)} (${repos.length} repositor${repos.length === 1 ? "y" : "ies"} + ${gb(HEAVY_MIN_FREE_BYTES)} for builds and test databases) while ${active.length} other workspace(s) are active – ${MOVE_DATA_FIX}`);
  }
  for (const tool of deps.tools ?? ["git"]) {
    const r = spawnSync(tool, ["--version"], { windowsHide: true, encoding: "utf8", shell: process.platform === "win32" });
    if (r.status !== 0) problems.push(`${tool} is not available on this computer (PATH)`);
  }
  return { ok: !problems.length, freeBytes, needBytes, running: active.length, problems };
}

let lastWatch = 0;
let lastWatchText: string | undefined;

/**
 * The watch while a session works: below the floor where workspaces live, the text the lead gets (stop, ask_user).
 * Throttled to one disk read per 30 s; undefined while there is room.
 */
export function diskWatch(now = Date.now()): string | undefined {
  if (now - lastWatch < 30_000) return lastWatchText;
  lastWatch = now;
  const free = machine().freeDiskBytes(paths.worktrees());
  lastWatchText = free !== undefined && free < HEAVY_MIN_FREE_BYTES
    ? `STOP – the disk is nearly full (${gb(free)} free where the workspaces are, ${path.resolve(paths.worktrees())}). Don't start builds, installs or test runs. Call ask_user now: tell the user how much is free and ask them to free space (${MOVE_DATA_FIX}); continue after their answer.`
    : undefined;
  return lastWatchText;
}

/** Tests: forget the throttle. */
export function resetDiskWatch(): void { lastWatch = 0; lastWatchText = undefined; }
