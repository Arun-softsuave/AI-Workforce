import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "../core/paths.js";
import * as G from "../git/git.js";

/**
 * 21 Nov (E2): this computer's free memory and free disk – read in one place, replaceable in tests (setMachineProbe).
 * The ready report shows them once at setup, and heavy work (building an environment, a temporary database, a browser
 * run) stops with a clear reason when the disk it writes to is nearly full, instead of failing half-way with ENOSPC.
 */

export interface MachineProbe {
  /** Free memory in bytes. */
  freeMemBytes: () => number;
  /** Free disk in bytes where `dir` lives (undefined when it can't be read). */
  freeDiskBytes: (dir: string) => number | undefined;
  /** The size of a folder in bytes, or undefined when it took too long (it is only shown, never relied on). */
  folderBytes: (dir: string, maxMs: number) => number | undefined;
}

/** Folder size, walking at most `maxMs` (links are not followed – a linked node_modules counts once, where it lives). */
function walkBytes(dir: string, maxMs: number): number | undefined {
  const until = Date.now() + maxMs;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    if (Date.now() > until) return undefined;
    const d = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else { try { total += fs.lstatSync(p).size; } catch { /* gone */ } }
    }
  }
  return total;
}

const DEFAULT_PROBE: MachineProbe = {
  // AIW_FREE_MEM_GB: the same switch the scheduler's memory hold reads (tests)
  freeMemBytes: () => (process.env.AIW_FREE_MEM_GB ? Number(process.env.AIW_FREE_MEM_GB) * 2 ** 30 : os.freemem()),
  freeDiskBytes: (dir) => G.freeDiskBytes(nearestExisting(dir)),
  folderBytes: walkBytes,
};
let probe: MachineProbe = DEFAULT_PROBE;

/** Tests replace one or more probes; no argument puts the real ones back. */
export function setMachineProbe(p?: Partial<MachineProbe>): void { probe = p ? { ...DEFAULT_PROBE, ...p } : DEFAULT_PROBE; }
export function machine(): MachineProbe { return probe; }

/** A folder that exists (the folder itself or its nearest parent) – free space is asked of a real path. */
export function nearestExisting(dir: string): string {
  let d = path.resolve(dir);
  while (!fs.existsSync(d)) { const up = path.dirname(d); if (up === d) break; d = up; }
  return d;
}

export const GB = 2 ** 30;
export const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

/** Heavy work stops below this much free disk where it writes. */
export const HEAVY_MIN_FREE_BYTES = 2 * GB;

/** The fix for a nearly full disk, said the same way everywhere. */
export const MOVE_DATA_FIX = "move the plugin's data to a bigger drive: set AIW_HOME to a folder there (the service must be restarted), or clean finished worktrees (the folders of finished tickets under its worktrees folder)";

/** Heavy work could not start: the disk it writes to is nearly full. The step pauses for you (waitsFor "user"). */
export class LowDisk extends Error {
  constructor(readonly folder: string, readonly freeBytes: number, readonly what: string) {
    super(`Less than ${gb(HEAVY_MIN_FREE_BYTES)} of free disk for ${what}: ${folder} has ${gb(freeBytes)} free. Free some space there or ${MOVE_DATA_FIX}, then resume.`);
    this.name = "LowDisk";
  }
}

/** The pause text for a LowDisk stop: what could not start, the folder and its free space, the fix, how to go on. */
export function lowDiskReason(e: LowDisk, ref: string): string {
  return `Disk nearly full – ${e.what} needs at least ${gb(HEAVY_MIN_FREE_BYTES)} free, but ${e.folder} has ${gb(e.freeBytes)} free. Free some space there or ${MOVE_DATA_FIX}. Then reply \`resume ${ref}\`.`;
}

/**
 * 21 Nov (E2): before heavy work that writes to `dir` (an environment build, a temporary database, a browser run): stop
 * with LowDisk when its disk has less than 2 GB free. Unknown free space (an unsupported file system) never stops it.
 */
export function requireFreeDisk(dir: string, what: string): void {
  const free = probe.freeDiskBytes(dir);
  if (free !== undefined && free < HEAVY_MIN_FREE_BYTES) throw new LowDisk(nearestExisting(dir), free, what);
}

/** Where the plugin keeps its data, the free disk there and the biggest folders (each walk capped). */
export function dataFolders(maxMsEach = 1500): { home: string; freeBytes?: number; sizes: { name: string; dir: string; bytes?: number }[] } {
  const home = paths.home();
  const sizes = [["worktrees", paths.worktrees()], ["environments", path.join(home, "envs")]]
    .filter(([, d]) => fs.existsSync(d))
    .map(([name, dir]) => ({ name, dir, bytes: probe.folderBytes(dir, maxMsEach) }));
  return { home, freeBytes: probe.freeDiskBytes(home), sizes };
}
