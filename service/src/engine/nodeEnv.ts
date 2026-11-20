import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { audit } from "../core/db.js";
import { sha256 } from "../core/util.js";
import { logger } from "../core/log.js";
import * as G from "../git/git.js";
import { requireFreeDisk } from "./machine.js";

/**
 * B7 (21 Nov): Node packages from the lockfile, installed once per lockfile content and shared by every task folder
 * with the same lockfile – like the Python environments (localStack.ts ensureLockedEnv). Before, every new task folder
 * ran its own `npm ci` synchronously (up to 15 minutes, blocking the whole service), and a folder whose lockfile changed
 * in a rebase kept its old packages.
 *
 * Where: <plugin home>/envs/node-<sha16 of lockfile + package.json + Node major>/node_modules, linked into the folder
 * (a junction on Windows, a symlink elsewhere). The 4 newest stay. Installing there fails (a monorepo with workspaces,
 * an install script that needs the repository) → the folder installs its own packages as before (asynchronously).
 *
 * Chosen 21 Nov: createWorktree stays synchronous and no longer installs anything when a caller asks it not to; the
 * build (prepare_workspace) and every check run (runChecks) call ensureNodePackages() – async – instead.
 */

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"];
/** Files the package manager reads besides the manifest and the lockfile. */
const CONFIG_FILES = [".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs"];

export interface NodeEnv { key: string; envDir: string; nodeModules: string; lockfile: string }

/** A short hash of the folder's lockfile (undefined without one). */
function lockHash(dir: string): string | undefined {
  const f = LOCKFILES.find((x) => fs.existsSync(path.join(dir, x)));
  if (!f) return undefined;
  try { return sha256(fs.readFileSync(path.join(dir, f)).toString("binary").replace(/\r\n/g, "\n")).slice(0, 16); } catch { return undefined; }
}

/** Frameworks and bundlers that resolve linked packages to their real path (a shared, linked node_modules breaks them). */
const BUNDLERS = /^(next|vite|webpack|react-scripts|nuxt|@angular\/core|@angular-devkit\/build-angular|@sveltejs\/kit|svelte|astro|parcel|@remix-run\/dev|gatsby|expo|react-native|@vue\/cli-service|esbuild|rollup|turbo|@rsbuild\/core|@rspack\/core)$/;

/** The project builds with a bundler or web framework (any of its dependencies). */
export function usesBundler(manifest: string): boolean {
  try {
    const m = JSON.parse(manifest);
    return [m.dependencies, m.devDependencies, m.peerDependencies].some((d) => d && Object.keys(d).some((k) => BUNDLERS.test(k)));
  } catch { return true; }   // unreadable: keep the folder's own install (the safe choice)
}

/** The shared environment for a folder's lockfile, or undefined (no package.json / lockfile, or a workspace monorepo). */
export function nodeEnvFor(dir: string): NodeEnv | undefined {
  const pkg = path.join(dir, "package.json");
  const lockfile = LOCKFILES.find((f) => fs.existsSync(path.join(dir, f)));
  if (!lockfile || !fs.existsSync(pkg)) return undefined;
  let manifest = "";
  try { manifest = fs.readFileSync(pkg, "utf8"); } catch { return undefined; }
  // packages of the repository itself (workspaces) cannot be installed outside it
  try { if (JSON.parse(manifest)?.workspaces || fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return undefined; } catch { return undefined; }
  // a bundled web app keeps its OWN install: a bundler follows the link to the real folder outside the project and
  // loads a package twice (19 Nov: Next.js through a linked node_modules crashed every page in E2E and screenshots)
  if (usesBundler(manifest)) return undefined;
  let lock: Buffer;
  try { lock = fs.readFileSync(path.join(dir, lockfile)); } catch { return undefined; }
  const configs = CONFIG_FILES.filter((f) => fs.existsSync(path.join(dir, f))).map((f) => { try { return `${f}:${fs.readFileSync(path.join(dir, f), "utf8")}`; } catch { return f; } });
  const key = sha256([lockfile, lock.toString("binary").replace(/\r\n/g, "\n"), manifest.replace(/\r\n/g, "\n"), ...configs, `node${process.versions.node.split(".")[0]}`].join("\n--\n")).slice(0, 16);
  const envDir = path.join(paths.home(), "envs", `node-${key}`);
  return { key, envDir, nodeModules: path.join(envDir, "node_modules"), lockfile };
}

const same = (a: string, b: string) => {
  const n = (p: string) => path.resolve(p.replace(/^\\\\\?\\/, "")).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};
/** Where the folder's node_modules link points (undefined: no link). */
function linkTarget(nm: string): string | undefined {
  try { if (!fs.lstatSync(nm).isSymbolicLink()) return undefined; return fs.readlinkSync(nm); } catch { return undefined; }
}
/** Remove a link (never what it points to). */
function removeLink(nm: string): boolean {
  try { fs.unlinkSync(nm); return true; } catch { try { fs.rmdirSync(nm); return true; } catch { return false; } }
}
const isReady = (e: NodeEnv) => { try { return fs.readFileSync(path.join(e.envDir, ".aiw-lock"), "utf8").trim() === e.key && fs.existsSync(e.nodeModules); } catch { return false; } };

const building = new Map<string, Promise<boolean>>();
/** Install the lockfile's packages into the shared folder (once per key; concurrent callers share the run). */
async function buildEnv(dir: string, e: NodeEnv, installCommand?: string): Promise<boolean> {
  if (isReady(e)) { try { const now = new Date(); fs.utimesSync(e.envDir, now, now); } catch { /* recency only */ } return true; }
  const running = building.get(e.key);
  if (running) return running;
  // 21 Nov (E2): a nearly full disk stops here with the folder named, not half-way through the install
  requireFreeDisk(path.dirname(e.envDir), "installing the Node packages of a lockfile");
  const job = (async () => {
    fs.rmSync(e.envDir, { recursive: true, force: true });
    ensureDir(e.envDir);
    for (const f of ["package.json", e.lockfile, ...CONFIG_FILES]) { try { if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(e.envDir, f)); } catch { /* optional */ } }
    const cmd = installCommand ?? G.jsInstallCommand(e.envDir);
    if (!cmd) return false;
    const r = await G.runCommand(cmd, e.envDir, 15 * 60_000, { CI: "1" });
    if (r.code !== 0 || !fs.existsSync(e.nodeModules)) {
      logger.warn("shared node packages could not be installed – the folder installs its own", { dir, error: r.output.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ").slice(0, 400) });
      fs.rmSync(e.envDir, { recursive: true, force: true });
      return false;
    }
    fs.writeFileSync(path.join(e.envDir, ".aiw-lock"), e.key);
    audit("service", "env.node_built", undefined, { dir, env: e.envDir });
    pruneEnvs(path.dirname(e.envDir), 4);
    return true;
  })().finally(() => building.delete(e.key));
  building.set(e.key, job);
  return job;
}

/** Keep the `keep` most recently used node environments. */
function pruneEnvs(root: string, keep: number): void {
  try {
    const old = fs.readdirSync(root).filter((d) => d.startsWith("node-")).map((d) => ({ d, at: fs.statSync(path.join(root, d)).mtimeMs })).sort((a, b) => b.at - a.at).slice(keep);
    for (const { d } of old) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  } catch { /* best effort */ }
}

/** A linked node_modules must never show up as a change of the folder (a link is not a directory to .gitignore's "node_modules/"). */
function keepOutOfGit(wt: string): void {
  try {
    if (G.git(wt, ["check-ignore", "-q", "node_modules"], { allowFail: true }) === "" && G.git(wt, ["status", "--porcelain", "--", "node_modules"], { allowFail: true }).trim() === "") return;
    const ex = G.git(wt, ["rev-parse", "--git-path", "info/exclude"], { allowFail: true }).trim();
    if (!ex) return;
    const file = path.isAbsolute(ex) ? ex : path.join(wt, ex);
    const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (!/^\/?node_modules\/?$/m.test(cur)) { ensureDir(path.dirname(file)); fs.appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}/node_modules\n`); }
  } catch { /* best effort */ }
}

/**
 * Give a JS folder the packages its lockfile asks for: the shared environment for that lockfile, linked in. Re-run after
 * a rebase – a changed lockfile gets its own environment and the link moves. A folder with its OWN installed packages
 * (a real node_modules folder) keeps them. Returns how the folder ended up. Throws only LowDisk (21 Nov, E2: less than
 * 2 GB free where the packages would go – the step pauses with the folder named).
 */
export async function ensureLockedNodeModules(wt: string, opts: { installCommand?: string } = {}): Promise<"env" | "own" | "none"> {
  const e = nodeEnvFor(wt);
  if (!e) return "none";
  const nm = path.join(wt, "node_modules");
  const target = linkTarget(nm);
  if (target && same(target, e.nodeModules) && isReady(e)) return "env";
  if (!target && fs.existsSync(nm)) return "own";
  if (!(await buildEnv(wt, e, opts.installCommand))) return "none";
  if (target !== undefined && !removeLink(nm)) return "none";
  try { fs.symlinkSync(e.nodeModules, nm, process.platform === "win32" ? "junction" : "dir"); } catch (err: any) { logger.warn("linking node packages failed", { wt, error: err?.message }); return "none"; }
  keepOutOfGit(wt);
  return "env";
}

/** The folder's own install from its lockfile (today's behaviour, async); a link to `fallbackRepo`'s packages when it fails. */
export async function ensureOwnPackagesAsync(dir: string, fallbackRepo?: string): Promise<"own" | "linked" | "none"> {
  const nm = path.join(dir, "node_modules");
  const cmd = G.jsInstallCommand(dir);
  const isLink = linkTarget(nm) !== undefined;
  // an own install is kept while the lockfile it was made from is unchanged (a rebase that changed it reinstalls)
  const want = lockHash(dir);
  const marker = path.join(nm, ".aiw-lock");
  const had = (() => { try { return fs.readFileSync(marker, "utf8").trim(); } catch { return undefined; } })();
  if (fs.existsSync(nm) && !isLink && (!want || !had || had === want)) {
    if (want && !had) { try { fs.writeFileSync(marker, want); } catch { /* optional */ } }   // first sight: take it as current
    return "own";
  }
  if (!cmd) return isLink ? "linked" : "none";
  if (isLink && !removeLink(nm)) return "linked";
  const r = await G.runCommand(cmd, dir, 15 * 60_000, { CI: "1" });
  if (r.code === 0 && fs.existsSync(nm)) { if (want) { try { fs.writeFileSync(marker, want); } catch { /* optional */ } } return "own"; }
  const src = fallbackRepo ? path.join(fallbackRepo, "node_modules") : undefined;
  if (src && fs.existsSync(src) && !fs.existsSync(nm)) { try { fs.symlinkSync(src, nm, "junction"); keepOutOfGit(dir); return "linked"; } catch { /* none */ } }
  return "none";
}

/** The packages a JS folder needs: the shared lockfile environment, else its own install (async), else a link. */
export async function ensureNodePackages(wt: string, fallbackRepo?: string, opts: { installCommand?: string } = {}): Promise<"env" | "own" | "linked" | "none"> {
  if (!fs.existsSync(path.join(wt, "package.json"))) return "none";
  const r = await ensureLockedNodeModules(wt, opts);
  if (r !== "none") return r;
  return ensureOwnPackagesAsync(wt, fallbackRepo);
}
