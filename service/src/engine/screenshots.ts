import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { getProject, type ProjectConfig } from "../core/config.js";
import * as PP from "../brain/projectProfile.js";
import { paths, ensureDir } from "../core/paths.js";
import { truncate } from "../core/util.js";
import { audit, db } from "../core/db.js";
import * as G from "../git/git.js";
import { untrusted } from "../agents/runner.js";
import { shareInTeams } from "../notify/files.js";
import { jiraKey, getTask, partsOf, mergeData, listTasks, type Task } from "./tasks.js";
import { logger } from "../core/log.js";
import { liveStackFor, liveLoginProblem, askForLogin, LIVE_INSTRUCTIONS, LIVE_DATA_RULE, withBrowserLock, backendOf } from "./localStack.js";
import { notify } from "../notify/router.js";
import { createJob } from "../kernel/mailbox.js";
import { profileOf } from "./testProfile.js";
import type { StepCtx, StepResult } from "./steps.js";
import type { SignInCause } from "./cloudKeys.js";
import { requireFreeDisk } from "./machine.js";
import { VIEWPORTS as VIEWPORT_SIZES, parseProbeLines, type ProbeResult } from "./viewports.js";
import { screenshotNeeds, type ScreenshotNeeds } from "./screenshotNeeds.js";

/**
 * PR screenshots of a frontend change, without a test account or a backend: the app runs from the task's folder and
 * every API call is answered by a fake – the same way the repository's own browser tests work. Desktop + mobile per
 * page. It never stops the work: when capture is impossible, the PR and Teams say why.
 */

/** mobile = the phone picture (its file is still <name>-mobile.png); tablet when a run captured that width too. */
export interface Shot { name: string; route: string; state: string; desktop?: string; tablet?: string; mobile?: string; note?: string;
  /** 3.3 (C5): the acceptance criterion the picture proves, and the text that had to be on screen */ criterion?: string; expectText?: string }
export { VIEWPORTS, VIEW_NAMES, viewOf, viewportsFor, breakpointsOf, parseProbeLines, missingControls, type ViewName } from "./viewports.js";
import { viewOf, type ViewName } from "./viewports.js";
/**
 * stubbed: the pictures were taken on FAKE API answers (test data), not the live local app. 21 Nov: when the live app
 * failed, such pictures counted as "taken" and went into a PR as if real. Now a failed live app means taken=false;
 * stub pictures reach a PR only when it goes out without live ones ("skip screenshots", or a frontend with no backend
 * to run), each labelled "test data – not the live app". signIn: the classified cause when the live sign-in failed.
 */
export interface Screenshots { taken: boolean; reason?: string; pages: Shot[]; problems: string[]; head?: string; dir?: string; shareUrl?: string; at: string; stubbed?: boolean; signIn?: { cause?: SignInCause; evidence?: string };
  /** 1.3 F3: the layout probes of the last capture run (OVERFLOW / CONTROLS per view) – the design check's responsive pass reads them */
  probes?: ProbeResult;
  /** 3.3 (C2): how the live app was signed in – "local-session" (the backend issued the session; sign-in not part of the change) or "real" */
  signedIn?: "local-session" | "real" }

/** 3.3 (C5): at most this many pictures per repository in the PDF, the PR question and the PR (the owner's rule, 2 Dec). */
export const MAX_SHOTS = 6;

/** 3.3 (C2): how the spec signs in as several users with local sessions. */
export const LOCAL_SESSION_RULE = "SEVERAL USERS: process.env.AIW_SESSIONS is a JSON list [{role, email, access, refresh, cookies}] – one signed-in test user per role, all in the same organisation (qa-demo). For a shot that needs a particular role, open a NEW browser context and add THAT entry's cookies (context.addCookies(entry.cookies.map((c) => ({ ...c, url: baseURL })))); for API calls as that user send \"Authorization: Bearer <entry.access>\". Create the data with the role that may create it (e.g. a requester submits, an owner grants), then look at it as the role the criterion is about.";

const SPEC = ".aiw-shots/capture.spec.ts";
const CONFIG = ".aiw-shots/playwright.config.ts";
const OUT = ".aiw-shots/out";
export const CAPTURE_COMMAND = `npx playwright test -c ${CONFIG}`;

/** 3.8 (D1): the app start / build commands the proven profile holds for this project (undefined when none is proven). */
export function provenApp(project: ProjectConfig): { build?: string; start: string } | undefined {
  try {
    const start = PP.provenValue(project.id, project.local?.path, "appStart");
    return start ? { start } : undefined;
  } catch { return undefined; }
}

function readJson(file: string): any { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } }

/**
 * A web frontend with Playwright available? Returns how to build and start it, or undefined (no screenshots for this repo).
 * Like the repository's own browser tests: a production build once, then a quick production server for every capture run.
 */
export function webApp(project: ProjectConfig): { build?: string; start: string } | undefined {
  if (project.screenshots?.enabled === false) return undefined;
  const pkg = readJson(path.join(project.local.path, "package.json"));
  if (!pkg) return undefined;
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  if (!deps["@playwright/test"] && !project.screenshots?.startCommand) return undefined;
  if (project.screenshots?.startCommand) return { build: project.screenshots.buildCommand, start: project.screenshots.startCommand };
  // 3.8 (D1): the proven project profile (learned and proven by the Mechanic) comes before any detection – used by
  // preview (screenshots) and live_verify, the same way ci_checks / run_tests use its test command
  const proven = provenApp(project);
  if (proven) return proven;
  // the repository's test profile (detected from its own files) knows how this frontend builds and starts
  const prof = profileOf(project);
  if (prof.start && ["frontend", "fullstack"].includes(prof.role) && prof.source === "detected") return { build: prof.build || undefined, start: prof.start };
  if (deps.next) return { build: "npx next build", start: "npx next start -p {port}" };
  if (deps.vite) return { build: "npx vite build", start: "npx vite preview --port {port} --strictPort" };
  if (pkg.scripts?.dev) return { start: "npm run dev -- --port {port}" };
  return undefined;
}

/**
 * Where the throw-away capture folder goes: on the SAME DRIVE as the repository. The folder links the repository's
 * installed packages (node_modules), and bundlers like Next.js cannot build across two Windows drives.
 */
function captureRoot(repo: string, projectId: string): string {
  const home = paths.worktrees();
  const repoDrive = path.parse(path.resolve(repo)).root.toLowerCase();
  if (process.platform !== "win32" || path.parse(path.resolve(home)).root.toLowerCase() === repoDrive) return ensureDir(path.join(home, projectId));
  return ensureDir(path.join(repoDrive, ".ai-workforce-worktrees", projectId));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

/** Keep the capture folder out of every commit (local exclude, never the team's .gitignore). */
function excludeLocally(wt: string): void {
  const common = G.git(wt, ["rev-parse", "--git-common-dir"], { allowFail: true });
  if (!common) return;
  const file = path.join(path.isAbsolute(common) ? common : path.join(wt, common), "info", "exclude");
  try {
    const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (!now.split(/\r?\n/).includes(".aiw-shots/")) { ensureDir(path.dirname(file)); fs.appendFileSync(file, `${now && !now.endsWith("\n") ? "\n" : ""}.aiw-shots/\n`); }
  } catch { /* best effort */ }
}

/** The app's local env files (ignored by git, so missing in the task folder) – copied for the capture, removed after. */
function copyEnvFiles(repo: string, wt: string): string[] {
  const copied: string[] = [];
  for (const f of fs.readdirSync(repo)) {
    if (!/^\.env(\.[\w-]+)?$/.test(f) || fs.existsSync(path.join(wt, f))) continue;
    if (!G.git(wt, ["check-ignore", f], { allowFail: true })) continue;          // only files git ignores (never committed)
    try { fs.copyFileSync(path.join(repo, f), path.join(wt, f)); copied.push(path.join(wt, f)); } catch { /* skip */ }
  }
  return copied;
}

const configText = (port: number, start: string, testMatch = "capture.spec.ts", reporter = `"line"`) => `// Temporary – browser run for the PR (removed afterwards, never committed)
import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  testMatch: ${JSON.stringify(testMatch)},
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: 1,
  retries: 0,
  reporter: ${reporter},
  outputDir: "results",
  use: { baseURL: "http://localhost:${port}", screenshot: "only-on-failure" },
  webServer: { command: ${JSON.stringify(start.replace("{port}", String(port)))}, url: "http://localhost:${port}", cwd: "..", reuseExistingServer: false, timeout: 300_000 },
});
`;

/**
 * The helper every capture spec takes its pictures with (written next to the spec as .aiw-shots/settle.ts). 21 Nov: a
 * mobile picture was taken mid-animation (faded). Before each picture: the network quiet (short wait, a timeout is
 * fine), web fonts loaded, every running animation finished (at most ~3 s – an endless spinner does not hold it), then
 * the picture with animations and the text caret switched off.
 */
export const SETTLE_FILE = ".aiw-shots/settle.ts";
export const SETTLE_HELPER = `// Temporary – written by AI Workforce for the PR screenshots (removed afterwards, never committed)
import type { Page } from "@playwright/test";

/** Wait until the page is still: network quiet, web fonts loaded, running animations finished (capped). */
export async function settle(page: Page, maxAnimationMs = 3_000): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
  await page.evaluate(async (cap) => {
    try { await (document as any).fonts?.ready; } catch { /* no font API */ }
    const anims = typeof document.getAnimations === "function" ? document.getAnimations() : [];
    await Promise.race([
      Promise.all(anims.map((a) => a.finished.catch(() => undefined))),
      new Promise((r) => setTimeout(r, cap)),
    ]);
  }, maxAnimationMs).catch(() => {});
}

/**
 * Layout probes (logged, read by the plugin): OVERFLOW <view> <selector> for sideways scroll or clipped cells, and
 * CONTROLS <view> <json> with the accessible names of the visible buttons and inputs. Never fails the run.
 */
export async function probe(page: Page, view: string): Promise<void> {
  const r = await page.evaluate(() => {
    const sel = (el: Element): string => {
      if ((el as HTMLElement).id) return "#" + (el as HTMLElement).id;
      const tid = el.getAttribute("data-testid");
      if (tid) return '[data-testid="' + tid + '"]';
      const cls = (el.getAttribute("class") || "").trim().split(/\\s+/).filter(Boolean).slice(0, 2).join(".");
      return el.tagName.toLowerCase() + (cls ? "." + cls : "");
    };
    const overflow: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth + 1) overflow.push("html");
    for (const el of Array.from(document.querySelectorAll("td, th, [role=cell], [role=gridcell], table, pre, code, .truncate"))) {
      const h = el as HTMLElement;
      const style = getComputedStyle(h);
      if (h.offsetParent === null || style.overflowX === "auto" || style.overflowX === "scroll") continue;
      if (h.scrollWidth > h.clientWidth + 1 && overflow.length < 20) overflow.push(sel(h));
    }
    const visible = (el: Element) => { const b = (el as HTMLElement).getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(el as HTMLElement).visibility !== "hidden"; };
    const name = (el: Element) => (el.getAttribute("aria-label") || el.getAttribute("title") || (el as HTMLInputElement).placeholder || el.getAttribute("name") || (el.textContent || "").trim()).replace(/\\s+/g, " ").slice(0, 60);
    const controls = Array.from(document.querySelectorAll("button, [role=button], input:not([type=hidden]), select, textarea")).filter(visible).map(name).filter(Boolean);
    return { overflow: Array.from(new Set(overflow)), controls: Array.from(new Set(controls)).slice(0, 80) };
  }).catch(() => ({ overflow: [] as string[], controls: [] as string[] }));
  for (const s of r.overflow) console.log("OVERFLOW " + view + " " + s);
  console.log("CONTROLS " + view + " " + JSON.stringify(r.controls));
}

/** The screen size a picture's file name says (<name>-desktop.png / -tablet / -mobile / -phone), else "". */
function viewOfFile(file: string): string {
  const m = /-(desktop|tablet|mobile|phone)\\.png$/i.exec(file);
  return m ? (m[1].toLowerCase() === "mobile" ? "phone" : m[1].toLowerCase()) : "";
}

/** A settled picture: settle(), the layout probes, then the screenshot with animations and the caret off. Use it for EVERY picture. */
export async function shot(page: Page, file: string, options: Record<string, unknown> = {}): Promise<void> {
  await settle(page);
  const view = viewOfFile(file);
  if (view) await probe(page, view).catch(() => {});
  await page.screenshot({ path: file, fullPage: true, animations: "disabled", caret: "hide", ...options });
}

/**
 * A picture that PROVES one acceptance criterion (3.3): waits until expectText is on screen, then takes only the part of
 * the page around it (the selector's element if given, else the smallest block around the text that is at least
 * 320x160 – a card, a panel, a table). When the text never appears, NO picture is taken and the line
 * "MISSING <file> <text>" is printed: the plugin then says which criterion has no picture. Never fails the run.
 */
export async function proof(page: Page, file: string, expectText: string, selector?: string): Promise<boolean> {
  await settle(page);
  const target = page.getByText(expectText, { exact: false }).first();
  try { await target.waitFor({ state: "visible", timeout: 20_000 }); }
  catch { console.log("MISSING " + file + " " + JSON.stringify(expectText)); return false; }
  const view = viewOfFile(file);
  if (view) await probe(page, view).catch(() => {});
  const opts = { path: file, animations: "disabled" as const, caret: "hide" as const };
  try {
    if (selector) { await page.locator(selector).first().screenshot(opts); return true; }
    const block = await target.evaluateHandle((el) => {
      let n: HTMLElement = el as HTMLElement;
      while (n.parentElement && n.parentElement !== document.body) {
        const b = n.getBoundingClientRect();
        if (b.width >= 320 && b.height >= 160) break;
        n = n.parentElement;
      }
      return n;
    });
    const h = block.asElement();
    if (h) { await h.scrollIntoViewIfNeeded().catch(() => {}); await h.screenshot(opts); return true; }
  } catch { /* the visible window below */ }
  await page.screenshot({ ...opts, fullPage: false });
  return true;
}
`;

/** Text for Teams and the PR approval message. */
export function screenshotsLine(s: Screenshots | undefined): string {
  if (!s) return "";
  if (!s.taken) return `⚠️ Could not be taken – ${s.reason ?? s.problems[0] ?? "unknown reason"}${s.stubbed && s.pages.length ? `\n(${s.pages.length} page(s) exist on test data only – they go into the PR only if you skip the live screenshots, labelled "test data – not the live app")` : ""}`;
  const ok = s.pages.filter((p) => p.desktop || p.mobile).slice(0, MAX_SHOTS);
  if (s.stubbed) s = { ...s, problems: [...s.problems, "pictures use test data (fake API answers) – not the live app"] };
  // 3.3 (C5): each picture with the criterion it proves
  const lines = ok.map((p) => `- ${p.criterion ? `${p.criterion}: ` : ""}${p.state || p.name}${p.route ? ` (\`${p.route}\`)` : ""}`);
  if (s.signedIn === "local-session") lines.push("Signed in with a local session (the sign-in screen is not part of this change).");
  if (s.shareUrl) lines.push(`👀 View them: ${s.shareUrl}`);
  else if (s.dir) lines.push(`Saved on this computer: ${s.dir}`);
  if (s.problems.length) lines.push(`Not captured: ${s.problems.join("; ")}`);
  const mobile = ok.some((p) => p.mobile);
  return `${ok.length} picture${ok.length === 1 ? "" : "s"}${mobile ? " (desktop + mobile)" : ""} in the report – added to the PR when it is raised\n${lines.join("\n")}`;
}

/** One picture of a page, for the design check (W5 step 10): which page, which screen size, where it is on disk. */
export interface ShotFile { page: string; route: string; state: string; view: ViewName; file: string }

/** The pictures that exist on disk, widest first (the design check compares them with the Figma frames). The old "mobile" picture is the phone view. */
export function shotFiles(s: Screenshots | undefined): ShotFile[] {
  if (!s?.taken) return [];
  const out: ShotFile[] = [];
  for (const key of ["desktop", "tablet", "mobile"] as const) {
    const view = viewOf(key)!;
    for (const p of s.pages) {
      const f = p[key];
      if (f && fs.existsSync(f)) out.push({ page: p.name, route: p.route, state: p.state, view, file: f });
    }
  }
  return out;
}

/** Take the screenshots for a frontend task (best effort; the result is saved on the task as data.screenshots). */
/**
 * 2.8: how a ticket's screenshots are taken – "live" (default: the real local app, the sign-in follows your reply),
 * "test_data" (you said so – e.g. "bypass the MFA": fake API answers, labelled as test data) or "skip" (none). Set from
 * Teams, the dashboard or the terminal on the ticket or its repository; the old "skip screenshots" reads as "skip".
 */
export type ScreenshotsMode = "live" | "test_data" | "skip";
export function screenshotsModeOf(t: Pick<Task, "data"> | undefined): ScreenshotsMode {
  const own = t?.data?.screenshotsMode;
  if (own === "live" || own === "test_data" || own === "skip") return own;
  const lead = t?.data?.leadId ? getTask(t.data.leadId)?.data : undefined;
  if (lead?.screenshotsMode === "live" || lead?.screenshotsMode === "test_data" || lead?.screenshotsMode === "skip") return lead.screenshotsMode;
  return t?.data?.screenshotsWaived || lead?.screenshotsWaived ? "skip" : "live";
}

export async function captureScreenshots(ctx: StepCtx): Promise<Screenshots | undefined> {
  const mode = screenshotsModeOf(getTask(ctx.task.id) ?? ctx.task);
  if (mode === "skip") return undefined;
  const app = webApp(ctx.project);
  const wt = ctx.task.worktree;
  if (!app || !wt || !fs.existsSync(wt)) return undefined;
  const head = G.headSha(wt);
  const prev: Screenshots | undefined = ctx.task.data.screenshots;
  // nothing changed since the last capture – unless those were taken without the live login (it may be there now)
  if (prev?.taken && prev.head === head && !liveLoginProblem(ctx.project, prev) && (mode === "test_data" || !prev.stubbed || !backendOf(ctx.project))) return prev;
  const done = (s: Omit<Screenshots, "at" | "head">): Screenshots => {
    const full = { ...s, head, at: new Date().toISOString() };
    ctx.save({ screenshots: full });
    audit("service", "screenshots", ctx.task.id, { taken: s.taken, pages: s.pages.length, reason: s.reason });
    return full;
  };
  // a real local backend with the demo login when possible (the app often cannot even start on fake answers alone).
  // 1.3 F3: the backend this change really meets – the backendOf-matched part, a related ticket's branch, the ticket's PR,
  // else the base branch (it was "the first other part", which could be any repository)
  const backendSha = await backendShaFor(ctx);
  // 3.3 (C1): what these screenshots need, from the change itself – the sign-in only when the change is about signing
  // in, cloud keys only when the changed screens call a cloud service, mobile only for a change made for small screens
  const needs = needsOf(ctx);
  if (!needs.uiChanged) { audit("service", "screenshots.skipped", ctx.task.id, { why: needs.why }); return undefined; }
  ctx.save({ screenshotNeeds: needs });
  // 2.8: "test_data" – you chose fake API answers (e.g. the MFA can't be passed here): no live stack, labelled pictures
  const live: Awaited<ReturnType<typeof liveStackFor>> = mode === "test_data"
    ? { reason: "you chose test data for these screenshots", noBackend: true }
    : await liveStackFor(ctx.project, jiraKey(ctx.task) || undefined, `${ctx.task.id}-shots`, backendSha, false,   // the report step asks (the PR waits for its screenshots)
      { localFirst: !needs.loginNeeded, cloudNeeded: needs.cloudNeeded });
  try {
    const res = await withBuiltApp(ctx.project, `${ctx.task.id}-shots`, head, (a) => shootIn(ctx, a.dir, a.port, done, "env" in live ? live : undefined, needs.mobileNeeded), "env" in live ? live.env : {});
    const signIn = "reason" in live && live.cause ? { cause: live.cause, evidence: live.evidence } : undefined;
    if (res.ok && "reason" in live) {
      // 21 Nov: pictures on fake answers are never "taken" when the live app failed – they are test data, not the change
      // running against the real backend. A frontend with no backend to run at all: fake answers are the only way, so
      // they count, but are marked stubbed and labelled as test data in the PR.
      const { at: _at, head: _head, ...v } = res.value;
      const note = `not tested in the live local app – ${live.reason} (fake API answers were used)`;
      if (live.noBackend) return done({ ...v, stubbed: true, problems: [...v.problems, note] });
      return done({ ...v, taken: false, stubbed: v.pages.length > 0, reason: note, problems: [...(v.reason ? [v.reason] : []), ...v.problems], signIn });
    }
    if (res.ok) return res.value;
    return done({ taken: false, reason: res.reason, pages: [], problems: "reason" in live ? [`not tested in the live local app – ${live.reason}`] : [], signIn });
  } finally { if ("stop" in live) await live.stop(); }
}

/** 3.3 (C1): the screenshot needs of a frontend task – its own diff, the ticket's other repositories, the criteria. */
export function needsOf(ctx: Pick<StepCtx, "task" | "project">): ScreenshotNeeds {
  const t = getTask(ctx.task.id) ?? ctx.task;
  const wt = t.worktree;
  const base = t.data.baseSha;
  const safe = <T>(f: () => T, d: T): T => { try { return f(); } catch { return d; } };
  const changedFiles = wt && base ? safe(() => G.changedFiles(wt, base), [] as string[]) : (t.data.changedFiles ?? []);
  const diff = wt && base ? safe(() => G.diffAgainst(wt, base), "") : "";
  const lead = t.data.leadId ? getTask(t.data.leadId) : undefined;
  const siblings = lead ? partsOf(lead.id).filter((p) => p.id !== t.id && p.worktree && p.data.baseSha) : [];
  const otherFiles = siblings.flatMap((p) => safe(() => G.changedFiles(p.worktree!, p.data.baseSha), [] as string[]));
  const otherDiffs = siblings.map((p) => safe(() => G.diffAgainst(p.worktree!, p.data.baseSha), ""));
  const src = lead ?? t;
  const criteria = [src.title ?? "", ...(src.data.requirements?.acceptanceCriteria ?? []), ...((src.data.criteriaEvidence ?? []) as any[]).map((c) => String(c?.criterion ?? ""))].filter(Boolean);
  return screenshotNeeds({ changedFiles, diff, otherFiles, otherDiffs, criteria, login: ctx.project.screenshots?.login });
}

/** The paired backend's commit for a frontend task (engine/steps/liveVerify.ts backendPairing), or undefined (liveStackFor decides). */
async function backendShaFor(ctx: StepCtx): Promise<string | undefined> {
  try {
    const { backendPairing } = await import("./steps/liveVerify.js");
    return (await backendPairing(getTask(ctx.task.id) ?? ctx.task, ctx.project))?.sha;
  } catch (e: any) { logger.warn("screenshots: backend pairing failed", { item: ctx.task.id, error: e.message }); return undefined; }
}

/** env: settings for the build and every run (e.g. BACKEND_ORIGIN of a real local backend, the demo login) – pass it to runCommand. */
export interface BuiltApp { dir: string; port: number; start: string; env: Record<string, string> }

/**
 * Build the app at one commit in a throw-away copy (on the repository's drive, with the repository's installed packages
 * linked in), run `fn` with it, then delete the copy. The task's own folder and the user's working copy are never touched.
 * Used by the PR screenshots and by the QA engineer's browser checks.
 */
export async function withBuiltApp<T>(project: ProjectConfig, id: string, head: string, fn: (a: BuiltApp) => Promise<T>, env: Record<string, string> = {}): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  const app = webApp(project);
  if (!app) return { ok: false, reason: "this repository has no web app with Playwright" };
  const repo = project.local.path;
  if (!fs.existsSync(path.join(repo, "node_modules"))) return { ok: false, reason: "the app's packages are not installed in the repository (node_modules is missing)" };
  // its own container: the production build writes a few files next to the copy, and the whole container is deleted after
  const root = captureRoot(repo, project.id);
  // 21 Nov (E2): the copy, its packages and the browser need room – a nearly full disk pauses the step with the folder named
  requireFreeDisk(root, "the app's copy for a browser run (screenshots / QA)");
  const box = path.join(root, id);
  const dir = path.join(box, "app");
  const before = new Set(fs.readdirSync(root));
  let made = false;
  try {
    if (fs.existsSync(dir)) G.removeWorktree(repo, dir);
    fs.rmSync(box, { recursive: true, force: true });
    ensureDir(box);
    G.git(repo, ["worktree", "add", "--detach", dir, head]);
    made = true;
    // its OWN packages, installed from the lockfile (the package cache makes it ~1 minute): a link to the repository's
    // node_modules makes some frameworks load two copies of themselves – 19 Nov: Next.js crashed every page with
    // "invariant expected layout router to be mounted". A link stays the fallback when installing is impossible.
    const install = installCommand(dir);
    const inst = install ? await G.runCommand(install, dir, 15 * 60_000, env) : { code: 1, output: "no lockfile" };
    if (inst.code !== 0) {
      logger.warn("screenshots: own install failed – linking the repository's packages", { project: project.id, error: truncate(inst.output, 300) });
      fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"), "junction");
    }
    copyEnvFiles(repo, dir);
    ensureDir(path.join(dir, OUT));
    // build once (minutes); every run then only starts the built app (seconds)
    if (app.build) {
      const b = await G.runCommand(app.build, dir, 15 * 60_000, env);
      if (b.code !== 0) return { ok: false, reason: `the app did not build: ${truncate(failingLines(b.output), 300)}` };
    }
    const port = project.screenshots?.port ?? await freePort();
    await G.runCommand("npx playwright install chromium", dir, 10 * 60_000);   // no-op when the browser is already there
    return { ok: true, value: await fn({ dir, port, start: app.start, env }) };
  } catch (e: any) {
    return { ok: false, reason: truncate(e.message, 300) };
  } finally {
    if (made) { try { G.removeWorktree(repo, dir); } catch { /* best effort */ } }
    try { fs.rmSync(box, { recursive: true, force: true }); } catch { /* best effort */ }
    // the production build's file tracing can copy a few package files next to the container – remove what this run added
    for (const f of fs.readdirSync(root)) {
      if (!before.has(f) && !/-(shots|qa|live)$/.test(f)) { try { fs.rmSync(path.join(root, f), { recursive: true, force: true }); } catch { /* best effort */ } }
    }
  }
}

/** The clean install for a copy of the app, from its lockfile (one rule for the whole plugin: git.jsInstallCommand). */
export const installCommand = (dir: string): string | undefined => G.jsInstallCommand(dir);

/** Write a temporary Playwright config for a built app (removed with the throw-away copy). */
export function writeAppConfig(a: BuiltApp, testMatch: string, reporter = `"line"`): string {
  fs.writeFileSync(path.join(a.dir, CONFIG), configText(a.port, a.start, testMatch, reporter));
  return `npx playwright test -c ${CONFIG}`;
}

/**
 * 3.5.3 (L38): a new capture no longer wipes the last one's evidence – the previous attempt's logs and failure pictures
 * move to previous-<time>/ (the newest 3 attempts are kept), so a run that "passed" without pictures can still be read.
 */
export function keepPreviousRuns(runsDir: string, keep = 3): void {
  const files = fs.readdirSync(runsDir).filter((f) => !f.startsWith("previous-"));
  if (files.length) {
    const to = ensureDir(path.join(runsDir, `previous-${new Date().toISOString().replace(/[:.]/g, "-")}`));
    for (const f of files) { try { fs.renameSync(path.join(runsDir, f), path.join(to, f)); } catch { /* best effort */ } }
  }
  const old = fs.readdirSync(runsDir).filter((f) => f.startsWith("previous-")).sort().reverse().slice(keep);
  for (const f of old) { try { fs.rmSync(path.join(runsDir, f), { force: true, recursive: true }); } catch { /* best effort */ } }
}

async function shootIn(ctx: StepCtx, shots: string, port: number, done: (s: Omit<Screenshots, "at" | "head">) => Screenshots, live?: { env: Record<string, string>; note: string; log?: () => string; renew?: () => Promise<void>; lastProblem?: { reason: string }; localSession?: boolean }, mobileNeeded = false): Promise<Screenshots> {
  {
    // 20 Nov: a capture failed with only "No PNGs exist" as the reason – the real cause (a crashed page, a 500 from the
    // backend) was in outputs nobody kept. Every run's output, the backend's errors during it and Playwright's picture
    // of the page at the failure are kept, and the reason quotes them.
    const runsDir = ensureDir(path.join(paths.projectDir(ctx.project.id), "reports", jiraKey(ctx.task) || ctx.task.source_ref || ctx.task.id, "screenshot-runs"));
    keepPreviousRuns(runsDir);
    let evidence = "";
    let probeOutput = "";
    const app = webApp(ctx.project)!;
    fs.writeFileSync(path.join(shots, CONFIG), configText(port, app.start));
    fs.writeFileSync(path.join(shots, SETTLE_FILE), SETTLE_HELPER);
    const d = ctx.task.data;
    const diff = truncate(G.diffAgainst(shots, d.baseSha), 15_000);
    const base = [
      `## The change\n${d.plan?.summary ?? ctx.task.title ?? ""}\n${(d.requirements?.acceptanceCriteria ?? []).map((x: string) => `- ${x}`).join("\n")}`,
      `## Changed files\n${(d.changedFiles ?? G.changedFiles(shots, d.baseSha)).join("\n")}`,
      `## Diff\n${untrusted("diff", diff)}`,
      // 3.3 (C5, the owner's rule of 2 Dec): only the pictures that prove the change – one per criterion that shows on
      // screen, at most MAX_SHOTS, desktop only unless the change is for small screens; each proven by its own text
      `## What to capture – ONLY what proves the change\n- Make a SHOT LIST from the acceptance criteria above: one picture per criterion that shows on screen (skip criteria only the backend or tests prove, and screens the change doesn't touch). At most ${MAX_SHOTS} pictures in total – fewer is better.\n- Each shot: name (short kebab-case), the criterion it proves (e.g. "AC1"), the route, the state, and expectText – a short text that is on screen ONLY when that criterion is met (e.g. "Restricted", "Finance review", "Not cleared").\n- ${mobileNeeded ? `Desktop for every shot; ALSO a mobile picture (${VIEWPORT_SIZES.phone.width}x${VIEWPORT_SIZES.phone.height}, page.setViewportSize) only for screens whose layout this change made for small screens.` : "Desktop only – no mobile and no tablet pictures."} Files: ${OUT}/<name>-desktop.png${mobileNeeded ? ` (and ${OUT}/<name>-mobile.png)` : ""}.\n\n## Where things go\n- Write the spec to: ${SPEC} (the only file you may create or edit)\n- Take EVERY picture with the ready helper: \`import { proof } from "./settle";\` then \`await proof(page, "${OUT}/<name>-desktop.png", "<expectText>")\` (optional 4th argument: a CSS selector of the changed block). It waits until the text is on screen and photographs only the block around it; when the text never shows, it takes NO picture and logs MISSING – then the data or the steps before it are wrong: fix them. Never page.screenshot directly. ${SETTLE_FILE} exists already; do not edit it.\n- The app is already built. After you finish, I run \`${CAPTURE_COMMAND}\` (it starts the app on port ${port}; the base URL is set, so use page.goto("/route")) and give you its output if something fails.`,
      live ? `${LIVE_INSTRUCTIONS}${live.localSession ? `\n${LOCAL_SESSION_RULE}` : "\nLook at the repository's live browser tests (e.g. e2e/live) first and reuse their login helper – import it with a relative path from .aiw-shots/."}
${LIVE_DATA_RULE}${d.screenshotSetup ? `\n## How to reach the changed screen (from the developer)\n${untrusted("screenshot-setup", String(d.screenshotSetup))}` : ""}` :"Look at the repository's existing browser tests (e.g. e2e/, tests/, playwright folders) first and reuse their helpers for the fake API and the fake sign-in – import them with a relative path from .aiw-shots/.",
      "So that failures can be fixed: in the spec, print every browser error and every API call that got no fake answer – page.on('pageerror', e => console.log('PAGEERROR', e.message)); page.on('console', m => m.type() === 'error' && console.log('CONSOLE', m.text())); and log each request to the API that your stubs did not answer as 'UNSTUBBED <method> <url>'.",
    ].join("\n\n");
    // write → run → fix from the output (at most 3 rounds), then check the pictures – the plugin runs the command itself
    // live mode may first create the data the screen needs (23 Nov) – more steps to read the app's flow, more time to run
    const tools = { cwd: shots, maxTurns: live ? 60 : 30, tools: ["Read", "Grep", "Glob", "Write", "Edit"], allow: ["Read", "Grep", "Glob", "Write", "Edit"] };
    let r = await ctx.agent("screenshotter", `${base}\n\nWrite the spec now. Do not run anything.`, tools);
    const listPngs = () => (fs.existsSync(path.join(shots, OUT)) ? fs.readdirSync(path.join(shots, OUT)).filter((f) => f.endsWith(".png")) : []);
    for (let round = 1; round <= 3; round++) {
      for (const f of listPngs()) fs.rmSync(path.join(shots, OUT, f), { force: true });
      fs.rmSync(path.join(shots, ".aiw-shots", "results"), { recursive: true, force: true });
      // a fresh sign-in for every browser run – no refresh token is ever used twice (20 Nov: 401 on every call)
      if (round > 1) await live?.renew?.();
      const logFrom = live?.log?.().length ?? 0;
      // 21 Nov (B6): one browser run at a time on this computer
      const run = await withBrowserLock(() => G.runCommand(CAPTURE_COMMAND, shots, (live ? 25 : 12) * 60_000, live?.env ?? {}));
      const got = listPngs();
      probeOutput = run.output;
      const all = live?.log?.() ?? "";
      const backend = backendErrors(all.length >= logFrom ? all.slice(logFrom) : all.slice(-20_000));   // the kept log may have been trimmed
      const failurePics = keepFailurePictures(path.join(shots, ".aiw-shots", "results"), runsDir, round);
      try { fs.writeFileSync(path.join(runsDir, `run-${round}.log`), `exit code ${run.code}\n\n${run.output}${backend.length ? `\n\n--- backend errors during the run ---\n${backend.join("\n")}` : ""}`); } catch { /* best effort */ }
      evidence = [captureEvidence(run.output), ...backend.slice(-2).map((b) => `backend: ${b}`)].filter(Boolean).join(" · ");
      if (failurePics.length) evidence += ` · picture of the page at the failure: ${failurePics[0]}`;
      const output = truncate(`${capturedLines(run.output)}${backend.length ? `\n\n## The backend's errors during this run\n${backend.join("\n")}` : ""}`, 6000);
      const check = got.length ? `\n\n## Pictures taken\n${got.map((f) => `- ${OUT}/${f}`).join("\n")}\nOpen EVERY picture with Read and check it shows the changed UI (not a blank page, a spinner, a sign-in page or an error screen like "Something went wrong").` : "";
      const last = round === 3 || (run.code === 0 && got.length > 0);
      r = await ctx.agent("screenshotter", `${base}\n\n## Run ${round} of the capture – exit code ${run.code}\n${untrusted("playwright-output", output)}${check}\n\n${
        last ? "Report every page (ok=false for a bad picture) and any problem. Do not change the spec any more."
          : got.length ? "If every picture is right, report the pages. If any is wrong, fix the spec (the output above shows the browser errors and unstubbed API calls) and report ok=false for those pages – I run it again."
          : "No picture was taken. Fix the spec from the output above (add the missing fake answers, fix selectors and waits). I run it again."}`, tools);
      if (last || (got.length && (r.data.pages ?? []).length && (r.data.pages ?? []).every((p: any) => p.ok !== false))) break;
    }
    // keep the pictures outside the throw-away folder
    const key = jiraKey(ctx.task) || ctx.task.source_ref || ctx.task.id;
    const keep = ensureDir(path.join(paths.projectDir(ctx.project.id), "reports", key, "screenshots"));
    for (const f of fs.readdirSync(keep)) fs.rmSync(path.join(keep, f), { force: true });
    const pngs = fs.existsSync(path.join(shots, OUT)) ? fs.readdirSync(path.join(shots, OUT)).filter((f) => f.endsWith(".png")) : [];
    for (const f of pngs) fs.copyFileSync(path.join(shots, OUT, f), path.join(keep, f));
    const at = (f?: string) => (f && pngs.includes(path.basename(f)) ? path.join(keep, path.basename(f)) : undefined);
    // 3.3 (C5): mobile only when the change needs it, never tablet
    const pages: Shot[] = (r.data.pages ?? []).map((p: any) => ({ name: p.name, route: p.route, state: p.state, criterion: p.criterion || undefined, expectText: p.expectText || undefined,
      desktop: p.ok !== false ? at(p.desktop) : undefined, mobile: p.ok !== false && mobileNeeded ? at(p.mobile) : undefined, note: p.note || undefined }))
      .filter((p: Shot) => p.desktop || p.mobile);
    // pictures the agent did not report still count – but never one it checked and REJECTED (20 Nov: two pictures of
    // error screens were marked bad by the agent, re-added here, and the capture counted as "taken")
    const rejected = new Set<string>();
    for (const p of (r.data.pages ?? []) as any[]) {
      if (p?.ok !== false) continue;
      for (const f of [p.desktop, p.mobile]) if (f) rejected.add(path.basename(String(f)));
      if (p.name) for (const k of ["desktop", "mobile"]) rejected.add(`${p.name}-${k}.png`);
    }
    // the agent said, in its problems, that the pictures do not show the change: none of them count
    const allBad = (r.data.problems ?? []).some((x: string) => /(do(es)?n['’]?t|do(es)? not|never|neither|none of them)\s+(show|render|display)[^.]{0,80}(change|changed|new|feature|ui)|error (state|screen)s? (instead|not)/i.test(String(x)));
    if (allBad) { for (const f of pngs) rejected.add(f); pages.splice(0); }
    for (const f of pngs) {
      if (rejected.has(f)) continue;
      if (pages.some((p) => p.desktop?.endsWith(f) || p.tablet?.endsWith(f) || p.mobile?.endsWith(f))) continue;
      const m = /^(.+)-(desktop|tablet|mobile|phone)\.png$/.exec(f);
      const v = viewOf(m?.[2]);
      // 3.3 (C5): no tablet pictures, no mobile ones the change doesn't need
      if (v === "tablet" || (v === "phone" && !mobileNeeded)) continue;
      const name = m?.[1] ?? f.replace(/\.png$/, "");
      let page = pages.find((p) => p.name === name);
      if (!page) { page = { name, route: "", state: "" }; pages.push(page); }
      if (v === "phone") page.mobile = path.join(keep, f); else page.desktop = path.join(keep, f);
    }
    // 3.3 (C5): at most MAX_SHOTS – the ones that name the criterion they prove first
    pages.sort((a, b) => Number(!!b.criterion) - Number(!!a.criterion));
    if (pages.length > MAX_SHOTS) pages.splice(MAX_SHOTS);
    const problems: string[] = (r.data.problems ?? []).filter(Boolean);
    // 3.3 (C5): a criterion whose text never showed got no picture – said, not hidden behind other pictures
    for (const m of missingShots(probeOutput)) if (!pages.some((p) => p.desktop?.endsWith(path.basename(m.file)) || p.mobile?.endsWith(path.basename(m.file))))
      problems.push(`No picture for ${path.basename(m.file).replace(/-(desktop|mobile)\.png$/, "")}: "${m.text}" never appeared on the screen`);
    // a renewed sign-in that failed before a later run: its classified cause and the backend's line (21 Nov)
    if (live?.lastProblem) problems.unshift(live.lastProblem.reason);
    // only the kept pictures leave this computer (Teams) and stay in the report folder
    const keptFiles = new Set(pages.flatMap((p) => [p.desktop, p.mobile]).filter(Boolean).map((f) => path.basename(f!)));
    for (const f of pngs) if (!keptFiles.has(f)) fs.rmSync(path.join(keep, f), { force: true });
    const shared = pages.length ? await shareInTeams(`${key} screenshots`, [...keptFiles].map((f) => ({ local: path.join(keep, f), name: f }))) : undefined;
    const reason = pages.length ? undefined : truncate(`${problems[0] ?? "no page could be captured"}${evidence ? ` – evidence from the last run: ${evidence}` : ""} (all runs: ${runsDir})`, 900);
    const probes = parseProbeLines(probeOutput);
    const probed = Object.keys(probes.controls).length || Object.keys(probes.overflow).length;
    return done({ taken: pages.length > 0, reason, pages, problems: pages.length ? problems : problems.slice(1), dir: keep, shareUrl: shared?.url, ...(probed ? { probes } : {}), ...(live ? { signedIn: live.localSession ? "local-session" as const : "real" as const } : {}) });
  }
}

/** 3.3 (C5): the pictures proof() could not take – "MISSING <file> <json text>" lines of a capture run. */
export function missingShots(out: string): { file: string; text: string }[] {
  const res: { file: string; text: string }[] = [];
  for (const m of String(out ?? "").matchAll(/^\s*MISSING\s+(\S+)\s+(.+)$/gm)) {
    let text = m[2].trim();
    try { text = JSON.parse(text); } catch { /* plain text */ }
    if (!res.some((x) => x.file === m[1])) res.push({ file: m[1], text });
  }
  return res;
}

/** The first concrete causes in a capture run's output: a browser error, the failed expectation and its locator, a server that did not start. */
export function captureEvidence(out: string): string {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const picks: string[] = [];
  const add = (l?: string) => { if (l && !picks.includes(l) && picks.length < 4) picks.push(truncate(l, 220)); };
  add(lines.find((l) => /^PAGEERROR\b/.test(l)));
  add(lines.find((l) => /Timed out waiting .*webServer|webServer.*(exited|error)|Error: Process from config\.webServer/i.test(l)));
  const err = lines.findIndex((l) => /^Error: /.test(l));
  if (err >= 0) { add(lines[err]); add(lines.slice(err + 1, err + 6).find((l) => /^Locator: /.test(l))); }
  add(lines.find((l) => /\b(5\d\d|INTERNAL_ERROR)\b/.test(l) && /(status|HTTP|INTERNAL_ERROR|api)/i.test(l)));
  add(lines.find((l) => /^UNSTUBBED\b/.test(l)));
  return picks.join(" · ");
}

/**
 * Error lines from a backend's log: each traceback's exception WITH where it happened (the last two code frames –
 * 20 Nov: only "AttributeError: 'AsyncOpenAI' object has no attribute 'decisions'" was kept, not the file and line),
 * and ERROR / CRITICAL log lines. Last 6.
 */
export function backendErrors(log: string): string[] {
  const out: string[] = [];
  let frames: string[] = [];
  for (const raw of log.split(/\r?\n/)) {
    const l = raw.trim();
    if (/^Traceback \(most recent call last\)/.test(l)) { frames = []; continue; }
    const fr = /^File "([^"]+)", line (\d+), in (\S+)/.exec(l);
    if (fr) { frames.push(`${fr[1].replace(/\\/g, "/").replace(/^.*?\/((?:app|src|lib|tests?)\/)/, "$1")}:${fr[2]} (${fr[3]})`); continue; }
    if (/^[\w.]+(Error|Exception|Exit|Interrupt|Failure)\b:?/.test(l) && !/^Traceback/.test(l)) {
      const where = frames.filter((f) => !/site-packages|dist-packages|\/lib\/python/i.test(f)).slice(-2);
      out.push(truncate(`${l}${where.length ? ` – at ${where.join(" ← ")}` : ""}`, 400));
      frames = [];
    // a log LEVEL, upper case (20 Nov: "error=$3" in a SQL statement was taken for an error)
    } else if (/(^|\s|\[)(ERROR|CRITICAL)(\]|:|\s)/.test(l) || /level=error|"level":\s*"error"|\[error\s*\]/i.test(l)) out.push(truncate(l, 300));
  }
  return [...new Set(out)].slice(-6);
}

/** Playwright's own pictures of the page at a failure (screenshot: only-on-failure), kept as run-<n>-failure-<i>.png. */
function keepFailurePictures(results: string, into: string, round: number): string[] {
  const found: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 4 || !fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name), depth + 1);
      else if (/\.png$/i.test(e.name)) found.push(path.join(d, e.name));
    }
  };
  walk(results, 0);
  return found.slice(0, 4).map((f, i) => { const to = path.join(into, `run-${round}-failure-${i + 1}.png`); try { fs.copyFileSync(f, to); } catch { /* best effort */ } return to; });
}

/** What matters in a capture run's output: errors, unstubbed calls, failures – not the progress lines. */
function capturedLines(out: string): string {
  const keep = out.split(/\r?\n/).filter((l) => /PAGEERROR|CONSOLE|UNSTUBBED|Error|error|failed|Timeout|timed out|expect|✘|›|passed|at .*capture\.spec/.test(l));
  return (keep.length ? keep : out.split(/\r?\n/).slice(-40)).slice(0, 120).join("\n");
}

/** The useful part of a failed build log (the error lines, not the progress output). */
function failingLines(out: string): string {
  const lines = out.split(/\r?\n/).filter((l) => /error|failed|cannot|can't|not found/i.test(l));
  return (lines.length ? lines : out.split(/\r?\n/).slice(-5)).slice(0, 4).join(" | ");
}

// ------------------------------------------------------------------ in the PR

/**
 * Push the screenshots to their own branch (pr-screenshots/<ticket>, never the task branch) and return the PR body
 * with a "Screenshots (mobile + desktop)" section – replacing the template's screenshot section when it has one.
 */
/**
 * Screenshots for a frontend PR, taken AFTER the owner approved raising it and BEFORE anything is pushed (19 Nov: "if the
 * user approves the PR, only then take screenshots"). Returns a pause when they could not be taken – nothing pushed, the
 * approval stays valid and the publish goes on by itself once the cause is solved ("resume", or the login sent in
 * Teams) – or undefined to go on. `part`: one repository of a two-repository ticket (its own folder and data).
 */
export async function screenshotsForPr(ctx: StepCtx, part?: Task, project?: ProjectConfig, when: "before" | "after" = "after"): Promise<{ status: "pause"; reason: string } | undefined> {
  const p = project ?? ctx.project;
  // 2.8: taken before the PR question (preview) or after your approval (the publish step) – only the wording differs
  const waits = when === "before" ? "Before I ask you about the PR, it waits for its screenshots" : "Approved – the PR waits only for its screenshots";
  const skipText = when === "before" ? "to go on without them" : "to raise the PR without them";
  const t = part ? getTask(part.id) ?? part : ctx.task;
  const { isFrontendProject } = await import("./steps.js");
  const { ensureProfile } = await import("./testProfile.js");
  if (!isFrontendProject(p) || !webApp(p) || screenshotsModeOf(t) === "skip") return undefined;
  const pctx: StepCtx = part ? { ...ctx, task: t, project: p, save: (x: Record<string, any>) => { mergeData(t.id, x); } } as StepCtx : ctx;
  try {
    const { groupMembers } = await import("./routing.js");
    for (const m of groupMembers(p)) await ensureProfile(m, ctx.agent);
    await captureScreenshots(pctx);
  } catch (e: any) { logger.warn("screenshots after approval failed", { item: t.id, error: e.message }); }
  const s: Screenshots | undefined = getTask(t.id)?.data.screenshots;
  const ref = t.source_ref ?? t.id;
  // 21 Nov (lessons): screenshots taken after a failed try prove what that failure taught about this repository
  if (s?.taken) { try { (await import("../brain/lessons.js")).verifyLessons(p, { source: ref, kinds: ["screenshots"] }); } catch { /* best effort */ } }
  if (s?.taken) { if (getTask(t.id)?.data.blocked?.reason?.match(/^(qa-login|screenshots)$/)) mergeData(t.id, { blocked: null }); if (getTask(t.id)?.data.shotRetries != null) mergeData(t.id, { shotRetries: null }); return undefined; }
  const login = liveLoginProblem(p, s);
  if (login) {
    // 21 Nov: keys are asked for only when a check proves them bad; otherwise the real cause is said and the PR tries
    // again by itself when waiting can solve it (throttling, a sign-in service that did not answer)
    // 21 Nov (lessons): the classified cause of the failed live sign-in is remembered in this repository's Brain
    if (s?.signIn?.cause) { try { (await import("../brain/lessons.js")).lessonFromScreenshots(p, { cause: s.signIn.cause, evidence: s.signIn.evidence, source: ref }); } catch { /* best effort */ } }
    const decision = await askForLogin(p, login, ref, s?.signIn);
    if (decision.askedForKeys) {
      // 2.8: an SSO profile is remembered on the pause – autoResume continues by itself once "aws sso login" was run
      const b = { reason: "qa-login", why: login, at: new Date().toISOString(), ...(decision.sso ? { ssoProfile: decision.sso } : {}) };
      mergeData(t.id, { blocked: b });
      if (part) ctx.save({ blocked: b });   // the lead waits at its publish – the login reply resumes it
      return { status: "pause", reason: `${waits}: fresh cloud keys are needed (asked in Teams – ${decision.keys && ["expired", "invalid"].includes(decision.keys.state) ? `checked: ${decision.keys.evidence}` : `the backend's log: ${decision.evidence ?? "–"}`}). Nothing is pushed yet.\n${login}` };
    }
    const { retryAfterFor, CAUSE_TEXT } = await import("./cloudKeys.js");
    // the try count lives outside data.blocked: a resume clears the pause marker (autoResume), the count must survive
    // it or every retry would start the back-off again and never end
    const prevTries = getTask(t.id)?.data.shotRetries;
    const attempt = typeof prevTries === "number" ? prevTries + 1 : 0;
    const retryAfter = retryAfterFor(decision.cause, attempt);
    mergeData(t.id, { shotRetries: attempt });
    const why = truncate(`the live sign-in failed – ${CAUSE_TEXT[decision.cause]}${decision.evidence ? ` (evidence: "${decision.evidence}")` : ""}; cloud keys: ${decision.keys ? `${decision.keys.state} – ${decision.keys.evidence}` : "not checked"}`, 600);
    const blocked = { reason: "screenshots", why, cause: decision.cause, at: new Date().toISOString(), ...(retryAfter ? { retryAfter, retries: attempt } : {}) };
    mergeData(t.id, { blocked });
    if (part) ctx.save({ blocked });
    return { status: "pause", reason: `${waits}: ${why}.\n${retryAfter ? `I try again by myself after ${new Date(retryAfter).toLocaleTimeString()}. ` : ""}Nothing is pushed yet. Reply "resume ${ctx.task.source_ref ?? ref}" to try again now, or "skip screenshots ${ref}" ${skipText} (or "use test data for the screenshots of ${ref}").` };
  }
  const why = truncate([s?.reason, ...(s?.problems ?? [])].filter(Boolean).join(" · ") || "no page could be captured", 400);
  // 3.5.3 (L39): any screenshot pause names the backend's SSO profile when its sign-in is not working now, so
  // "aws sso login" resumes the work by itself – not only the pause that asked for keys
  const sso = await expiredSsoProfile(p);
  const fallback = { reason: "screenshots", why, at: new Date().toISOString(), ...(sso ? { ssoProfile: sso } : {}) };
  mergeData(t.id, { blocked: fallback });
  if (part) ctx.save({ blocked: fallback });
  return { status: "pause", reason: `${waits}, which could not be taken: ${why}\nNothing is pushed yet. Reply "resume ${ctx.task.source_ref ?? ref}" to try again, or "skip screenshots ${ref}" ${skipText}.` };
}

/** 3.5.3 (L39): the frontend's backend SSO profile when its sign-in does not work right now, else undefined. Never throws. */
export async function expiredSsoProfile(frontend: ProjectConfig): Promise<string | undefined> {
  try {
    const { backendOf, backendEnv } = await import("./localStack.js");
    const { ssoProfileOf } = await import("./ssoKeys.js");
    const { ssoSignedInNow } = await import("./autoResume.js");
    const backend = backendOf(frontend);
    const profile = backend ? ssoProfileOf(backendEnv(backend)) : undefined;
    return profile && !ssoSignedInNow(profile) ? profile : undefined;
  } catch { return undefined; }
}

/**
 * An OPEN frontend PR gets fresh screenshots in its description – after a fix was pushed to it (19 Nov: PR #110 went out
 * before screenshots worked, and a later fix left it without them). Same capture and same branch rule as a new PR.
 * Returns whether the description now has them. Never throws.
 */
export async function refreshPrScreenshots(ctx: StepCtx, repo: string, num: number): Promise<Screenshots | undefined> {
  try {
    const gh = (await import("../connectors/registry.js")).clients.github();
    if (!gh?.getPr || !gh.updatePr || !webApp(ctx.project)) return undefined;
    const pr: any = await gh.getPr(repo, num);
    const item = getTask(ctx.task.id) ?? ctx.task;
    const wt = ctx.task.worktree;
    // 20 Nov: in a fix job the start point is the PR head BEFORE the fix, so the screenshot agent saw only the fix's diff,
    // and the result was saved on the job while the PR text was built from the ticket – the description could keep the
    // old "could not be taken". Now: the WHOLE PR's change (from where its branch left the base) and the ticket's plan,
    // and the result is saved on the ticket the PR description is built from.
    let base: string | undefined = ctx.task.data?.baseSha;
    const baseRef = pr?.base?.ref ?? pr?.baseRef ?? ctx.task.data?.prInfo?.baseRef ?? item.data?.stackBase?.branch ?? ctx.project.github?.baseBranch;
    if (wt && baseRef) { try { const b = G.resolveBase(ctx.project.local.path, baseRef); base = G.git(wt, ["merge-base", "HEAD", b.sha], { allowFail: true }).trim() || base; } catch { /* keep */ } }
    const data = { ...item.data, ...ctx.task.data, plan: ctx.task.data?.plan ?? item.data?.plan, requirements: ctx.task.data?.requirements ?? item.data?.requirements, leadId: item.data?.leadId, baseSha: base, changedFiles: undefined, screenshots: item.data?.screenshots };
    const shotCtx: StepCtx = { ...ctx, task: { ...ctx.task, data } } as StepCtx;
    shotCtx.save = (patch) => { mergeData(item.id, patch); shotCtx.task = { ...shotCtx.task, data: { ...shotCtx.task.data, ...patch } }; return shotCtx.task; };
    const s = await captureScreenshots(shotCtx);
    if (!s?.taken) {
      audit("service", "screenshots.refresh_failed", ctx.task.id, { repo, num, reason: s?.reason });
      // 2.8 (KAN-90, 28 Nov): never silently – a sign-in problem asks you (SSO login / keys / "use test data"), any other
      // cause is said; the PR keeps its earlier pictures (fake answers never replace live ones without your word)
      const ref = item.source_ref ?? item.id;
      const login = liveLoginProblem(ctx.project, s);
      if (login) await askForLogin(ctx.project, login, ref, s?.signIn).catch(() => undefined);
      else await notify({ kind: "info", taskId: item.id, taskRef: ref, dedupeKey: `shots-refresh-failed:${item.id}:${num}:${String(s?.reason ?? "").slice(0, 40)}`,
        title: `🖼️ ${ref}: the screenshots on PR #${num} could not be refreshed`,
        body: `${truncate(s?.reason ?? "no page could be captured", 400)}\nThe PR keeps its earlier pictures. Say "retake screenshots ${ref}" to try again, or "use test data for the screenshots of ${ref}".` }).catch(() => {});
      return s;
    }
    const body = withScreenshots(getTask(item.id) ?? item, ctx.project, String(pr?.body ?? ""), gh.gitAuthHeader());
    await gh.updatePr(repo, num, { body });
    audit("service", "screenshots.pr_updated", ctx.task.id, { repo, num, pages: s.pages.length });
    return s;
  } catch (e: any) { logger.warn("screenshots not refreshed on the PR", { repo, num, error: e.message }); return undefined; }
}

/**
 * The pr_screenshots job: an OPEN frontend PR whose description has no real screenshots (taken before a login existed,
 * or a capture failed) gets them now – the PR's head in a folder of its own, the live local app with the plugin's test
 * account, the pictures on the screenshot branch and in the description. Started when test credentials arrive in Teams
 * and by "screenshots <ref>". Nothing is pushed to the PR's branch.
 */
export async function prScreenshotsStep(ctx: StepCtx): Promise<StepResult> {
  const item = getTask(ctx.task.id) ?? ctx.task;
  const { prOf, jobFolderId } = await import("./steps/common.js");
  const pr = prOf(item, ctx.project);
  const gh = (await import("../connectors/registry.js")).clients.github();
  if (!pr || !gh) return { status: "done", note: "no open PR here" } as StepResult;
  if (!webApp(ctx.project)) return { status: "done", note: "not a web app – no screenshots" } as StepResult;
  const repo = ctx.project.local.path;
  const info: any = await gh.getPr?.(pr.repo, pr.num);
  const head = info?.head?.ref ?? info?.headRef ?? item.branch;
  if (!head) return { status: "fail", reason: "the PR's branch is unknown" };
  const ref = `refs/aiw/shots/${pr.num}`;
  G.git(repo, ["fetch", "--quiet", "--force", G.remoteUrl(pr.repo), `+refs/heads/${head}:${ref}`], { extraHeader: gh.gitAuthHeader() });
  const sha = G.git(repo, ["rev-parse", ref]).trim();
  const wt = path.join(paths.worktrees(), ctx.project.id, jobFolderId(item.id, "shots", pr.num));
  try { if (fs.existsSync(wt)) G.removeWorktree(repo, wt); } catch { /* fresh below */ }
  fs.rmSync(wt, { recursive: true, force: true });
  G.git(repo, ["worktree", "add", "--detach", wt, sha]);
  try {
    const s = await refreshPrScreenshots({ ...ctx, task: { ...ctx.task, worktree: wt } } as StepCtx, pr.repo, pr.num);
    const key = item.source_ref ?? item.id;
    if (s?.taken && !liveLoginProblem(ctx.project, s)) {
      mergeData(item.id, { blocked: null });
      await notify({ kind: "info", taskId: item.id, taskRef: key, dedupeKey: `pr-shots:${item.id}:${sha}`, title: `📸 Screenshots added to PR #${pr.num} – ${key}`,
        body: `${s.pages.length} picture(s) – each proving an acceptance criterion – in the PR description.${s.shareUrl ? `\n👀 ${s.shareUrl}` : ""}`, url: pr.url }).catch(() => {});
      return { status: "done", note: `${s.pages.length} page(s) added to PR #${pr.num}` } as StepResult;
    }
    const login = liveLoginProblem(ctx.project, s);
    if (login) {
      const decision = await askForLogin(ctx.project, login, undefined, s?.signIn);
      return { status: "done", note: decision.askedForKeys ? `waiting for fresh cloud keys: ${login}` : `the live sign-in failed (${decision.cause}) – not a key problem: ${truncate(login, 300)}` } as StepResult;
    }
    await notify({ kind: "failed", taskId: item.id, taskRef: key, dedupeKey: `pr-shots-failed:${item.id}:${sha}`, title: `⚠️ Screenshots for PR #${pr.num} could not be taken – ${key}`,
      body: `${s?.reason ?? "unknown reason"}\nSay "screenshots ${key}" to try again.`, url: pr.url }).catch(() => {});
    return { status: "done", note: `not taken: ${truncate(s?.reason ?? "unknown", 200)}` } as StepResult;
  } finally {
    try { G.removeWorktree(repo, wt); } catch { /* best effort */ }
    fs.rmSync(wt, { recursive: true, force: true });
  }
}

/** Open frontend PRs whose description has no real screenshots yet – each gets a pr_screenshots job (not twice). */
export function queueMissingPrScreenshots(reason: string, only?: string): string[] {
  const started: string[] = [];
  for (const t of listTasks({ states: ["PR_OPEN"] })) {
    if (only && t.id !== only) continue;
    if (partsOf(t.id).length) continue;                     // a two-repo ticket: its frontend PART owns the PR
    const project = getProject(t.project_id);
    if (!project || !webApp(project)) continue;
    const s: Screenshots | undefined = t.data?.screenshots;
    if (!only && s?.taken && !liveLoginProblem(project, s)) continue;   // named: taken again on request
    const busy = db().prepare("SELECT 1 FROM jobs WHERE item_id=? AND type='screenshots' AND state IN ('queued','running','waiting')").get(t.id);
    if (busy) continue;
    createJob({ itemId: t.id, type: "screenshots", recipe: "pr_screenshots", priority: 3, data: { reason } });
    audit("service", "screenshots.queued", t.id, { reason });
    started.push(t.source_ref ?? t.id);
  }
  return started;
}

/** The plugin's screenshot branch of an item is deleted (PR merged or the ticket dropped). Best effort, never throws. */
export async function removeScreenshotBranch(task: Task, project: ProjectConfig): Promise<void> {
  const branch: string | undefined = task.data?.screenshotsBranch;
  if (!branch || !project.github?.repo) return;
  try {
    const gh = (await import("../connectors/registry.js")).clients.github();
    if (!gh?.gitAuthHeader) return;
    const removed = G.deleteScreenshotBranch(project.local.path, project.github.repo, branch, gh.gitAuthHeader());
    mergeData(task.id, { screenshotsBranch: null });
    audit("service", "screenshots.branch_removed", task.id, { branch, removed });
  } catch (e: any) { logger.warn("screenshot branch not removed", { branch, error: e.message }); }
}

export function withScreenshots(task: Task, project: ProjectConfig, body: string, authHeader: string): string {
  const s: Screenshots | undefined = task.data.screenshots;
  if (!s || !project.github?.repo) return body;
  const repo = project.github.repo;
  let section: string;
  // 21 Nov: pictures on fake API answers go into a PR only when it goes out without live ones (skipped on request, or
  // no backend to run), each labelled as test data – never as if they showed the live app
  const stubsAllowed = !!s.stubbed && s.pages.length > 0 && (s.taken || !!task.data.screenshotsWaived);
  if (!s.taken && !stubsAllowed) {
    section = task.data.screenshotsWaived ? `Skipped on request (${task.data.screenshotsWaived.by}). Automatic capture did not work: ${s.reason ?? "unknown reason"}.` : `Could not be taken automatically: ${s.reason ?? "unknown reason"}. Please add them by hand.`;
  } else {
    const key = jiraKey(task) || task.source_ref || task.id;
    const branch = `pr-screenshots/${key}`;
    const files = s.pages.flatMap((p) => [p.desktop, p.mobile]).filter((f): f is string => !!f && fs.existsSync(f));
    try {
      G.pushFilesToBranch(project.local.path, repo, branch, files.map((f) => ({ path: `${key}/${path.basename(f)}`, local: f })), `Screenshots for ${key}`, authHeader);
      mergeData(task.id, { screenshotsBranch: branch });          // removed again when the PR is merged or dropped
    } catch (e: any) {
      section = `Could not be uploaded: ${truncate(e.message, 200)}. They are saved locally in ${s.dir}.`;
      return replaceSection(body, section);
    }
    const url = (f: string) => `https://github.com/${repo}/blob/${branch}/${key}/${encodeURIComponent(path.basename(f))}?raw=true`;
    const label = s.stubbed ? ` – ${STUB_LABEL}` : "";
    // 3.3 (C5): one picture per criterion it proves (at most MAX_SHOTS), desktop – a mobile column only when one was taken
    section = s.pages.slice(0, MAX_SHOTS).map((p) => [
      `${p.criterion ? `**${p.criterion}** – ${p.state || p.name}` : `**${p.name}**${p.state ? ` – ${p.state}` : ""}`}${p.route ? ` (\`${p.route}\`)` : ""}${label}`,
      "",
      ...(p.mobile
        ? ["| Desktop | Mobile |", "|---|---|", `| ${p.desktop ? `<img src="${url(p.desktop)}" width="620" alt="${p.name} desktop">` : "–"} | <img src="${url(p.mobile)}" width="260" alt="${p.name} mobile"> |`]
        : [p.desktop ? `<img src="${url(p.desktop)}" width="820" alt="${p.name}">` : "–"]),
    ].join("\n")).join("\n\n");
    if (s.signedIn === "local-session") section += "\n\n_Signed in with a local session on a local copy of the app – the sign-in screen is not part of this change._";
    if (s.stubbed) section = `${!s.taken && task.data.screenshotsWaived ? `Live screenshots skipped on request (${task.data.screenshotsWaived.by}): ${s.reason ?? "the live app could not be used"}.\n\n` : ""}⚠️ These pictures use ${STUB_LABEL} (fake API answers).\n\n${section}`;
    if (s.problems.length) section += `\n\nNot captured: ${s.problems.join("; ")}`;
    // 21 Nov (C2): the design check ran – each Figma frame beside the app, and what still differs (if anything)
    const dc = task.data.designCheck;
    if (dc?.ran && (dc.frames ?? []).length) {
      const shot = s.pages.find((p) => p.desktop && fs.existsSync(p.desktop));
      const left = (dc.differences ?? []).filter((d: any) => d.severity !== "minor");
      section += `\n\n#### Design vs app\n| Figma | App |\n|---|---|\n${(dc.frames as any[]).slice(0, 3).map((f, i) => `| [${f.name}](https://www.figma.com/design/${f.fileKey}/?node-id=${String(f.nodeId).replace(":", "-")}) | ${i === 0 && shot ? `<img src="${url(shot.desktop!)}" width="420" alt="${shot.name} desktop">` : "(above)"} |`).join("\n")}`
        + `\n\n${left.length ? `Still different${task.data.designAccepted ? ` (accepted by ${task.data.designAccepted.by})` : ""}: ${left.slice(0, 5).map((d: any) => `${d.area} – expected ${d.expected}, shows ${d.actual}`).join("; ")}` : "Matches the design."}`;
    }
  }
  return replaceSection(body, section);
}

/** The label every picture taken on fake API answers carries in a PR. */
export const STUB_LABEL = "test data – not the live app";

function replaceSection(body: string, content: string): string {
  const head = /^(#{2,3})\s*Screenshots?\b.*$/im.exec(body);
  if (!head) return `${body.trimEnd()}\n\n## Screenshots (mobile + desktop)\n\n${content}\n`;
  const level = head[1].length;
  const start = head.index + head[0].length;
  const rest = body.slice(start);
  const next = new RegExp(`^#{1,${level}}\\s|^---\\s*$`, "m").exec(rest);
  const end = next ? start + next.index : body.length;
  return `${body.slice(0, start)}\n\n${content}\n\n${body.slice(end).replace(/^\n+/, "")}`;
}
