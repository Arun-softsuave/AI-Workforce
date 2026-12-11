import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";

/**
 * 3.5.1 (L34): the command processes the service starts in a ticket's folders (checks, test runs), by folder – so a
 * pause or cancel stops them at once instead of letting a 12-minute check run on (KAN-141, 11 Dec).
 */
const running = new Map<ChildProcess, string>();

const norm = (d: string) => path.resolve(d).replace(/[\\/]+$/, "").toLowerCase();

/** Remember a started command process under its working folder (forgotten when it exits). */
export function trackProcess(child: ChildProcess, cwd: string): void {
  if (!child?.pid || !cwd) return;
  running.set(child, norm(cwd));
  child.once("exit", () => running.delete(child));
}

/** Tests replace how a process tree is stopped. */
let killer: ((pid: number) => void) | undefined;
export function setProcessKiller(f: typeof killer): void { killer = f; }

function killTree(pid: number): void {
  if (killer) return killer(pid);
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
    else { try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); } }
  } catch { /* already gone */ }
}

/** Stop every tracked command running in (or below) one of these folders. Returns how many were stopped. */
export function stopProcessesIn(dirs: (string | undefined | null)[]): number {
  const roots = dirs.filter((d): d is string => !!d).map(norm);
  if (!roots.length) return 0;
  let n = 0;
  for (const [child, dir] of [...running]) {
    if (!roots.some((r) => dir === r || dir.startsWith(`${r}${path.sep}`) || dir.startsWith(`${r}/`))) continue;
    if (child.pid) { killTree(child.pid); n++; }
    running.delete(child);
  }
  return n;
}

/** How many tracked commands run now (tests). */
export function trackedProcesses(): number { return running.size; }
