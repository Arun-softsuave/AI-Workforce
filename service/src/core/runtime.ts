import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { paths, ensureBaseDirs } from "./paths.js";

/** runtime.json tells clients (CLI, MCP server, hooks) where the local service listens. */
export interface Runtime { pid: number; port: number; token: string; startedAt: string; version: string }

export function readRuntime(): Runtime | undefined {
  try { return JSON.parse(fs.readFileSync(paths.runtime(), "utf8")); } catch { return undefined; }
}

export function writeRuntime(r: Runtime): void {
  ensureBaseDirs();
  fs.writeFileSync(paths.runtime(), JSON.stringify(r, null, 2), { mode: 0o600 });
}

export function clearRuntime(): void {
  try { fs.rmSync(paths.runtime()); } catch { /* ignore */ }
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; }
}

/** The command line of a running process, or undefined when it can't be read here. */
export function processCommandLine(pid: number): string | undefined {
  try {
    if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
    if (process.platform === "win32") {
      return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}").CommandLine`],
        { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    }
    return execFileSync("ps", ["-o", "command=", "-p", String(Math.trunc(pid))], { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return undefined; }
}

let commandLineOf: (pid: number) => string | undefined = processCommandLine;
/** Tests: a fake process table. */
export function setCommandLineReaderForTests(f: ((pid: number) => string | undefined) | null): void { commandLineOf = f ?? processCommandLine; }

/**
 * 3.3.3 (OBSERVED-BUGS #17): a lock or runtime.json pid is the service only when that pid runs the service's daemon.
 * After a reboot Windows can give the old pid to another program – the service then quit as "already running" and
 * stayed off for 4 days. A command line that can't be read counts as the service (the old, safe behaviour).
 */
export function serviceAlive(pid: number): boolean {
  if (!pid || !pidAlive(pid)) return false;
  const cmd = commandLineOf(pid);
  if (cmd === undefined || cmd === "") return true;
  return /daemon[\\/]+main\.(js|ts)|aiw-agentd/i.test(cmd);
}

/** Call the local service API. Returns undefined when the service is not running. */
export async function api<T = any>(method: string, p: string, body?: unknown, timeoutMs = 10_000): Promise<T | undefined> {
  const rt = readRuntime();
  if (!rt || !pidAlive(rt.pid)) return undefined;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${rt.port}${p}`, {
      method, signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "X-AIW-Token": rt.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) throw new Error(data.error ?? `service returned ${res.status}`);
    return data as T;
  } catch (e: any) {
    if (e.name === "AbortError" || /ECONNREFUSED|fetch failed/.test(e.message)) return undefined;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Ask the service to run a scheduler pass now (after approvals, manual runs, …). Silent if not running. */
export async function kick(): Promise<void> {
  try { await api("POST", "/api/kick", {}, 3000); } catch { /* best effort */ }
}

/** The plugin's own version, from its manifest (before 3.11 a second number here had to be changed by hand, and was forgotten). */
export const VERSION: string = (() => {
  try { return String(JSON.parse(fs.readFileSync(new URL("../../../.claude-plugin/plugin.json", import.meta.url), "utf8")).version || "unknown"); } catch { return "unknown"; }
})();
