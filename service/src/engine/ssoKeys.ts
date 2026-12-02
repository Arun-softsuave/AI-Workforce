/**
 * Cloud keys from an AWS SSO sign-in (23 Nov). When a project's settings name an SSO profile (AWS_PROFILE in its .env or
 * saved with `aiw secret set AWS_PROFILE <project>`), the plugin asks the AWS CLI for that profile's current temporary
 * keys every time it starts the project locally, so keys that last only an hour never go stale in the vault. Stored
 * AWS keys are used as before when no profile is named. Nothing is printed or written to a file.
 *
 * When the SSO sign-in itself has expired, the keys are left out and `ssoProblem()` says so; the caller asks the user
 * once to run `aws sso login --profile <name>`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { logger } from "../core/log.js";

const CACHE_MS = 5 * 60_000;
let cache: { profile: string; at: number; keys: Record<string, string>; expires?: string } | undefined;
let problem: { profile: string; reason: string; at: number } | undefined;

/** The AWS CLI on this computer (PATH first, then the default Windows / macOS / Linux places). */
export function awsCli(): string | undefined {
  const candidates = process.platform === "win32"
    ? ["C:\\Program Files\\Amazon\\AWSCLIV2\\aws.exe", "C:\\Program Files (x86)\\Amazon\\AWSCLIV2\\aws.exe"]
    : ["/usr/local/bin/aws", "/usr/bin/aws", "/opt/homebrew/bin/aws"];
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["aws"], { stdio: "ignore", windowsHide: true });
    return "aws";
  } catch { /* not on PATH */ }
  return candidates.find((c) => fs.existsSync(c));
}

/** Is this an SSO profile in ~/.aws/config (sso_session or sso_start_url)? */
export function isSsoProfile(profile: string, configText?: string): boolean {
  let text = configText;
  if (text === undefined) {
    try { text = fs.readFileSync(process.env.AWS_CONFIG_FILE ?? path.join(os.homedir(), ".aws", "config"), "utf8"); } catch { return false; }
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `[profile ${profile}]` || (profile === "default" && l.trim() === "[default]"));
  if (start < 0) return false;
  for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) if (/^\s*(sso_session|sso_start_url)\s*=/.test(lines[i])) return true;
  return false;
}

/** The SSO profile a project's settings name, if any. */
export function ssoProfileOf(env: Record<string, string>): string | undefined {
  const p = (env.AWS_PROFILE ?? env.AWS_DEFAULT_PROFILE ?? "").trim();
  return p && isSsoProfile(p) ? p : undefined;
}

/** 3.3 (C3): keys handed to a backend must live at least this long (a screenshot run with its retries fits in it). */
export const MIN_LEFT_MS = 45 * 60_000;

/**
 * Drop the AWS CLI's cached role keys with this key id (~/.aws/cli/cache/*.json – the CLI makes them again from the SSO
 * sign-in on the next export). Only that one file; nothing else is touched. True when one was dropped.
 */
export function dropCachedRoleKeys(cacheDir: string, accessKeyId: string | undefined): boolean {
  if (!accessKeyId) return false;
  try {
    for (const f of fs.readdirSync(cacheDir)) {
      if (!f.endsWith(".json")) continue;
      const p = path.join(cacheDir, f);
      try {
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        if (j?.Credentials?.AccessKeyId === accessKeyId) { fs.unlinkSync(p); return true; }
      } catch { /* not a credentials file */ }
    }
  } catch { /* no cache folder */ }
  return false;
}

/** What went wrong with the SSO keys last time (for the Teams message), if anything. */
export function ssoProblem(): { profile: string; reason: string } | undefined {
  return problem && Date.now() - problem.at < 30 * 60_000 ? problem : undefined;
}

/**
 * The profile's temporary keys (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN), or undefined when the
 * CLI is missing or the SSO sign-in has expired (then ssoProblem() explains it). Cached for 5 minutes.
 */
export function ssoKeys(profile: string, run: (cli: string, args: string[]) => string = (cli, args) => execFileSync(cli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, windowsHide: true }), cacheDir = path.join(os.homedir(), ".aws", "cli", "cache")): Record<string, string> | undefined {
  if (cache && cache.profile === profile && Date.now() - cache.at < CACHE_MS && (!cache.expires || Date.parse(cache.expires) - Date.now() > MIN_LEFT_MS)) return cache.keys;
  const cli = awsCli();
  if (!cli) { problem = { profile, reason: "the AWS CLI is not installed (winget install -e --id Amazon.AWSCLI)", at: Date.now() }; return undefined; }
  try {
    const exportKeys = () => JSON.parse(run(cli, ["configure", "export-credentials", "--profile", profile, "--format", "process"]));
    let c = exportKeys();
    // 3.3 (C3): the CLI hands out its CACHED role keys even with minutes left – KAN-127's backend got keys with ~20 min of
    // life and its sign-in died mid-capture. With less than MIN_LEFT_MS left, that one cached entry (matched by its key id)
    // is dropped and the keys are exported again: new role keys from the SSO sign-in, which lives for hours.
    if (c?.Expiration && Date.parse(c.Expiration) - Date.now() < MIN_LEFT_MS && dropCachedRoleKeys(cacheDir, c.AccessKeyId)) c = exportKeys();
    if (!c.AccessKeyId || !c.SecretAccessKey) throw new Error("no keys in the answer");
    const keys: Record<string, string> = { AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey };
    if (c.SessionToken) keys.AWS_SESSION_TOKEN = c.SessionToken;
    if (c.Expiration) keys.AWS_CREDENTIAL_EXPIRATION = c.Expiration;
    cache = { profile, at: Date.now(), keys, expires: c.Expiration };
    problem = undefined;
    return keys;
  } catch (e: any) {
    const text = String(e?.stderr ?? e?.message ?? e);
    const expired = /token.*(expired|invalid)|sso.*(session|token).*(expired|invalid)|refresh|aws sso login|Error loading SSO Token/i.test(text);
    problem = { profile, reason: expired ? `the AWS SSO sign-in for "${profile}" has expired – run: aws sso login --profile ${profile}` : `could not read the "${profile}" SSO keys (${text.replace(/\s+/g, " ").slice(0, 160)})`, at: Date.now() };
    logger.warn("sso keys unavailable", { profile, expired });
    return undefined;
  }
}

/**
 * The project's env with fresh SSO keys when it names an SSO profile. Stored keys are replaced by the profile's (an SSO
 * profile wins – it is the newer, refreshable source). Without a profile the env is returned unchanged.
 */
export function withSsoKeys(env: Record<string, string>, read: typeof ssoKeys = ssoKeys): Record<string, string> {
  const profile = ssoProfileOf(env);
  if (!profile) return env;
  const keys = read(profile);
  if (!keys) return env;
  return { ...env, ...keys };
}

/** Tests only. */
export function _resetSsoCache(): void { cache = undefined; problem = undefined; }
