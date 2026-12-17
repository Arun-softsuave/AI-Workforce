/**
 * 1.3 F3 – live verification with BOTH branches running. Before a PR, the frontend change is built and run against the
 * backend it will really meet (the same ticket's backend part, else a related ticket's branch or PR in the paired
 * repository, else that ticket's own PR, else the base branch – the pairing is recorded), on a temporary database and
 * spare ports (liveStackFor / startBackend – the user's own ports and databases are never used).
 *
 * The `e2e-verifier` agent writes one Playwright test per acceptance criterion that INTERACTS (click, type, save). Every
 * test uses a fixed helper written by the plugin (LIVE_HELPER) that logs:
 *   LIVE BEGIN|PASS|FAIL|ALLOW <id> …     the check's own start, result and the error answers it expects
 *   NET <method> <url> <status>           every API request of the page and its answer (0 = no answer)
 *   READBACK ok|fail <status> <path> …    an API read with the same session that must show the change
 *   PAGEERROR <message>                   a browser error
 * The verdict is code, not the agent: from these lines, every saving request must reach a route the backend declares –
 * and the route its diff changed, when it changed one for that resource – no unexpected 4xx/5xx, no browser error, and
 * a read-back that shows the change. Failures go back to the implementer (at most MAX_LIVE_ROUNDS rounds). When the live
 * stack cannot start, data.liveVerify says why (classified sign-in cause) and no criterion is proven by it.
 *
 * data.liveVerify = { ran, ok, skipped?, cause?, pairing?, checks[], at }:
 *   ran:false ok:true  skipped – live verification does not apply (no web app, no criterion, no backend paired)
 *   ran:false ok:false cause   – it applies but could not run (stack, sign-in, memory, build); criteria stay unverified
 *   ran:true                   – ok is true only when every check passed
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { getProject, type ProjectConfig } from "../../core/config.js";
import { paths, ensureDir } from "../../core/paths.js";
import { audit } from "../../core/db.js";
import { truncate } from "../../core/util.js";
import { logger } from "../../core/log.js";
import * as G from "../../git/git.js";
import { cachedPass, rememberPass } from "../../git/cmdCache.js";
import { untrusted } from "../../agents/runner.js";
import { getTask, partsOf, jiraKey, type Task } from "../tasks.js";
import { webApp, withBuiltApp, writeAppConfig, SETTLE_FILE, SETTLE_HELPER, captureEvidence, backendErrors, type BuiltApp } from "../screenshots.js";
import { liveStackFor, backendOf, withBrowserLock, LIVE_INSTRUCTIONS, type Live, type LiveFailure } from "../localStack.js";
import { classifySignIn, CAUSE_TEXT } from "../cloudKeys.js";
import { scanRepo, changedRoutes, diffHunks, pathsMatch, resourceOf, MUTATING, type Route, type HttpMethod } from "../contractScan.js";
import type { Evidence } from "../evidence.js";
import { relatedAcross, type RelatedHit } from "../overlap.js";
import type { PrTarget } from "../targets.js";
import { machine, GB } from "../machine.js";
import type { StepCtx, StepResult } from "../steps.js";

export const MAX_LIVE_ROUNDS = 2;
/** At most this many checks per run (one per criterion). */
export const MAX_LIVE_CHECKS = 8;
/** Low memory: try again later at most this many times (10 minutes apart), then record that it could not run. */
const MAX_MEMORY_WAITS = 6;

// ------------------------------------------------------------------ the data written on the item

export interface NetEntry { method: string; url: string; status: number }
export interface LiveCheck { criterion: string; path: string; ok: boolean; detail: string; net: NetEntry[]; readBack?: { path: string; ok: boolean; detail: string } }
export interface LivePairing { frontendSha: string; backendProject?: string; backendSha?: string; how: "part" | "related" | "ticket_pr" | "base" }
export interface LiveVerify { ran: boolean; ok: boolean; skipped?: string; cause?: string; pairing?: LivePairing; checks: LiveCheck[]; at: string; /** 2.2 (D5, bug #6): the database and backend port the run used */ db?: string; ports?: { backend?: number } }

/** The checks as `live` evidence for the criteria (F2): one per criterion, ok only when the check passed. */
export function liveEvidence(lv: LiveVerify | undefined): { criterion: string; evidence: Evidence }[] {
  if (!lv?.ran) return [];
  return (lv.checks ?? []).map((c) => ({ criterion: c.criterion, evidence: { kind: "live", ref: `live:${c.path || c.criterion}`, ok: !!c.ok, detail: truncate(c.detail, 400) } }));
}

// ------------------------------------------------------------------ which checks

export interface WantedCheck { id: string; criterion: string; path: string }

/**
 * The checks to run: the plan's criteriaMap entries that have a live click path; without a criteriaMap, every acceptance
 * criterion (the agent derives the click path from its text and may skip one that has no UI).
 */
export function liveChecksFor(task: { data: Record<string, any> }): WantedCheck[] {
  const d = task.data ?? {};
  const map: any[] = Array.isArray(d.plan?.criteriaMap) ? d.plan.criteriaMap : [];
  let list: { criterion: string; path: string }[];
  // 3.7 (G-08): the ticket map's use-case and screen rows are walked first – the use case end to end, as the ticket tells it
  const rows: any[] = Array.isArray(d.rtm?.rows) ? d.rtm.rows.filter((r: any) => !r?.outOfScope && (r?.kind === "use_case" || r?.kind === "ui")) : [];
  const fromMap = rows.map((r) => ({ criterion: `${r.id} ${String(r.text ?? "").trim()}${Array.isArray(r.criteria) && r.criteria.length ? ` – ${r.criteria.join("; ")}` : ""}`, path: "" }));
  if (fromMap.length) {
    const live = map.filter((m) => m && typeof m.live === "string" && m.live.trim()).map((m) => ({ criterion: String(m.criterion ?? "").trim(), path: String(m.live).trim() }));
    list = [...fromMap, ...live];
  } else if (map.length) {
    list = map.filter((m) => m && typeof m.live === "string" && m.live.trim()).map((m) => ({ criterion: String(m.criterion ?? "").trim(), path: String(m.live).trim() }));
  } else {
    const crit: unknown[] = Array.isArray(d.criteria) && d.criteria.length ? d.criteria.map((c: any) => (typeof c === "string" ? c : c?.text)) : (d.requirements?.acceptanceCriteria ?? []);
    list = crit.map((c) => String(c ?? "").trim()).filter(Boolean).map((criterion) => ({ criterion, path: "" }));
  }
  return list.filter((x) => x.criterion).slice(0, MAX_LIVE_CHECKS).map((x, i) => ({ id: `C${i + 1}`, ...x }));
}

// ------------------------------------------------------------------ which backend (1.3 F3: never "the first other part")

export interface BackendPairing {
  backend: ProjectConfig;
  sha: string;
  how: LivePairing["how"];
  /** a folder that has `sha` checked out already (a part's or the related ticket's worktree) */
  dir?: string;
  /** where that change left its base (for the diff's changed routes); none for the base branch itself */
  baseSha?: string;
  /** in plain words, for notes and reports */
  note: string;
}

export interface PairingDeps {
  related?: (task: Task) => RelatedHit[] | Promise<RelatedHit[]>;
  ticketPrs?: (key: string) => Promise<PrTarget[]>;
  prHead?: (backend: ProjectConfig, num: number) => string;
  baseSha?: (backend: ProjectConfig) => string;
}

const defaultPrHead = async (backend: ProjectConfig, num: number): Promise<string> => {
  const gh = (await import("../../connectors/registry.js")).clients.github();
  return G.fetchPrHead(backend.local.path, backend.github!.repo, num, gh?.gitAuthHeader?.());
};
const okWt = (wt?: string | null): wt is string => !!wt && fs.existsSync(wt);

/**
 * The backend this frontend change is verified against, in this order:
 *   part       the same ticket's backend part (a two-repository ticket) – the backendOf-matched repository's worktree
 *   related    a related ticket in the paired backend repository (overlap.relatedAcross): its folder, else its PR head,
 *              else its branch
 *   ticket_pr  this ticket's own PR in the backend repository
 *   base       the backend's base branch
 * Undefined when no backend is paired with this frontend.
 */
export async function backendPairing(task: Task, frontend: ProjectConfig, deps: PairingDeps = {}): Promise<BackendPairing | undefined> {
  const backend = backendOf(frontend);
  if (!backend) return undefined;
  const lead = task.data?.leadId ? getTask(task.data.leadId) : (task.playbook === "dev-lead" || task.playbook === "dev-claude") ? task : undefined;
  // 1. the same ticket's backend part
  if (lead) {
    const part = partsOf(lead.id).find((p) => p.id !== task.id && p.project_id === backend.id && okWt(p.worktree));
    if (part) return { backend, sha: G.headSha(part.worktree!), how: "part", dir: part.worktree!, baseSha: part.data?.baseSha, note: `${backend.id} part of this ticket (${part.branch ?? "its branch"})` };
  }
  const prHead = async (num: number) => (deps.prHead ? deps.prHead(backend, num) : defaultPrHead(backend, num));
  const ticketPrs = async (key: string) => {
    try { return deps.ticketPrs ? await deps.ticketPrs(key) : await (await import("../targets.js")).findTicketPrs(key); } catch { return []; }
  };
  // 2. a related ticket in the backend repository (1.3 F1)
  let hits: RelatedHit[] = [];
  try { hits = deps.related ? await deps.related(task) : relatedAcross(task); } catch (e: any) { logger.warn("live verify: related tickets not read", { item: task.id, error: e.message }); }
  for (const hit of hits.filter((h) => h.projectId === backend.id)) {
    if (okWt(hit.worktree) && G.isGitRepo(hit.worktree)) return { backend, sha: G.headSha(hit.worktree), how: "related", dir: hit.worktree, baseSha: hit.baseSha, note: `${hit.ref} (related ticket, its folder)` };
    const num = hit.pr?.number ?? (await ticketPrs(hit.key)).find((p) => p.project.id === backend.id)?.num;
    if (num && backend.github?.repo) {
      try { return { backend, sha: await prHead(num), how: "related", baseSha: hit.baseSha, note: `${hit.ref} (related ticket, PR #${num})` }; } catch { /* offline: its branch */ }
    }
    if (hit.branch && G.isGitRepo(backend.local.path) && G.branchExists(backend.local.path, hit.branch)) {
      return { backend, sha: G.git(backend.local.path, ["rev-parse", hit.branch]).trim(), how: "related", baseSha: hit.baseSha, note: `${hit.ref} (related ticket, branch ${hit.branch})` };
    }
  }
  // 3. this ticket's own PR in the backend repository
  const key = String(task.data?.ticket?.key ?? task.source_ref ?? "").split("@")[0];
  if (key) {
    const pr = (await ticketPrs(key)).find((p) => p.project.id === backend.id);
    if (pr && backend.github?.repo) {
      try { return { backend, sha: await prHead(pr.num), how: "ticket_pr", note: `${key}'s PR #${pr.num} in ${backend.id}` }; } catch { /* the base below */ }
    }
  }
  // 4. the base branch
  const branch = backend.github?.baseBranch ?? "main";
  const sha = deps.baseSha ? deps.baseSha(backend) : G.resolveBase(backend.local.path, branch).sha;
  return { backend, sha, how: "base", note: `${backend.id} base branch (${branch})` };
}

// ------------------------------------------------------------------ the fixed helper (next to the screenshots' settle helper)

export const LIVE_DIR = ".aiw-shots";
export const LIVE_SPEC = `${LIVE_DIR}/live.spec.ts`;
export const LIVE_FILE = `${LIVE_DIR}/live.ts`;
export const LIVE_HELPER = `// Temporary – written by AI Workforce for the live check (removed afterwards, never committed). Do not edit.
import type { Page } from "@playwright/test";

const API = process.env.AIW_API || "";
const skip = (url: string) => /\\/_next\\/|[?&]_rsc=|\\.(js|css|map|png|jpe?g|svg|ico|woff2?)(\\?|$)/i.test(url);

/** Log every API request of this page with its answer (NET), and every browser error (PAGEERROR). */
function watch(page: Page): void {
  page.on("pageerror", (e) => console.log("PAGEERROR " + String(e && e.message || e).split("\\n")[0].slice(0, 300)));
  page.on("response", (r) => {
    const q = r.request();
    if (!["fetch", "xhr"].includes(q.resourceType()) || skip(q.url())) return;
    console.log("NET " + q.method() + " " + q.url() + " " + r.status());
  });
  page.on("requestfailed", (q) => {
    if (!["fetch", "xhr"].includes(q.resourceType()) || skip(q.url())) return;
    if (/ABORTED|cancel/i.test((q.failure() || {}).errorText || "")) return;   // a request the page itself cancelled (navigation)
    console.log("NET " + q.method() + " " + q.url() + " 0");
  });
}

/** One check: logs its start and its result. Put every step of the check inside fn. */
export async function check(page: Page, id: string, fn: () => Promise<void>): Promise<void> {
  console.log("LIVE BEGIN " + id);
  watch(page);
  try {
    await fn();
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    console.log("LIVE PASS " + id);
  } catch (e: any) {
    console.log("LIVE FAIL " + id + " " + String(e && e.message || e).split("\\n")[0].slice(0, 300));
    throw e;
  }
}

/** An error answer that IS the expected behaviour of this check (e.g. a validation error) – say it before it happens. */
export function allow(id: string, ...statuses: number[]): void {
  for (const s of statuses) console.log("LIVE ALLOW " + id + " " + s);
}

/**
 * Read from the API with the same session and check the answer shows the change (a text or a pattern, e.g. the reason
 * you typed, or the new history entry). Returns true/false – never throws. The path is under the API base URL.
 */
export async function readBack(page: Page, apiPath: string, expected: string | RegExp): Promise<boolean> {
  let url = apiPath;
  if (!/^https?:/i.test(apiPath)) {
    const base = new URL(API || page.url());
    const p = apiPath.startsWith("/") ? apiPath : "/" + apiPath;
    const prefix = !API ? "" : base.pathname.replace(/\\/$/, "");
    url = base.origin + (prefix && p.startsWith(prefix + "/") ? p : prefix + p);
  }
  const headers: Record<string, string> = process.env.E2E_ACCESS_TOKEN ? { Authorization: "Bearer " + process.env.E2E_ACCESS_TOKEN } : {};
  let status = 0;
  let text = "";
  try {
    const r = await page.request.get(url, { headers });
    status = r.status();
    text = await r.text();
  } catch (e: any) { text = String(e && e.message || e); }
  const found = typeof expected === "string" ? text.includes(expected) : expected.test(text);
  const ok = status >= 200 && status < 300 && found;
  const shown = typeof expected === "string" ? expected : String(expected);
  console.log("READBACK " + (ok ? "ok" : "fail") + " " + status + " " + apiPath + " " + JSON.stringify({ expected: shown.slice(0, 80), answer: text.replace(/\\s+/g, " ").slice(0, 200) }));
  return ok;
}
`;

// ------------------------------------------------------------------ reading the run's output

export interface LiveLog { pass: boolean; fail?: string; net: NetEntry[]; readBack: { ok: boolean; status: number; path: string; detail: string }[]; allow: number[]; pageErrors: string[] }

/** The helper's lines, per check id (lines before the first LIVE BEGIN belong to no check). */
export function parseLiveLog(output: string): Record<string, LiveLog> {
  const out: Record<string, LiveLog> = {};
  let cur: LiveLog | undefined;
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    let m = /\bLIVE (BEGIN|PASS|FAIL|ALLOW) (\S+)(?: (.*))?$/.exec(raw);
    if (m) {
      const id = m[2];
      if (m[1] === "BEGIN") { cur = out[id] = out[id] ?? { pass: false, net: [], readBack: [], allow: [], pageErrors: [] }; continue; }
      const c = out[id] ?? (out[id] = { pass: false, net: [], readBack: [], allow: [], pageErrors: [] });
      if (m[1] === "PASS") c.pass = true;
      else if (m[1] === "FAIL") { c.pass = false; c.fail = truncate((m[3] ?? "").trim() || "failed", 300); }
      else { const n = Number(m[3]); if (Number.isFinite(n) && !c.allow.includes(n)) c.allow.push(n); }
      continue;
    }
    if (!cur) continue;
    m = /\bNET (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+) (\d{1,3})\b/.exec(raw);
    if (m) { cur.net.push({ method: m[1], url: m[2], status: Number(m[3]) }); continue; }
    m = /\bREADBACK (ok|fail) (\d{1,3}) (\S+)(?: (.*))?$/.exec(raw);
    if (m) { cur.readBack.push({ ok: m[1] === "ok", status: Number(m[2]), path: m[3], detail: truncate((m[4] ?? "").trim(), 300) }); continue; }
    m = /\bPAGEERROR (.+)$/.exec(raw);
    if (m && cur.pageErrors.length < 5) cur.pageErrors.push(truncate(m[1].trim(), 200));
  }
  return out;
}

/** What the backend offers: its routes (with the API prefixes from its code) and the routes its diff changed. */
export interface BackendSurface { label: string; routes: Route[]; prefixes: string[]; changed: Route[] }

const methodOk = (call: string, route: HttpMethod) => call === route || route === "ANY";
const urlPath = (url: string): string => { try { return new URL(url).pathname; } catch { return url.split(/[?#]/)[0]; } };
const refOf = (s: BackendSurface, r: Route) => `${s.label}:${r.file}:${r.line}`;

/**
 * Is this request one to the API? A request to the backend's origin, or under the API path the app uses (a frontend
 * that proxies its API through its own origin) – not page loads, analytics or framework requests.
 */
export function apiMatcher(apiBase: string | undefined): (url: string) => boolean {
  let origin = "", prefix = "";
  try { const u = new URL(String(apiBase ?? "")); origin = u.origin; prefix = u.pathname.replace(/\/$/, ""); } catch { /* none known */ }
  return (url: string) => {
    let u: URL;
    try { u = new URL(url); } catch { return false; }
    if (origin && u.origin === origin) return true;
    return !!prefix && (u.pathname === prefix || u.pathname.startsWith(`${prefix}/`));
  };
}

/** A saving request checked against the backend's code: no route, or not the route the backend change is on. */
export function routeProblem(n: NetEntry, be: BackendSurface): string | undefined {
  if (!be.routes.length) return undefined;                              // nothing known about the backend: no claim
  const p = urlPath(n.url);
  const hits = be.routes.filter((r) => pathsMatch(p, r.path, be.prefixes) && methodOk(n.method, r.method));
  if (!hits.length) {
    const other = be.routes.find((r) => pathsMatch(p, r.path, be.prefixes));
    return other ? `${n.method} ${p} – the backend has only ${other.method} ${other.path} there (${refOf(be, other)})`
      : `${n.method} ${p} matches no route of ${be.label}`;
  }
  if (!be.changed.length || hits.some((h) => be.changed.includes(h))) return undefined;
  // the resource from the matched route's template (a real URL has ids where the template has {})
  const res = resourceOf(hits[0].path);
  const moved = be.changed.find((r) => (MUTATING.has(r.method) || r.method === "ANY") && pathsMatch(resourceOf(r.path), res, be.prefixes));
  if (!moved) return undefined;
  return `${n.method} ${p} is handled by ${hits[0].method} ${hits[0].path} (${refOf(be, hits[0])}), but the backend change is on ${moved.method} ${moved.path} (${refOf(be, moved)}) – the new logic does not run for this save`;
}

const netLine = (n: NetEntry) => `${n.method} ${urlPath(n.url)} ${n.status || "no answer"}`;

/** The verdict per check, from the helper's lines only (the agent's own opinion does not count). */
export function judgeChecks(logs: Record<string, LiveLog>, wanted: WantedCheck[], be: BackendSurface, isApi: (url: string) => boolean = () => true): LiveCheck[] {
  return wanted.map((w) => {
    const L = logs[w.id];
    if (!L) return { criterion: w.criterion, path: w.path, ok: false, detail: `the check did not run (no "LIVE BEGIN ${w.id}" in the output)`, net: [] };
    const api = L.net.filter((n) => isApi(n.url));
    const problems: string[] = [];
    if (L.fail) problems.push(`the browser steps failed: ${L.fail}`);
    else if (!L.pass) problems.push("the check did not finish");
    for (const n of L.net) {
      if ((n.status >= 400 || n.status === 0) && !L.allow.includes(n.status)) problems.push(`${netLine(n)}${n.status ? " (not expected)" : ""}`);
    }
    const saves = api.filter((n) => MUTATING.has(n.method as HttpMethod) && n.status > 0 && n.status < 400);
    for (const n of saves) { const p = routeProblem(n, be); if (p) problems.push(p); }
    const rb = L.readBack.at(-1);
    const badRb = L.readBack.find((r) => !r.ok);
    if (badRb) problems.push(`read-back ${badRb.path} does not show the change (${badRb.status || "no answer"}: ${badRb.detail})`);
    else if (saves.length && !L.readBack.length) problems.push(`saved (${saves.map(netLine).join(", ")}) but nothing was read back through the API to prove the change`);
    for (const e of L.pageErrors) problems.push(`browser error: ${e}`);
    const ok = !problems.length;
    const detail = ok
      ? `passed${saves.length ? ` – ${saves.map(netLine).join(", ")}` : ""}${rb ? `; read back ${rb.path}` : ""}`
      : [...new Set(problems)].slice(0, 6).join("; ");
    const readBack = rb ? { path: rb.path, ok: !badRb && rb.ok, detail: badRb ? `${badRb.status}: ${badRb.detail}` : rb.detail } : undefined;
    return { criterion: w.criterion, path: w.path, ok, detail: truncate(detail, 900), net: api.slice(0, 20).map((n) => ({ method: n.method, url: urlPath(n.url), status: n.status })), readBack };
  });
}

// ------------------------------------------------------------------ the step

export interface LiveVerifyDeps {
  pairing?: (task: Task, frontend: ProjectConfig) => Promise<BackendPairing | undefined>;
  stack?: (frontend: ProjectConfig, key: string | undefined, tag: string, sha: string) => Promise<Live | LiveFailure>;
  isWebApp?: (p: ProjectConfig) => boolean;
}
let defaults: LiveVerifyDeps = {};
/** For tests: fake pairing, stack and web-app detection. */
export function setLiveVerifyDeps(d: LiveVerifyDeps = {}): void { defaults = d; }

const now = () => new Date().toISOString();
const cacheKey = (fe: string, be: string, wanted: WantedCheck[]) =>
  createHash("sha256").update(["live_verify", fe, be, ...wanted.map((w) => `${w.criterion}|${w.path}`)].join("\n")).digest("hex");

/** The frontend side of this item: itself, or (a lead) its part in a web-app repository. */
function frontendOf(t: Task, project: ProjectConfig, isWeb: (p: ProjectConfig) => boolean): { task: Task; project: ProjectConfig } | undefined {
  if (t.playbook !== "dev-lead" && t.playbook !== "dev-claude") return isWeb(project) ? { task: t, project } : undefined;
  for (const p of partsOf(t.id)) {
    const pp = getProject(p.project_id);
    if (pp && isWeb(pp) && okWt(p.worktree)) return { task: p, project: pp };
  }
  return undefined;
}

/** The backend's routes at the paired commit and the routes its change touched (a folder of its own when needed). */
function backendSurface(pair: BackendPairing, itemId: string): BackendSurface {
  let dir = pair.dir && okWt(pair.dir) && G.headSha(pair.dir) === pair.sha ? pair.dir : undefined;
  let made = false;
  try {
    if (!dir) { dir = G.createDetachedWorktree(pair.backend.local.path, pair.backend.id, `${itemId}-live-be`.slice(0, 80), pair.sha); made = true; }
    const s = scanRepo(dir, pair.backend.id);
    let changed: Route[] = [];
    if (pair.how !== "base") {
      let base = pair.baseSha;
      if (!base) { try { base = G.git(dir, ["merge-base", "HEAD", G.resolveBase(pair.backend.local.path, pair.backend.github?.baseBranch ?? "main").sha], { allowFail: true }).trim() || undefined; } catch { /* unknown */ } }
      if (base) changed = changedRoutes(s, diffHunks(dir, base));
    }
    return { label: pair.backend.id, routes: s.routes, prefixes: s.prefixes, changed };
  } catch (e: any) {
    logger.warn("live verify: backend not scanned", { item: itemId, error: e.message });
    return { label: pair.backend.id, routes: [], prefixes: [], changed: [] };
  } finally {
    if (made && dir) { try { G.removeWorktree(pair.backend.local.path, dir); } catch { /* the cleanup job */ } }
  }
}

function checksBlock(wanted: WantedCheck[]): string {
  return wanted.map((w) => `- ${w.id}: ${w.criterion}\n  click path: ${w.path || "(none in the plan – derive it from the criterion; skip it only when it has no UI at all)"}`).join("\n");
}

export async function liveVerifyStep(ctx: StepCtx, deps: LiveVerifyDeps = defaults): Promise<StepResult> {
  const t = getTask(ctx.task.id) ?? ctx.task;
  if (t.kind === "part" || t.data.leadId) return { status: "ok", note: "its lead runs the live check" };
  const S = await import("../steps.js");
  const lead = t.playbook === "dev-lead" || t.playbook === "dev-claude";
  if (lead) {
    const sup = await S.superviseParts(ctx);
    if (sup.status !== "ok") return sup;
  }
  const prior: LiveVerify | undefined = t.data.liveVerify;
  const finish = (lv: Omit<LiveVerify, "at">, extra: Record<string, any> = {}): LiveVerify => {
    const full: LiveVerify = { ...lv, at: now() };
    ctx.save({ liveVerify: full, ...extra });
    audit("service", "live_verify", t.id, { ran: lv.ran, ok: lv.ok, skipped: lv.skipped, cause: lv.cause, checks: lv.checks.length, failing: lv.checks.filter((c) => !c.ok).length, how: lv.pairing?.how });
    return full;
  };
  const skip = (why: string): StepResult => { finish({ ran: false, ok: true, skipped: why, checks: [] }); return { status: "ok", note: `live check skipped – ${why}` }; };

  const isWeb = deps.isWebApp ?? ((p: ProjectConfig) => !!webApp(p));
  const fe = frontendOf(t, ctx.project, isWeb);
  if (!fe) return skip("no web app in this change");
  const wt = fe.task.worktree;
  if (!okWt(wt)) return skip("no workspace for the frontend");
  const wanted = liveChecksFor(t);
  if (!wanted.length) return skip("no acceptance criterion to check in the browser");
  const pairingOf: NonNullable<LiveVerifyDeps["pairing"]> = deps.pairing ?? ((x: Task, p: ProjectConfig) => backendPairing(x, p));
  const pair = await pairingOf(fe.task, fe.project).catch((e: any) => { logger.warn("live verify: pairing failed", { item: t.id, error: e.message }); return undefined; });
  if (!pair) return skip("no backend repository is paired with this frontend");
  const feSha = G.headSha(wt);
  const pairing: LivePairing = { frontendSha: feSha, backendProject: pair.backend.id, backendSha: pair.sha, how: pair.how };

  // the same two commits were checked already – the result stands (cmdCache keeps passes across items)
  const key = cacheKey(feSha, pair.sha, wanted);
  if (prior?.ran && prior.pairing?.frontendSha === feSha && prior.pairing?.backendSha === pair.sha && (!prior.ok || cachedPass(key))) {
    return after(ctx, t, lead, fe, prior, true);
  }

  // the app is built from the repository's installed packages – without them nothing can start (said, not guessed)
  if (!deps.stack && !fs.existsSync(path.join(fe.project.local.path, "node_modules"))) {
    const lv = finish({ ran: false, ok: false, cause: `the frontend's packages are not installed in ${fe.project.local.path} (node_modules is missing) – the app cannot be built`, pairing, checks: [] });
    return after(ctx, t, lead, fe, lv, false);
  }
  // heavy work: a backend, a production build and a browser – not while memory is low (a few tries, then said)
  const minGb = Number(ctx.settings.limits?.minFreeGbForHeavy ?? 2.5) || 0;
  const freeGb = machine().freeMemBytes() / GB;
  if (minGb > 0 && freeGb < minGb) {
    const waits = Number(t.data.liveVerifyWaits ?? 0);
    const why = `low memory (${freeGb.toFixed(1)} GB free, the live check needs ${minGb} GB)`;
    if (waits < MAX_MEMORY_WAITS) {
      ctx.save({ liveVerifyWaits: waits + 1 });
      return { status: "later", reason: `${why} – trying again in 10 minutes`, retryAt: new Date(Date.now() + 10 * 60_000).toISOString() };
    }
    const lv = finish({ ran: false, ok: false, cause: `${why} after ${waits} tries`, pairing, checks: [] }, { liveVerifyWaits: null });
    return after(ctx, t, lead, fe, lv, false);
  }

  const tag = `${t.id}-live`;
  const stackOf: NonNullable<LiveVerifyDeps["stack"]> = deps.stack ?? ((p: ProjectConfig, k: string | undefined, tg: string, sha: string) => liveStackFor(p, k, tg, sha, false));
  const live = await stackOf(fe.project, jiraKey(fe.task) || undefined, tag, pair.sha);
  if ("reason" in live) {
    const cls = live.cause ? { cause: live.cause, evidence: live.evidence } : classifySignIn({ text: live.reason });
    const cause = truncate(`the live app could not start with ${pair.note}: ${live.reason}${cls.cause !== "unknown" && !live.reason.includes(CAUSE_TEXT[cls.cause]) ? ` (cause: ${CAUSE_TEXT[cls.cause]})` : ""}${cls.evidence && !live.reason.includes(cls.evidence) ? ` – evidence: "${cls.evidence}"` : ""}`, 700);
    const lv = finish({ ran: false, ok: false, cause, pairing, checks: [] }, { liveVerifyWaits: null });
    return after(ctx, t, lead, fe, lv, false);
  }
  let lv: LiveVerify;
  try {
    const be = backendSurface(pair, t.id);
    const res = await withBuiltApp(fe.project, tag, feSha, (a) => runChecks(ctx, t, fe.task, a, live, wanted, be, pair), live.env);
    if (!res.ok) lv = finish({ ran: false, ok: false, cause: truncate(`the frontend could not be built or run: ${res.reason}`, 700), pairing, checks: [] }, { liveVerifyWaits: null });
    else if ("cause" in res.value) lv = finish({ ran: false, ok: false, cause: res.value.cause, pairing, checks: [] }, { liveVerifyWaits: null });
    else if ("skipped" in res.value) lv = finish({ ran: false, ok: true, skipped: res.value.skipped, pairing, checks: [] }, { liveVerifyWaits: null });
    else {
      const checks = res.value.checks;
      const ok = checks.length > 0 && checks.every((c) => c.ok);
      lv = finish({ ran: true, ok, pairing, checks }, { liveVerifyWaits: null });
      if (ok) rememberPass(key);
    }
  } finally { await live.stop(); }
  // 2.2 (D5, bug #6): which database and backend port this run used – shown in the self-review and the report
  if (live.db || live.backendPort) { lv = { ...lv, db: live.db, ports: { backend: live.backendPort } }; ctx.save({ liveVerify: lv }); }
  return after(ctx, t, lead, fe, lv, false);
}

/** The agent writes the specs, the plugin runs them (at most 3 runs, the agent fixes its own spec between), code judges. */
async function runChecks(ctx: StepCtx, t: Task, feTask: Task, a: BuiltApp, live: Live, wanted: WantedCheck[], be: BackendSurface, pair: BackendPairing): Promise<{ checks: LiveCheck[] } | { cause: string } | { skipped: string }> {
  const cmd = writeAppConfig(a, "live.spec.ts");
  fs.writeFileSync(path.join(a.dir, SETTLE_FILE), SETTLE_HELPER);
  fs.writeFileSync(path.join(a.dir, LIVE_FILE), LIVE_HELPER);
  const runsDir = ensureDir(path.join(paths.projectDir(ctx.project.id), "reports", jiraKey(t) || t.source_ref || t.id, "live-runs"));
  for (const f of fs.readdirSync(runsDir)) fs.rmSync(path.join(runsDir, f), { force: true, recursive: true });
  const d = feTask.data;
  const diff = d.baseSha ? truncate(G.diffAgainst(a.dir, d.baseSha), 12_000) : "";
  const { ticketBlock } = await import("../steps.js");
  const base = [
    ticketBlock(t),
    `## The checks – one Playwright test per check, named "<id> …"\n${checksBlock(wanted)}`,
    `## The backend it runs against\n${pair.note} @ ${pair.sha.slice(0, 7)}${be.changed.length ? `; its change touches ${be.changed.slice(0, 8).map((r) => `${r.method} ${r.path}`).join(", ")}` : ""}`,
    diff ? `## The frontend change\n${untrusted("diff", diff)}` : "",
    `## How to write it\n- Write the spec to ${LIVE_SPEC} (the only file you may create or edit).\n- Import the ready helper: \`import { check, readBack, allow } from "./live";\` (${LIVE_FILE} exists; do not edit it). Each test: \`test("C1 …", async ({ page, context }) => { …sign-in cookies…; await check(page, "C1", async () => { …the steps… }); });\`\n- Interact like a user: open the page, click, type, save – do not only load the page. Then prove the change through the API with \`await readBack(page, "<API path>", "<what you saved>")\` – e.g. the record, or its history, showing the value or reason you typed. Use an API path the backend has (read its routes).\n- When an error answer is the right behaviour of a check (e.g. a validation error), call \`allow("C1", 422)\` before it.\n- Never fake or intercept API answers here. Never weaken a check to make it pass.\n- After you finish I run \`${cmd}\` (it starts the app on port ${a.port}; the base URL is set, so use page.goto("/route")) and give you the output.`,
    LIVE_INSTRUCTIONS,
  ].filter(Boolean).join("\n\n");
  const tools = { cwd: a.dir, maxTurns: 30, tools: ["Read", "Grep", "Glob", "Write", "Edit"], allow: ["Read", "Grep", "Glob", "Write", "Edit"] };
  let r = await ctx.agent("e2e-verifier", `${base}\n\nWrite the spec now. Do not run anything.`, tools);
  const specText = () => { try { return fs.readFileSync(path.join(a.dir, LIVE_SPEC), "utf8"); } catch { return ""; } };
  if (!specText()) return { cause: truncate(`no live test was written${(r.data?.problems ?? []).length ? ` – ${r.data.problems[0]}` : ""}`, 400) };
  const isApi = apiMatcher(live.env.AIW_API);
  let checks: LiveCheck[] = [];
  let lastOut = "";
  let nothingRan = false;
  for (let round = 1; round <= 3; round++) {
    if (round > 1) await live.renew?.();
    const logFrom = live.log?.().length ?? 0;
    const run = await withBrowserLock(() => G.runCommand(cmd, a.dir, 12 * 60_000, live.env));
    const all = live.log?.() ?? "";
    const backend = backendErrors(all.length >= logFrom ? all.slice(logFrom) : all.slice(-20_000));
    lastOut = run.output;
    try { fs.writeFileSync(path.join(runsDir, `run-${round}.log`), `exit code ${run.code}\n\n${run.output}${backend.length ? `\n\n--- backend errors during the run ---\n${backend.join("\n")}` : ""}`); } catch { /* best effort */ }
    const logs = parseLiveLog(run.output);
    // a check the agent said has no UI (only when the plan gave no click path) is left out – it is not proven either
    const skipped = new Set<string>(((r.data?.checks ?? []) as any[]).filter((c) => c?.skip && !wanted.find((w) => w.id === c.id)?.path).map((c) => String(c.id)));
    const asked = wanted.filter((w) => !skipped.has(w.id)).map((w) => ({ ...w, path: w.path || String(((r.data?.checks ?? []) as any[]).find((c) => c?.id === w.id)?.path ?? "") }));
    checks = judgeChecks(logs, asked, be, isApi);
    if (backend.length) checks = checks.map((c) => (c.ok || !c.net.some((n) => n.status >= 500) ? c : { ...c, detail: truncate(`${c.detail}; backend: ${backend.slice(-2).join(" | ")}`, 900) }));
    // nothing of ours ran at all: the app or the browser did not start – a cause, not a failing criterion (below)
    nothingRan = !Object.keys(logs).length && run.code !== 0;
    if ((!nothingRan && checks.every((c) => c.ok)) || round === 3) break;
    const before = specText();
    r = await ctx.agent("e2e-verifier", `${base}\n\n## Run ${round} of 3 – exit code ${run.code}\n${untrusted("playwright-output", truncate(liveLines(run.output), 6000))}${backend.length ? `\n\n## The backend's errors during this run\n${backend.join("\n")}` : ""}\n\n## The plugin's verdict per check\n${checks.map((c, i) => `- ${asked[i]?.id ?? "?"}: ${c.ok ? "passed" : `FAILED – ${c.detail}`}`).join("\n")}\n\nFor each failed check: when the SPEC is wrong (a selector, a wait, a wrong click path or API path) fix the spec. When the APP is wrong (an error answer, the wrong route, a read-back that does not show the change) leave that check as it is and say why in its appProblem – never weaken it. I run it again only if you changed the spec.`, tools);
    if (specText() === before) break;
  }
  if (nothingRan) return { cause: truncate(`the browser run did not start the checks: ${captureEvidence(lastOut) || lastOut.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ")} (runs: ${runsDir})`, 700) };
  if (!checks.length) return { skipped: `the verifier found no UI for these criteria${lastOut ? "" : " (nothing ran)"}` };
  return { checks };
}

/** What matters in a run's output: the helper's lines, errors and failures. */
function liveLines(out: string): string {
  const keep = out.split(/\r?\n/).filter((l) => /\b(LIVE|NET|READBACK|PAGEERROR)\b|Error|error|failed|Timeout|timed out|expect|✘|›|passed/.test(l));
  return (keep.length ? keep : out.split(/\r?\n/).slice(-40)).slice(0, 160).join("\n");
}

/** After a result: failing checks go back to the implementer (at most MAX_LIVE_ROUNDS), the rest is shown at the PR approval. */
async function after(ctx: StepCtx, t: Task, lead: boolean, fe: { task: Task; project: ProjectConfig }, lv: LiveVerify, reused: boolean): Promise<StepResult> {
  const failing = lv.checks.filter((c) => !c.ok);
  const others = (getTask(t.id)?.data.unresolvedIssues ?? t.data.unresolvedIssues ?? []).filter((x: any) => x?.reviewer !== "live");
  const findings = failing.map((c) => ({ reviewer: "live", severity: "blocker", file: c.path || "live check", description: `${c.criterion} – ${c.detail}` }));
  ctx.save({ unresolvedIssues: [...others, ...findings] });
  const how = lv.pairing ? ` (frontend @ ${lv.pairing.frontendSha.slice(0, 7)} with ${lv.pairing.backendProject ?? "backend"} @ ${(lv.pairing.backendSha ?? "").slice(0, 7)}, ${lv.pairing.how})` : "";
  if (!lv.ran) return { status: "ok", note: `live check not run – ${truncate(lv.cause ?? lv.skipped ?? "unknown", 300)}; the criteria stay unverified by it` };
  if (lv.ok) return { status: "ok", note: `${reused ? "(reused) " : ""}${lv.checks.length} live check(s) passed${how}` };
  const rounds = Number(getTask(t.id)?.data.liveVerifyRounds ?? 0);
  if (rounds < MAX_LIVE_ROUNDS) {
    ctx.save({ liveVerifyRounds: rounds + 1 });
    const lines = failing.map((c) => `${c.criterion}${c.path ? ` (click path: ${c.path})` : ""}: ${c.detail}${c.net.length ? ` [requests: ${c.net.slice(0, 6).map((n) => `${n.method} ${n.url} ${n.status}`).join(", ")}]` : ""}`);
    const S = await import("../steps.js");
    if (lead) {
      const backendSide = failing.some((c) => /read-back|answered 5|\b5\d\d\b|backend change is on|matches no route/.test(c.detail));
      const items = partsOf(t.id).filter((p) => p.id === fe.task.id || (backendSide && p.project_id === lv.pairing?.backendProject))
        .map((p) => ({ part: p, msg: `The live check (frontend and backend running together) failed:\n${lines.map((x) => `- ${x}`).join("\n")}\nFix this repository's side.` }));
      const sent = await S.sendFixes(t, items, `Live check round ${rounds + 1}: ${failing.length} failing`);
      if (sent) return sent;
    } else if (fe.task.worktree) {
      const f = await S.fixFindings(ctx, fe.task.worktree, "The live check (the app running against its backend) failed – fix the code so these work", lines, "live check fixes");
      if (f.changed && !f.green) return S.stuckResult(ctx, { step: "live_verify", failed: f.failure ?? "the checks fail after the live-check fixes", tried: `round ${rounds + 1} of live-check fixes` });
      if (f.changed) return liveVerifyStep({ ...ctx, task: getTask(t.id) ?? t });
    }
  }
  return { status: "ok", note: `${failing.length} of ${lv.checks.length} live check(s) fail${how} – shown at the PR approval: ${truncate(failing[0]?.detail ?? "", 200)}` };
}

export const LIVE_VERIFY_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  live_verify: (ctx) => liveVerifyStep(ctx),
};
