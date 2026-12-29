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

// ------------------------------------------------------------------ 2.6.7: test workers that fit this computer

/**
 * The parallel test workers this computer allows right now: about 1.5 GB per worker, never more than half the cores, at
 * most 4. 26 Nov: `pytest -n 8` with coverage started with ~2 GB free and was killed; KAN-90 stalled for 45 minutes.
 */
export function testWorkers(freeBytes = os.freemem(), cores = os.cpus().length): number {
  return Math.max(1, Math.min(4, Math.floor(cores / 2), Math.floor(freeBytes / (1.5 * 1024 ** 3))));
}

/**
 * A test command with its parallel workers capped at `max` (pytest-xdist `-n N` / `-n auto` / `--numprocesses`, vitest /
 * jest `--maxWorkers` / `--max-workers`), plus the variables that cap a worker count the command does not name. The
 * result of a test does not depend on how many workers ran it, so the cache key keeps the original command.
 */
export function capTestWorkers(cmd: string, max: number): { command: string; env: Record<string, string> } {
  const n = String(Math.max(1, Math.floor(max)));
  let command = cmd.replace(/(\s(?:-n|--numprocesses)[=\s]+)(auto|logical|\d+)\b/g, (m, flag, v) => (v === "auto" || v === "logical" || Number(v) > Number(n) ? `${flag}${n}` : m));
  command = command.replace(/(\s--max-?[wW]orkers[=\s]+)(\d+%?|\d+)/g, (m, flag, v) => (/%$/.test(v) || Number(v) > Number(n) ? `${flag}${n}` : m));
  return { command, env: { PYTEST_XDIST_AUTO_NUM_WORKERS: n } };
}

/** Did a test run die for lack of memory (killed workers, heap out of memory, exit 137)? */
export function killedForMemory(output: string, code: number): boolean {
  if (code === 137 || code === 134) return true;
  // the runner or the system says a process died (never words a test's own output could contain)
  if (/heap out of memory|ENOMEM|worker '?gw\d+'? crashed|node down: Not properly terminated|replacing crashed worker|Worker terminated due to reaching memory limit|signal SIGKILL|^\s*Killed\s*$/im.test(output)) return true;
  // 3.4.6 (B14): "MemoryError" / "out of memory" count only when the runner reported no ordinary test failures – a test
  // that checks or raises MemoryError and fails is a failure of the code, not this computer
  if (/MemoryError|out of memory/i.test(output)) return !/\b\d+ (failed|failing|failures?)\b|^FAILED |^\s*(✕|×|✗) |Tests?:\s+\d+ failed|--- FAIL:|^test result: FAILED|AssertionError/im.test(output);
  return false;
}

/** A Claude usage / rate limit – continuing would only fail again. */
export const USAGE_LIMIT = /hit your .{0,20}limit|usage limit|rate.?limit|resets \d/i;

/**
 * When a usage limit resets, from the message ("resets 9pm (Asia/Kolkata)", "resets at 21:30", "try again in 2 hours");
 * an hour from now when the message does not say. Never earlier than 5 minutes from now.
 */
export function usageResetAt(text: string, now = new Date()): string {
  const t = String(text ?? "");
  const floor = now.getTime() + 5 * 60_000;
  const inMatch = /in\s+(\d+)\s*(minute|min|hour|hr|h)\w*/i.exec(t);
  if (inMatch) {
    const n = Number(inMatch[1]);
    const ms = /^h/i.test(inMatch[2]) ? n * 3_600_000 : n * 60_000;
    return new Date(Math.max(floor, now.getTime() + ms + 60_000)).toISOString();
  }
  const at = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(t);
  if (at) {
    let h = Number(at[1]) % 12;
    if (!at[3]) h = Number(at[1]);
    else if (/pm/i.test(at[3])) h += 12;
    const m = Number(at[2] ?? 0);
    // the hour is in the user's local time (the CLI prints it that way)
    const d = new Date(now); d.setHours(h, m, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return new Date(Math.max(floor, d.getTime() + 2 * 60_000)).toISOString();
  }
  return new Date(Math.max(floor, now.getTime() + 60 * 60_000)).toISOString();
}

/**
 * 3.2 (Step 5): a Claude usage limit hit inside ANY step (a fix round of the final check, a review agent …). The step
 * pauses until the reset and resumes by itself (waitsFor retry_at) – no retries that fail the same way, no "implementer
 * agent failed: success" (KAN-127, 1 Dec 19:17: the 5-hour limit, read as a crash and retried at once).
 */
export class UsageLimit extends Error {
  readonly resetAt: string;
  constructor(text: string, now = new Date()) {
    const resetAt = usageResetAt(text, now);
    super(`Claude usage limit reached – continuing at ${resetAt.slice(11, 16)} UTC when it resets (${String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 120)})`);
    this.name = "UsageLimit";
    this.resetAt = resetAt;
  }
}

/** The text of an agent result that is really a usage limit (the SDK reports it as an error result with subtype "success"). */
export function usageLimitText(...texts: unknown[]): string | undefined {
  // strict: a test named after a rate limit must never pause a ticket – only the CLI's own limit wording
  const t = texts.map((x) => String(x ?? "")).find((x) => /hit your .{0,20}limit|usage limit (reached|exceeded)|limit (·|-|–) resets|resets \d{1,2}(:\d{2})?\s*(am|pm)/i.test(x));
  return t;
}

/** 3.10: the account itself refuses (signed out, disabled, no credit) – sending "carry on" again cannot help, a person must act. */
export function accountErrorText(text: unknown): string | undefined {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length < 400 && /organization has disabled Claude|^Invalid API key|OAuth token (has |is )?(expired|revoked|invalid)|please run \/login|^Not logged in|credit balance is too low/i.test(t) ? t : undefined;
}

// ------------------------------------------------------------------ 3.4.4: one worker budget for the whole computer

/**
 * 3.4.4: the parallel test workers are SHARED by every check running on this computer at once (two repositories' CI, two
 * tickets, a CLI run): each check leases its share – the computer's worker count split between the checks running now –
 * and gives it back when done. Leases of this service are counted in memory; other processes' leases are files under
 * the locks folder (a file whose process is gone, or older than 6 hours, no longer counts).
 */
const leases = new Map<string, number>();
const LEASE_MAX_AGE_MS = 6 * 3600_000;
function leaseDir(): string { return path.join(paths.home(), "locks"); }
function otherLeases(): number {
  try {
    let n = 0;
    for (const f of fs.readdirSync(leaseDir())) {
      const m = /^workers-(\d+)-/.exec(f);
      if (!m || Number(m[1]) === process.pid) continue;
      const full = path.join(leaseDir(), f);
      let alive = true;
      try { process.kill(Number(m[1]), 0); } catch (e: any) { alive = e?.code === "EPERM"; }
      const old = Date.now() - fs.statSync(full).mtimeMs > LEASE_MAX_AGE_MS;
      if (alive && !old) n++; else { try { fs.unlinkSync(full); } catch { /* another process tidied it */ } }
    }
    return n;
  } catch { return 0; }
}

export function leaseTestWorkers(holder: string, total = testWorkers(probe.freeMemBytes())): { workers: number; release(): void } {
  const id = `${holder.replace(/[^\w.-]+/g, "_").slice(0, 60)}-${Math.random().toString(36).slice(2, 8)}`;
  leases.set(id, Date.now());
  const file = path.join(leaseDir(), `workers-${process.pid}-${id}.json`);
  try { fs.mkdirSync(leaseDir(), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ holder, at: new Date().toISOString() })); } catch { /* counted in memory only */ }
  const active = leases.size + otherLeases();
  const workers = Math.max(1, Math.floor(total / Math.max(1, active)));
  let released = false;
  return { workers, release() { if (released) return; released = true; leases.delete(id); try { fs.unlinkSync(file); } catch { /* gone */ } } };
}

/** How many checks hold a worker lease now (this service and other processes). */
export function activeWorkerLeases(): number { return leases.size + otherLeases(); }
