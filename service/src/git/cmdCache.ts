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

// ------------------------------------------------------------------ 2.6.7: a pass survives commits that change no code

const LOOSE = "cmdpass-loose:";

/** The command's key WITHOUT the code tree (environment, lockfiles and .env files still count). */
function looseKey(cmd: string, cwd: string, env: Record<string, string>): string | undefined {
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  const names = Object.keys(env).sort();
  const side: string[] = [];
  try {
    for (const f of fs.readdirSync(cwd).filter((n) => SIDE_FILES.test(n) || LOCKFILES.includes(n)).sort()) {
      try { side.push(`${f}:${sha256(fs.readFileSync(path.join(cwd, f)).toString("binary"))}`); } catch { /* unreadable */ }
    }
  } catch { return undefined; }
  return sha256(["loose", cwd.toLowerCase(), cmd.trim().replace(/\s+/g, " "), names.join(","), sha256(names.map((k) => `${k}=${env[k]}`).join("\n")), side.join(";"), `node${process.versions.node.split(".")[0]}`].join("\n"));
}

/** Remember which commit a command passed on (clean tree only), so a later commit that changes no code can reuse it. */
export function rememberLoosePass(cmd: string, cwd: string, env: Record<string, string> = {}, at = new Date()): void {
  try {
    if (gitOut(cwd, ["status", "--porcelain", "--untracked-files=normal"]) !== "") return;
    const commit = gitOut(cwd, ["rev-parse", "HEAD"]);
    const k = looseKey(cmd, cwd, env);
    if (!k || !/^[0-9a-f]{40,64}$/.test(commit)) return;
    setMeta(LOOSE + k, JSON.stringify({ at: at.toISOString(), commit }));
  } catch { /* a cache is a convenience */ }
}

/** Documentation and repository metadata: never read by a build, a test or a type check. */
const DOC_FILE = /(^|\/)(docs?\/.*|[^/]+\.(md|mdx|rst|adoc|txt)|LICEN[CS]E[^/]*|CHANGELOG[^/]*|\.editorconfig|\.gitattributes|CODEOWNERS)$/i;
/** .gitignore decides which files a linter / formatter visits (ruff, eslint) – it counts as code for those jobs only. */
const IGNORE_FILE = /(^|\/)\.gitignore$/i;

/**
 * Is every change between `from` and HEAD free of code? Documentation always; .gitignore unless the job reads it
 * (`ignoreAware`: lint / format / types); a DELETED file only when it is junk (`isJunk`, e.g. coverage data). Exported for tests.
 */
export function onlyNonCodeChanges(nameStatus: string, ignoreAware: boolean, isJunk: (file: string) => boolean): boolean {
  const lines = nameStatus.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.every((l) => {
    const [status, ...rest] = l.split(/\t/);
    const file = rest[rest.length - 1] ?? "";
    if (!file) return false;
    if (status.startsWith("D") && isJunk(file)) return true;
    if (status.startsWith("R") || status.startsWith("C")) return rest.every((f) => DOC_FILE.test(f));
    if (DOC_FILE.test(file)) return true;
    return !ignoreAware && IGNORE_FILE.test(file);
  });
}

/**
 * 2.6.7: when this command passed on an EARLIER commit of this folder and every commit since changed no code (a junk
 * file removed, docs, .gitignore for a test job), the pass still holds: the time it passed, else undefined. 26 Nov
 * (KAN-90): removing a stray coverage file and a .gitignore line re-ran 11 CI jobs that had just passed.
 */
export function passedBeforeNonCodeChanges(cmd: string, cwd: string, env: Record<string, string> = {}, opts: { ignoreAware?: boolean; isJunk?: (file: string) => boolean } = {}): string | undefined {
  try {
    const k = looseKey(cmd, cwd, env);
    if (!k) return undefined;
    const v = getMeta(LOOSE + k);
    if (!v) return undefined;
    const { at, commit } = JSON.parse(v);
    if (!at || Date.now() - new Date(at).getTime() > KEEP_MS || !/^[0-9a-f]{40,64}$/.test(String(commit))) return undefined;
    if (gitOut(cwd, ["status", "--porcelain", "--untracked-files=normal"]) !== "") return undefined;
    // the old commit must still be in this branch's history (a rebase rewrote it: everything counts as changed)
    try { execFileSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd, windowsHide: true, stdio: "ignore" }); } catch { return undefined; }
    const diff = gitOut(cwd, ["diff", "--name-status", commit, "HEAD"]);
    return onlyNonCodeChanges(diff, !!opts.ignoreAware, opts.isJunk ?? (() => false)) ? String(at) : undefined;
  } catch { return undefined; }
}

/** The text a reused result starts with. */
export const reusedLine = (at: string) => `(reused: passed on this exact code at ${at})`;
