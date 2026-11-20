import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/**
 * How the plugin starts the Claude Code process of an agent (Agent SDK `spawnClaudeCodeProcess`).
 *
 * The SDK's own spawn stops only claude.exe itself. On Windows the processes the agent started (bash → python -m pytest,
 * npm, a dev server…) then live on as orphans: on 19 Nov two paused agents left test runs of ~1 GB going for hours,
 * against the shared test database, while the next attempt ran its own. Here stopping an agent stops its whole tree,
 * and agents still running when the service shuts down are stopped with it.
 */

const live = new Set<ChildProcess>();

/** Stop a process and everything it started. Never throws. */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
    else { try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); } }
  } catch { /* already gone */ }
}

export function spawnAgentProcess(o: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal?: AbortSignal }): ChildProcess {
  const child = spawn(o.command, o.args, {
    cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    detached: process.platform !== "win32",                 // own process group on Linux/macOS, so -pid reaches the tree
  });
  child.stderr?.resume();                                   // never let an unread stderr pipe block the agent
  live.add(child);
  child.once("exit", () => live.delete(child));
  const kill = child.kill.bind(child);
  // the SDK calls kill() when the call is aborted or closed: take the tree down, not just claude.exe
  (child as any).kill = (signal?: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
    try { return kill(signal); } catch { return false; }
  };
  o.signal?.addEventListener("abort", () => (child as any).kill("SIGKILL"), { once: true });
  return child;
}

/** Agents still running (for the shutdown hook and tests). */
export function liveAgentProcesses(): number { return live.size; }

/** Stop every agent process tree – the service is shutting down. */
export function killAllAgents(): void {
  for (const c of live) killTree(c.pid);
  live.clear();
}

let hooked = false;
/** Once per process: agents die with the service (stop, restart, crash) instead of running on as orphans. */
export function stopAgentsOnExit(): void {
  if (hooked) return;
  hooked = true;
  process.once("exit", killAllAgents);                       // the service's own shutdown ends in process.exit()
}
