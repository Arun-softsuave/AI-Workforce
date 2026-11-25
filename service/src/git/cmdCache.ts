import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { db, getMeta, setMeta } from "../core/db.js";
import { sha256 } from "../core/util.js";

/**
 * B4 (21 Nov): a results cache for long check / test commands. Measured on 3 tickets: everything re-ran after every
 * change – the same CI jobs on the same code in implement_test, again after the review and again at the final check.
 * A command that PASSED on exactly this code (the git tree of HEAD, nothing uncommitted) with the same command line,
 * environment and lockfiles is not run again. Only passes are stored; a failure always runs again. Nothing secret is
 * stored: the key is a hash, the value only the time.
 */

const PREFIX = "cmdpass:";
const KEEP_MS = 7 * 86_400_000;

/** The files beside the code that change a result although the tree does not show them (git-ignored .env files). */
const SIDE_FILES = /^\.env(\..+)?$/;
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "uv.lock", "poetry.lock", "Pipfile.lock"];

function gitOut(cwd: string, args: string[]): string {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
}

/**
 * The key of a command on this folder's code, or undefined when it must not be cached: not a git folder, or it has
 * uncommitted changes (then the tree of HEAD is not what runs). `env`: the variables that count – their names and a
 * hash of their values (never the values themselves).
 */
export function commandKey(cmd: string, cwd: string, env: Record<string, string> = {}, label = ""): string | undefined {
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  const tree = gitOut(cwd, ["rev-parse", "HEAD^{tree}"]);
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return undefined;
  if (gitOut(cwd, ["status", "--porcelain", "--untracked-files=normal"]) !== "") return undefined;
  const names = Object.keys(env).sort();
  const values = sha256(names.map((k) => `${k}=${env[k]}`).join("\n"));
  const side: string[] = [];
  try {
    for (const f of fs.readdirSync(cwd).filter((n) => SIDE_FILES.test(n) || LOCKFILES.includes(n)).sort()) {
      try { side.push(`${f}:${sha256(fs.readFileSync(path.join(cwd, f)).toString("binary"))}`); } catch { /* unreadable: left out */ }
    }
  } catch { /* folder gone */ }
  // 2.5 (B1, B2): the label is NOT part of the key – the same command on the same code with the same environment is one
  // result, whichever step ran it (a CI job and the test command, a project check and the same CI lint step)
  void label;
  return sha256([tree, "clean", cmd.trim().replace(/\s+/g, " "), names.join(","), values, side.join(";"), `node${process.versions.node.split(".")[0]}`].join("\n"));
}

/** When this exact command last passed on this exact code (ISO time), or undefined. */
export function cachedPass(key: string | undefined): string | undefined {
  if (!key) return undefined;
  try {
    const v = getMeta(PREFIX + key);
    if (!v) return undefined;
    const at = String(JSON.parse(v).at ?? "");
    return at && Date.now() - new Date(at).getTime() < KEEP_MS ? at : undefined;
  } catch { return undefined; }
}

/** Remember a pass (and drop entries older than 7 days, so the table stays small). Never throws. */
export function rememberPass(key: string | undefined, at = new Date()): void {
  if (!key) return;
  try {
    setMeta(PREFIX + key, JSON.stringify({ at: at.toISOString() }));
    db().prepare("DELETE FROM meta WHERE key LIKE ? AND json_extract(value,'$.at') < ?").run(`${PREFIX}%`, new Date(Date.now() - KEEP_MS).toISOString());
  } catch { /* a cache is a convenience */ }
}

/** The text a reused result starts with. */
export const reusedLine = (at: string) => `(reused: passed on this exact code at ${at})`;
