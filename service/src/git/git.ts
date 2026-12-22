import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { trackProcess } from "../core/procs.js";
import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { sha256 } from "../core/util.js";
import { stripAttribution } from "../core/attribution.js";

export class GitError extends Error {}

export function git(cwd: string, args: string[], opts: { allowFail?: boolean; extraHeader?: string; env?: Record<string, string> } = {}): string {
  // Safety: never fall back to the process's current directory (that could be an unrelated repository).
  if (!cwd || !fs.existsSync(cwd)) throw new GitError(`git ${args[0]}: working directory missing (${cwd || "none"})`);
  const full = opts.extraHeader ? ["-c", `http.extraheader=${opts.extraHeader}`, ...args] : args;
  try {
    const out = execFileSync("git", full, { windowsHide: true, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, env: opts.env ? { ...process.env, ...opts.env } : undefined }).trim();
    if (args[0] === "push") { notePushed(cwd); void import("../engine/ledger.js").then((L) => L.ledgerWrite({ target: "git", action: args.includes("--delete") ? "delete branch" : "push", ref: String(args[args.length - 1] ?? "").replace(/^.*refs\/heads\//, ""), result: "done" })).catch(() => undefined); }
    return out;
  } catch (e: any) {
    if (opts.allowFail) return "";
    // 27 Nov (KAN-90): hooks such as pre-commit write their verdict to stdout – keep it, or a refused commit says nothing
    const out = String(e.stdout ?? "").trim();
    const msg = [String(e.stderr ?? e.message).trim(), out].filter(Boolean).join("\n").replace(/AUTHORIZATION: basic \S+/gi, "AUTHORIZATION: ***");
    throw new GitError(`git ${args[0]} failed: ${msg.trim()}`);
  }
}

/**
 * I2 / G13: every commit the plugin pushed (its HEAD after a push), so a new head on our PR branch that the plugin did
 * NOT push is recognised as yours or a teammate's – even when it was pushed with the same GitHub login.
 */
const pushedFile = () => path.join(paths.home(), "pushed-shas.txt");
function notePushed(cwd: string): void {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { windowsHide: true, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) return;
    const f = pushedFile();
    fs.appendFileSync(f, `${sha}\n`);
    const st = fs.statSync(f);
    if (st.size > 400_000) fs.writeFileSync(f, fs.readFileSync(f, "utf8").split("\n").filter(Boolean).slice(-4000).join("\n") + "\n");
  } catch { /* best effort */ }
}
export function pushedByPlugin(sha: string): boolean {
  if (!sha) return false;
  try { return fs.readFileSync(pushedFile(), "utf8").includes(`${sha}\n`); } catch { return false; }
}

export function isGitRepo(dir: string): boolean {
  return fs.existsSync(dir) && git(dir, ["rev-parse", "--is-inside-work-tree"], { allowFail: true }) === "true";
}

export function hasRemote(repoDir: string, name = "origin"): boolean {
  return git(repoDir, ["remote"], { allowFail: true }).split(/\s+/).includes(name);
}

/** Latest commit of the base branch: origin/<base> after a fetch when a remote exists, else local <base>. */
export function resolveBase(repoDir: string, base: string): { ref: string; sha: string; /** 3.4.6 (B16): the fetch failed – this is the clone's older copy */ fetchFailed?: string } {
  if (hasRemote(repoDir)) {
    // 3.4.4: two checks of one clone fetching at once – git refuses the second ("cannot lock ref"); wait and fetch again
    let fetchFailed: string | undefined;
    for (let i = 0; i < 3; i++) {
      try { git(repoDir, ["fetch", "--quiet", "origin", base]); fetchFailed = undefined; break; }
      catch (e: any) {
        fetchFailed = String(e?.message ?? e).replace(/\s+/g, " ").trim().slice(0, 200);
        if (!/lock|unable to (create|update|write)|index\.lock|another git process/i.test(String(e?.message ?? e))) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500 * (i + 1));
      }
    }
    const sha = git(repoDir, ["rev-parse", `origin/${base}`], { allowFail: true });
    if (sha) return { ref: `origin/${base}`, sha, ...(fetchFailed ? { fetchFailed } : {}) };
  }
  const sha = git(repoDir, ["rev-parse", base], { allowFail: true });
  if (!sha) throw new GitError(`Base branch "${base}" not found`);
  return { ref: base, sha };
}

export function branchExists(repoDir: string, branch: string): boolean {
  return !!git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true });
}

/** Pick a branch name that does not exist yet – never overwrite branches we did not create. */
export function uniqueBranch(repoDir: string, wanted: string): string {
  if (!branchExists(repoDir, wanted)) return wanted;
  for (let i = 2; i < 100; i++) if (!branchExists(repoDir, `${wanted}-${i}`)) return `${wanted}-${i}`;
  throw new GitError("Could not find a free branch name");
}

/** Isolated workspace per task. The user's own working copy is never touched. */
export function createWorktree(repoDir: string, projectId: string, taskId: string, branch: string, baseRef: string, linkDirs: string[] = [], opts: { installPackages?: boolean } = {}): string {
  const wt = path.join(ensureDir(path.join(paths.worktrees(), projectId)), taskId);
  if (fs.existsSync(wt)) removeWorktree(repoDir, wt);
  git(repoDir, ["worktree", "add", "-b", branch, wt, baseRef]);
  // JS packages: the folder's OWN install from its lockfile (19 Nov: a link to the main clone's node_modules made Next.js
  // load itself twice – every page crashed in the E2E tests and screenshots); a link only when installing fails.
  // 21 Nov (B7): a caller that installs them itself, asynchronously (engine/nodeEnv.ts), passes installPackages: false
  if (opts.installPackages !== false) ensureOwnPackages(wt, repoDir);
  // Other installed dependencies (e.g. a Python virtualenv) are reused from the main clone through a link.
  for (const d of linkDirs) {
    const src = path.join(repoDir, d), dst = path.join(wt, d);
    if (fs.existsSync(src) && !fs.existsSync(dst)) { try { fs.symlinkSync(src, dst, "junction"); } catch { /* falls back to the install command */ } }
  }
  return wt;
}

/** The clean install for a JS project folder, from its lockfile (npm / pnpm / yarn / bun); undefined without one. */
export function jsInstallCommand(dir: string): string | undefined {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  if (!has("package.json")) return undefined;
  if (has("pnpm-lock.yaml")) return "npx --yes pnpm install --frozen-lockfile --prefer-offline";
  if (has("yarn.lock")) return has(".yarnrc.yml") ? "npx --yes yarn install --immutable" : "npx --yes yarn install --frozen-lockfile --prefer-offline";
  if (has("bun.lockb") || has("bun.lock")) return "bun install --frozen-lockfile";
  if (has("package-lock.json") || has("npm-shrinkwrap.json")) return "npm ci --prefer-offline --no-audit --no-fund";
  return undefined;
}

/**
 * Give a JS folder its own node_modules (installed from its lockfile; the package cache makes it ~1 minute). A folder
 * that still has a LINK to another clone's node_modules gets the link replaced. When installing is impossible, a link to
 * `fallbackRepo`'s packages is made instead (better than none). Returns how the folder ended up. Never throws.
 */
export function ensureOwnPackages(dir: string, fallbackRepo?: string): "own" | "linked" | "none" {
  const nm = path.join(dir, "node_modules");
  const cmd = jsInstallCommand(dir);
  let isLink = false;
  try { isLink = fs.lstatSync(nm).isSymbolicLink(); } catch { /* not there */ }
  if (fs.existsSync(nm) && !isLink) return "own";
  if (!cmd) return isLink ? "linked" : "none";
  if (isLink) { try { fs.unlinkSync(nm); } catch { return "linked"; } }
  const r = spawnSync(cmd, { cwd: dir, shell: true, windowsHide: true, encoding: "utf8", timeout: 15 * 60_000, env: { ...process.env, CI: "1" } });
  if (r.status === 0 && fs.existsSync(nm)) return "own";
  const src = fallbackRepo ? path.join(fallbackRepo, "node_modules") : undefined;
  if (src && fs.existsSync(src) && !fs.existsSync(nm)) { try { fs.symlinkSync(src, nm, "junction"); return "linked"; } catch { /* none */ } }
  return "none";
}

/**
 * What a fresh CI checkout has after its set-up steps: the folder minus everything git-ignored that an earlier check
 * PRODUCED – build output, test reports, coverage, screenshots (19 Nov: the E2E run left playwright-report/ behind and the
 * next `npm run lint` failed on Playwright's own JavaScript). Kept: installed packages and environments, .env files,
 * tool caches (they make runs faster and never change a result) and the plugin's own folder. Returns what was removed.
 */
const KEEP_IGNORED = /(^|\/)(node_modules|\.venv[^/]*|venv|env|\.env[^/]*|\.ai-workforce|\.python-version|\.tool-versions|\.mypy_cache|\.ruff_cache|\.pytest_cache|__pycache__|\.eslintcache|\.tsbuildinfo|\.turbo|\.cache)\/?$/;
export function cleanCheckOutputs(wt: string): string[] {
  const removed: string[] = [];
  let out = "";
  try { out = git(wt, ["status", "--porcelain", "--ignored", "--untracked-files=normal"], { allowFail: true }); } catch { return removed; }
  for (const line of out.split(/\r?\n/)) {
    if (!line.startsWith("!! ")) continue;
    const rel = line.slice(3).trim().replace(/^"|"$/g, "");
    if (!rel || KEEP_IGNORED.test(rel.replace(/\/$/, "")) || rel.includes("..")) continue;
    const abs = path.join(wt, rel);
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) continue;                 // a link we made – never followed or removed here
      fs.rmSync(abs, { recursive: true, force: true });
      removed.push(rel);
    } catch { /* in use or gone */ }
  }
  return removed;
}

/** Remove only the links we created (never the real folders they point to). */
function unlinkDependencyLinks(wt: string): void {
  for (const d of ["node_modules"]) {
    const p = path.join(wt, d);
    try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p); } catch { /* not present */ }
  }
}

export function removeWorktree(repoDir: string, wt: string): void {
  unlinkDependencyLinks(wt);
  git(repoDir, ["worktree", "remove", "--force", wt], { allowFail: true });
  if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
  git(repoDir, ["worktree", "prune"], { allowFail: true });
}

export function headSha(dir: string): string { return git(dir, ["rev-parse", "HEAD"]); }

/**
 * Commit everything except the local .ai-workforce/ folder, as the developer: the repository's / global git identity is used.
 * The message is sanitised (hard rule: no Claude / AI attribution) and no trailers are added.
 */
export function commitAll(wt: string, message: string, fallbackName = "Developer", opts: { trackedOnly?: boolean } = {}): string | undefined {
  // 3.5 (KAN-141): trackedOnly – a formatter's rewrite of files already in git; never the new files a check produced
  // (test reports, coverage, blob results) – they went into a branch once as "apply the project's formatting"
  git(wt, opts.trackedOnly ? ["add", "-u", "--", ".", ":(exclude).ai-workforce"] : ["add", "-A", "--", ".", ":(exclude).ai-workforce"]);
  if (!git(wt, ["diff", "--cached", "--name-only"])) return undefined;
  const clean = stripAttribution(message) || "update";
  const identity = git(wt, ["config", "user.email"], { allowFail: true })
    ? [] : ["-c", `user.name=${fallbackName}`, "-c", "user.email=developer@users.noreply.github.com"];
  git(wt, [...identity, "commit", "--quiet", "-m", clean]);   // the team's git hooks run as usual
  return headSha(wt);
}

export function diffAgainst(wt: string, baseSha: string): string {
  return git(wt, ["diff", `${baseSha}...HEAD`]);
}

export function changedFiles(wt: string, baseSha: string): string[] {
  return git(wt, ["diff", "--name-only", `${baseSha}...HEAD`]).split("\n").filter(Boolean);
}

export function diffHash(wt: string, baseSha: string): string { return sha256(diffAgainst(wt, baseSha)); }

export function diffStat(wt: string, baseSha: string): { files: number; added: number; removed: number } {
  const out = git(wt, ["diff", "--numstat", `${baseSha}...HEAD`]);
  let added = 0, removed = 0, files = 0;
  for (const l of out.split("\n").filter(Boolean)) {
    const [a, r] = l.split("\t");
    files++; added += +a || 0; removed += +r || 0;
  }
  return { files, added, removed };
}

/** Rebase the task branch on the latest base. Returns false (and aborts) on conflict. */
export function rebaseOnto(wt: string, baseRef: string): boolean {
  try { git(wt, ["rebase", "--quiet", baseRef]); return true; }
  catch { git(wt, ["rebase", "--abort"], { allowFail: true }); return false; }
}

/** The remote of a GitHub repository (tests point it at a local bare repository; "{repo}" picks one per repository). */
export function remoteUrl(repoFullName: string): string {
  return process.env.AIW_GIT_PUSH_URL?.replace("{repo}", repoFullName.replace("/", "_")) ?? `https://github.com/${repoFullName}.git`;
}

export function pushBranch(wt: string, repoFullName: string, branch: string, authHeader: string): void {
  git(wt, ["push", "--quiet", remoteUrl(repoFullName), `HEAD:refs/heads/${branch}`], { extraHeader: authHeader });
}

/**
 * F9: a push GitHub refused for a reason a person must fix (access or branch protection), as one plain line with what
 * is needed – or undefined for any other error (network, conflict…), which the caller handles as before.
 */
export function pushRefusal(err: unknown, repoFullName: string, branch?: string): string | undefined {
  const m = String((err as any)?.message ?? err ?? "");
  const name = repoFullName.split("/").pop() ?? repoFullName;
  if (/GH006|protected branch|branch protection|required status check|review(s)? required|refusing to allow|pre-receive hook declined/i.test(m))
    return `Can't push to ${name}: branch protection blocks it${branch ? ` on ${branch}` : ""}. Ask a repo admin to allow pushes to this branch (or the rule that blocks it), then say "resume".`;
  if (/\b403\b|permission to .* denied|Permission denied|write access|not allowed to push|Repository not found|could not read Username|Authentication failed|\b401\b/i.test(m))
    return `Can't push to ${name}: needs write access. Your GitHub account (or token) needs "Contents: write" on ${repoFullName} – ask a repo admin, or reconnect with \`aiw connect github\`, then say "resume".`;
  return undefined;
}

/** Fetch a pull request's head commit (also from forks) into the local clone, without touching any branch. */
export function fetchPrHead(repoDir: string, repoFullName: string, num: number, authHeader?: string): string {
  const ref = `refs/aiw/pr/${num}`;
  git(repoDir, ["fetch", "--quiet", "--force", remoteUrl(repoFullName), `+refs/pull/${num}/head:${ref}`], { extraHeader: authHeader });
  return git(repoDir, ["rev-parse", ref]);
}

/** A read-only look at one commit (e.g. a PR to review): a detached worktree, no branch is created. */
export function createDetachedWorktree(repoDir: string, projectId: string, id: string, sha: string, linkDirs: string[] = []): string {
  const wt = path.join(ensureDir(path.join(paths.worktrees(), projectId)), id);
  if (fs.existsSync(wt)) removeWorktree(repoDir, wt);
  git(repoDir, ["worktree", "add", "--detach", wt, sha]);
  for (const d of linkDirs) {
    const src = path.join(repoDir, d), dst = path.join(wt, d);
    if (fs.existsSync(src) && !fs.existsSync(dst)) { try { fs.symlinkSync(src, dst, "junction"); } catch { /* optional */ } }
  }
  return wt;
}

/**
 * Put files (e.g. PR screenshots) on their own branch of the remote WITHOUT touching any working copy or the task
 * branch: the commit is built from a temporary index. When the branch already exists the new commit builds on it,
 * so nothing is force-pushed. Returns the commit pushed.
 */
export function pushFilesToBranch(repoDir: string, repoFullName: string, branch: string, files: { path: string; local: string }[], message: string, authHeader: string, fallbackName = "Developer"): string {
  const url = remoteUrl(repoFullName);
  const remote = git(repoDir, ["ls-remote", url, `refs/heads/${branch}`], { extraHeader: authHeader, allowFail: true }).split(/\s+/)[0];
  let parent = "";
  if (remote) {
    git(repoDir, ["fetch", "--quiet", url, `refs/heads/${branch}`], { extraHeader: authHeader });
    parent = git(repoDir, ["rev-parse", "FETCH_HEAD"]);
  }
  const index = path.join(ensureDir(path.join(paths.worktrees(), ".index")), `idx-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    if (parent) git(repoDir, ["read-tree", parent], { env });
    else git(repoDir, ["read-tree", "--empty"], { env });
    for (const f of files) {
      const blob = git(repoDir, ["hash-object", "-w", f.local]);
      git(repoDir, ["update-index", "--add", "--cacheinfo", `100644,${blob},${f.path.replace(/\\/g, "/")}`], { env });
    }
    const tree = git(repoDir, ["write-tree"], { env });
    const identity = git(repoDir, ["config", "user.email"], { allowFail: true })
      ? [] : ["-c", `user.name=${fallbackName}`, "-c", "user.email=developer@users.noreply.github.com"];
    const commit = git(repoDir, [...identity, "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", stripAttribution(message) || "Add screenshots"]);
    git(repoDir, ["push", "--quiet", url, `${commit}:refs/heads/${branch}`], { extraHeader: authHeader });
    return commit;
  } finally {
    try { fs.rmSync(index, { force: true }); } catch { /* temp file */ }
  }
}

/**
 * Delete a branch the PLUGIN made for PR screenshots (pr-screenshots/<ticket>) once its PR is merged or dropped.
 * Refuses any other branch name: a team branch is never deleted by the plugin. Returns true when it was there.
 */
export function deleteScreenshotBranch(repoDir: string, repoFullName: string, branch: string, authHeader: string): boolean {
  if (!/^pr-screenshots\/[\w.@-]+$/.test(branch)) throw new Error(`refusing to delete ${branch}: only pr-screenshots/<ticket> branches are removed`);
  const url = remoteUrl(repoFullName);
  const there = git(repoDir, ["ls-remote", url, `refs/heads/${branch}`], { extraHeader: authHeader, allowFail: true }).trim();
  if (!there) return false;
  git(repoDir, ["push", "--quiet", url, "--delete", `refs/heads/${branch}`], { extraHeader: authHeader });
  return true;
}

/**
 * Async variant for long-running build/test commands inside the worktree.
 * 21 Nov (B4): `opts.cacheKey` (a label for what the command is, e.g. "ci:Lint") turns on the results cache
 * (git/cmdCache.ts): a command that already PASSED on exactly this code is not run again – the result says so. Only
 * passes are stored, never with uncommitted changes. `reuse: false` only stores (the caller checked the cache itself);
 * `cacheEnv` replaces `env` in the key (e.g. without a temporary database's name, which differs every run).
 */
export interface RunOpts { cacheKey?: string; reuse?: boolean; cacheEnv?: Record<string, string>; /** the command text for the key when the real one has a per-run part (a report file name) */ cacheCmd?: string }
export async function runCommand(cmd: string, cwd: string, timeoutMs = 15 * 60_000, env: Record<string, string> = {}, opts: RunOpts = {}): Promise<CommandResult> {
  if (opts.cacheKey === undefined) return runCommandNow(cmd, cwd, timeoutMs, env);
  const C = await import("./cmdCache.js");
  const key = C.commandKey(opts.cacheCmd ?? cmd, cwd, opts.cacheEnv ?? env, opts.cacheKey);
  const at = opts.reuse === false ? undefined : C.cachedPass(key);
  if (at) return { code: 0, output: C.reusedLine(at), reused: true };
  const r = await runCommandNow(cmd, cwd, timeoutMs, env);
  // stored only when the run left the code as it found it (a formatter that rewrote files proved nothing about the old tree)
  if (r.code === 0 && key && C.commandKey(opts.cacheCmd ?? cmd, cwd, opts.cacheEnv ?? env, opts.cacheKey) === key) {
    C.rememberPass(key);
    C.rememberLoosePass(opts.cacheCmd ?? cmd, cwd, opts.cacheEnv ?? env);   // 2.6.7: survives later commits that change no code
  }
  return r;
}

/**
 * 3.4.0 (KAN-141): a run stopped by its time limit says so (`timedOut`) – before, the kill came back as exit code 1
 * and read as "Tests fail" (six whole-suite runs killed at 30 min with 0 failed tests, three fix rounds, "Stuck").
 * The WHOLE process tree is stopped (on Windows the limit used to kill only cmd.exe; pytest kept running and held the
 * test database and ports). Output beyond the cap keeps its start and its end (`overflow`) instead of failing the run.
 */
export interface CommandResult { code: number; output: string; reused?: boolean; timedOut?: boolean; overflow?: boolean }
export const OUTPUT_CAP_BYTES = 32 * 1024 * 1024;

function runCommandNow(cmd: string, cwd: string, timeoutMs: number, env: Record<string, string>): Promise<CommandResult> {
  if (!cwd || !fs.existsSync(cwd)) return Promise.resolve({ code: 1, output: `working directory missing (${cwd || "none"})` });
  return new Promise((resolve) => {
    // Windows: the whole command goes to cmd.exe verbatim inside one pair of quotes (cmd /s removes exactly that pair),
    // so commands that start with a quoted path ("C:\…\python.exe" -m pytest) keep their own quotes.
    const win = process.platform === "win32";
    const shell = win ? "cmd.exe" : "/bin/sh";
    const args = win ? ["/d", "/s", "/c", `"${cmd}"`] : ["-c", cmd];
    const half = OUTPUT_CAP_BYTES / 4;   // per stream: keep the start and the end
    const stream = () => ({ head: "", tail: "", dropped: 0 });
    const out = stream(), err = stream();
    const add = (s: ReturnType<typeof stream>) => (chunk: string) => {
      if (s.head.length < half) { const room = half - s.head.length; s.head += chunk.slice(0, room); chunk = chunk.slice(room); }
      if (!chunk) return;
      s.tail += chunk;
      if (s.tail.length > half * 2) { s.dropped += s.tail.length - half; s.tail = s.tail.slice(-half); }
    };
    const text = (s: ReturnType<typeof stream>) => s.dropped ? `${s.head}\n…[${s.dropped} characters of output left out]…\n${s.tail}` : s.head + s.tail;
    let timedOut = false, done = false;
    let child: ChildProcess;
    try {
      child = spawn(shell, args, { cwd, windowsHide: true, windowsVerbatimArguments: win, detached: !win, env: { ...process.env, CI: "1", ...env } });
      trackProcess(child, cwd);                                   // 3.5.1 (L34): a pause / cancel stops it

    } catch (e: any) {
      resolve({ code: 1, output: `could not start the command: ${e.message}` });
      return;
    }
    child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", add(out)); child.stderr?.on("data", add(err));
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const end = (code: number) => {
      if (done) return; done = true;
      clearTimeout(timer);
      const overflow = out.dropped + err.dropped > 0;
      const output = `${text(out)}\n${text(err)}`.trim();
      resolve({ code: timedOut ? 124 : code, output: timedOut ? `${output}\n[stopped: no result after ${Math.round(timeoutMs / 60_000)} min – the time limit]`.trim() : output, ...(timedOut ? { timedOut } : {}), ...(overflow ? { overflow } : {}) });
    };
    child.on("error", (e) => { add(err)(`\n${e.message}`); end(1); });
    child.on("close", (code) => end(typeof code === "number" ? code : 1));
  });
}

/** Stop a command and everything it started (test workers, servers). */
export function killTree(child: ChildProcess): void {
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-child.pid!, "SIGKILL");
  } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
}

export function freeDiskBytes(dir: string): number | undefined {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return undefined; }
}
