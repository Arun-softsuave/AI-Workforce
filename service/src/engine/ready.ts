import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { getProject, loadProjects, loadSettings, type ProjectConfig } from "../core/config.js";
import { paths } from "../core/paths.js";
import { detectCiPipeline, localCiJobs, ciNotCheckedLocally } from "../brain/ciPipeline.js";
import type { FetchLike } from "./cloudKeys.js";
import { machine, dataFolders, gb, GB, HEAVY_MIN_FREE_BYTES, MOVE_DATA_FIX } from "./machine.js";
import { audit } from "../core/db.js";
import { truncate } from "../core/util.js";
import { clients, isConnected } from "../connectors/registry.js";
import { getRunner } from "../agents/runner.js";
import { recordUsage } from "./tasks.js";
import { AGENTS } from "../agents/catalog.js";
import * as G from "../git/git.js";
import { expandCheck } from "../brain/conventions.js";
import { trackedFiles, isTestFile } from "../brain/standards.js";
import { readRulesCard } from "../brain/rulesCard.js";
import { ensureProfile, profileOf } from "./testProfile.js";

/**
 * The ready check (last onboarding step, `aiw ready`): find on day one what would otherwise fail in the middle of a ticket.
 * Read-only for the repository – it never edits files, never commits, and test suites never touch the .env database
 * (only a temporary one, and only to collect tests, not to run them).
 */

export type ReadyState = "ok" | "warn" | "fail";
export interface ReadyItem { area: string; state: ReadyState; detail: string; fix?: string }
export interface ReadyReport { project: string; items: ReadyItem[]; ok: boolean; at: string }

const MISSING_TOOL = /(not recognized as an internal or external command|command not found|No module named|is not installed|Cannot find module|ENOENT|could not determine executable)/i;

/** A few real files of each kind to run the checks on (recently changed first). */
function sampleFiles(repo: string): string[] {
  const recent = G.git(repo, ["log", "-n", "15", "--name-only", "--format="], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const all = trackedFiles(repo);
  const exists = (f: string) => fs.existsSync(path.join(repo, f));
  const pick = (re: RegExp) => [...new Set([...recent, ...all])].filter((f) => re.test(f) && !isTestFile(f) && exists(f)).slice(0, 2);
  return [...pick(/\.py$/), ...pick(/\.(ts|tsx|js|jsx|mjs)$/)];
}

async function checkTools(p: ProjectConfig): Promise<ReadyItem[]> {
  const checks = p.conventions?.checks ?? [];
  if (!checks.length) return [{ area: "Lint / format", state: "warn", detail: "No lint or format check could be found or run here.", fix: "If the team uses one, install it (e.g. `uv sync` / `npm install`) and run `aiw conventions detect " + p.id + "`." }];
  const files = sampleFiles(p.local.path);
  const out: ReadyItem[] = [];
  for (const raw of checks) {
    // pre-commit may rewrite files (auto-fix hooks): only confirm it is installed, never run it on the user's clone
    if (/pre[-_]commit/.test(raw)) {
      const py = /^"([^"]+)"/.exec(raw)?.[1];
      const r = await G.runCommand(py ? `"${py}" -m pre_commit --version` : "pre-commit --version", p.local.path, 60_000);
      out.push(r.code === 0 ? { area: "Lint / format", state: "ok", detail: `pre-commit is installed (${r.output.trim().split("\n")[0]}); its hooks run on every change.` }
        : { area: "Lint / format", state: "fail", detail: "pre-commit is configured but does not start.", fix: "Install it in the project's environment (e.g. `uv sync` or `pip install pre-commit`)." });
      continue;
    }
    const cmd = expandCheck(raw, files);
    if (!cmd) { out.push({ area: "Lint / format", state: "ok", detail: `\`${raw}\` – no files of its kind to try (skipped).` }); continue; }
    const r = await G.runCommand(cmd, p.local.path, 5 * 60_000);
    if (r.code === 0) out.push({ area: "Lint / format", state: "ok", detail: `\`${raw}\` runs.` });
    else if (MISSING_TOOL.test(r.output)) out.push({ area: "Lint / format", state: "fail", detail: `\`${raw}\` does not start: ${truncate(r.output.trim(), 200)}`, fix: "Install the project's dependencies (e.g. `uv sync` / `npm install`), then `aiw conventions detect " + p.id + "`." });
    else out.push({ area: "Lint / format", state: "ok", detail: `\`${raw}\` runs (it reports existing issues in ${files.length} sample file(s) – only the plugin's own changes have to pass).` });
  }
  return out;
}

async function checkTests(p: ProjectConfig): Promise<ReadyItem[]> {
  const out: ReadyItem[] = [];
  // the test profile (how this repository tests, which database it needs) – detected now instead of in the middle of a ticket
  const agent = async (name: string, prompt: string, opts: any = {}) => {
    const def = AGENTS[name];
    const r = await getRunner().run({ agent: name, tier: def.tier, system: def.system, schema: def.schema, prompt, maxBudgetUsd: 1, ...opts });
    recordUsage(`ready:${p.id}`, r, { agent: name });
    return r;
  };
  const prof = loadSettings().models.provider === "mock" ? profileOf(p) : await ensureProfile(p, agent);
  if (!prof.testCommand) return [{ area: "Tests", state: "warn", detail: "No test command found for this repository.", fix: `Set one: \`aiw project set ${p.id} --test-cmd "<command>"\`.` }];
  out.push({ area: "Tests", state: "ok", detail: `Test command: \`${prof.testCommand}\` (${prof.language}${prof.database?.engine && prof.database.engine !== "none" ? `, needs ${prof.database.engine}` : ""}).` });
  const env = p.conventions?.env;
  if (env?.brokenPython) {
    const { findPython } = await import("./localStack.js");
    const py = findPython(p.local.path);
    out.push(py ? { area: "Tests", state: "warn", detail: `${env.brokenPython} does not start, but ${py} works and is used.` }
      : { area: "Tests", state: "fail", detail: `The project's Python (${env.brokenPython}) does not start, so tests can't run here.`, fix: "Repair the environment (e.g. `uv sync`), then `aiw ready " + p.id + "`." });
  }
  if (prof.database?.engine && prof.database.engine !== "none") {
    const { suiteEnvironment } = await import("./localStack.js");
    const mode = loadSettings().workflow.testDatabase === "temp" ? "temp" : "env";
    const t = await suiteEnvironment(p, p.local.path, "ready", mode);
    if ("error" in t) out.push({ area: "Test database", state: "fail", detail: `${mode === "env" ? "The .env database can't be used" : "No temporary database"}: ${truncate(t.error, 300)}`, fix: mode === "env" ? "Start the database the project's .env points at, then `aiw ready " + p.id + "`." : "Start Docker Desktop, or give a local database login with `aiw qa database " + p.id + "` (in your own terminal)." });
    else {
      out.push({ area: "Test database", state: "ok", detail: `Tests use ${t.where}.` });
      // collect (not run) the tests with that environment: proves the runner and imports work
      if (/pytest/.test(prof.testCommand)) {
        const { profileTestCommand } = await import("./localStack.js");
        const cmd = profileTestCommand(p);
        const r = cmd ? await G.runCommand(`${cmd} --collect-only -q --no-cov -p no:cacheprovider`, p.local.path, 4 * 60_000, t.env) : { code: 1, output: "no Python found" };
        const n = /(\d+) tests? collected|collected (\d+) items?/.exec(r.output);
        out.push(r.code === 0 || n ? { area: "Tests", state: "ok", detail: `The test runner starts and finds ${n ? (n[1] ?? n[2]) : "the"} tests.` }
          : { area: "Tests", state: "fail", detail: `The test runner does not start: ${truncate(r.output.trim().split("\n").slice(-6).join(" "), 300)}`, fix: "Install the test dependencies (e.g. `uv sync --all-extras`)." });
      }
      t.cleanup();
    }
  }
  if (prof.language !== "python" && fs.existsSync(path.join(p.local.path, "package.json")) && !fs.existsSync(path.join(p.local.path, "node_modules")))
    out.push({ area: "Tests", state: "fail", detail: "node_modules is missing – nothing can be built or tested.", fix: "Run `npm install` (or pnpm/yarn) in the repository." });
  return out;
}

async function checkScreenshots(p: ProjectConfig): Promise<ReadyItem[]> {
  const pkgFile = path.join(p.local.path, "package.json");
  if (!fs.existsSync(pkgFile)) return [];
  const { webApp } = await import("./screenshots.js");
  const app = webApp(p);
  if (!app) {
    let pkg: any = {};
    try { pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")); } catch { /* unreadable */ }
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    if (!deps.react && !deps.next && !deps.vue && !deps.svelte && !deps.vite) return [];
    return [{ area: "PR screenshots", state: "fail", detail: "This frontend has no Playwright, so PR screenshots can't be taken.", fix: "Add it once: `npm i -D @playwright/test` and `npx playwright install chromium` (or set `screenshots.startCommand` for the project)." }];
  }
  const items: ReadyItem[] = [{ area: "PR screenshots", state: "ok", detail: `Web app found (build: ${app.build ?? "none"}, start: ${app.start}).` }];
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH
    ?? (process.platform === "win32" ? path.join(process.env.LOCALAPPDATA ?? "", "ms-playwright") : path.join(process.env.HOME ?? "", process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright"));
  const has = (() => { try { return fs.readdirSync(browsers).some((d) => /^chromium/.test(d)); } catch { return false; } })();
  items.push(has ? { area: "PR screenshots", state: "ok", detail: "Playwright's Chromium is installed." }
    : { area: "PR screenshots", state: "fail", detail: "Playwright's browser is not installed, so screenshots would fail.", fix: `Run \`npx playwright install chromium\` in ${p.local.path}.` });
  return items;
}

/**
 * 21 Nov (C2): a frontend without a Figma design file while Figma is connected – tickets without a Figma link never
 * found their design and the design check was skipped. One warning with the command that fixes it.
 */
export async function checkDesign(p: ProjectConfig): Promise<ReadyItem[]> {
  if (!isConnected("figma")) return [];
  const { isFrontendProject } = await import("./steps.js");
  const { webApp } = await import("./screenshots.js");
  let web = false;
  try { web = !!webApp(p); } catch { /* not readable: by role and name only */ }
  if (!isFrontendProject(p) && !web) return [];
  const keys = p.figma?.fileKeys ?? [];
  return keys.length ? [{ area: "Design", state: "ok", detail: `Figma design file${keys.length > 1 ? "s" : ""}: ${keys.join(", ")} – tickets find their frame there and the design check compares the app with it.` }]
    : [{ area: "Design", state: "warn", detail: "Figma is connected but this frontend has no design file, so tickets without a Figma link are built without the design and the design check is skipped.", fix: `aiw project set ${p.id} --figma <figma file link>` }];
}

async function checkGithub(p: ProjectConfig): Promise<ReadyItem[]> {
  const gh = clients.github();
  if (!p.github?.repo) return [{ area: "GitHub", state: "fail", detail: "No GitHub repository set for this project.", fix: `Re-add the project with: aiw project add --id ${p.id} --repo owner/name ...` }];
  if (!gh) return [{ area: "GitHub", state: "fail", detail: "GitHub is not connected.", fix: "aiw connect github" }];
  const out: ReadyItem[] = [];
  try {
    const perm = gh.permissions ? await gh.permissions(p.github.repo) : { push: true, admin: false };
    out.push(perm.push ? { area: "GitHub", state: "ok", detail: `You can push to ${p.github.repo}.` }
      : { area: "GitHub", state: "fail", detail: `Your GitHub account can read ${p.github.repo} but not push branches.`, fix: "Ask a repository admin for write access." });
  } catch (e: any) { out.push({ area: "GitHub", state: "fail", detail: `Can't reach ${p.github.repo}: ${truncate(e.message, 200)}`, fix: "aiw connect github" }); }
  const base = p.conventions?.baseBranch ?? p.github.baseBranch;
  const has = G.git(p.local.path, ["rev-parse", "--verify", "--quiet", `origin/${base}`], { allowFail: true }).trim();
  out.push(has ? { area: "GitHub", state: "ok", detail: `PRs go to \`${base}\`.` } : { area: "GitHub", state: "fail", detail: `The base branch \`${base}\` was not found on origin.`, fix: `aiw conventions set ${p.id} --base <branch>` });
  if (!p.reviewers) out.push({ area: "Reviewers", state: "warn", detail: "No reviewers set – PRs are raised without a review request.", fix: `aiw team reviewers ${p.id} --codeowners  (or --list login1,login2)` });
  else out.push({ area: "Reviewers", state: "ok", detail: p.reviewers.from === "codeowners" ? "Reviewers come from CODEOWNERS for the changed files." : `Reviewers: ${p.reviewers.logins.join(", ")}.` });
  return out;
}

function checkLearning(p: ProjectConfig): ReadyItem[] {
  const c = p.conventions;
  if (!c) return [{ area: "Repository rules", state: "fail", detail: "The repository has not been studied yet.", fix: `aiw brain onboard ${p.id}` }];
  const out: ReadyItem[] = [];
  out.push(readRulesCard(p.id) ? { area: "Repository rules", state: "ok", detail: `Rules card ready (${c.standards?.docstrings.map((d) => `${d.language} docstrings: ${d.style}`).join(", ") || "no docstring style"}; ${c.standards?.tests.count ?? 0} test files).` }
    : { area: "Repository rules", state: "fail", detail: "No rules card yet.", fix: `aiw brain onboard ${p.id}` });
  const human = (c.ci?.jobs ?? []).filter((j) => j.onPullRequest && j.fixable === "human");
  if (c.ci?.jobs.length) out.push({ area: "CI", state: human.length ? "warn" : "ok", detail: `${c.ci.jobs.filter((j) => j.onPullRequest).length} CI checks on PRs learned.${human.length ? ` These need a person when they fail (the plugin reports, never fakes them): ${human.map((j) => j.name).join(", ")}.` : " The plugin can fix all of them."}` });
  else out.push({ area: "CI", state: "warn", detail: "No GitHub Actions workflows found – nothing to watch after a PR." });
  return out;
}

// ------------------------------------------------------------------ 21 Nov (E2): the gaps found once, at setup
//
// Before, a frontend with no paired backend, expired cloud keys, a CI job that can only run on GitHub, a missing Docker
// or a nearly full disk were found in the middle of a ticket (a paused PR, a "send fresh keys" message, a half-built
// environment). These checks find them when a project is added and in the onboarding ready step, each with its fix.

/** What the ready report may be given instead of the real thing (tests): the cloud's identity check, the tool probes. */
export interface ReadyOptions {
  fetchImpl?: FetchLike;
  /** Is the tool there? Defaults: `docker version`, uv on PATH or in the plugin's tools folder. */
  tools?: Partial<Record<"docker" | "uv", () => Promise<boolean>>>;
}

const runs = (cmd: string, args: string[]) => () => new Promise<boolean>((resolve) => {
  execFile(cmd, args, { timeout: 15_000, windowsHide: true }, (err) => resolve(!err));
});
const DEFAULT_TOOLS: Record<"docker" | "uv", () => Promise<boolean>> = {
  // the server's version: Docker Desktop installed but not running answers with an error (it is never started from here)
  docker: () => (process.env.AIW_NO_DOCKER === "1" ? Promise.resolve(false) : runs("docker", ["version", "--format", "{{.Server.Version}}"])()),
  uv: async () => {
    const win = process.platform === "win32";
    if (fs.existsSync(path.join(paths.home(), "tools", "uv", win ? "Scripts" : "bin", win ? "uv.exe" : "uv"))) return true;
    return runs("uv", ["--version"])();
  },
};

const isWebFrontend = async (p: ProjectConfig): Promise<boolean> => {
  const { isFrontendProject } = await import("./steps.js");
  const { webApp } = await import("./screenshots.js");
  let web = false;
  try { web = !!webApp(p); } catch { /* unreadable */ }
  return web || (isFrontendProject(p) && fs.existsSync(path.join(p.local.path, "package.json")));
};

/** A web frontend's backend: paired (same product group) or not – without one, screenshots use fake data, labelled as such. */
export async function checkPairing(p: ProjectConfig): Promise<ReadyItem[]> {
  if (!(await isWebFrontend(p))) return [];
  const { backendOf } = await import("./localStack.js");
  const be = backendOf(p);
  if (be) return [{ area: "Backend", state: "ok", detail: `Paired with ${be.id} – PR screenshots run against it on this computer.` }];
  const others = loadProjects().filter((x) => x.id !== p.id && ["backend", "fullstack"].includes(profileOf(x).role));
  return [{ area: "Backend", state: "warn",
    detail: `No backend is paired with this frontend${p.group ? ` (group ${p.group})` : ""}, so its PR screenshots use fake API answers and are labelled "test data – not the live app".`,
    fix: others.length ? `Put both in one product group: aiw project set ${p.id} --group <name> and aiw project set ${others[0].id} --group <name>` : "Add its backend repository with `aiw project add … --group <name>` (and the same --group here)" }];
}

/** A backend's cloud keys (the ones its sign-in service runs with): valid / expired / invalid / not checkable, with the evidence. */
export async function checkKeys(p: ProjectConfig, opts: ReadyOptions = {}): Promise<ReadyItem[]> {
  if (!["backend", "fullstack"].includes(profileOf(p).role)) return [];
  const { cloudKeyNames } = await import("./localStack.js");
  const names = cloudKeyNames(p);
  if (!names.length) return [];
  const { checkCloudKeys } = await import("./cloudKeys.js");
  const k = await checkCloudKeys(p, { fetchImpl: opts.fetchImpl });
  const what = `Cloud keys (${names.join(", ")})`;
  if (k.state === "valid") return [{ area: "Cloud keys", state: "ok", detail: `${what}: valid – ${k.evidence}.` }];
  if (k.state === "expired" || k.state === "invalid")
    return [{ area: "Cloud keys", state: "warn", detail: `${what}: ${k.state} – ${k.evidence}. The live sign-in (screenshots, QA) will fail until they are replaced.`,
      fix: `Send fresh keys in Teams as SET NAME=value lines (${names.map((n) => `SET ${n}=…`).join(", ")}), or \`aiw qa env ${p.id}\` in your own terminal.` }];
  return [{ area: "Cloud keys", state: "ok", detail: `${what}: not checkable here – ${k.evidence}. They are checked again before the first live sign-in.` }];
}

/** Can the plugin sign in to the live app? A light look only (no backend is started): a saved session or a kept account. */
export async function checkSignIn(p: ProjectConfig): Promise<ReadyItem[]> {
  if (!(await isWebFrontend(p))) return [];
  const { backendOf, demoAccount } = await import("./localStack.js");
  if (!backendOf(p)) return [];
  const { getSecret } = await import("../core/secrets.js");
  const acct = demoAccount(p);
  if (acct) return [{ area: "Test sign-in", state: "ok", detail: `A test account is kept (${acct.source})${getSecret(`qa.${p.id}.totp`) ? " with its authenticator" : ""}.` }];
  if (getSecret(`qa.${p.id}.session`)) return [{ area: "Test sign-in", state: "ok", detail: "A saved session exists (renewed by signing in again when it expires)." }];
  return [{ area: "Test sign-in", state: "ok", detail: "No test account yet – checked at the first screenshot run: the plugin makes its own (a qa-demo address, its password and authenticator) through the app's sign-up." }];
}

/** Which CI jobs on a PR can run on this computer before the PR, and which only on GitHub. */
export function checkCiLocal(p: ProjectConfig): ReadyItem[] {
  const ci = detectCiPipeline(p.local.path);
  const prJobs = (ci?.jobs ?? []).filter((j) => j.onPullRequest);
  if (!prJobs.length) return [];
  const local = [...new Set(localCiJobs(ci, "python", { withServices: true }).map((j) => j.job))];
  const githubOnly = ciNotCheckedLocally(ci);
  const runsHere = local.length ? `Run here before every PR: ${local.join(", ")}.` : "None of the PR checks can run here.";
  if (!githubOnly.length) return [{ area: "CI on this computer", state: "ok", detail: runsHere }];
  return [{ area: "CI on this computer", state: "warn", detail: `${runsHere} Only on GitHub (secrets, scans or services this computer can't run): ${githubOnly.join(", ")}.`,
    fix: "Nothing to set up – each PR names these as \"not checked locally\" and the plugin watches them on GitHub." }];
}

/** Tools heavy work needs for this project: Docker for a temporary database when it has migrations, uv for a uv.lock. */
export async function checkHeavyTools(p: ProjectConfig, opts: ReadyOptions = {}): Promise<ReadyItem[]> {
  const tools = { ...DEFAULT_TOOLS, ...(opts.tools ?? {}) };
  const prof = profileOf(p);
  const out: ReadyItem[] = [];
  if (prof.database.engine !== "none" && prof.database.engine !== "sqlite" && prof.migrate) {
    out.push(await tools.docker() ? { area: "Docker", state: "ok", detail: "Docker is running – a branch with new migrations gets its own temporary database." }
      : { area: "Docker", state: "warn", detail: `Docker is not running, so a branch that adds migrations can't get a temporary ${prof.database.engine} database (its live checks and screenshots would not run).`,
        fix: `Start Docker Desktop (or install it), or save a local database login once with \`aiw qa database ${p.id}\` in your own terminal.` });
  }
  if (fs.existsSync(path.join(p.local.path, "uv.lock"))) {
    out.push(await tools.uv() ? { area: "Python packages", state: "ok", detail: "uv is available – environments are built from the repository's uv.lock." }
      : { area: "Python packages", state: "warn", detail: "uv is not available, so the packages in uv.lock can't be installed – the project's own environment is used instead.", fix: "Install uv (https://docs.astral.sh/uv/getting-started/installation/), or keep a working Python on PATH so the plugin can install it." });
  }
  return out;
}

/** The setup gaps of one project (no agent, no lint or test run): fast enough for `aiw project add`. */
export async function setupGaps(p: ProjectConfig, opts: ReadyOptions = {}): Promise<ReadyItem[]> {
  const items: ReadyItem[] = [];
  for (const part of [() => checkDesign(p), () => checkPairing(p), () => checkSignIn(p), () => checkKeys(p, opts), () => checkCiLocal(p), () => checkHeavyTools(p, opts)]) {
    try { items.push(...(await part())); } catch (e: any) { items.push({ area: "Check", state: "warn", detail: `A check could not run: ${truncate(e.message, 200)}` }); }
  }
  return items;
}

/** This computer: free memory against the heavy-work limit, free disk where the plugin keeps its data, the big folders. */
export function machineReady(): ReadyItem[] {
  const out: ReadyItem[] = [];
  const minGb = Number(loadSettings().limits?.minFreeGbForHeavy ?? 2.5) || 0;
  const mem = machine().freeMemBytes();
  out.push(minGb && mem < minGb * GB
    ? { area: "This computer", state: "warn", detail: `${gb(mem)} of free memory (heavy work needs ${minGb} GB) – builds and browser runs go one at a time.`, fix: "Close other programs, or lower limits.minFreeGbForHeavy if this computer copes." }
    : { area: "This computer", state: "ok", detail: `${gb(mem)} of free memory.` });
  const d = dataFolders();
  const sizes = d.sizes.filter((s) => s.bytes !== undefined).map((s) => `${s.name} ${gb(s.bytes!)}`).join(", ");
  const where = `${d.home}${sizes ? ` (${sizes})` : ""}`;
  if (d.freeBytes === undefined) out.push({ area: "Disk", state: "ok", detail: `Free disk at ${where} can't be read here.` });
  else if (d.freeBytes < HEAVY_MIN_FREE_BYTES) out.push({ area: "Disk", state: "fail", detail: `Only ${gb(d.freeBytes)} free where the plugin keeps its data: ${where}. Environments, temporary databases and browser runs stop below ${gb(HEAVY_MIN_FREE_BYTES)}.`, fix: MOVE_DATA_FIX.replace(/^m/, "M") + "." });
  else if (d.freeBytes < 10 * GB) out.push({ area: "Disk", state: "warn", detail: `${gb(d.freeBytes)} free where the plugin keeps its data: ${where} – a few environments and builds can fill it.`, fix: MOVE_DATA_FIX.replace(/^m/, "M") + "." });
  else out.push({ area: "Disk", state: "ok", detail: `${gb(d.freeBytes)} free at ${where}.` });
  return out;
}

export async function readyCheck(projectId: string, opts: ReadyOptions = {}): Promise<ReadyReport> {
  const p = getProject(projectId);
  if (!p) throw new Error(`Unknown project ${projectId}`);
  const items: ReadyItem[] = [];
  if (!fs.existsSync(p.local.path)) items.push({ area: "Repository", state: "fail", detail: `Folder not found: ${p.local.path}`, fix: `Re-add the project with: aiw project add --id ${p.id} --path <clone> ...` });
  else {
    for (const part of [() => checkLearning(p), () => checkGithub(p), () => checkTools(p), () => checkTests(p), () => checkScreenshots(p)]) {
      try { items.push(...(await part())); } catch (e: any) { items.push({ area: "Check", state: "warn", detail: `A check could not run: ${truncate(e.message, 200)}` }); }
    }
    items.push(...(await setupGaps(p, opts)));
  }
  const report = { project: projectId, items, ok: !items.some((i) => i.state === "fail"), at: new Date().toISOString() };
  audit("service", "ready.checked", projectId, { ok: report.ok, fails: items.filter((i) => i.state === "fail").map((i) => i.area) });
  return report;
}

/** Checks that are not about one repository: model, connectors, notifications, this computer. */
export function globalReady(): ReadyItem[] {
  const s = loadSettings();
  const out: ReadyItem[] = [];
  out.push(s.models.provider === "mock" ? { area: "Model", state: "warn", detail: "Mock model – no real AI work is done.", fix: "aiw model --provider claude-login" } : { area: "Model", state: "ok", detail: `${s.models.provider} (${s.models.small} / ${s.models.medium} / ${s.models.large}).` });
  for (const c of ["jira", "github"] as const) out.push(isConnected(c) ? { area: "Connectors", state: "ok", detail: `${c} connected.` } : { area: "Connectors", state: "fail", detail: `${c} is not connected.`, fix: `aiw connect ${c}` });
  out.push(s.notifications.primary === "teams-personal" ? { area: "Teams", state: "ok", detail: "Two-way Teams chat is the place you work." } : { area: "Teams", state: "warn", detail: `Messages go to ${s.notifications.primary}; plans and approvals can't be answered from Teams.`, fix: "aiw connect teams-personal --bot" });
  out.push({ area: "Preferences", state: "ok", detail: `PRs: ${s.pr.draft ? "draft" : "ready for review"} · plan approval: ${s.workflow.planApproval === "skip" ? "not asked" : "asked"} · PR approval: ${s.workflow.prApproval === "skip" ? "not asked" : "asked"} · CI failures: ${s.pr.autoFixCi ? "fixed without asking" : "fix shown first"} · up to ${s.limits.maxParallel} tasks at once.` });
  out.push(s.team.members.length ? { area: "Team", state: "ok", detail: `Team: ${s.team.members.map((m) => `${m.name} (@${m.github})`).join(", ")}.` } : { area: "Team", state: "warn", detail: "No teammates set – reviews can't be requested by name.", fix: "aiw team detect <project>" });
  try { out.push(...machineReady()); } catch { /* the machine check is extra */ }
  return out;
}

export function readyText(reports: ReadyReport[], global: ReadyItem[]): string {
  const icon = { ok: "✔", warn: "!", fail: "✘" } as const;
  const line = (i: ReadyItem) => `  ${icon[i.state]} ${i.area}: ${i.detail}${i.fix && i.state !== "ok" ? `\n      → ${i.fix}` : ""}`;
  const parts = [`Everything here\n${global.map(line).join("\n")}`];
  for (const r of reports) parts.push(`${r.project}${r.ok ? " – ready" : " – needs attention"}\n${r.items.map(line).join("\n")}`);
  const fails = [...global, ...reports.flatMap((r) => r.items)].filter((i) => i.state === "fail").length;
  parts.push(fails ? `${fails} thing(s) to fix – everything else works. Work still runs; anything that can't run here is reported as "not tested locally".` : "All set.");
  return parts.join("\n\n");
}

export async function readyAll(opts: ReadyOptions = {}): Promise<{ reports: ReadyReport[]; global: ReadyItem[] }> {
  const reports: ReadyReport[] = [];
  for (const p of loadProjects()) reports.push(await readyCheck(p.id, opts));
  return { reports, global: globalReady() };
}
