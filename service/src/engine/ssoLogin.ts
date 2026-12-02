import { spawn, type ChildProcess } from "node:child_process";
import { logger } from "../core/log.js";
import { awsCli } from "./ssoKeys.js";

/**
 * 3.3 (F1): an expired AWS SSO sign-in is finished from Teams – no terminal needed. The plugin starts
 * `aws sso login --profile <p> --use-device-code --no-browser` itself; the CLI prints a sign-in link and a short code and
 * then waits until the person approves it in any browser. The link and code go to Teams; when they click Allow, the CLI
 * finishes and the waiting work notices the new sign-in by itself (autoResume.ssoSignedInAgain).
 * 2 Dec (KAN-127): the Teams assistant promised such a link but the plugin could not make one.
 */
export interface DeviceLogin { url: string; code?: string; startedAt: number }

/** The link and code from the CLI's output (exported for tests). The pre-filled link (…&user_code=…) is preferred. */
export function parseDeviceLogin(out: string): { url?: string; code?: string } {
  const urls = [...out.matchAll(/https:\/\/\S+/g)].map((m) => m[0].replace(/[).,]+$/, ""));
  const code = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(out)?.[1];
  const url = urls.find((u) => /user_code=/i.test(u)) ?? urls.at(-1);
  return { url, code };
}

/** How long a started login stays valid for reuse (the CLI's device code lives ~10 minutes). */
const REUSE_MS = 8 * 60_000;
const running = new Map<string, { proc: ChildProcess; login?: DeviceLogin; done: boolean }>();

/** Tests: replace how the CLI is started. */
let spawnCli: (cli: string, args: string[]) => ChildProcess = (cli, args) => spawn(cli, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
export function setSsoLoginSpawn(f: typeof spawnCli): void { spawnCli = f; }
export function _resetSsoLogins(): void { for (const r of running.values()) { try { r.proc.kill(); } catch { /* gone */ } } running.clear(); }

/**
 * Start (or reuse) a device-code sign-in for the profile; resolves with its link and code, or undefined when the CLI is
 * missing or printed no link within `waitMs`. The CLI keeps running in the background until it is approved or expires.
 */
export async function startSsoDeviceLogin(profile: string, waitMs = 20_000): Promise<DeviceLogin | undefined> {
  const have = running.get(profile);
  if (have && !have.done && have.login && Date.now() - have.login.startedAt < REUSE_MS) return have.login;
  const cli = awsCli();
  if (!cli) return undefined;
  let proc: ChildProcess;
  try { proc = spawnCli(cli, ["sso", "login", "--profile", profile, "--use-device-code", "--no-browser"]); } catch (e: any) { logger.warn("sso device login could not start", { profile, error: e?.message }); return undefined; }
  const entry: { proc: ChildProcess; login?: DeviceLogin; done: boolean } = { proc, done: false };
  running.set(profile, entry);
  let out = "";
  return await new Promise<DeviceLogin | undefined>((resolve) => {
    let settled = false;
    const finish = (v: DeviceLogin | undefined) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish(undefined), waitMs);
    const onData = (d: Buffer | string) => {
      out += String(d);
      const p = parseDeviceLogin(out);
      // the code line comes after the link; the pre-filled link may follow it – wait a moment for it
      if (p.url && p.code) { entry.login = { url: p.url, code: p.code, startedAt: Date.now() }; setTimeout(() => { const q = parseDeviceLogin(out); if (q.url) entry.login!.url = q.url; finish(entry.login); }, 300); }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("exit", (code) => {
      entry.done = true;
      logger.info("sso device login ended", { profile, code });
      finish(entry.login);
    });
    proc.on("error", () => { entry.done = true; finish(undefined); });
  });
}

/** The Teams lines for a started login. */
export function deviceLoginText(profile: string, l: DeviceLogin, ref?: string): string {
  return [
    `**Sign in to AWS (${profile}):** open ${l.url}`,
    l.code ? `If it asks for a code, enter **${l.code}**, then click **Allow**.` : "Then click **Allow**.",
    `That's all – I notice the sign-in within a few minutes and continue by myself. The link works for about 10 minutes${ref ? `; say "resume ${ref}" for a new one` : ""}.`,
  ].join("\n");
}
