import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import type { ProjectConfig } from "../core/config.js";
import { loadProjects, loadSettings, v37On } from "../core/config.js";
import { paths, ensureDir } from "../core/paths.js";
import { getSecret } from "../core/secrets.js";
import { getMeta, setMeta, audit } from "../core/db.js";
import { sha256 } from "../core/util.js";
import { logger } from "../core/log.js";
import * as G from "../git/git.js";
import { detectCiPipeline, durationSeconds } from "../brain/ciPipeline.js";
import { profileOf, type TestProfile } from "./testProfile.js";
import * as PP from "../brain/projectProfile.js";
import type { SignInCause, KeyCheck } from "./cloudKeys.js";
import { requireFreeDisk } from "./machine.js";
import { withSsoKeys } from "./ssoKeys.js";

/**
 * Testing on THIS computer, for ANY project – everything follows the repository's test profile (testProfile.ts:
 * detected from the repository itself), local first, Docker only when local is not possible:
 *
 *  The running app (QA's live checks, PR screenshots):
 *    1. the database in the project's .env (shared or local) – when its login really works
 *    2. otherwise a temporary database on this computer's database server (created, migrated, dropped afterwards)
 *    3. otherwise a temporary database in Docker (Docker Desktop is started when it is installed)
 *  Test suites (workflow.testDatabase "env", the default – your decision): the .env TEST database when the .env names
 *  one (TEST_DATABASE_URL…, may be shared – suites then run one at a time, see withTestDbLock), else the .env database.
 *  workflow.testDatabase "temp": a temporary database (local server first, Docker second); without one they do not run.
 *  Ports: always free ones; the developer's own running servers are never touched.
 *  Demo login: the team's test account (the profile's login variables, e.g. E2E_EMAIL / E2E_PASSWORD) or the one
 *  saved with `aiw qa account <project>`. Real people's accounts are never used; no user is created in a login service.
 */

// ------------------------------------------------------------------ small helpers

export function readDotEnv(dir: string, files = [".env", ".env.local"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    let text = "";
    try { text = fs.readFileSync(path.join(dir, f), "utf8"); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let v = m[2];
      if (/^["']/.test(v)) v = v.replace(/^(["'])(.*)\1.*$/, "$2");
      else v = v.replace(/\s+#.*$/, "");
      out[m[1]] = v;
    }
  }
  return out;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

export function reachable(host: string, port: number, ms = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

interface DbUrl { scheme: string; user: string; password: string; host: string; port: number; db: string; query: string }
const DEFAULT_PORT: Record<string, number> = { postgres: 5432, mysql: 3306, mongo: 27017 };
export function parseDbUrl(u?: string): DbUrl | undefined {
  const m = /^([\w+]+):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/?]+)(?::(\d+))?\/([^?]*)(\?.*)?$/.exec(u ?? "");
  if (!m) return undefined;
  const engine = /mongo/i.test(m[1]) ? "mongo" : /mysql|maria/i.test(m[1]) ? "mysql" : "postgres";
  return { scheme: m[1], user: decodeURIComponent(m[2] ?? ""), password: decodeURIComponent(m[3] ?? ""), host: m[4], port: Number(m[5] ?? DEFAULT_PORT[engine]), db: m[6], query: m[7] ?? "" };
}
const dbUrl = (d: DbUrl, over: Partial<DbUrl> = {}) => {
  const x = { ...d, ...over };
  return `${x.scheme}://${x.user ? `${encodeURIComponent(x.user)}${x.password ? `:${encodeURIComponent(x.password)}` : ""}@` : ""}${x.host}:${x.port}/${x.db}${x.query}`;
};
const isLocalHost = (h: string) => /^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/i.test(h);
export const redactUrl = (u: string) => u.replace(/\/\/[^@/]*@/, "//***@");
const firstOf = (env: Record<string, string>, keys: string[]) => keys.map((k) => env[k]).find(Boolean);

/**
 * .env variables that name a database meant ONLY for test suites (TEST_DATABASE_URL, TEST_DB_URL, DATABASE_URL_TEST…).
 * Test suites read them from the process environment, and task workspaces have no .env, so they are passed on.
 */
const TEST_DB_VAR = /^TEST_(DATABASE|DB)(_[A-Z0-9]+)*$|^(DATABASE|DB)(_URL)?_TEST(_[A-Z0-9]+)*$/;
export const isTestDbVar = (k: string) => TEST_DB_VAR.test(k);

/** A stable key for the test database a suite environment points at (host:port/db), or undefined when it names none. */
export function testDbLockKey(env?: Record<string, string>): string | undefined {
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!isTestDbVar(k)) continue;
    const u = parseDbUrl(v);
    if (u) return `${u.host.toLowerCase()}:${u.port}/${u.db}`;
  }
  return undefined;
}

/**
 * Run one test suite at a time per shared test database. Suites drop and recreate every table, so two at once (parallel
 * tasks, QA, the coding agent's run_tests) would wipe each other's tables. A lock folder works across processes; a
 * stale one (crashed run) is taken over, and a wait longer than waitMs runs anyway rather than blocking the work.
 */
export async function withTestDbLock<T>(key: string | undefined, fn: () => Promise<T>, opts: { waitMs?: number; staleMs?: number; pollMs?: number } = {}): Promise<T> {
  if (!key) return fn();
  const { createHash } = await import("node:crypto");
  return withDirLock(`testdb-${createHash("sha1").update(key).digest("hex").slice(0, 16)}`, `test database ${key}`, fn, opts);
}

/** A machine-wide lock (a folder under the plugin home – works across processes); a stale one is taken over. */
async function withDirLock<T>(name: string, what: string, fn: () => Promise<T>, opts: { waitMs?: number; staleMs?: number; pollMs?: number } = {}): Promise<T> {
  const waitMs = opts.waitMs ?? 60 * 60_000, staleMs = opts.staleMs ?? 45 * 60_000, pollMs = opts.pollMs ?? 2000;
  const dir = path.join(ensureDir(path.join(paths.home(), "locks")), name);
  const start = Date.now();
  let held = false;
  while (!held) {
    try { fs.mkdirSync(dir); held = true; break; } catch (e: any) { if (e?.code !== "EEXIST") break; }   // can't lock at all: run unlocked
    try { if (Date.now() - fs.statSync(dir).mtimeMs > staleMs) { fs.rmSync(dir, { recursive: true, force: true }); continue; } } catch { continue; }
    if (Date.now() - start > waitMs) { logger.warn(`${what} still busy – running anyway`); break; }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  try { return await fn(); } finally { if (held) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
}

/**
 * B6 (21 Nov): only ONE browser run at a time on this computer – screenshot captures and E2E / browser-test commands.
 * Each starts a browser and usually the app; two at once on a computer with ~2 GB free memory made both slow and flaky.
 */
export function withBrowserLock<T>(fn: () => Promise<T>, opts: { waitMs?: number; staleMs?: number; pollMs?: number } = {}): Promise<T> {
  return withDirLock("browser", "the browser (another browser run)", fn, { waitMs: 90 * 60_000, staleMs: 60 * 60_000, ...opts });
}

/** A command that runs a browser (Playwright, Cypress… directly, through a package script, or an "e2e" script). */
export function isBrowserCommand(wt: string, cmd: string): boolean {
  const full = resolvedTestCommand(wt, cmd);
  return BROWSER_RUNNER_CMD.test(full) || /\b(test|run)[:-]e2e\b|\be2e\b/i.test(cmd);
}

/**
 * The browser specs a change touched or that are named after a changed file (B3: run them before the whole E2E suite –
 * a failure there costs minutes, not the whole suite).
 */
export function browserSpecsForChange(wt: string, changed: string[], max = 10): string[] {
  const dirs = browserTestDirs(wt);
  const isSpec = (f: string) => {
    const rel = f.replace(/\\/g, "/");
    if (!/\.[cm]?[jt]sx?$/.test(rel) || !fs.existsSync(path.join(wt, rel))) return false;
    if (dirs.some((d) => rel.startsWith(`${d}/`))) return /\.(spec|test|e2e)\.[cm]?[jt]sx?$/.test(rel);
    try { return /\.(spec|test|e2e)\.[cm]?[jt]sx?$/.test(rel) && BROWSER_RUNNER_IMPORT.test(fs.readFileSync(path.join(wt, rel), "utf8").slice(0, 200_000)); } catch { return false; }
  };
  const picked = new Set(changed.filter(isSpec));
  if (dirs.length) {
    const all = G.git(wt, ["ls-files", "--", ...dirs], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
    for (const f of changed.filter((x) => !picked.has(x))) {
      const stem = path.basename(f).replace(/\.[^.]+$/, "").replace(/\.(d|module)$/, "").toLowerCase();
      if (stem.length < 4 || /^(index|main|page|layout|utils?|types|constants?)$/.test(stem)) continue;
      for (const t of all) if (path.basename(t).toLowerCase().startsWith(`${stem}.`) && isSpec(t)) picked.add(t);
    }
  }
  return [...picked].slice(0, max);
}

// ------------------------------------------------------------------ the project (from its test profile)

/** Kept for callers that only need "is this a Python backend". */
export function isPythonBackend(dir: string): boolean {
  return ["pyproject.toml", "requirements.txt", "setup.py"].some((f) => fs.existsSync(path.join(dir, f))) && (fs.existsSync(path.join(dir, "tests")) || fs.existsSync(path.join(dir, "app")));
}

/**
 * Its test suite needs a database (so it must get a temporary one, never the .env one). True for any repository whose
 * profile names a database engine and a test command – Python, Node, Java, … alike.
 */
export function testsNeedDatabase(project: ProjectConfig): boolean {
  const p = profileOf(project);
  return p.database.engine !== "none" && !!p.testCommand;
}

// ------------------------------------------------------------------ the Python environment a lockfile asks for
//
// 20 Nov: the live backend ran with the main clone's .venv-local (made 29 Oct). The branch's uv.lock pins openai 3.48
// (the `decisions` API, required since 12 Nov); the folder had 3.7 – every chat message answered 500 and no screenshot
// could show the change. The repository's .venv was made by another Windows user and could not start at all. Now
// whatever runs a branch's Python code (tests, CI checks, the live backend, accepting recorded results) uses an
// environment built from THAT folder's lockfile: the plugin's own, one per lockfile content, under its home – never the
// developer's .venv. Rebuilt automatically when the lockfile changes.

let uvPath: string | null | undefined = null;          // null = not looked for yet
/** uv: on PATH, or the plugin's own copy (installed once into its tools folder with a working Python's pip). */
export async function uvBinary(): Promise<string | undefined> {
  if (uvPath !== null) return uvPath;
  const works = (b: string) => { try { execFileSync(b, ["--version"], { stdio: "pipe", timeout: 20_000, windowsHide: true }); return true; } catch { return false; } };
  if (works("uv")) return (uvPath = "uv");
  const win = process.platform === "win32";
  const tools = path.join(paths.home(), "tools", "uv");
  const bin = path.join(tools, win ? "Scripts" : "bin", win ? "uv.exe" : "uv");
  if (fs.existsSync(bin) && works(bin)) return (uvPath = bin);
  if (process.env.AIW_NO_TOOL_INSTALL) return (uvPath = undefined);
  for (const py of win ? ["py -3", "python"] : ["python3", "python"]) {
    const v = await G.runCommand(`${py} -m venv "${tools}"`, paths.home(), 5 * 60_000);
    if (v.code !== 0) continue;
    const pip = await G.runCommand(`"${path.join(tools, win ? "Scripts" : "bin", win ? "python.exe" : "python")}" -m pip install --quiet --disable-pip-version-check uv`, paths.home(), 10 * 60_000);
    if (pip.code === 0 && works(bin)) { logger.info("uv installed for the plugin", { at: bin }); return (uvPath = bin); }
  }
  logger.warn("uv could not be installed – lockfile environments are off");
  return (uvPath = undefined);
}

/** The plugin's environment for a folder's uv.lock (+ pyproject): where it lives and the content key it was built from. */
export function lockedEnvFor(dir: string): { key: string; envDir: string; python: string } | undefined {
  const lock = path.join(dir, "uv.lock");
  if (!fs.existsSync(lock)) return undefined;
  let text = "";
  try { text = fs.readFileSync(lock, "utf8") + (fs.existsSync(path.join(dir, "pyproject.toml")) ? fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8") : ""); } catch { return undefined; }
  const key = sha256(text.replace(/\r\n/g, "\n")).slice(0, 16);
  const envDir = path.join(paths.home(), "envs", `py-${key}`);
  const win = process.platform === "win32";
  return { key, envDir, python: path.join(envDir, win ? "Scripts" : "bin", win ? "python.exe" : "python") };
}

/** That environment's Python when it is built and matches the lockfile now; else undefined. */
export function lockedPython(dir: string | undefined): string | undefined {
  const e = dir ? lockedEnvFor(dir) : undefined;
  if (!e || !fs.existsSync(e.python)) return undefined;
  try { return fs.readFileSync(path.join(e.envDir, ".aiw-lock"), "utf8").trim() === e.key ? e.python : undefined; } catch { return undefined; }
}

const building = new Map<string, Promise<{ python?: string; error?: string }>>();
/**
 * Build (once per lockfile content) the environment a folder's uv.lock asks for: `uv sync --frozen` into the plugin's
 * own folder, without installing the project itself (its code runs from the folder, PYTHONPATH). Nothing when the
 * folder has no uv.lock. Old environments are removed (the 4 newest stay).
 */
export async function ensureLockedEnv(dir: string): Promise<{ python?: string; error?: string }> {
  const e = lockedEnvFor(dir);
  if (!e) return {};
  const ready = lockedPython(dir);
  if (ready) return { python: ready };
  const running = building.get(e.key);
  if (running) return running;
  // 21 Nov (E2): a nearly full disk stops here with the folder named, not half-way through the install
  requireFreeDisk(path.dirname(e.envDir), "building the Python environment of a lockfile");
  const job = (async () => {
    const uv = await uvBinary();
    if (!uv) return { error: "uv is not available on this computer, so the lockfile's packages cannot be installed" };
    fs.rmSync(e.envDir, { recursive: true, force: true });
    ensureDir(path.dirname(e.envDir));
    const r = await G.runCommand(`"${uv}" sync --frozen --no-install-project`, dir, 30 * 60_000, { UV_PROJECT_ENVIRONMENT: e.envDir, VIRTUAL_ENV: "" });
    if (r.code !== 0) return { error: `installing the lockfile's packages failed: ${r.output.split(/\r?\n/).filter(Boolean).slice(-4).join(" | ").slice(0, 600)}` };
    fs.writeFileSync(path.join(e.envDir, ".aiw-lock"), e.key);
    audit("service", "env.locked_built", undefined, { dir, env: e.envDir });
    try {
      const root = path.dirname(e.envDir);
      const old = fs.readdirSync(root).filter((d) => d.startsWith("py-")).map((d) => ({ d, at: fs.statSync(path.join(root, d)).mtimeMs })).sort((a, b) => b.at - a.at).slice(4);
      for (const { d } of old) fs.rmSync(path.join(root, d), { recursive: true, force: true });
    } catch { /* best effort */ }
    return { python: e.python };
  })().finally(() => building.delete(e.key));
  building.set(e.key, job);
  return job;
}

/**
 * A command line with its Python pointed at the folder's lockfile environment (when built): a virtualenv's python
 * (".venv-local\Scripts\python.exe", "venv/bin/python", quoted or not) or a bare `python` at the start. Unchanged otherwise.
 */
export function useLockedPython(cmd: string, dir: string | undefined): string {
  const py = lockedPython(dir);
  if (!py || !cmd) return cmd;
  const q = `"${py}"`;
  return cmd
    .replace(/"[^"]*[\\/](?:\.?venv[^\\/"]*|env)[\\/](?:Scripts|bin)[\\/]python3?(?:\.exe)?"/gi, q)
    .replace(/(^|\s)(?:[^\s"]*[\\/])?(?:\.?venv[^\\/\s"]*|env)[\\/](?:Scripts|bin)[\\/]python3?(?:\.exe)?(?=\s|$)/gi, (_m, pre) => `${pre}${q}`)
    .replace(/^(python3?|py)(\.exe)?(?=\s)/i, q);
}

const hasModuleCache = new Map<string, boolean>();
let moduleProbe: ((python: string, mod: string) => boolean) | undefined;
/** Tests: answer "does this Python have this module" without running one (null = the real check). */
export function setPythonModuleProbeForTests(fn: ((python: string, mod: string) => boolean) | null): void { moduleProbe = fn ?? undefined; hasModuleCache.clear(); }
/** Whether a Python can import a module (cached per interpreter + module). */
export function pythonHasModule(python: string, mod: string): boolean {
  if (moduleProbe) return moduleProbe(python, mod);
  const key = `${python}|${mod}`;
  const hit = hasModuleCache.get(key);
  if (hit !== undefined) return hit;
  let ok = false;
  try { execFileSync(python, ["-c", `import importlib.util,sys; sys.exit(0 if importlib.util.find_spec(${JSON.stringify(mod)}) else 1)`], { stdio: "pipe", timeout: 20_000, windowsHide: true }); ok = true; } catch { ok = false; }
  hasModuleCache.set(key, ok);
  return ok;
}

/**
 * 3.3.1: useLockedPython, but only when the lockfile environment has the tool the command runs (`python -m <tool>`) – a
 * team check may use a tool its lockfile does not list (installed by hand in the user's venv); then the command is kept.
 */
export function useLockedPythonIfAble(cmd: string, dir: string | undefined): string {
  const next = useLockedPython(cmd, dir);
  if (next === cmd) return cmd;
  const py = lockedPython(dir);
  const mod = /(?:^|\s)-m\s+([A-Za-z_][\w.]*)/.exec(next)?.[1];
  return py && mod && !pythonHasModule(py, mod) ? cmd : next;
}

/** The first Python of the project that can actually run (a broken .venv is skipped). */
export function findPython(dir: string): string | undefined {
  const locked = lockedPython(dir);
  if (locked) return locked;
  const win = process.platform === "win32";
  const cands = [".venv-local", ".venv", "venv", "env"].map((v) => path.join(dir, v, win ? "Scripts" : "bin", win ? "python.exe" : "python")).filter((p) => fs.existsSync(p));
  for (const py of [...cands, win ? "python" : "python3"]) {
    try { execFileSync(py, ["-c", "import sys; print(sys.version)"], { cwd: dir, stdio: "pipe", timeout: 20_000, windowsHide: true }); return py; } catch { /* try the next */ }
  }
  return undefined;
}

/** Fill {python} / {port} in a profile command; undefined when it needs a Python and none works. */
function fill(cmd: string, dir: string, port?: number, codeDir?: string): string | undefined {
  if (!cmd) return undefined;
  let out = cmd;
  // the Python of the folder whose code runs (its lockfile environment), else the project's working one
  if (out.includes("{python}")) { const py = lockedPython(codeDir) ?? findPython(dir); if (!py) return undefined; out = out.split("{python}").join(`"${py}"`); }
  if (codeDir) out = useLockedPython(out, codeDir);
  if (port !== undefined) out = out.split("{port}").join(String(port));
  return out;
}

/** The project's test command (with its working Python filled in), plus the files to run when given. */
export function profileTestCommand(project: ProjectConfig, files: string[] = []): string | undefined {
  const p = profileOf(project);
  const cmd = fill(p.testCommand, project.local.path);
  if (!cmd) return undefined;
  if (!files.length || p.testFiles === "none") return cmd;
  // a few files never reach a whole-suite coverage minimum – that would fail a passing run
  const noCov = /pytest/.test(cmd) && /fail[-_ ]?under|--cov/i.test(p.notes) ? " --no-cov" : "";
  return `${cmd}${noCov} ${p.testFiles === "after-dashdash" ? "-- " : ""}${files.join(" ")}`;
}
/** @deprecated use profileTestCommand */
export const pythonTestCommand = profileTestCommand;

// ------------------------------------------------------------------ running SQL (whatever this computer has)

/** Run one SQL statement on a server: the project's Python drivers, else the server's own command-line tool. */
function execSql(project: ProjectConfig, engine: string, url: string, sql: string): void {
  const dir = project.local.path;
  const py = findPython(dir);
  const plain = url.replace(/^postgres(ql)?\+\w+:/, "postgresql:").replace(/^mysql\+\w+:/, "mysql:");
  if (py) {
    const script = path.join(ensureDir(path.join(paths.worktrees(), ".qa")), `sql-${process.pid}-${Date.now()}.py`);
    const pg = ["try:", "    import psycopg", "    with psycopg.connect(url, autocommit=True) as c: c.execute(sql)", "except ImportError:", "    try:", "        import psycopg2",
      "        c = psycopg2.connect(url); c.autocommit = True; c.cursor().execute(sql); c.close()", "    except ImportError:", "        import asyncio, asyncpg",
      "        async def run():", "            c = await asyncpg.connect(url)", "            try: await c.execute(sql)", "            finally: await c.close()", "        asyncio.run(run())"];
    const my = ["from urllib.parse import urlparse", "u = urlparse(url)", "try:", "    import pymysql as m", "except ImportError:", "    import MySQLdb as m",
      "c = m.connect(host=u.hostname, port=u.port or 3306, user=u.username or 'root', password=u.password or '', autocommit=True)", "c.cursor().execute(sql); c.close()"];
    fs.writeFileSync(script, ["import os", "url = os.environ['AIW_SQL_URL']; sql = os.environ['AIW_SQL']", ...(engine === "mysql" ? my : pg)].join("\n"));
    try { execFileSync(py, [script], { cwd: dir, stdio: "pipe", timeout: 60_000, windowsHide: true, env: { ...process.env, AIW_SQL_URL: plain, AIW_SQL: sql } }); return; }
    catch (e: any) { if (!/No module named/.test(String(e.stderr ?? ""))) throw e; }
    finally { fs.rmSync(script, { force: true }); }
  }
  // no driver in Python: the server's command-line client
  const bin = clientTool(engine);
  if (!bin) throw new Error(`no ${engine} client found (no Python driver and no ${engine === "mysql" ? "mysql" : "psql"} tool)`);
  if (engine === "mysql") {
    const u = parseDbUrl(plain)!;
    execFileSync(bin, ["-h", u.host, "-P", String(u.port), "-u", u.user || "root", "-e", sql], { stdio: "pipe", timeout: 60_000, windowsHide: true, env: { ...process.env, MYSQL_PWD: u.password } });
  } else {
    execFileSync(bin, [plain, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe", timeout: 60_000, windowsHide: true });
  }
}

/** psql / mysql on PATH or in the usual install folders. */
function clientTool(engine: string): string | undefined {
  const name = engine === "mysql" ? "mysql" : "psql";
  try { execFileSync(name, ["--version"], { stdio: "pipe", timeout: 10_000, windowsHide: true }); return name; } catch { /* not on PATH */ }
  if (process.platform !== "win32") return undefined;
  const roots = engine === "mysql" ? [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "MySQL")] : [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "PostgreSQL")];
  for (const r of roots) {
    try {
      for (const v of fs.readdirSync(r).sort().reverse()) {
        const exe = path.join(r, v, "bin", `${name}.exe`);
        if (fs.existsSync(exe)) return exe;
      }
    } catch { /* not installed */ }
  }
  return undefined;
}

/** Does this login really work on this server (not just "the port is open")? */
async function loginWorks(project: ProjectConfig, engine: string, u: DbUrl): Promise<boolean> {
  if (!(await reachable(u.host, u.port))) return false;
  if (engine === "mongo") return true;                                   // no generic client – the app will tell
  try { execSql(project, engine, dbUrl({ ...u, query: "" }), "SELECT 1"); return true; } catch { return false; }
}

// ------------------------------------------------------------------ Docker (fallback only)

function docker(args: string[], timeout = 120_000): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, windowsHide: true }).trim();
}
async function dockerReady(): Promise<boolean> {
  if (process.env.AIW_NO_DOCKER === "1") return false;
  try { docker(["info", "--format", "{{.ServerVersion}}"], 20_000); return true; } catch { /* not running */ }
  // installed but not running: start Docker Desktop and wait (Windows / macOS)
  const desktop = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Docker", "Docker", "Docker Desktop.exe") : "/Applications/Docker.app";
  if (!fs.existsSync(desktop)) return false;
  try { spawn(process.platform === "win32" ? desktop : "open", process.platform === "win32" ? [] : ["-a", "Docker"], { detached: true, stdio: "ignore", windowsHide: true }).unref(); } catch { return false; }
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try { docker(["info", "--format", "{{.ServerVersion}}"], 10_000); return true; } catch { /* still starting */ }
  }
  return false;
}

// 3.5.1 (L32): the database name is a parameter – the temporary database is named like the repository's CI database
// (testDbName), never a fixed "qa" (a repo's "only wipe test databases" guard refused "qa", KAN-141)
const IMAGES: Record<string, { image: string; port: number; env: (pw: string, db: string) => string[]; url: (pw: string, port: number, db: string) => DbUrl }> = {
  postgres: { image: "postgres:16-alpine", port: 5432, env: (pw, db) => ["-e", `POSTGRES_PASSWORD=${pw}`, "-e", `POSTGRES_DB=${db}`], url: (pw, port, db) => ({ scheme: "postgresql", user: "postgres", password: pw, host: "127.0.0.1", port, db, query: "" }) },
  mysql: { image: "mysql:8", port: 3306, env: (pw, db) => ["-e", `MYSQL_ROOT_PASSWORD=${pw}`, "-e", `MYSQL_DATABASE=${db}`], url: (pw, port, db) => ({ scheme: "mysql", user: "root", password: pw, host: "127.0.0.1", port, db, query: "" }) },
  mongo: { image: "mongo:7", port: 27017, env: () => [], url: (_pw, port, db) => ({ scheme: "mongodb", user: "", password: "", host: "127.0.0.1", port, db, query: "" }) },
  redis: { image: "valkey/valkey:8-alpine", port: 6379, env: () => [], url: (_pw, port) => ({ scheme: "redis", user: "", password: "", host: "127.0.0.1", port, db: "0", query: "" }) },
};

/** A throw-away server container on a free port. `db` is the database it creates (default: the container tag). */
async function dockerServer(kind: keyof typeof IMAGES, tag: string, image?: string, db?: string): Promise<{ url: DbUrl; cleanup: () => void } | undefined> {
  if (!(await dockerReady())) return undefined;
  const spec = { ...IMAGES[kind], image: image ?? IMAGES[kind].image };
  const dbName = db ?? tag;
  const port = await freePort();
  const name = `aiw-qa-${kind}-${tag}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 60);
  const pw = Math.random().toString(36).slice(2, 14);
  const rm = () => { try { docker(["rm", "-f", name], 60_000); } catch { /* gone */ } };
  try {
    rm();
    docker(["run", "-d", "--name", name, ...spec.env(pw, dbName), "-p", `127.0.0.1:${port}:${spec.port}`, spec.image], 10 * 60_000);
    for (let i = 0; i < 60 && !(await reachable("127.0.0.1", port)); i++) await new Promise((r) => setTimeout(r, 1000));
    await new Promise((r) => setTimeout(r, kind === "mysql" ? 15_000 : 3000));   // servers accept connections a moment after the port opens
    return { url: spec.url(pw, port, dbName), cleanup: rm };
  } catch (e: any) {
    logger.warn("docker server failed", { kind, error: e.message });
    rm();
    return undefined;
  }
}

/**
 * A CI job's service containers, started as the workflow defines them (its image, its env) on FREE local ports, so the
 * job can run here (19 Nov: the regression eval needs pgvector Postgres + Redis). `env(job)` points the job's settings
 * that name localhost:<container port> at the local ports. stop() removes the containers. Undefined without Docker.
 */
/**
 * 2.6.7: how long to wait for a service's health check, from its own options – the start period plus every retry
 * (GitHub's rule), at least 90 s and at most 15 min.
 */
export function healthWaitSeconds(health: string[] = []): number {
  const opt = (k: string) => { const i = health.indexOf(k); return i >= 0 ? health[i + 1] : undefined; };
  const start = durationSeconds(opt("--health-start-period")) ?? 0;
  const interval = durationSeconds(opt("--health-interval")) ?? 30;
  const timeout = durationSeconds(opt("--health-timeout")) ?? 30;
  const retries = Number(opt("--health-retries") ?? 3) || 3;
  return Math.max(90, Math.min(15 * 60, Math.ceil(start + retries * (interval + timeout))));
}

/** Tests replace how a container's health is read (docker inspect). */
let healthReader: ((name: string) => string) | undefined;
export function setHealthReader(f: typeof healthReader): void { healthReader = f; }
const healthOf = (name: string): string => {
  if (healthReader) return healthReader(name);
  try { return String(docker(["inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", name], 20_000) ?? "").trim(); } catch { return "gone"; }
};

/**
 * 2.6.7: wait until docker reports the container "healthy" (its own --health-cmd). "unhealthy", a container that is gone
 * or no answer in time: not ready – the job is then left to GitHub CI, never failed here.
 */
export async function waitHealthy(name: string, health: string[], what: string, pollMs = 3000): Promise<void> {
  const limit = healthWaitSeconds(health);
  const until = Date.now() + limit * 1000;
  let last = "";
  while (Date.now() < until) {
    last = healthOf(name);
    if (last === "healthy" || last === "none") return;
    if (last === "unhealthy" || last === "gone") break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw Object.assign(new Error(`${what} was not healthy after ${Math.round(limit / 60) || 1} min (its own health check: ${last || "no answer"}) – GitHub CI runs this job with its own service`), { notReady: true });
}

export async function startCiServices(services: { name: string; image: string; env: Record<string, string>; ports: { host: number; container: number }[]; health?: string[] }[], tag: string): Promise<{ env: (e: Record<string, string>) => Record<string, string>; stop: () => void } | { error: string }> {
  if (!services.length) return { env: (e) => e, stop: () => {} };
  if (!(await dockerReady())) return { error: "Docker is not available to start the job's services" };
  const names: string[] = [];
  const map = new Map<number, number>();                     // the port the job expects → the local one
  const stop = () => { for (const n of names) { try { docker(["rm", "-f", n], 60_000); } catch { /* gone */ } } };
  try {
    for (const s of services) {
      const name = `aiw-ci-${tag}-${s.name}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 60);
      try { docker(["rm", "-f", name], 30_000); } catch { /* not there */ }
      // 3.4.4: two checks at once can pick the same free port before either starts – Docker then refuses it; new ports, once more
      for (let attempt = 0; ; attempt++) {
        const ports: string[] = [];
        for (const p of s.ports) { const local = await freePort(); map.set(p.host, local); ports.push("-p", `127.0.0.1:${local}:${p.container}`); }
        try { docker(["run", "-d", "--name", name, ...Object.entries(s.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), ...ports, ...(s.health ?? []), s.image], 15 * 60_000); break; }
        catch (e: any) {
          if (attempt >= 2 || !/port is already allocated|address already in use|bind: .*(in use|forbidden)/i.test(String(e?.stderr ?? e?.message ?? ""))) throw e;
          try { docker(["rm", "-f", name], 30_000); } catch { /* not there */ }
        }
      }
      names.push(name);
      // 2.6.7: the workflow's own readiness check first – a port that answers is not a service that works (Docker's port
      // proxy on Windows answers at once, before the program inside listens)
      if (s.health?.includes("--health-cmd")) await waitHealthy(name, s.health, `${s.name} (${s.image})`);
      for (const p of s.ports) for (let i = 0; i < 90 && !(await reachable("127.0.0.1", map.get(p.host)!)); i++) await new Promise((r) => setTimeout(r, 1000));
      // 2.6.6: a service that never opened its port is not ready (26 Nov: clamd downloads its virus database for minutes
      // before it listens, the job ran anyway and KAN-90 was "stuck" on "connection refused"). The job is then NOT run on
      // this computer – listed as left to GitHub CI – instead of failing the change.
      for (const p of s.ports) {
        if (!(await reachable("127.0.0.1", map.get(p.host)!))) throw Object.assign(new Error(`${s.name} (${s.image}) did not answer on port ${p.container} within 90 s – GitHub CI runs this job with its own service`), { notReady: true });
      }
      // a database answers on its port a moment before it accepts logins: ask it when the image has the tool
      for (let i = 0; i < 30; i++) {
        try { docker(["exec", name, "pg_isready"], 10_000); break; } catch (e: any) { if (/executable file not found|not found in \$PATH|OCI runtime/i.test(String(e.stderr ?? e.message))) break; }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
    const env = (e: Record<string, string>) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v.replace(/\b(localhost|127\.0\.0\.1|0\.0\.0\.0)(:)(\d+)\b/g, (m, _h, _c, port) => (map.has(Number(port)) ? `127.0.0.1:${map.get(Number(port))}` : m))]));
    return { env, stop };
  } catch (e: any) {
    stop();
    if (e?.notReady) return { error: String(e.message) };
    return { error: `the job's services could not start: ${String(e.stderr ?? e.message).split("\n").filter(Boolean).pop()}` };
  }
}

// ------------------------------------------------------------------ databases

export interface TempDb { where: "local" | "docker" | "file"; asyncUrl: string; syncUrl: string; cleanup: () => void }

/** Tests replace the database factory (no database server or Docker needed). */
let tempDbOverride: ((project: ProjectConfig, tag: string) => Promise<TempDb | { error: string }>) | undefined;
export function setTempDatabaseFactory(f: typeof tempDbOverride): void { tempDbOverride = f; }

/**
 * A temporary, empty database for test suites (or for the app when no .env database works), for the project's engine:
 * this computer's server first (the login saved with `aiw qa database <project>`, else the .env login – LOCAL servers
 * only, never a shared one), Docker second. SQLite gets a temporary file.
 */
export async function tempDatabase(project: ProjectConfig, tag: string): Promise<TempDb | { error: string }> {
  if (tempDbOverride) return tempDbOverride(project, tag);
  const prof = profileOf(project);
  const engine = prof.database.engine;
  const env = readDotEnv(project.local.path);
  const appUrl = firstOf(env, prof.database.urlVars);
  const appScheme = parseDbUrl(appUrl)?.scheme;
  const name = testDbName(project, tag);
  if (engine === "none") return { error: "the project's tests use no database" };
  if (engine === "sqlite") {
    const f = path.join(ensureDir(path.join(paths.worktrees(), ".qa")), `${name}.db`);
    const scheme = /^sqlite\+\w+/.exec(appUrl ?? "")?.[0] ?? "sqlite";
    return { where: "file", syncUrl: `sqlite:///${f.replace(/\\/g, "/")}`, asyncUrl: `${scheme}:///${f.replace(/\\/g, "/")}`, cleanup: () => fs.rmSync(f, { force: true }) };
  }
  const errors: string[] = [];
  const base = parseDbUrl(firstOf(env, prof.database.syncUrlVars) ?? appUrl);
  if (engine === "postgres" || engine === "mysql") {
    const saved = parseDbUrl(getSecret(`qa.${project.id}.dbUrl`));
    const envLocal = base ? (isLocalHost(base.host) ? base : { ...base, host: "127.0.0.1", port: DEFAULT_PORT[engine] }) : undefined;
    const candidates = [saved, envLocal].filter((x): x is DbUrl => !!x && isLocalHost(x.host));
    for (const local of candidates) {
      if (!(await reachable(local.host, local.port))) { errors.push(`nothing listens on ${local.host}:${local.port}`); continue; }
      try {
        const admin = dbUrl({ ...local, query: "" }, { db: engine === "mysql" ? "" : "postgres" });
        execSql(project, engine, admin, engine === "mysql" ? `CREATE DATABASE \`${name}\`` : `CREATE DATABASE "${name}"`);
        const sync = dbUrl({ ...local, scheme: base?.scheme && !appScheme ? base.scheme : local.scheme, query: "" }, { db: name });
        return {
          where: "local", syncUrl: sync, asyncUrl: dbUrl({ ...local, scheme: appScheme ?? local.scheme, query: base?.query ?? "" }, { db: name }),
          cleanup: () => { try { execSql(project, engine, admin, engine === "mysql" ? `DROP DATABASE IF EXISTS \`${name}\`` : `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } catch (e: any) { logger.warn("drop temp db failed", { db: name, error: e.message }); } },
        };
      } catch (e: any) { errors.push(`local ${engine} (${local === saved ? "saved login" : ".env login"}): ${String(e.stderr ?? e.message).split("\n").filter(Boolean).pop()}`); }
    }
    if (!candidates.length) errors.push(`no local database login (run \`aiw qa database ${project.id}\` once)`);
  }
  // the profile says which extensions the schema needs (e.g. pgvector) – use an image that has them
  // …or the database image the repository's own CI runs its tests with (20 Nov: a branch's migrations need the
  // `vector` extension; CI uses pgvector/pgvector:pg16, the plain image would fail the migration)
  const image = ciDatabaseImage(project, engine) ?? (engine === "postgres" && /pgvector|\bvector extension/i.test(`${prof.notes} ${JSON.stringify(prof.database)}`) ? "pgvector/pgvector:pg16" : undefined);
  // 21 Nov (E2): a database container (image + data) needs room – stop with the folder named when the disk is nearly full
  if (process.env.AIW_NO_DOCKER !== "1") requireFreeDisk(paths.home(), "a temporary database in Docker");
  const d = await dockerServer(engine as "postgres" | "mysql" | "mongo", name, image, name);
  if (d) {
    const sync = dbUrl(d.url);
    const asyncScheme = appScheme ?? d.url.scheme;
    return { where: "docker", syncUrl: sync, asyncUrl: dbUrl({ ...d.url, scheme: asyncScheme, query: /asyncpg/.test(asyncScheme) ? "?ssl=disable" : "" }), cleanup: d.cleanup };
  }
  errors.push("Docker is not available");
  return { error: `no temporary database could be created (${errors.join("; ")})` };
}

/** Cache (Redis/Valkey) for the app: the .env one if reachable, a local one, else Docker; none when not needed / possible. */
async function cacheFor(prof: TestProfile, env: Record<string, string>, tag: string): Promise<{ key?: string; url?: string; cleanup?: () => void }> {
  const key = prof.cache.urlVars.find((k) => env[k]) ?? prof.cache.urlVars[0];
  if (!key) return {};
  const cur = env[key];
  const m = /^rediss?:\/\/(?:[^@/]*@)?([^:/]+)(?::(\d+))?/.exec(cur ?? "");
  if (m && await reachable(m[1], Number(m[2] ?? 6379))) return { key, url: cur };
  if (!cur) return {};                                                    // the project does not configure one
  for (const port of [6379, 6380]) if (await reachable("127.0.0.1", port)) return { key, url: `redis://127.0.0.1:${port}/0` };
  const d = await dockerServer("redis", tag);
  return d ? { key, url: `redis://127.0.0.1:${d.url.port}/0`, cleanup: d.cleanup } : { key };
}

// ------------------------------------------------------------------ test suites with a safe database

/**
 * Environment for a project's test suite: every database variable of its profile points at a TEMPORARY database (never
 * the .env one), the code under test is the given folder, plus a cache when one is configured. Call cleanup() after.
 */
export async function testEnvironment(project: ProjectConfig, wt: string, tag: string): Promise<{ env: Record<string, string>; where: string; cleanup: () => void } | { error: string }> {
  const prof = profileOf(project);
  const db = await tempDatabase(project, tag);
  if ("error" in db) return db;
  const dotenv = readDotEnv(project.local.path);
  const cache = await cacheFor(prof, dotenv, tag);
  // the same secret test settings (`aiw qa env`) and quiet switches as on the .env database; the database is ours
  let saved: Record<string, string> = {};
  try { saved = JSON.parse(getSecret(`qa.${project.id}.env`) ?? "{}"); } catch { /* none */ }
  const env: Record<string, string> = withSsoKeys({ CI: "1", ...saved, ...ssoHint(readDotEnv(project.local.path), saved) });
  for (const q of prof.quietEnv ?? []) if (q.name) env[q.name] = q.value;
  if (prof.language === "python") env.PYTHONPATH = wt;
  if (dotenv.APP_ENV) env.APP_ENV = /prod/i.test(dotenv.APP_ENV) ? "test" : dotenv.APP_ENV;
  for (const k of prof.database.urlVars) env[k] = db.asyncUrl;
  for (const k of prof.database.syncUrlVars) env[k] = db.syncUrl;
  // a suite that reads its own variable (TEST_DATABASE_URL…) gets the temporary database too – otherwise it would still
  // go to the test database the .env names (19 Nov: a shared one in another region, ~20 minutes per run). Same driver
  // as that variable (an async URL stays async).
  for (const [k, v] of Object.entries(dotenv)) {
    if (!isTestDbVar(k) || !parseDbUrl(v)) continue;
    const scheme = /^([a-z0-9+]+):\/\//i.exec(v)?.[1];
    const async = scheme && /\+(asyncpg|aiomysql|asyncmy|aiosqlite|psycopg_async)/i.test(scheme);
    env[k] = async ? db.asyncUrl.replace(/^[a-z0-9+]+:\/\//i, `${scheme}://`) : db.syncUrl;
  }
  if (cache.key && cache.url) env[cache.key] = cache.url;
  return { env, where: `a ${db.where === "file" ? "temporary file" : `${db.where} temporary`} database${cache.key && !cache.url ? ", no cache" : ""}`, cleanup: () => { db.cleanup(); cache.cleanup?.(); } };
}

/**
 * Environment for a project's test suite on the .env database (R-DB, your decision): the project's own .env database,
 * the secret settings saved with `aiw secret set`, and background workers / schedulers / real emails switched off
 * (the profile's quiet settings) – always, not only for a shared database. The plugin never runs SQL of its own here.
 * Returns an error only when the .env database can't be reached.
 */
export async function envTestEnvironment(project: ProjectConfig, wt: string): Promise<{ env: Record<string, string>; where: string; cleanup: () => void } | { error: string }> {
  const prof = profileOf(project);
  const dotenv = readDotEnv(project.local.path);
  let saved: Record<string, string> = {};
  try { saved = JSON.parse(getSecret(`qa.${project.id}.env`) ?? "{}"); } catch { /* none */ }
  const env: Record<string, string> = withSsoKeys({ CI: "1", ...saved, ...ssoHint(readDotEnv(project.local.path), saved) });
  if (prof.language === "python") env.PYTHONPATH = wt;
  for (const q of prof.quietEnv ?? []) if (q.name) env[q.name] = q.value;
  const quiet = (prof.quietEnv ?? []).map((q) => q.name).filter(Boolean);
  if (prof.database.engine === "none") return { env, where: "no database", cleanup: () => {} };
  const all = { ...dotenv, ...saved };
  // a database the .env names for test suites only (e.g. TEST_DATABASE_URL, possibly on a shared server) is passed on:
  // the suite reads it from the environment, and a task workspace has no .env of its own
  const testVars = Object.entries(all).filter(([k, v]) => isTestDbVar(k) && parseDbUrl(v));
  for (const [k, v] of testVars) env[k] = v;
  if (testVars.length) {
    const [k, v] = testVars[0];
    const t = parseDbUrl(v)!;
    if (!(await reachable(t.host, t.port))) return { error: `the test database in .env (${k}: ${redactUrl(v)}) is not reachable` };
    return { env, where: `the .env test database (${t.db}${isLocalHost(t.host) ? "" : ", shared – one suite at a time"})${quiet.length ? `, background work off (${quiet.join(", ")})` : ""}`, cleanup: () => {} };
  }
  const raw = firstOf(all, [...prof.database.syncUrlVars, ...prof.database.urlVars]);
  if (prof.database.engine === "sqlite") return { env, where: "the .env database (SQLite file)", cleanup: () => {} };
  const u = parseDbUrl(raw);
  if (!u) return { error: `no database address in ${project.id}'s .env (${[...prof.database.urlVars, ...prof.database.syncUrlVars].join(" / ") || "DATABASE_URL"})` };
  if (!(await reachable(u.host, u.port))) return { error: `the .env database (${redactUrl(raw!)}) is not reachable` };
  return { env, where: `the .env database (${u.db})${quiet.length ? `, background work off (${quiet.join(", ")})` : ""}`, cleanup: () => {} };
}

/** The test environment the settings ask for: the .env database (default) or a temporary one. */
export async function suiteEnvironment(project: ProjectConfig, wt: string, tag: string, mode: "env" | "temp" = "env") {
  return mode === "temp" ? testEnvironment(project, wt, tag) : envTestEnvironment(project, wt);
}

// ------------------------------------------------------------------ the running backend (QA live checks)

/**
 * The settings a backend runs with on this computer: its .env, with the secret settings saved with `aiw qa env` or sent
 * in Teams (e.g. fresh cloud keys) winning. One merge for starting it, its email proof and the cloud-key check (21 Nov).
 */
export function backendEnv(project: ProjectConfig, dotenv: Record<string, string> = readDotEnv(project.local.path)): Record<string, string> {
  let saved: Record<string, string> = {};
  try { saved = JSON.parse(getSecret(`qa.${project.id}.env`) ?? "{}"); } catch { /* none */ }
  // 23 Nov: an AWS SSO profile (AWS_PROFILE) gives fresh keys every time – they replace stored ones
  return withSsoKeys({ ...dotenv, ...saved, ...ssoHint(dotenv, saved) });
}

/** The SSO profile a project's .env or saved settings name (a test run gets only that name, never other .env values). */
function ssoHint(dotenv: Record<string, string>, saved: Record<string, string>): Record<string, string> {
  const p = saved.AWS_PROFILE ?? dotenv.AWS_PROFILE ?? process.env.AWS_PROFILE;
  return p ? { AWS_PROFILE: p } : {};
}

export interface Stack { api: string; origin: string; port: number; db: string; stop: () => Promise<void>; /** the backend's own output so far (errors behind a 500) */ log: () => string; /** a temporary database of its own (the branch's migrations applied) */ ownDb?: boolean; /** the folder the backend runs from (its code at the commit under test) */ dir?: string;
  /** 3.3 (C2): the settings it runs with (database URLs, keys) – the local session command runs with the same */ env?: Record<string, string>;
  /** 3.3 (C2): its database is a temporary one the plugin made (never the .env / shared database) */ tempDb?: boolean }

/**
 * Start a backend (at a commit) on a free port, the way its profile says. Database: the .env one first (shared or
 * local) when its login works, otherwise a temporary one with the schema applied. stop() removes everything it created.
 */
/**
 * 3.8 (D1): the proven project profile's app start command and health URL win over the detected test profile – the
 * backend that live_verify / preview run against starts the way the Mechanic proved it starts here.
 */
export function withProvenApp(prof: TestProfile, project: ProjectConfig): TestProfile {
  try {
    const start = PP.provenValue(project.id, project.local?.path, "appStart");
    const health = PP.provenValue(project.id, project.local?.path, "health");
    return { ...prof, ...(start ? { start } : {}), ...(health ? { health } : {}) };
  } catch { return prof; }
}

export async function startBackend(project: ProjectConfig, sha: string, tag: string, log: (s: string) => void = () => {}): Promise<Stack | { error: string }> {
  const prof = withProvenApp(profileOf(project), project);
  const repo = project.local.path;
  const port = await freePort();
  if (!prof.start) return { error: `don't know how to start ${project.id} (set qa.profile.start in projects.yaml)` };
  const dotenv = readDotEnv(repo);
  const wt = path.join(ensureDir(path.join(paths.worktrees(), project.id)), `${tag}-api`);
  if (fs.existsSync(wt)) G.removeWorktree(repo, wt);
  G.git(repo, ["worktree", "add", "--detach", wt, sha]);
  // the packages THIS commit's lockfile asks for (20 Nov: an old environment made every chat message a 500)
  const locked = await ensureLockedEnv(wt);
  if (locked.error) log(`backend ${project.id}: ${locked.error} – using the project's own environment`);
  const startCmd = fill(prof.start, repo, port, wt);
  if (!startCmd) { try { G.removeWorktree(repo, wt); } catch { /* best effort */ } return { error: `no working runtime to start ${project.id} (e.g. no working Python)` }; }
  const links = project.conventions?.env?.linkedDirs ?? [];
  for (const d of links) { const src = path.join(repo, d); if (fs.existsSync(src) && !fs.existsSync(path.join(wt, d))) { try { fs.symlinkSync(src, path.join(wt, d), "junction"); } catch { /* optional */ } } }
  const cleanups: (() => void)[] = [() => { try { G.removeWorktree(repo, wt); } catch { /* best effort */ } }];
  // secret settings for local testing (e.g. fresh cloud credentials), saved with `aiw qa env` – they win over .env
  const env: Record<string, string> = backendEnv(project, dotenv);
  if (prof.language === "python") env.PYTHONPATH = wt;
  let dbWhere = "no database";
  let ownDb = false;
  let tempDb = false;
  if (prof.database.engine !== "none") {
    const envDb = parseDbUrl(firstOf(dotenv, [...prof.database.syncUrlVars, ...prof.database.urlVars]));
    // 20 Nov: KAN-54 adds a table (a migration); the .env database (shared) has not got it, so every edit answered 500.
    // The plugin never migrates the .env database – a branch with new migrations runs on a temporary one instead.
    ownDb = !!prof.migrate && branchAddsMigrations(project, wt);
    // 2.2 (D3): the live app follows your database choice – the project's screenshots.database, else the test-database
    // setting: "temp" never touches the .env (shared) database; "env" uses it (never when the branch adds migrations)
    const wantTemp = (project.screenshots?.database ?? (loadSettings().workflow.testDatabase === "temp" ? "temp" : "env")) === "temp";
    if (envDb && !ownDb && !wantTemp && await loginWorks(project, prof.database.engine, envDb)) {
      dbWhere = `${isLocalHost(envDb.host) ? "the local" : "the shared"} database from .env (${envDb.db})`;
      // a shared database: no background workers / schedulers / real emails from this test copy (the profile says how)
      // M8: background workers, schedulers, real emails and payments stay off whenever the plugin runs the app
      for (const q of prof.quietEnv ?? []) if (q.name) env[q.name] = q.value;
      if ((prof.quietEnv ?? []).length) dbWhere += `, background work off (${prof.quietEnv.map((q) => q.name).join(", ")})`;
    } else {
      const db = await tempDatabase(project, tag);
      if ("error" in db) { cleanups.forEach((c) => c()); return { error: db.error }; }
      tempDb = true;
      cleanups.push(db.cleanup);
      for (const k of prof.database.urlVars) env[k] = db.asyncUrl;
      for (const k of prof.database.syncUrlVars) env[k] = db.syncUrl;
      dbWhere = `a ${db.where} temporary database${ownDb ? " with this branch's migrations (the .env database has not got them)" : ""}`;
      const migrate = fill(prof.migrate, repo, undefined, wt);
      if (migrate) {
        const m = await G.runCommand(migrate, wt, 10 * 60_000, env);
        if (m.code !== 0) { cleanups.forEach((c) => c()); return { error: `the database setup (${prof.migrate}) failed: ${m.output.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ")}` }; }
      }
    }
  }
  const cache = await cacheFor(prof, dotenv, tag);
  if (cache.key && cache.url) env[cache.key] = cache.url;
  if (cache.cleanup) cleanups.push(cache.cleanup);
  if (prof.build) { const b = await G.runCommand(fill(prof.build, repo, port, wt)!, wt, 15 * 60_000, env); if (b.code !== 0) { cleanups.forEach((c) => c()); return { error: `the backend did not build: ${b.output.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ")}` }; } }
  log(`backend ${project.id}: ${prof.start} – ${dbWhere}`);
  const cleanAll = () => { cleanups.slice().reverse().forEach((c) => c()); };
  // 2.2 (D4): start, wait for an answer; the port taken meanwhile (another app or ticket) or an early exit → a new free
  // port, up to 3 tries. The start command gets each try's port ({port} and PORT).
  let lastTail = "";
  for (let attempt = 0, p = port; attempt < 3; attempt++, p = await freePort()) {
    const cmd = attempt === 0 ? startCmd : fill(prof.start, repo, p, wt)!;
    const r = await startOnPort(cmd, wt, env, p, prof.health);
    if ("api" in r) {
      const stop = async () => { await r.kill(); cleanAll(); };
      return { api: r.api, origin: r.api, port: p, db: dbWhere, stop, log: r.log, ownDb, dir: wt, env, tempDb };
    }
    lastTail = r.tail;
    if (!r.portBusy) break;                                               // a real failure: another port would not help
    log(`backend ${project.id}: port ${p} was taken – trying another`);
  }
  cleanAll();
  return { error: `the backend did not start${lastTail ? `: ${lastTail.slice(0, 600)}` : ""}` };
}

/** The process said its port is in use (any common runtime's wording). */
export const PORT_BUSY = /EADDRINUSE|address already in use|port \d+ (is )?(already )?in use|Only one usage of each socket address|bind: address|Errno 98|Errno 10048/i;

/** One start of a backend on one port: up and answering, or why not (and whether the port was the problem). */
async function startOnPort(cmd: string, wt: string, env: Record<string, string>, port: number, health: string):
  Promise<{ api: string; kill: () => Promise<void>; log: () => string } | { tail: string; portBusy: boolean }> {
  const out: string[] = [];
  const child: ChildProcess = spawn(process.platform === "win32" ? "cmd.exe" : "/bin/sh", process.platform === "win32" ? ["/d", "/s", "/c", `"${cmd}"`] : ["-c", cmd],
    { cwd: wt, env: { ...process.env, ...env, PORT: String(port) }, windowsHide: true, windowsVerbatimArguments: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
  const keep = (b: Buffer) => { out.push(b.toString()); if (out.length > 1000) out.splice(0, out.length - 1000); };
  child.stdout?.on("data", keep); child.stderr?.on("data", keep);
  let exited = false;
  child.on("exit", () => { exited = true; });
  const kill = async () => {
    try {
      if (process.platform === "win32" && child.pid) execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else child.kill("SIGTERM");
    } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 1500));
  };
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 180 && !exited; i++) {                             // models may warm up for a few minutes
    if (PORT_BUSY.test(out.join(""))) break;                             // it will not come up on this port
    // a health check may be slow (e.g. it retries a cache) – give each try 10 s; any HTTP answer means it is up
    try { const r = await fetch(`${origin}${health || "/"}`, { signal: AbortSignal.timeout(10_000) }); if (r.status < 500 || r.status === 503) return { api: origin, kill, log: () => out.join("") }; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const text = out.join("");
  await kill();
  return { tail: text.split(/\r?\n/).filter(Boolean).slice(-6).join(" | "), portBusy: PORT_BUSY.test(text) };
}

// ------------------------------------------------------------------ the demo account

/** The QA demo login: saved with `aiw qa account`, else the team's test account (the profile's login variables). */
export function demoAccount(project: ProjectConfig): { email: string; password: string; source: string } | undefined {
  const group = loadProjects().filter((p) => p.id === project.id || (project.group && p.group === project.group));
  for (const p of group) {
    const saved = { email: getSecret(`qa.${p.id}.email`), password: getSecret(`qa.${p.id}.password`) };
    if (saved.email && saved.password) return { email: saved.email, password: saved.password, source: "saved with aiw qa account" };
  }
  const names = [...new Set(group.flatMap((p) => { const l = profileOf(p).login; return [[l.emailVar, l.passwordVar]]; }).concat([["E2E_EMAIL", "E2E_PASSWORD"], ["QA_EMAIL", "QA_PASSWORD"], ["TEST_USER_EMAIL", "TEST_USER_PASSWORD"]]).map((x) => x.join("|")))].map((x) => x.split("|"));
  const envs = [process.env as Record<string, string>, ...group.flatMap((p) => [readDotEnv(p.local.path, [".env", ".env.local", ".env.test", ".env.e2e"]), readDotEnv(path.join(p.local.path, "e2e"), [".env", ".env.local"])])];
  for (const e of envs) for (const [ev, pv] of names) {
    if (ev && pv && e[ev] && e[pv]) return { email: e[ev], password: e[pv], source: `the team's test account (${ev})` };
  }
  return undefined;
}

/** The backend of the same product as a frontend (by the profiles' roles). */
export function backendOf(frontend: ProjectConfig): ProjectConfig | undefined {
  if (!frontend.group) return undefined;
  return loadProjects().find((p) => p.id !== frontend.id && p.group === frontend.group && ["backend", "fullstack"].includes(profileOf(p).role) && !!profileOf(p).start);
}

// ------------------------------------------------------------------ a frontend with its real local backend

export interface Live { env: Record<string, string>; note: string; /** 3.3 (C2): signed in with a local session (no real sign-in) */ localSession?: boolean; /** 2.2 (D5, bug #6): which database and backend port the run used */ db?: string; backendPort?: number; stop: () => Promise<void>; /** the live backend's output so far */ log?: () => string; /** sign in anew and put the new session in env (before each browser run) */ renew?: () => Promise<void>;
  /** the last renew's failure (21 Nov: it was only logged) – the screenshots name it */ lastProblem?: LiveFailure }
/** Why the live local app could not be used: the reason, and for a sign-in failure its classified cause with the backend's own log line. */
export interface LiveFailure { reason: string; cause?: SignInCause; evidence?: string; /** no backend is paired with this frontend – fake answers are the only way */ noBackend?: boolean }
/** What askForLogin decided: keys asked for (proved bad), or a short note with the real cause. */
export interface LoginDecision { askedForKeys: boolean; cause: SignInCause; evidence?: string; keys?: KeyCheck; /** 2.8: the backend's SSO profile – asked to sign in again, resumed by itself once it works */ sso?: string }

/**
 * For a frontend: start its backend locally (the same ticket's backend change when there is one, else the latest base
 * branch) and give the env a built frontend needs to use it with the demo login. A reason when not possible – the
 * caller then uses fake API answers and says so.
 */
/**
 * Ask ONCE (per product, again after 7 days) in Teams for a way to sign in. The safe way is the hidden-input commands on
 * this computer; a token pasted in the bot chat also works but stays in the chat history.
 */
/**
 * Ask in Teams for a login to the live local app. `waiting`: the ticket that waits for it (a frontend PR needs its
 * screenshots) – then it is asked again at most once an hour; otherwise at most once a week (the work goes on).
 */
/**
 * 21 Nov: keys are asked for ONLY when they are proved bad – the cloud's own identity check says expired / invalid, or
 * the sign-in's cause (read from the backend's log) is expired / invalid keys. Any other cause (throttling, a reused
 * authenticator code, the sign-in service down, a refused account) gets a short note with the real cause and its
 * evidence instead, at most once an hour per frontend, and the work tries again by itself. On 20 Nov the user was asked
 * for "fresh AWS keys" for every ticket while the keys were fine.
 */
/** 3.0: a sign-in failure no pattern explains, read by Claude (one short call, no tools) – "" when off, mock or failed. */
export async function readSignInFailure(why: string, evidence?: string): Promise<string> {
  const { loadSettings, judgmentOn } = await import("../core/config.js");
  const s = loadSettings();
  if (s.models.provider === "mock" || !judgmentOn("failureReader", s)) return "";
  const { getRunner, untrusted } = await import("../agents/runner.js");
  const { AGENTS } = await import("../agents/catalog.js");
  const def = AGENTS["failure-reader"];
  const r = await getRunner().run({ agent: "failure-reader", tier: def.tier, system: def.system, schema: def.schema, maxTurns: 2, maxBudgetUsd: 0.3,
    prompt: `## Why you are asked\nThe live sign-in to the local app failed and no known cause matched. Say the cause in one plain sentence (why).\n\n## What failed (data)\n${untrusted("sign-in", `${why}\n${evidence ?? ""}`.slice(0, 4000))}` });
  const w = String((r.data as any)?.why ?? "").trim();
  return w ? w.slice(0, 300) : "";
}

export async function askForLogin(frontend: ProjectConfig, why: string, waiting?: string, signIn?: { cause?: SignInCause; evidence?: string }): Promise<LoginDecision> {
  const backend = backendOf(frontend);
  const { classifySignIn, checkCloudKeys, CAUSE_TEXT, retryAfterFor } = await import("./cloudKeys.js");
  const c = signIn?.cause ? { cause: signIn.cause, evidence: signIn.evidence } : classifySignIn({ text: why });
  let check: KeyCheck | undefined;
  if (backend) { try { check = await checkCloudKeys(backend); } catch (e: any) { logger.warn("cloud key check failed", { backend: backend.id, error: e.message }); } }
  const provedBad = check?.state === "expired" || check?.state === "invalid";
  const needKeys = provedBad || c.cause === "keys_expired" || c.cause === "keys_invalid";
  const decision: LoginDecision = { askedForKeys: needKeys, cause: c.cause, evidence: c.evidence, keys: check };
  const { notify } = await import("../notify/router.js");
  const recently = (k: string, ms: number) => { const last = getMeta(k); if (last && Date.now() - new Date(last).getTime() < ms) return true; setMeta(k, new Date().toISOString()); return false; };
  if (!needKeys) {
    audit("service", "qa.login.not_keys", undefined, { frontend: frontend.id, cause: c.cause, keys: check?.state });
    if (recently(`qa.login.noted:${frontend.id}`, 3_600_000)) return decision;
    // 3.0: no known pattern matched – Claude reads the failure and says the cause in plain words (keys are still asked
    // for only when the identity check proves them bad, above)
    const willRetry = !!retryAfterFor(c.cause, 0);
    let plain = "";
    if (c.cause === "unknown") plain = await readSignInFailure(why, c.evidence).catch(() => "");
    await notify({ kind: "info", taskRef: waiting ?? frontend.id, dedupeKey: `qa-login-note:${frontend.id}:${Date.now()}`,
      // 3.3 (E2): "tries again by itself" only when a retry really is scheduled for this cause (throttling, a service that
      // did not answer) – KAN-127 was told so for a sign-up that would fail the same way every time
      title: `ℹ️ ${waiting ?? frontend.id}: the live sign-in failed – not a key problem${willRetry ? ", nothing needed from you" : ""}`,
      body: [
        `Cause: ${plain || CAUSE_TEXT[c.cause]}.${c.evidence ? ` Evidence: \`${c.evidence}\`` : ""}`,
        check ? `Cloud keys: ${check.state} (${check.evidence}).` : "",
        !waiting ? "The work goes on; those checks are marked not tested in the live local app."
          : willRetry ? `${waiting} waits for its screenshots and tries again by itself.`
          : `${waiting} waits for its screenshots. Trying again would fail the same way – say "use test data for the screenshots of ${waiting}" (labelled pictures) or "skip screenshots ${waiting}"${c.cause === "signup_outdated" ? "" : ", or fix the cause and say \"resume " + waiting + "\""}.`,
      ].filter(Boolean).join("\n") }).catch(() => {});
    return decision;
  }
  // 2.8: the backend takes its keys from an AWS SSO profile – the fix is "aws sso login", not pasted keys; the waiting work
  // notices the sign-in by itself (autoResume) and goes on. Keys or "use test data" in Teams still work too.
  try {
    const { ssoProfileOf } = await import("./ssoKeys.js");
    const profile = backend ? ssoProfileOf(backendEnv(backend)) : undefined;
    if (profile) {
      decision.sso = profile;
      if (recently(`qa.login.sso:${frontend.id}`, waiting ? 3_600_000 : 7 * 86_400_000)) return decision;
      // 3.3 (F1): the sign-in link and code come with the message – no terminal needed
      const { startSsoDeviceLogin, deviceLoginText } = await import("./ssoLogin.js");
      const link = await startSsoDeviceLogin(profile).catch(() => undefined);
      await notify({ kind: waiting ? "needs_info" : "info", taskRef: waiting ?? frontend.id, dedupeKey: `qa-login-sso:${frontend.id}:${Date.now()}`,
        title: waiting ? `🔑 ${waiting}: the AWS sign-in (SSO) has expired – the screenshots wait for it` : `🔑 The AWS sign-in (SSO) for ${frontend.id} has expired`,
        body: [
          `To run the real app on this computer, ${backend?.id ?? "the backend"} takes its AWS keys from the SSO profile **${profile}**, and that sign-in has expired.`,
          link ? deviceLoginText(profile, link, waiting) : `- Run: \`aws sso login --profile ${profile}\` – I notice it within a few minutes and continue by myself (no "resume" needed).`,
          `- Or reply with fresh keys (\`SET AWS_ACCESS_KEY_ID=…\` lines), or say "use test data for the screenshots${waiting ? ` of ${waiting}` : ""}" to take them on fake API answers (labelled as test data).`,
        ].join("\n") }).catch(() => {});
      return decision;
    }
  } catch (e: any) { logger.warn("sso check for the login message failed", { error: e?.message }); }
  if (recently(`qa.login.asked:${frontend.id}`, waiting ? 3_600_000 : 7 * 86_400_000)) return decision;
  setMeta("qa.token.asked", frontend.id);
  // 19 Nov: only the backend's cloud keys are asked for – the plugin makes and keeps its own test account (email,
  // password, MFA). WHICH keys is read from the backend's own .env (AWS, Azure, Google… whatever it uses).
  const keys = backend ? cloudKeyNames(backend) : [];
  const what = keys.length ? (keys.every((k) => k.startsWith("AWS_")) ? "AWS keys" : "cloud keys") : "cloud keys";
  // the proof: which check said so, and its own words
  const proof = provedBad
    ? `Checked: ${check!.check ?? "the cloud's identity check"} says the keys are **${check!.state}** – \`${check!.evidence}\``
    : `The backend's own log says ${CAUSE_TEXT[c.cause]}${c.evidence ? ` – \`${c.evidence}\`` : ""}${check ? ` (identity check: ${check.state})` : ""}`;
  await notify({ kind: waiting ? "needs_info" : "info", taskRef: waiting ?? frontend.id, dedupeKey: `qa-login:${frontend.id}:${Date.now()}`, title: waiting ? `🔑 ${waiting}: please send fresh ${what} for the PR screenshots` : `🔑 Please send fresh ${what} for testing ${frontend.id}`,
    body: [
      proof,
      `To sign in to the real app on this computer I run ${backend?.id ?? "the backend"} locally, and its sign-in needs working ${what}. ${why.length < 300 ? `Right now: ${why}.` : ""}`,
      waiting ? `**${waiting} waits** – its PR goes out with real screenshots, so it continues as soon as you reply.` : "Until then the work continues, and those checks are marked **not tested in the live local app**.",
      keys.length
        ? `**Reply here with ${keys.length === 1 ? "the line" : `the ${keys.length} lines`}** (or quote this message):\n${keys.map((k) => `\`SET ${k}=…\``).join("\n")}`
        : `**Reply here with the keys the backend needs**, one per line, as \`SET NAME=value\` (the names its .env uses).`,
      "I create and keep my own test account (a qa-demo-…@example.com address that receives no mail, its password and MFA) – nothing else is needed from you. The keys are saved in the Windows credential vault on this computer only; this chat's log keeps just the names.",
    ].join("\n\n") }).catch(() => {});
  return decision;
}

/**
 * The cloud-credential settings a backend's .env holds (names only, values are never read for this): AWS, Azure,
 * Google and generic access-key / secret / session-token names – the keys its sign-in service needs to run locally.
 */
const CLOUD_KEY = /^(AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|AZURE_(CLIENT_ID|CLIENT_SECRET|TENANT_ID)|GOOGLE_APPLICATION_CREDENTIALS|GCP_[A-Z_]*(KEY|CREDENTIALS)[A-Z_]*|[A-Z0-9_]*_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN))$/;
export function cloudKeyNames(backend: ProjectConfig): string[] {
  const env = readDotEnv(backend.local.path);
  const order = (k: string) => (/ACCESS_KEY_ID|CLIENT_ID/.test(k) ? 0 : /SECRET/.test(k) ? 1 : /SESSION|TENANT/.test(k) ? 2 : 3);
  return Object.keys(env).filter((k) => CLOUD_KEY.test(k)).sort((a, b) => order(a) - order(b) || a.localeCompare(b));
}

/**
 * Why a frontend's screenshots were not taken in the live local app because of the LOGIN (none saved, refused, expired) –
 * the one gap a reply in Teams can close. Undefined when they were, or when something else stopped them (no paired
 * backend, a build error, a crash) – that is reported in the PR as before.
 */
export function liveLoginProblem(frontend: ProjectConfig, shots?: { taken?: boolean; reason?: string; problems?: string[] }): string | undefined {
  if (!backendOf(frontend) || !shots) return undefined;
  const lines = [shots.reason ?? "", ...(shots.problems ?? [])];
  const hit = lines.find((l) => /no login for the live local app|login failed|session has expired|renewing the saved session failed|authenticator code|needs an authenticator|no saved session|creating the test account failed|test account could not sign in|authenticator setup failed|could not sign in|cloud keys|AWS keys/i.test(l));
  return hit ? hit.replace(/^not tested in the live local app – /, "").replace(/ \(fake API answers were used\)$/, "") : undefined;
}

/** A failure that is the network, not an answer (a backend that has just started can drop the first requests). */
const NETWORK_FAILURE = /fetch failed|ECONNRESET|ECONNREFUSED|socket hang up|other side closed|aborted/i;

/**
 * A sign-in step tried again by its CAUSE (21 Nov – before, only network failures were retried and every other failure
 * became "send fresh AWS keys"): the network → 3× after 5 s; throttling → after 30 / 60 / 120 s; a reused authenticator
 * code → once in the next 30 s window. `max` caps each kind (1 for the quick renew before a browser run). Every other
 * cause comes back at once, classified, with the backend's own log line as evidence.
 */
export async function signInByCause<T extends object>(f: () => Promise<T | { reason: string; status?: number; code?: string; sameWindow?: boolean }>, backendLog: () => string, max = 3): Promise<T | (LiveFailure & { status?: number; code?: string })> {
  const { classifySignIn, retryDelay, sleep } = await import("./cloudKeys.js");
  const { nextTotpWindowMs } = await import("./qaSession.js");
  const tries = { network: 0, throttled: 0, totp: 0 };
  for (;;) {
    const r = await f();
    if (!("reason" in r)) return r as T;
    const fail = r as { reason: string; status?: number; code?: string; sameWindow?: boolean };
    const c = classifySignIn({ status: fail.status, code: fail.code, text: fail.reason, backendLog: backendLog().slice(-40_000), sameWindowAsLastCode: fail.sameWindow });
    if (NETWORK_FAILURE.test(fail.reason) && fail.status === undefined && tries.network < max) { tries.network++; await sleep(retryDelay(5_000)); continue; }
    if (c.cause === "throttled" && tries.throttled < max) { await sleep(retryDelay([30_000, 60_000, 120_000][tries.throttled++] ?? 120_000)); continue; }
    if (c.cause === "totp_reused" && tries.totp < 1) { tries.totp++; await sleep(retryDelay(Math.min(nextTotpWindowMs() + 500, 31_000))); continue; }
    return { ...fail, cause: c.cause, evidence: c.evidence };
  }
}

/** A sign-in failure in words: what failed, the cause and the backend's own line. */
export function signInReason(f: LiveFailure): string {
  const words: Record<string, string> = { signup_outdated: "the app refused the test account's sign-up as invalid", throttled: "throttled by the sign-in service", keys_expired: "the cloud keys have expired", keys_invalid: "the cloud keys are missing or not valid", totp_reused: "an authenticator code was used twice", account: "the test account was refused", service_down: "the sign-in service did not answer", unknown: "cause unclear" };
  return `${f.reason}${f.cause ? ` – cause: ${words[f.cause]}` : ""}${f.evidence ? ` (evidence: "${f.evidence}")` : ""}`;
}

/**
 * 2.2 (D1/D2): before any live run – what the app needs, from this project's settings and environment (nothing assumed):
 *  - the project's login mode: "skip" → no live run; "stub" → fake sign-in and test data (pictures say so);
 *  - cloud keys from an SSO profile: an expired sign-in is said ONCE in Teams with the exact command (not silently
 *    run without keys), and the run waits for it.
 * Returns undefined when ready, else why not (stub = the caller's fake-answers path).
 */
export async function credentialsReady(frontend: ProjectConfig, backend: ProjectConfig | undefined, ticketKey?: string, notifyUser = true): Promise<LiveFailure | undefined> {
  const mode = frontend.screenshots?.auth ?? "real";
  if (mode === "skip") return { reason: `live runs are switched off for ${frontend.id} (aiw project set ${frontend.id} --screens-auth real to turn them on)` };
  if (mode === "stub") return { reason: `${frontend.id} uses a stubbed sign-in (test data)`, noBackend: true };
  if (!backend) return undefined;
  const { ssoProfileOf, ssoKeys, ssoProblem } = await import("./ssoKeys.js");
  const profile = ssoProfileOf(backendEnv(backend));
  if (!profile) return undefined;                                  // no SSO profile: keys (if any) come from settings
  ssoKeys(profile);
  const p = ssoProblem();
  if (!p || p.profile !== profile) return undefined;
  if (notifyUser) {
    try {
      const { notify } = await import("../notify/router.js");
      const hour = new Date().toISOString().slice(0, 13);
      // 3.3 (F1): the sign-in link and code in the message (the CLI waits for the approval in the background)
      const { startSsoDeviceLogin, deviceLoginText } = await import("./ssoLogin.js");
      const link = await startSsoDeviceLogin(profile).catch(() => undefined);
      await notify({ kind: "info", taskRef: ticketKey, title: `🔑 Cloud sign-in expired${ticketKey ? ` – ${ticketKey}` : ""}`,
        body: `The live app needs AWS keys from the SSO profile **${profile}**, and its sign-in has expired.\n\n${link ? deviceLoginText(profile, link, ticketKey) : `- Run: \`aws sso login --profile ${profile}\`\n- I notice the new sign-in within a few minutes and continue by myself.`}\n\nOr say "use test data for the screenshots${ticketKey ? ` of ${ticketKey}` : ""}", or "skip screenshots${ticketKey ? ` ${ticketKey}` : ""}".`,
        dedupeKey: `sso-expired:${profile}:${hour}` } as any);
    } catch { /* the reason is still returned */ }
  }
  return { reason: p.reason, cause: "keys_expired" };
}

/**
 * 3.3 (C2): the live app signed in with local sessions (engine/localSession.ts): the same env the browser run uses with the
 * real sign-in (E2E_ACCESS_TOKEN, the frontend's own cookies…), the first role's session as the default, and every role's
 * session in AIW_SESSIONS (JSON: [{role, email, access, refresh, cookies}]) for a spec that needs several users.
 */
async function localLive(frontend: ProjectConfig, backend: ProjectConfig, stack: Stack, api: string, sha: string,
  sessions: import("./localSession.js").LocalSession[], again: () => Promise<{ sessions: import("./localSession.js").LocalSession[] } | { error: string }>): Promise<Live> {
  const fe = profileOf(frontend);
  const be = profileOf(backend);
  const env: Record<string, string> = { E2E_API: api, AIW_API: api, AIW_LIVE: "1", AIW_LOCAL_SESSION: "1", AIW_ACCESS_COOKIE: be.login.accessCookie || "", AIW_REFRESH_COOKIE: be.login.refreshCookie || "" };
  for (const v of [fe.frontend.backendUrlVar || "BACKEND_ORIGIN"]) env[v] = stack.origin;
  Object.assign(env, localApiOverrides(frontend.local.path, stack.origin));
  const fill = async (list: import("./localSession.js").LocalSession[]) => {
    const all: any[] = [];
    for (const s of list) {
      let cookies = s.cookies ?? [];
      try { const fc = await frontendSessionCookies(frontend, api, s); cookies = [...fc, ...cookies.filter((c) => !fc.some((x) => x.name === c.name))]; } catch { /* the backend's own cookies only */ }
      all.push({ role: s.role, email: s.email, access: s.access, refresh: s.refresh ?? "", cookies });
    }
    env.AIW_SESSIONS = JSON.stringify(all);
    env.E2E_ACCESS_TOKEN = all[0]?.access ?? ""; env.E2E_REFRESH_TOKEN = all[0]?.refresh ?? "";
    env.AIW_SESSION_COOKIES = JSON.stringify(all[0]?.cookies ?? []);
  };
  await fill(sessions);
  const live: Live = {
    env, stop: stack.stop, log: stack.log, db: stack.db, backendPort: stack.port, localSession: true,
    note: `real local backend (${backend.id} @ ${sha.slice(0, 7)}, ${stack.db}), signed in with a local session as ${sessions.map((s) => s.role).join(", ")} – the sign-in screen is not part of this change`,
    // fresh sessions before each browser run, from the same script (no sign-in, nothing to expire mid-run)
    renew: async () => { const r = await again(); if ("error" in r) { live.lastProblem = { reason: `renewing the local session failed: ${r.error}` }; return; } live.lastProblem = undefined; await fill(r.sessions); },
  };
  logger.info("live sign-in", { project: frontend.id, path: "local session", roles: sessions.map((s) => s.role) });
  return live;
}

export interface LiveOpts {
  /** 3.3 (C2): sign in with a local session first (the change isn't about signing in) – no cloud keys, no MFA, no question */
  localFirst?: boolean;
  /** 3.3 (C1): the changed screens call a cloud service themselves – the cloud sign-in must work whatever the session */
  cloudNeeded?: boolean;
  /** the roles the screenshots need (one local session each), e.g. ["finance_reviewer", "owner"] */
  roles?: string[];
}

/** 3.5.2 (L37): role-storage files the commit under test changes against the backend's base branch (none on error). */
function roleChangesOf(backend: ProjectConfig, dir: string | undefined, pick: (files: string[]) => string[]): string[] {
  if (!dir) return [];
  try {
    const base = G.resolveBase(backend.local.path, backend.github?.baseBranch ?? "main").sha;
    return pick(G.changedFiles(dir, base));
  } catch { return []; }
}

export async function liveStackFor(frontend: ProjectConfig, ticketKey: string | undefined, tag: string, partSha?: string, ask = true, opts: LiveOpts = {}): Promise<Live | LiveFailure> {
  const backend = backendOf(frontend);
  const local = !!opts.localFirst && !opts.cloudNeeded;
  if (!local) { const blocked = await credentialsReady(frontend, backend, ticketKey, true); if (blocked) return blocked; }   // told once an hour at most (dedupe)
  else {
    // 3.3 (C2): no cloud sign-in is needed – an expired one is not asked about; only the project's own switches count
    const mode = frontend.screenshots?.auth ?? "real";
    if (mode === "skip") return { reason: `live runs are switched off for ${frontend.id} (aiw project set ${frontend.id} --screens-auth real to turn them on)` };
    if (mode === "stub") return { reason: `${frontend.id} uses a stubbed sign-in (test data)`, noBackend: true };
  }
  if (!backend) return { reason: "no backend repository is paired with this frontend", noBackend: true };
  let account = demoAccount(frontend);
  let sha = partSha;
  if (!sha && ticketKey) {
    try {
      const { findTicketPrs } = await import("./targets.js");
      const pr = (await findTicketPrs(ticketKey)).find((p) => p.project.id === backend.id);
      const gh = (await import("../connectors/registry.js")).clients.github();
      if (pr && backend.github?.repo) sha = G.fetchPrHead(backend.local.path, backend.github.repo, pr.num, gh?.gitAuthHeader());
    } catch { /* fall back to the base branch */ }
  }
  if (!sha) sha = G.resolveBase(backend.local.path, backend.github?.baseBranch ?? "main").sha;
  const stack = await startBackend(backend, sha, tag);
  if ("error" in stack) return { reason: stack.error };
  const fe = profileOf(frontend);
  const be = profileOf(backend);
  const apiPath = fe.frontend.apiPath || be.frontend.apiPath || "/api";
  const api = `${stack.origin}${apiPath}`;
  // 3.3 (C2): the change isn't about signing in – the plugin's own backend copy issues the sessions itself (its own
  // temporary database, the backend's own code); the real sign-in only when that is impossible and the cloud keys work
  if (local) {
    const L = await import("./localSession.js");
    if (stack.tempDb) {
      const rolesChanged = roleChangesOf(backend, stack.dir, L.roleStorageFiles);
      const got = await L.localSessions(backend, stack, api, opts.roles?.length ? opts.roles : [], lockedPython(stack.dir) ?? findPython(stack.dir ?? backend.local.path), { rolesChanged });
      if (!("error" in got)) return localLive(frontend, backend, stack, api, sha, got.sessions, () => L.localSessions(backend, stack, api, got.sessions.map((s) => s.role), lockedPython(stack.dir) ?? findPython(stack.dir ?? backend.local.path), { rolesChanged }));
      logger.warn("local session unavailable – trying the real sign-in", { project: frontend.id, error: got.error });
      const blocked = await credentialsReady(frontend, backend, ticketKey, false);
      if (blocked) { await stack.stop(); return { reason: `no local session (${got.error}); the real sign-in needs the cloud sign-in, which is not available (${blocked.reason})`, cause: "unknown" }; }
    } else {
      const blocked = await credentialsReady(frontend, backend, ticketKey, false);
      if (blocked) { await stack.stop(); return { reason: `no local session (the backend runs on the .env database, not a temporary one of the plugin's); the real sign-in needs the cloud sign-in (${blocked.reason})`, cause: "unknown" }; }
    }
  }
  // a signed-in session: saved → renewed → demo login (+ authenticator code); otherwise ask once and go on without
  const { getSession, createDemoAccount } = await import("./qaSession.js");
  // a FRESH sign-in – never a saved refresh token (20 Nov: two runs reused one, the backend's reuse protection revoked
  // every session of the account → 401 on every call). Every failure is retried by its cause (signInByCause).
  // 21 Nov: a temporary database ALSO tries the kept account first – many backends keep the users in their identity
  // provider and add the local row at the first sign-in. On 20 Nov every run on a temporary database signed up a NEW
  // user in the real identity provider (never removed – no generic delete exists), filling its user pool and most
  // likely causing the throttling. A throwaway account is made only when the kept one is refused as an account.
  let totpSecret: string | undefined;
  let signInPath: string;
  let session: Awaited<ReturnType<typeof getSession>> | LiveFailure;
  if (stack.ownDb && !account) { session = { reason: "a temporary database and no kept account to try", cause: "account" }; signInPath = "no kept account"; }
  else { session = await signInByCause(() => getSession(frontend, backend, api, account, { fresh: true }), stack.log); signInPath = stack.ownDb ? "the kept account on a temporary database" : "the kept account"; }
  const failed = "reason" in session ? session as LiveFailure : undefined;
  // 3.5.2 (L37): on the plugin's own temporary database a sign-up account only ever gets the public role (a buyer) –
  // pages for any other role (an admin console) then show their access-denied / not-found page. Before signing anyone
  // up, the backend's own code makes a session for each role, as when the change is not about signing in.
  if (failed && !local && stack.tempDb) {
    const L = await import("./localSession.js");
    const py = lockedPython(stack.dir) ?? findPython(stack.dir ?? backend.local.path);
    const rolesChanged = roleChangesOf(backend, stack.dir, L.roleStorageFiles);
    const got = await L.localSessions(backend, stack, api, opts.roles?.length ? opts.roles : [], py, { rolesChanged });
    if (!("error" in got)) {
      logger.info("live sign-in", { project: frontend.id, path: "local sessions (the kept account failed on a temporary database)", rolesChanged: rolesChanged.length });
      return localLive(frontend, backend, stack, api, sha, got.sessions, () => L.localSessions(backend, stack, api, got.sessions.map((x) => x.role), py, { rolesChanged }));
    }
    logger.warn("local session unavailable – trying a new account", { project: frontend.id, error: got.error });
  }
  // no account yet, or the account itself was refused: the plugin makes its own test account through the app's real
  // sign-up (kept for the .env database, a throwaway for a temporary one). Throttling, bad keys, a sign-in service that
  // is down or a reused code would refuse a new account just the same – no sign-up then.
  // (an authenticator code that was refused is not the account being unknown – no new account for that either)
  // 23 Nov: a refused authenticator code that signInByCause already retried with a FRESH code means the kept account's
  // authenticator doesn't belong to this identity pool (e.g. it was made against another environment) – then a new
  // account is made too. The new one is kept, so later runs reuse it and the pool doesn't fill with throwaway users.
  const codeMismatch = !!failed && /authenticator code/i.test(failed.reason) && failed.cause !== "keys_expired" && failed.cause !== "keys_invalid" && failed.cause !== "throttled";
  const makeOne = !!failed && (codeMismatch || !/authenticator code/i.test(failed.reason)) && (!account || codeMismatch || failed.cause === "account" || (!!stack.ownDb && failed.cause === "unknown"));
  if (failed && makeOne) {
    const made = await signInByCause(() => createDemoAccount(frontend, backend, api, { keep: true, codeDir: stack.dir }), stack.log);
    if ("reason" in made) session = { ...(made as LiveFailure), reason: `${failed.reason}; ${(made as LiveFailure).reason}` };
    else {
      session = made;
      signInPath = stack.ownDb ? "a throwaway account for the temporary database (not saved)" : "a new kept account";
      if (made.made) { account = { email: made.made.email, password: made.made.password, source: "made for this run" }; totpSecret = made.made.totp; }
      else account = demoAccount(frontend);
    }
  }
  if ("reason" in session) {
    // the backend's log is read BEFORE it is stopped (21 Nov: stop() ran first and its real error lines were lost)
    const f = session as LiveFailure;
    const reason = `no login for the live local app: ${signInReason(f)}`;
    logger.info("live sign-in failed", { project: frontend.id, path: signInPath, cause: f.cause });
    await stack.stop();
    if (ask) await askForLogin(frontend, f.reason, undefined, { cause: f.cause, evidence: f.evidence });
    return { reason, cause: f.cause, evidence: f.evidence };
  }
  logger.info("live sign-in", { project: frontend.id, path: signInPath });
  const env: Record<string, string> = {
    E2E_API: api, AIW_API: api, AIW_LIVE: "1",
    E2E_ACCESS_TOKEN: session.access, E2E_REFRESH_TOKEN: session.refresh ?? "",
    AIW_ACCESS_COOKIE: be.login.accessCookie || "", AIW_REFRESH_COOKIE: be.login.refreshCookie || "",
  };
  for (const v of [fe.frontend.backendUrlVar || "BACKEND_ORIGIN"]) env[v] = stack.origin;
  Object.assign(env, localApiOverrides(frontend.local.path, stack.origin));
  if (account) for (const [k, v] of [[fe.login.emailVar || "E2E_EMAIL", account.email], [fe.login.passwordVar || "E2E_PASSWORD", account.password], ["E2E_EMAIL", account.email], ["E2E_PASSWORD", account.password]]) env[k] = v;
  // the FRONTEND's own session cookies (its middleware reads those, not the backend's) – names from its code, values from
  // the session and the backend's "me" answer. 19 Nov: only the backend's cookie names were set, so /chat went to /login.
  try { env.AIW_SESSION_COOKIES = JSON.stringify(await frontendSessionCookies(frontend, api, session)); } catch { /* the agent falls back to the e2e helpers */ }
  // before each browser run: a new sign-in (a run is shorter than a session lives, so the browser never has to refresh,
  // and no refresh token is ever used twice)
  const signIn = account;
  // 21 Nov: a failed renew is classified and tried again once by its cause, and kept on live.lastProblem (the
  // screenshots name it) – it was only logged before
  const renew = async () => {
    if (!signIn) return;
    const s = await signInByCause(() => getSession(frontend, backend, api, signIn, { fresh: true, totp: totpSecret }), stack.log, 1);
    if ("reason" in s) {
      const f = s as LiveFailure;
      live.lastProblem = { reason: `renewing the live sign-in failed: ${signInReason(f)}`, cause: f.cause, evidence: f.evidence };
      logger.warn("renewing the live session failed", { project: frontend.id, cause: f.cause });
      return;
    }
    live.lastProblem = undefined;
    env.E2E_ACCESS_TOKEN = s.access; env.E2E_REFRESH_TOKEN = s.refresh ?? "";
    try { env.AIW_SESSION_COOKIES = JSON.stringify(await frontendSessionCookies(frontend, api, s)); } catch { /* keep the last */ }
  };
  const live: Live = { env, note: `real local backend (${backend.id} @ ${sha.slice(0, 7)}, ${stack.db}), signed in with ${session.via}`, stop: stack.stop, log: stack.log, renew, db: stack.db, backendPort: stack.port };
  return live;
}

/**
 * The database image the repository's CI uses for this engine (its workflows' service containers): an image whose name
 * names the engine or a known variant of it (pgvector, postgis, timescale…), the most used one. Undefined when none.
 */
/** The database name in a connection URL ("postgresql://u:p@h:5432/app_test?x=1" → "app_test"). */
function dbNameOfUrl(url?: string): string | undefined {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*\/([^/?#]+)/i.exec(String(url ?? "").trim());
  const n = m?.[1] ? decodeURIComponent(m[1]) : undefined;
  return n && !/\$\{|\$\(/.test(n) ? n : undefined;
}

/**
 * 3.5.1 (L32): the name the repository's own CI gives its test database – the service's POSTGRES_DB / MYSQL_DATABASE /
 * MONGO_INITDB_DATABASE, else the database in a test job's DATABASE_URL / TEST_DATABASE_URL (job or step env). Repos
 * guard their clean-up with that name ("only wipe a database whose name has a test segment"), so the local one
 * must look the same.
 */
export function ciTestDbName(project: ProjectConfig): string | undefined {
  try {
    const all = detectCiPipeline(project.local.path)?.jobs ?? [];
    // the test jobs' database first (an eval / regression job may use its own)
    const tests = all.filter((j) => j.kinds?.includes("test"));
    const jobs = tests.length ? tests : all;
    const count = new Map<string, number>();
    const add = (n?: string) => { if (n && /^[A-Za-z0-9_.-]{1,60}$/.test(n)) count.set(n, (count.get(n) ?? 0) + 1); };
    for (const j of jobs) for (const sv of j.serviceSpecs ?? []) add(sv.env?.POSTGRES_DB ?? sv.env?.MYSQL_DATABASE ?? sv.env?.MONGO_INITDB_DATABASE);
    if (!count.size) {
      for (const j of jobs) {
        const envs = [j.env ?? {}, ...(j.stepEnvs ?? [])];
        for (const e of envs) for (const [k, v] of Object.entries(e)) if (/(^|_)DATABASE_URL$|^DB_URL$/i.test(k)) add(dbNameOfUrl(v));
      }
    }
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  } catch { return undefined; }
}

/**
 * 3.5.1 (L32): a temporary test database's name – `aiw_<tag>_<CI's name>` (else `aiw_<tag>_<repo>_test`): unique per
 * ticket, ending in exactly the name the repository's CI uses, so its own safety rules treat it as a test database.
 */
export function testDbName(project: ProjectConfig, tag: string): string {
  const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  const ci = ciTestDbName(project);
  const tail = ci ? ci.toLowerCase().replace(/[^a-z0-9_]+/g, "_") : `${slug(project.id).slice(0, 24) || "app"}_test`;
  const t = `${slug(tag).replace(/_/g, "").slice(0, 14)}${Date.now().toString(36).slice(-5)}`;
  // Postgres names are at most 63 bytes, MySQL 64 – the CI name is kept whole, the tag is shortened first
  return `aiw_${t}_${tail}`.slice(-63).replace(/^_+/, "");
}

export function ciDatabaseImage(project: ProjectConfig, engine: string): string | undefined {
  const re = engine === "postgres" ? /postgres|pgvector|postgis|timescale/i : engine === "mysql" ? /mysql|mariadb/i : engine === "mongo" ? /mongo/i : undefined;
  if (!re) return undefined;
  try {
    const count = new Map<string, number>();
    for (const j of detectCiPipeline(project.local.path)?.jobs ?? []) for (const sv of j.serviceSpecs ?? []) if (re.test(sv.image)) count.set(sv.image, (count.get(sv.image) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  } catch { return undefined; }
}

/** A migration file (Alembic, Django, Rails, Prisma, Knex, Flyway, plain SQL). */
const MIGRATION_PATH = /(^|\/)(migrations?|alembic\/versions|db\/migrate|prisma\/migrations|flyway)\/|\.sql$/i;

/** The commit in this folder adds or changes migrations compared with the project's base branch (its schema is newer). */
export function branchAddsMigrations(project: ProjectConfig, wt: string): boolean {
  try {
    const base = G.resolveBase(project.local.path, project.conventions?.baseBranch ?? project.github?.baseBranch ?? "main").sha;
    const mb = G.git(wt, ["merge-base", "HEAD", base], { allowFail: true }).trim();
    return !!mb && G.changedFiles(wt, mb).some((f) => MIGRATION_PATH.test(f.replace(/\\/g, "/")));
  } catch { return false; }
}

/**
 * The frontend's own settings that point its API calls at a backend on THIS computer (`NEXT_PUBLIC_API_BASE_URL=
 * http://localhost:8001/api/v1`, `VITE_API_URL=http://127.0.0.1:8000`…), read from its .env files and pointed at the
 * live local backend instead – same path, the live backend's address. Public build-time settings are fixed into the
 * app when it is built, so these go into the build and the run (process settings win over .env files). 20 Nov: the
 * build kept localhost:8001, every API call was refused and the screenshots showed error screens. Only API-like
 * settings (an /api path, or API / BACKEND / SERVER in the name) – storage, auth and other services are left alone.
 */
export function localApiOverrides(frontendDir: string, origin: string): Record<string, string> {
  const out: Record<string, string> = {};
  const files = [".env", ".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local"];
  const vars = readDotEnv(frontendDir, files);
  for (const [k, v] of Object.entries(vars)) {
    let u: URL;
    try { u = new URL(String(v).trim()); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(u.hostname)) continue;
    if (!(/\/api(\/|$)/i.test(u.pathname) || /(^|_)(API|BACKEND|SERVER)(_|$)/i.test(k))) continue;
    if (/(MINIO|S3|STORAGE|BUCKET|COGNITO|AUTH_|OAUTH|SENTRY|ANALYTICS|POSTHOG|WS_|SOCKET)/i.test(k)) continue;
    out[k] = `${origin.replace(/\/+$/, "")}${u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "")}${u.search}`;
  }
  return out;
}

/**
 * The cookies a signed-in user has in the FRONTEND, read from its own code: constants like
 * `ACCESS_TOKEN_COOKIE = "app_access_token"`, `USER_ROLE_COOKIE = "app_user_role"` (any names), each filled from the
 * session – access / refresh token – and from the backend's "who am I" answer – role, user id. Undefined values are left out.
 */
export async function frontendSessionCookies(frontend: ProjectConfig, api: string, session: { access: string; refresh?: string }): Promise<{ name: string; value: string }[]> {
  const names = frontendCookieNames(frontend.local.path);
  if (!names.length) return [];
  let me: any;
  for (const p of ["/users/me", "/auth/me", "/me", "/user", "/account/me", "/profile"]) {
    try {
      const r = await fetch(`${api}${p}`, { headers: { Authorization: `Bearer ${session.access}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (r.ok) { const j: any = await r.json(); me = j?.data ?? j?.user ?? j; if (me && typeof me === "object") break; }
    } catch { /* next */ }
  }
  const claims = (() => { try { return JSON.parse(Buffer.from(session.access.split(".")[1] ?? "", "base64url").toString("utf8")); } catch { return {}; } })();
  const role = me?.role ?? me?.user_role ?? me?.type ?? claims.role ?? claims["custom:role"];
  const id = me?.id ?? me?.user_id ?? me?.uuid ?? claims.sub;
  const out: { name: string; value: string }[] = [];
  for (const n of names) {
    const k = n.constName.toUpperCase();
    const value = /REFRESH/.test(k) ? session.refresh : /ACCESS|AUTH_?TOKEN|SESSION_?TOKEN|^TOKEN/.test(k) ? session.access : /ROLE/.test(k) ? role : /USER_?ID|UID/.test(k) ? id : undefined;
    if (value !== undefined && value !== null && String(value)) out.push({ name: n.cookie, value: String(value) });
  }
  return out;
}

/** Cookie-name constants in a frontend's source (`*COOKIE* = "name"`), skipping tests and installed packages. */
export function frontendCookieNames(repo: string): { constName: string; cookie: string }[] {
  const out = new Map<string, string>();
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || out.size > 40) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!/^(node_modules|\.next|dist|build|coverage|e2e|tests?|__tests__|\..*)$/.test(e.name)) walk(path.join(dir, e.name), depth + 1); }
      else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) {
        let src = "";
        try { src = fs.readFileSync(path.join(dir, e.name), "utf8"); } catch { continue; }
        for (const m of src.matchAll(/\b([A-Z][A-Z0-9_]*COOKIE[A-Z0-9_]*)\s*(?::\s*\w+\s*)?=\s*["'`]([\w.-]{2,64})["'`]/g)) if (!out.has(m[1])) out.set(m[1], m[2]);
      }
    }
  };
  for (const d of ["src", "lib", "app", "utils"]) if (fs.existsSync(path.join(repo, d))) walk(path.join(repo, d), 0);
  return [...out].map(([constName, cookie]) => ({ constName, cookie }));
}

/** What the browser-test writer is told in live mode. */
export const LIVE_INSTRUCTIONS = [
  "LIVE MODE: the app talks to a REAL local backend (its API base URL is process.env.AIW_API) with a real database. You are ALREADY signed in. Before opening any page: when process.env.AIW_SESSION_COOKIES is set (a JSON list of {name, value} – the frontend's OWN session cookies, names read from its code), add EVERY one of them with context.addCookies(list.map((c) => ({ ...c, url: baseURL }))) – that is exactly what a signed-in user has. Otherwise use the session in process.env.E2E_ACCESS_TOKEN (and E2E_REFRESH_TOKEN) and add it as the cookies the backend uses – names in process.env.AIW_ACCESS_COOKIE / AIW_REFRESH_COOKIE (if empty, read the backend's auth code or the repository's e2e helpers for the names) – with context.addCookies([{ name, value, url: baseURL }]); for direct API calls send \"Authorization: Bearer <token>\". Do NOT go through the login screen (it needs MFA). Do not fake API answers in live mode.",
  "Data you create must be clearly test data: names, titles and messages start with \"qa-demo-\". Never delete or change data you did not create. Never print a token or a password.",
  "Pictures go into pull requests: nothing on screen may mention AI, an assistant, Claude, Anthropic or AI Workforce. If the signed-in account's display name does (e.g. \"QA Demo (AI Workforce)\"), first change it to \"QA Demo\" through the app's own profile settings, then take the pictures.",
].join("\n");

/**
 * 23 Nov: a fresh test account is empty, so a screen that needs data (a Blueprint, an order…) cannot be opened and the
 * screenshots failed ("no Blueprint exists for this account"). In live mode the spec first CREATES what the changed
 * screen needs through the app's own flow – real screenshots, never faked data.
 */
export const LIVE_DATA_RULE = [
  "DATA FIRST: the signed-in account may be brand new and empty. If the changed screen needs data the account does not have yet (find out from the app's code and the backend's API), the spec must CREATE it first through the real app – the same API calls or UI steps a user makes (read the backend routes and the repository's live e2e tests to find them) – then open the changed screen. Never fake API answers and never write to the database directly.",
  "Steps that wait for the app's AI (chat replies, plan or report generation) can take minutes: give the test enough time (test.setTimeout(20 * 60_000)), poll the API until the result exists instead of fixed sleeps, and reuse data an earlier run already created for this account (look it up first) so a retry does not start over.",
].join("\n");

// ------------------------------------------------------------------ which tests to run, and what a result means

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$/i;

/**
 * The tests for a change: the test files it touched plus the tests named after the changed modules
 * (refund.py → test_refund.py, quick-chips.tsx → quick-chips.test.tsx). Empty → run the whole suite.
 */
export function testsForChange(wt: string, changed: string[], max = 25, cmd?: string): string[] {
  const all = G.git(wt, ["ls-files"], { allowFail: true }).split("\n").filter((f) => TEST_FILE.test(f));
  const picked = new Set(changed.filter((f) => TEST_FILE.test(f) && all.includes(f)));
  for (const f of changed.filter((x) => !TEST_FILE.test(x))) {
    const stem = path.basename(f).replace(/\.[^.]+$/, "").replace(/\.(d|module)$/, "");
    if (stem.length < 3 || /^(index|main|__init__|utils?|types|constants?)$/i.test(stem)) continue;
    for (const t of all) {
      const tb = path.basename(t).replace(/\.[^.]+$/, "");
      if (tb === `test_${stem}` || tb === `${stem}_test` || tb === `${stem}.test` || tb === `${stem}.spec`) picked.add(t);
    }
  }
  return testFilesForRunner(wt, [...picked], cmd).slice(0, max);
}

// ------------------------------------------------------------------ which runner owns a test file

/** A test file written for a BROWSER runner (Playwright, Cypress, WebdriverIO, Puppeteer…), read from its imports. */
const BROWSER_RUNNER_IMPORT = /(?:\bfrom\s+|\brequire\(\s*|\bimport\s*\(\s*|^\s*import\s+)["'](?:@playwright\/test|playwright(?:-core)?|cypress|webdriverio|@wdio\/[\w-]+|puppeteer(?:-core)?|detox|testcafe|nightwatch)["']/m;
const BROWSER_RUNNER_CMD = /\b(playwright|cypress|wdio|webdriverio|testcafe|nightwatch|detox)\b/i;

/** The command line a test command really runs (`npm test` → the package.json "test" script), for telling runners apart. */
export function resolvedTestCommand(wt: string, cmd: string): string {
  const m = /^(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/.exec(cmd.trim());
  if (!m) return cmd;
  try { const pkg = JSON.parse(fs.readFileSync(path.join(wt, "package.json"), "utf8")); return `${cmd} ${pkg?.scripts?.[m[1]] ?? ""}`; } catch { return cmd; }
}

/** The browser-test folder(s) a repository's Playwright / Cypress config names (`testDir: "./e2e"`, `specPattern: "cypress/e2e/**"`). */
function browserTestDirs(wt: string): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(wt).filter((n) => /^(playwright|cypress)\.config\.[cm]?[jt]s$/.test(n)); } catch { return out; }
  for (const n of names) {
    let src = "";
    try { src = fs.readFileSync(path.join(wt, n), "utf8"); } catch { continue; }
    for (const m of src.matchAll(/\b(?:testDir|specPattern)\s*:\s*["'`]([^"'`*]+)/g)) {
      const d = m[1].replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      if (d && d !== "." && !d.startsWith("..")) out.push(d);
    }
  }
  return out;
}

/**
 * Only the test files the given test command's RUNNER can run. 20 Nov: a fix changed an E2E spec
 * (e2e/smoke/chat-fact-edit.spec.ts); it was handed to the unit runner (`vitest e2e/…` → "No test files found"),
 * which failed every round and stuck the fix. A browser spec belongs to the CI's E2E job, which runs it. Python test
 * files and a command that IS the browser runner keep every file.
 */
export function testFilesForRunner(wt: string, files: string[], cmd?: string): string[] {
  if (!cmd || !files.length) return files;
  if (BROWSER_RUNNER_CMD.test(resolvedTestCommand(wt, cmd))) return files;
  const dirs = browserTestDirs(wt);
  return files.filter((f) => {
    const rel = f.replace(/\\/g, "/");
    if (!/\.[cm]?[jt]sx?$/.test(rel)) return true;
    if (dirs.some((d) => rel === d || rel.startsWith(`${d}/`))) return false;
    let src = "";
    try { src = fs.readFileSync(path.join(wt, rel), "utf8").slice(0, 200_000); } catch { return true; }
    return !BROWSER_RUNNER_IMPORT.test(src);
  });
}

/** A run that found nothing to run (the files given are not this runner's tests) – says nothing about the code. */
export const NO_TESTS_FOUND = /No test files found|No tests found|no tests ran\b|collected 0 items|ERROR: file or directory not found|ERROR: not found:|Pattern: .* - 0 matches/i;

/**
 * A run where every test passed and only a whole-suite rule failed (e.g. "coverage below fail-under" when only some
 * files ran) – that says nothing about the change, so it counts as passed.
 */
export function onlyCoverageFailed(output: string): boolean {
  const coverage = /Coverage failure: total of [\d.]+ is less than fail-under|FAIL Required test coverage|coverage threshold.*not met|Jest: "global" coverage threshold/i.test(output);
  const testsFailed = /\b\d+ (failed|errors?)\b|\bFAILED\b|Tests:\s+\d+ failed/i.test(output.replace(/Coverage failure[^\n]*/gi, ""));
  return coverage && !testsFailed;
}

export interface TestResults { tests: number; failures: number; errors: number; skipped: number; passed: string[]; failed: string[] }

/** 3.7 (G-33): the runner's JUnit file → counts and test ids ("file::name"). Pure – tested on fixtures. */
export function parseJunit(xml: string): TestResults {
  const tags = xml.match(/<testsuite(?=[\s>])[^>]*>/g) ?? [];
  const num = (k: string) => tags.reduce((n, tag) => n + Number(new RegExp(`\\s${k}="(\\d+)"`).exec(tag)?.[1] ?? 0), 0);
  // 3.7.4: attribute values are XML-escaped ("a &gt; b") – decoded, so ids match the names the session cites
  const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
  const attr = (tag: string, k: string) => unxml(new RegExp(`\\s${k}="([^"]*)"`).exec(tag)?.[1] ?? "");
  const passed: string[] = [], failed: string[] = [];
  let skipped = 0;
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const tag = m[1], body = m[3] ?? "";
    if (!attr(tag, "name")) continue;
    const where = attr(tag, "file") || attr(tag, "classname").replace(/\./g, "/");
    const id = `${where}::${attr(tag, "name")}`;
    if (/<(failure|error)\b/.test(body)) failed.push(id);
    else if (/<skipped\b/.test(body)) skipped++;
    else passed.push(id);
  }
  const tests = num("tests") || passed.length + failed.length + skipped;
  return { tests, failures: num("failures"), errors: num("errors"), skipped: num("skipped") || skipped, passed, failed };
}

/** Is this command a vitest run (directly, or a package script that runs vitest)? */
function vitestCommand(cmd: string, wt?: string): boolean {
  if (/\bvitest\b/.test(cmd)) return true;
  const m = /^(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:-]+)/.exec(cmd.trim());
  if (!m || !wt) return false;
  try { return /\bvitest\b/.test(String(JSON.parse(fs.readFileSync(path.join(wt, "package.json"), "utf8"))?.scripts?.[m[1]] ?? "")); } catch { return false; }
}

/**
 * Exact results whatever the verbosity: pytest (--junitxml) and vitest (junit reporter) write a JUnit file; read()
 * gives the counts and the test ids. Other runners: undefined (the output text decides, said as "exit code only").
 */
export function withResults(cmd: string, wt?: string): { cmd: string; read: () => TestResults | undefined } {
  const file = () => path.join(ensureDir(path.join(paths.worktrees(), ".qa")), `junit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.xml`);
  const reader = (f: string) => () => { try { return parseJunit(fs.readFileSync(f, "utf8")); } catch { return undefined; } finally { fs.rmSync(f, { force: true }); } };
  if (/\bpytest\b/.test(cmd)) { const f = file(); return { cmd: `${cmd} --junitxml="${f}"`, read: reader(f) }; }
  if (v37On("testProof") && vitestCommand(cmd, wt)) {
    const f = file();
    const sep = /^(npm|pnpm|yarn)\s/.test(cmd.trim()) && !/\s--(\s|$)/.test(cmd) ? " --" : "";
    return { cmd: `${cmd}${sep} --reporter=default --reporter=junit --outputFile.junit="${f}"`, read: reader(f) };
  }
  return { cmd, read: () => undefined };
}

/** The final verdict of a test run: the exact counts when known, else the exit code (+ the coverage-only rule). */
export function testRunPassed(r: { code: number; output: string }, counts?: { tests: number; failures: number; errors: number }): boolean {
  if (counts && counts.tests > 0) return counts.failures === 0 && counts.errors === 0 && (r.code === 0 || onlyCoverageFailed(r.output) || /Coverage failure|fail-under|coverage threshold/i.test(r.output));
  if (counts) return r.code === 0;                               // the result file says nothing ran – no coverage excuse
  return r.code === 0 || onlyCoverageFailed(r.output);
}
