import { CI_FIX_ROUNDS } from "../core/config.js";
import fs from "node:fs";
import { getProject, loadSettings, engineVersion, localCiMode, type ProjectConfig } from "../core/config.js";
import { truncate, truncateMiddle, sha256 } from "../core/util.js";
import { sectionsFor } from "../knowledge/designDoc.js";
import { rulesBlock } from "../brain/conventions.js";
import { audit, getMeta, setMeta, db as dbHandle } from "../core/db.js";
import { untrusted } from "../agents/runner.js";
import { clients } from "../connectors/registry.js";
import type { PrReviewInfo } from "../connectors/github.js";
import * as G from "../git/git.js";
import { scanDiff } from "../git/secretScan.js";
import { scanMoney } from "../git/numericScan.js";
import { buildContextPack } from "../brain/brain.js";
import { lessonFromCiFix, verifyLessons } from "../brain/lessons.js";
import { stripAttribution, attributionHits, attributionInDiff } from "../core/attribution.js";
import { requestApproval, latestApproval, getApproval, verifyBinding, decide, type Approval } from "../approvals/approvals.js";
import { notify } from "../notify/router.js";
import { normaliseQuestions, resolveReply, resolveEach, questionsKey, recommendedAnswer, type FormAnswer, type Question } from "../core/questions.js";
import { createTask, getTask, listTasks, transition, updateTask, type Task } from "./tasks.js";
import { STEPS, ticketBlock, contractText, markUntested, clarifyRoundsLeft, costText, type StepCtx, type StepResult } from "./steps.js";
import { myLogin, resolvePrTargets, findTicketPrs, projectForRepo, type PrTarget } from "./targets.js";
import { detectCiPipeline } from "../brain/ciPipeline.js";
import { classifyCheck, checkWord, toolOf, type CiClass } from "./steps/ciClass.js";
import { startCiWatch, runCiWatches } from "./steps/ci_watch.js";
import { AFTER_PR_STEPS } from "./steps/index.js";
import { noteForPrompt } from "../knowledge/codeNote.js";
import { jobScoped, runningJob, jobEvents, prOf, jobFolderId } from "./steps/common.js";

/**
 * Fix the review comments and failing CI checks on a pull request (or the GitHub issues QA found) – for any developer, on
 * their own PR. After the push, CI is watched until every check passes; a check that fails again starts the next round.
 *   collect the open comments → decide each one with the Brain, ticket, PRD and code (fix / answer / disagree / other repo /
 *   ask the human) → change the code in the PR's branch → checks, tests, review → SHOW the developer → after their OK:
 *   push to the same PR, reply in each thread → QA runs on the updated PR.
 * Nothing is pushed or posted without the developer's approval; threads are not resolved (the reviewer does that); never merged.
 */

export interface FixItem {
  n: number; kind: "thread" | "comment" | "issue" | "request" | "check";
  id: string;                 // thread id, conversation comment id, issue number or request id – never handled twice
  lastId?: number;            // 2.4: a thread's newest comment when it was read (a later one is a follow-up to handle)
  replyTo?: number;           // review comment to reply under (threads)
  issue?: number;             // GitHub issue (QA findings)
  check?: string;             // failing CI check name
  path?: string; line?: number | null; author: string; body: string; url?: string;
  /** CI checks (W9): auto = fixed by a local command (no AI); agent = fixed by the fix agent. */
  ciClass?: Extract<CiClass, "auto" | "agent">;
  fixCommand?: string;
  /** auto: the local command ran and changed files. */
  autoFixed?: boolean;
  /** "lint", "format", "tests", "types" or the check name – for the one result message. */
  word?: string;
  /** auto dependency fix: the vulnerable packages the lock file update covers. */
  dependency?: string[];
  /** a person's check whose new results that person accepted ("accept results …"): who – fixCommand is the repository's own accept command */
  acceptBy?: string;
  /** the local fix could not run and the item can't go to the code agent: a person is told instead. */
  personOnly?: boolean;
}

/** Keys a job on a ticket's open PR must not inherit from the ticket's own build (job-scoped context, engine v2). */
const JOB_FRESH = { feedback: [], implementation: null, tests: null, reviews: null, testsUnavailable: null, fixPlan: null,
  fixPublished: null, questions: null, plan: null, requirements: null, ciFailures: [], contextPack: null, fixApprovalId: null, ciNotes: null, claudeFix: null } as const;

/** The approval this fix asked for: job-scoped (saved in the fix's own context), never the ticket's create_pr approval. */
function fixApproval(t: Task): Approval | undefined {
  if (t.data.fixApprovalId) return getApproval(t.data.fixApprovalId);
  if (jobScoped(t)) return undefined;                 // a job on a ticket's PR: only its own approval counts
  const a = latestApproval(t.id, "push_fixes");       // a v1 FIX task asked before fixApprovalId existed
  return a?.action === "push_fixes" ? a : undefined;
}

/** package.json scripts of a folder (for lint:fix / format), {} when none. */
function scriptsOf(dir: string): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(`${dir}/package.json`, "utf8")).scripts ?? {}; } catch { return {}; }
}

/** Was this check already re-run once for this PR head? */
const rerunKey = (repo: string, num: number, sha: string, check: string) => `ci.rerun:${repo.toLowerCase()}#${num}:${sha.slice(0, 12)}:${check}`;

const handledKey = (repo: string, num: number) => `fix.handled:${repo.toLowerCase()}#${num}`;
const handled = (repo: string, num: number): string[] => { try { return JSON.parse(getMeta(handledKey(repo, num)) ?? "[]"); } catch { return []; } };

/** 2.4: per handled thread, the newest comment id that was handled – a later comment in that thread is a follow-up. */
const handledLastKey = (repo: string, num: number) => `fix.handledLast:${repo.toLowerCase()}#${num}`;
const handledLast = (repo: string, num: number): Record<string, number> => { try { return JSON.parse(getMeta(handledLastKey(repo, num)) ?? "{}"); } catch { return {}; } };

/** 2.4: what was already replied on a PR (item → reply), so a later fix round keeps what was agreed with the reviewer. */
const repliesKey = (repo: string, num: number) => `fix.replies:${repo.toLowerCase()}#${num}`;
export function earlierRepliesFor(repo: string, num: number): string[] { try { return JSON.parse(getMeta(repliesKey(repo, num)) ?? "[]"); } catch { return []; } }
function rememberReplies(repo: string, num: number, lines: string[]): void { if (lines.length) setMeta(repliesKey(repo, num), JSON.stringify([...earlierRepliesFor(repo, num), ...lines].slice(-40))); }

/** Was this PR raised by this plugin (so it is this developer's work even if GitHub shows another login)? */
function raisedHere(repo: string, num: number): boolean {
  return listTasks({ limit: 2000 }).some((t) => [t.data.pr, ...(t.data.prs ?? [])].some((p: any) => p?.number === num && (p.repo ?? getProject(t.project_id)?.github?.repo)?.toLowerCase() === repo.toLowerCase()));
}

// ------------------------------------------------------------------ starting a fix

/** comments = review comments AND failing CI checks · ci = failing CI checks only · issues = QA's GitHub issues */
export type FixMode = "comments" | "issues" | "ci" | "requests";

export function startFixTask(project: ProjectConfig, repo: string, num: number, by: string, via: string, opts: { mode?: FixMode; issues?: number[]; requests?: string[]; ciRound?: number; explicit?: boolean } = {}): { task: Task; existing: boolean } {
  const sourceId = `fix:${repo}#${num}`;
  const before = listTasks({ states: ["TRIAGED", "QUEUED", "RUNNING", "NEEDS_INFO", "AWAITING_APPROVAL", "PAUSED", "REJECTED", "STALE"] }).find((t) => t.source_id === sourceId);
  if (before) return { task: before, existing: true };
  // one fix per PR: the ticket's own automatic fix (a ci_fix / comment_fix job on its item) is already on it – join that
  // one instead of starting a second (19 Nov: two fixes worked on PR #110 at once, one changed the lint settings)
  const busy = activeFixOnPr(repo, num);
  if (busy) return { task: busy, existing: true };
  const t = createTask({ projectId: project.id, source: via, sourceId, sourceRef: `FIX-${num}@${project.id}`, title: `Fixes for ${repo}#${num}`, kind: "pr_fix", state: "TRIAGED",
    data: { fix: { repo, num, by, via, mode: opts.mode ?? "comments", issues: opts.issues ?? [], requests: opts.requests ?? [], ciRound: opts.ciRound ?? 1, requestedAt: new Date().toISOString(), ...(opts.explicit ? { explicit: true } : {}) } } });
  updateTask(t.id, { playbook: "pr-fix", size: "S" });
  transition(t.id, "QUEUED", `fixes requested by ${by}`);
  audit(`user:${by}`, "fix.requested", t.id, { repo, num, mode: opts.mode ?? "comments" });
  return { task: getTask(t.id)!, existing: false };
}

/**
 * The item already fixing this PR – a FIX-<n> task that is still open, or a ticket whose ci_fix / comment_fix job is
 * queued, running or waiting. Used by both sides so there is never more than one fix on a PR.
 */
export function activeFixOnPr(repo: string, num: number, exceptItem?: string): Task | undefined {
  const open = ["TRIAGED", "QUEUED", "RUNNING", "NEEDS_INFO", "AWAITING_APPROVAL", "PAUSED", "REJECTED", "STALE"];
  const fixTask = listTasks({ states: open as any }).find((t) => t.source_id === `fix:${repo}#${num}` && t.id !== exceptItem);
  if (fixTask) return fixTask;
  const rows = dbHandle().prepare(`SELECT DISTINCT j.item_id FROM jobs j WHERE j.type IN ('ci_fix','comment_fix') AND j.state IN ('queued','running','waiting')`).all() as { item_id: string }[];
  for (const r of rows) {
    if (r.item_id === exceptItem) continue;
    const t = getTask(r.item_id);
    const pr = t?.data?.pr;
    if (pr && Number(pr.number) === Number(num) && String(pr.url ?? "").toLowerCase().includes(repo.toLowerCase())) return t;
  }
  return undefined;
}

/** Teams: "resolve the comments on PR 90 / KAN-52", "fix the QA issues on KAN-60". Only the PR's author fixes it. */
export async function startFixFromText(text: string, ticketRef: string | undefined, by: string, mode: FixMode = "comments", via = "teams-personal"): Promise<string> {
  const found = await resolvePrTargets(text, ticketRef);
  if ("error" in found) return `❓ ${found.error}`;
  const me = await myLogin();
  const lines: string[] = [];
  let started = 0;
  for (const x of found.targets) {
    let author = x.author;
    if (!author) { try { author = (await clients.github()?.prForReview?.(x.repo, x.num))?.author; } catch { /* checked again when it runs */ } }
    if (author && me && author.toLowerCase() !== me.toLowerCase() && !raisedHere(x.repo, x.num)) {
      lines.push(`- PR #${x.num} (${x.project.id}) is ${author}'s – only its author pushes fixes. I can review it instead: "review PR ${x.num} ${x.project.id}".`);
      continue;
    }
    const issues = mode === "issues" ? qaIssuesOf(x) : [];
    if (mode === "issues" && !issues.length) { lines.push(`- PR #${x.num} (${x.project.id}): no open QA issues I created for it.`); continue; }
    const { task, existing } = startFixTask(x.project, x.repo, x.num, by, via, { mode, issues, explicit: true });
    if (!existing) started++;
    lines.push(existing ? `- PR #${x.num} (${x.project.id}) – already in progress (${task.source_ref})` : `- PR #${x.num} in ${x.repo} – ${task.source_ref}`);
  }
  const what = mode === "issues" ? "the QA issues" : mode === "ci" ? "the failing CI checks" : "the review comments and failing CI checks";
  const how = mode === "issues" ? "every issue" : mode === "ci" ? "every failing check's log" : "every comment and failing check";
  return `🛠️ **Fixing ${what}**\n\n${lines.join("\n")}${started ? `\n\nI'll read ${how} with the ticket, the PRD and the code, make the changes and run the checks here, then show you everything before anything is pushed or replied. After the push I watch CI until every check passes – if one fails again, I fix it again (shown to you each time).` : ""}`;
}

/** Issues the QA engineer created for a PR (still open). */
function qaIssuesOf(x: PrTarget): number[] {
  return listTasks({ limit: 2000 }).filter((t) => t.kind === "pr_qa" && t.data.qa?.repo === x.repo && t.data.qa?.num === x.num)
    .flatMap((t) => (t.data.qaPublished?.issues ?? []).map((i: any) => i.number as number));
}

// ------------------------------------------------------------------ steps

const ICON: Record<string, string> = { fix: "✅ fixed", auto: "🧹 fixed by the project's own command", answer: "💬 answered", disagree: "⚖️ disagreed", other_repo: "↪️ other repository", needs_decision: "❓ your decision", skip: "➖ skipped" };

/** W10: the three kinds of comment outcome the developer sees. */
export function commentClass(action: string): "fix" | "reply" | "needs-you" {
  if (action === "fix" || action === "auto") return "fix";
  if (action === "needs_decision") return "needs-you";
  return "reply";
}

/** G19: a comment that asks for something the ticket does not cover (the resolver marks its question so). */
export const OUTSIDE_TICKET = /^\s*outside the ticket\b/i;

/** A fix plan made before the CI rules existed: it has failing-check items with no class (auto / agent). */
export function isLegacyCiPlan(items: FixItem[] | undefined): boolean {
  return (items ?? []).some((i) => i.kind === "check" && !i.ciClass);
}

/**
 * The fix's PR on a job beside a ticket (engine v2): the seeded context, else the item's PR; requests from the job's
 * events (an "adapt" command or a request from another repository). Undefined when the item has no PR.
 */
function jobFix(ctx: StepCtx): Record<string, any> | undefined {
  const job = runningJob(ctx.task.id);
  const evs = jobEvents(job);
  const pr = prOf(ctx.task, ctx.project);
  const base = ctx.task.data.fix ?? (pr ? { repo: pr.repo, num: pr.num, by: "you", via: "teams-personal", mode: job?.type === "ci_fix" ? "ci" : "comments", issues: [], requests: [], ciRound: 1, requestedAt: new Date().toISOString() } : undefined);
  if (!base) return undefined;
  const requests = evs.flatMap((e) => (Array.isArray(e.payload.requests) ? e.payload.requests : []).map(String));
  const adaptOnly = evs.length > 0 && evs.every((e) => e.type === "user_command" && e.payload.command === "adapt");
  // the CI round: the event's (ci_watch counts them), or 1 + the fix rounds pushed since CI was last green on this item
  let ciRound = Number(base.ciRound ?? 1);
  if (job?.type === "ci_fix") {
    const evRound = Math.max(0, ...evs.map((e) => Number(e.payload.round) || 0));
    const green = (dbHandle().prepare("SELECT MAX(received_at) AS at FROM events WHERE item_id=? AND type='ci_passed'").get(ctx.task.id) as any)?.at ?? "";
    const pushed = (dbHandle().prepare(`SELECT COUNT(*) AS n FROM jobs WHERE item_id=? AND type='ci_fix' AND state='done' AND id<>?
      AND json_extract(data,'$.ctx.fixPublished.pushed') IS NOT NULL AND created_at > ?`).get(ctx.task.id, job.id, green) as any).n as number;
    ciRound = Math.max(evRound || 1, pushed + 1);
  }
  return { ...base, ciRound, mode: adaptOnly ? "requests" : base.mode, requests: [...new Set([...(base.requests ?? []), ...requests])] };
}

/**
 * The code note of the ticket this fix belongs to (written when it was understood) with its drift check (§9.1):
 * unchanged → the note is the map, nothing is explored again; changed → only the changed files are listed to re-read;
 * full / missing → the agent explores as usual.
 */
/** The ticket items a fix job belongs to (itself, its item, its lead, any task of the same ticket key) – newest first. */
export function ticketItemIds(ctx: StepCtx): string[] {
  const key = ctx.task.data.ticket?.key ?? ctx.task.data.fix?.ticket;
  const ids = [ctx.task.id, ctx.task.data.fix?.itemId, ctx.task.data.leadId].filter(Boolean) as string[];
  if (key) {
    const r = dbHandle().prepare("SELECT id, data FROM tasks WHERE source_ref=? OR source_ref LIKE ? ORDER BY created_at DESC LIMIT 5").all(key, `${key}@%`) as any[];
    for (const x of r) {
      if (!ids.includes(x.id)) ids.push(x.id);
      try { const lead = JSON.parse(x.data ?? "{}").leadId; if (lead && !ids.includes(lead)) ids.push(lead); } catch { /* not json */ }
    }
  }
  return ids;
}

/**
 * 2.4 (P2): what a fix must not break – the ticket's design document (Decisions, Contract, criteria) and its real
 * acceptance criteria, found through the ticket even on a separate fix task. "" / [] when there is none.
 */
export function ticketDesignFor(ctx: StepCtx): { doc: string; criteria: string[] } {
  for (const id of ticketItemIds(ctx)) {
    let doc = "";
    try { doc = sectionsFor(id, "fix"); } catch { doc = ""; }
    if (doc) {
      const t = getTask(id);
      const criteria: string[] = t?.data?.requirements?.acceptanceCriteria ?? [];
      return { doc, criteria };
    }
  }
  return { doc: "", criteria: [] };
}

export function codeNoteBlock(ctx: StepCtx): { block: string; status?: string; reason?: string } {
  const wt = ctx.task.worktree;
  if (!wt) return { block: "" };
  const key = ctx.task.data.ticket?.key ?? ctx.task.data.fix?.ticket;
  const ids = [ctx.task.id, ctx.task.data.fix?.itemId, ctx.task.data.leadId].filter(Boolean) as string[];
  if (key) {
    const r = dbHandle().prepare("SELECT id FROM tasks WHERE source_ref=? OR source_ref LIKE ? ORDER BY created_at DESC LIMIT 5").all(key, `${key}@%`) as any[];
    for (const x of r) if (!ids.includes(x.id)) ids.push(x.id);
  }
  for (const id of ids) {
    const n = noteForPrompt(id, ctx.project.id, wt);
    if (n.drift.status === "missing") continue;
    const reason = n.drift.reason;
    return { status: n.drift.status, reason, block: n.text ?? "" };
  }
  return { block: "" };
}

export const FIX_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  /** Read the PR and its open comments; check the PR's branch out into this task's own folder. */
  async fix_prepare(ctx) {
    if (ctx.task.worktree && fs.existsSync(ctx.task.worktree) && ctx.task.data.baseSha && ctx.task.data.fixItems) return { status: "ok", note: "workspace reused" };
    const scoped = jobScoped(ctx.task);
    const f = scoped ? jobFix(ctx) : ctx.task.data.fix;
    if (!f) return { status: "fail", reason: "No pull request found for this item" };
    // a job on a ticket's PR starts clean: nothing from the ticket's own build (feedback, answers, tests, approvals) leaks in
    if (scoped) ctx.save({ ...JOB_FRESH, fix: f });
    if (f.mode === "ci" && Number(f.ciRound ?? 1) > MAX_CI_ROUNDS) {
      await notify({ kind: "failed", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `ci-stuck:${f.repo}#${f.num}:round${f.ciRound}`,
        title: `⚠️ CI still red on PR #${f.num} – please take a look`, body: `I tried ${MAX_CI_ROUNDS} rounds of fixes. Say "fix the CI on PR ${f.num}" to try again.` });
      return { status: "done", note: `round limit (${MAX_CI_ROUNDS}) reached – told you` };
    }
    const gh = clients.github();
    if (!gh?.prForReview) return { status: "fail", reason: "GitHub is not connected" };
    const pr = await gh.prForReview(f.repo, f.num);
    if (pr.merged || pr.state !== "open") return { status: "fail", reason: `PR #${f.num} is ${pr.merged ? "merged" : pr.state} – nothing to fix` };
    if (pr.headRepo && pr.headRepo.toLowerCase() !== f.repo.toLowerCase()) return { status: "fail", reason: `PR #${f.num} comes from a fork (${pr.headRepo}) – its branch can't be pushed from here. Say "review PR ${f.num}" and I'll review it instead.` };
    const me = await myLogin();
    if (me && pr.author.toLowerCase() !== me.toLowerCase() && !raisedHere(f.repo, f.num)) return { status: "fail", reason: `PR #${f.num} is ${pr.author}'s – only its author pushes fixes. Say "review PR ${f.num}" to review it instead.` };

    // what is still open
    const done = new Set(handled(f.repo, f.num));
    // 2.4: a handled thread comes back when the reviewer wrote AFTER the comment that was handled (a follow-up)
    const lastSeen = handledLast(f.repo, f.num);
    let items: FixItem[] = [];
    const push = (x: Omit<FixItem, "n">) => {
      const followUp = x.kind === "thread" && x.lastId !== undefined && lastSeen[x.id] !== undefined && Number(lastSeen[x.id]) < Number(x.lastId);
      if (!done.has(x.id) || followUp) items.push({ ...x, n: items.length + 1 });
    };
    const notMe = (a: string) => !!a && (!me || a.toLowerCase() !== me.toLowerCase()) && !/\[bot\]$/i.test(a);
    if (f.mode === "issues") {
      for (const num of f.issues ?? []) {
        try { const i = await gh.getIssue!(f.repo, num); if (i.state === "open") push({ kind: "issue", id: `i${num}`, issue: num, author: i.author, body: `${i.title}\n\n${i.body}`, url: i.url }); } catch { /* deleted */ }
      }
    // 2.4 (bug): a CI-only job handles failing checks only – review comments are their own job (never auto-pushed as a CI fix)
    } else if (f.mode !== "requests" && f.mode !== "ci") {
      for (const t of (await gh.reviewThreads?.(f.repo, f.num)) ?? []) {
        if (t.resolved || !t.comments.length) continue;
        const last = t.comments[t.comments.length - 1];
        if (!notMe(last.author)) continue;                                     // already answered by this developer
        push({ kind: "thread", id: `t${t.id}`, lastId: last.id, replyTo: t.comments[0].id, path: t.path, line: t.line, author: last.author,
          body: t.comments.map((c) => `${c.author}: ${c.body}`).join("\n---\n"), url: t.comments[0].url });
      }
      for (const c of (await gh.prConversation?.(f.repo, f.num)) ?? []) {
        if (!notMe(c.author) || c.body.trim().length < 3) continue;
        push({ kind: "comment", id: c.id, author: c.author, body: c.body, url: c.url });
      }
    }
    (f.requests ?? []).forEach((r: string, i: number) => push({ kind: "request", id: `r${ctx.task.id}:${i}`, author: "another repository of this ticket", body: r }));
    // the PR's CI: every failing check becomes an item with its failing step, command and log
    let ciPending: string[] = [];
    let ciPassed = 0;
    // W9: each failing check is classified from the CI map (code, no AI) – base / human / flaky / auto / agent
    const ciNotes = { base: [] as string[], human: [] as string[], reran: [] as string[] };
    if (f.mode !== "issues" && f.mode !== "requests" && gh.prChecks) {
      const checks = await gh.prChecks(f.repo, pr.headSha);
      ciPending = checks.filter((c) => c.state === "pending").map((c) => c.name);
      ciPassed = checks.filter((c) => c.state === "passed").length;
      const failed = checks.filter((c) => c.state === "failed");
      let onBase = new Set<string>();
      if (failed.length && pr.baseSha) { try { onBase = new Set((await gh.prChecks(f.repo, pr.baseSha)).filter((c) => c.state === "failed").map((c) => c.name)); } catch { /* optional */ } }
      const ci = ctx.project.conventions?.ci ?? (() => { try { return detectCiPipeline(ctx.project.local.path); } catch { return undefined; } })();
      const scripts = scriptsOf(ctx.project.local.path);
      let lockfiles: string[] = [];
      try { lockfiles = fs.readdirSync(ctx.project.local.path).filter((n) => /(\.lock|-lock\.json|lock\.yaml)$/i.test(n)); } catch { /* no folder */ }
      for (const c of failed) {
        let log = "";
        try { log = (await gh.checkFailure?.(f.repo, c)) ?? ""; } catch (e: any) { log = `The log could not be read (${truncate(e.message, 120)}) – open ${c.url}`; }
        const key = rerunKey(f.repo, f.num, pr.headSha, c.name);
        const d = classifyCheck({ check: c, log, failsOnBase: onBase.has(c.name), baseRef: pr.baseRef, ci, reruns: getMeta(key) ? 1 : 0, scripts, lockfiles });
        if (d.cls === "base") { ciNotes.base.push(`${c.name} – ${d.reason}`); continue; }
        if (d.cls === "human") {
          const P = await import("./personCheck.js");
          // you accepted its new results: the repository's own accept command runs like a lint fix (no AI), then the push
          const acc = P.acceptFor(ctx.task.id, c.name);
          if (acc) {
            push({ kind: "check", id: `c:${c.name}:${pr.headSha.slice(0, 12)}:accept`, check: c.name, author: "CI", url: c.url, ciClass: "auto", fixCommand: acc.command, acceptBy: acc.by,
              word: "expected results", body: `CI check "${c.name}" – ${acc.by} accepted the new results; re-recorded with the repository's own \`${acc.command}\`.` });
            continue;
          }
          // what changed and how to accept it, in plain words (read from the log and the repository's own docs)
          // the run's own uploaded report (the log is cut off; the report holds every difference) – read like a person would
          let report = "";
          try { report = ((await gh.checkReports?.(f.repo, c)) ?? []).slice(0, 1).map((x) => `### ${x.artifact}/${x.path}\n${P.reportDigest(x.text)}`).join("\n\n"); } catch { /* the log only */ }   // Markdown first
          const info = await P.explainPersonCheck(ctx, { check: c.name, output: log, report: report || undefined, cwd: ctx.task.worktree && fs.existsSync(ctx.task.worktree) ? ctx.task.worktree : ctx.project.local.path, head: pr.headSha });
          ciNotes.human.push(`${c.name} – ${d.needs}${info ? `\n${P.personCheckText(ctx.task.source_ref ?? ctx.task.id, info, c.name, d.needs ?? "")}` : ""}`);
          continue;
        }
        if (d.cls === "flaky" && gh.rerunJob && c.jobId) {
          try {
            const rr = await gh.rerunJob(f.repo, c.jobId);
            if (!rr.ok) throw new Error("re-run refused");
            setMeta(key, new Date().toISOString());
            audit("service", "ci.rerun", ctx.task.id, { repo: f.repo, num: f.num, check: c.name });
            ciNotes.reran.push(c.name);
            continue;
          } catch { /* the re-run failed: treat it as a real failure */ }
        }
        push({ kind: "check", id: `c:${c.name}:${pr.headSha.slice(0, 12)}`, check: c.name, author: "CI", url: c.url,
          ciClass: d.cls === "auto" ? "auto" : "agent", fixCommand: d.fixCommand, dependency: d.dependency, word: d.dependency ? "dependency" : checkWord(d, c.name),
          body: `CI check "${c.name}" failed (${c.conclusion}) on ${pr.headSha.slice(0, 7)}\n\n${log}` });
      }
    }
    let told = [
      ciNotes.human.length ? `**Needs a person (not faked):**\n${ciNotes.human.map((x) => `- ${x}`).join("\n")}` : "",
      ciNotes.base.length ? `**Not caused by this PR (left alone):**\n${ciNotes.base.map((x) => `- ${x}`).join("\n")}` : "",
      ciNotes.reran.length ? `**Re-ran once (runner problem):** ${ciNotes.reran.join(", ")}` : "",
    ].filter(Boolean).join("\n\n");
    if (!items.length) {
      // only re-runs, human checks or old failures: say so in one short message; watch CI again when a job was re-run
      if (told) {
        if (ciNotes.reran.length || ciPending.length) watchCi({ projectId: ctx.project.id, repo: f.repo, num: f.num, sha: pr.headSha, by: f.by, via: f.via, round: f.ciRound ?? 1 });
        await notify({ kind: ciNotes.human.length ? "failed" : "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `ci-notes:${f.repo}#${f.num}:${pr.headSha}:${sha256(told).slice(0, 10)}`,
          title: ciNotes.human.length ? `⚠️ CI on PR #${f.num} needs a person` : `🔁 CI on PR #${f.num}: nothing to change in the code`, body: told, url: pr.url });
        return { status: "done", note: told.split("\n")[0] };
      }
      // nothing to fix yet, but CI is still running: watch it and fix whatever fails
      if (ciPending.length) {
        watchCi({ projectId: ctx.project.id, repo: f.repo, num: f.num, sha: pr.headSha, by: f.by, via: f.via, round: f.ciRound ?? 1 });
        await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `fix-wait:${ctx.task.id}`, title: `⏳ CI is still running on PR #${f.num}`,
          body: `Nothing has failed yet${f.mode === "ci" ? "" : " and no review comment is open"}.\n\n- **Still running:** ${ciPending.join(", ")}\n- **Passed:** ${ciPassed}\n\nI'm watching it. ${loadSettings().pr?.autoFixCi !== false ? "If a check fails I'll fix it, push the fix and tell you" : "If a check fails I'll fix it and show you the fix first"}; if all pass I'll tell you.`, url: pr.url });
        return { status: "done", note: `CI running (${ciPending.length}) – watching` };
      }
      const none = f.mode === "issues" ? "The QA issues are already closed or handled."
        : f.mode === "ci" ? `Every CI check passes (${ciPassed}).`
        : `Every review comment is resolved or already answered, and every CI check passes (${ciPassed}).`;
      await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `fix-none:${ctx.task.id}`, title: `👍 Nothing to fix on PR #${f.num}`, body: none, url: pr.url });
      return { status: "done", note: "nothing open" };
    }

    // the PR's branch, in this task's own folder (a local branch of its own; the push goes to the PR's branch)
    const repo = ctx.project.local.path;
    const ref = `refs/aiw/fix/${f.num}`;
    G.git(repo, ["fetch", "--quiet", "--force", G.remoteUrl(f.repo), `+refs/heads/${pr.headRef}:${ref}`], { extraHeader: gh.gitAuthHeader() });
    const sha = G.git(repo, ["rev-parse", ref]);
    G.git(repo, ["fetch", "--quiet", G.remoteUrl(f.repo), `+refs/heads/${pr.baseRef}:refs/aiw/base/${pr.baseRef}`], { extraHeader: gh.gitAuthHeader(), allowFail: true });
    const branch = G.uniqueBranch(repo, `aiw-fix/${f.num}`);
    // a job beside a ticket gets its own folder: the ticket's build folder (same item id) is never replaced
    // 2.2 (E1): packages as a ticket's folder gets them (lockfile env / own install, asynchronous) – no blocking npm ci
    const wt = G.createWorktree(repo, ctx.project.id, scoped ? jobFolderId(ctx.task.id, "fix", f.num) : ctx.task.id, branch, sha, ctx.project.conventions?.env?.linkedDirs ?? [], { installPackages: false });
    // 2.5 (B6): packages only when something will run here now (a project fix command); a code fix installs them in
    // fix_apply, and a job with replies only never needs them
    if (items.some((x) => x.ciClass === "auto" && x.fixCommand)) { const { ensureNodePackages } = await import("./nodeEnv.js"); await ensureNodePackages(wt, repo); }
    ctx.task = { ...ctx.task, worktree: wt, branch };

    // W9: lint / format checks and vulnerable dependencies with a local fix command are fixed by that command here – no AI
    const personNotes: string[] = [];
    for (const i of items.filter((x) => x.ciClass === "auto" && x.fixCommand)) {
      if (i.acceptBy) {
        // a person accepted the check's new results: run the repository's own accept command exactly as the CI job runs
        const { acceptResultsHere } = await import("./personCheck.js");
        const a = await acceptResultsHere(ctx, wt, i.check!, i.fixCommand!, i.acceptBy);
        // your decision is used up only once the attempt has ENDED (20 Nov: cleared first, a crash's retry forgot it)
        (await import("./tasks.js")).mergeData(ctx.task.id, { acceptResults: null });
        i.autoFixed = a.ok && a.files.length > 0;
        if (!i.autoFixed) { personNotes.push(`${i.check} – accepting the new results did not work: ${a.ok ? "nothing changed" : a.why}`); i.personOnly = true; }
        continue;
      }
      const before = G.headSha(wt);
      const r = await G.runCommand(i.fixCommand!, wt, 10 * 60_000).catch((e: any) => ({ code: 1, output: String(e?.message ?? e) }));
      const changed = G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;
      if (changed) G.commitAll(wt, i.dependency ? `fix(deps): update ${i.dependency.join(", ") || "vulnerable packages"} (${i.check})` : `style: ${i.word ?? "lint"} fixes (${i.check})`);
      i.autoFixed = G.headSha(wt) !== before;
      if (i.autoFixed) continue;
      const missingTool = r.code === 127 || /not (found|recognized)|ENOENT|No such file or directory/i.test(String((r as any).output ?? ""));
      if (i.dependency) {
        // a lock file can't be rewritten by hand safely (hashes): never hand it to the code agent, tell a person once
        personNotes.push(`${i.check} – run \`${i.fixCommand}\` and push${missingTool ? ` (\`${toolOf(i.fixCommand!)}\` is not installed on this computer)` : ` (it changed nothing here, exit ${r.code})`}`);
        i.personOnly = true;
        continue;
      }
      i.ciClass = "agent";
      i.body += `\n\nThe project's fix command \`${i.fixCommand}\` ${missingTool ? `could not run here (\`${toolOf(i.fixCommand!)}\` is not installed)` : `changed nothing (exit ${r.code})`}.`;
    }
    if (personNotes.length) {
      items = items.filter((i) => !i.personOnly);
      const more = `**Needs a person (not faked):**\n${personNotes.map((x) => `- ${x}`).join("\n")}`;
      if (!items.length) {
        const all = [told, more].filter(Boolean).join("\n\n");
        await notify({ kind: "failed", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `ci-notes:${f.repo}#${f.num}:${pr.headSha}:${sha256(told).slice(0, 10)}`,
          title: `⚠️ CI on PR #${f.num} needs a person`, body: all, url: pr.url });
        return { status: "done", note: personNotes[0] };
      }
      told = [told, more].filter(Boolean).join("\n\n");
    }

    // the ticket behind the PR (title / branch / description), and the lead's contract when it is a multi-repo ticket
    const keys = ctx.project.jira?.keys ?? [];
    const key = (keys.length ? new RegExp(`\\b(${keys.join("|")})-\\d+\\b`, "i") : /\b[A-Z][A-Z0-9]+-\d+\b/).exec(`${pr.title} ${pr.headRef} ${pr.body}`)?.[0]?.toUpperCase();
    let ticket: any = { key: key ?? `PR-${f.num}`, title: pr.title, description: pr.body };
    if (key) { try { const i = await clients.jira()?.getIssue(key); if (i) ticket = { key: i.key, title: i.title, description: i.description, url: i.url, comments: i.comments ?? [] }; } catch { /* optional */ } }
    const lead = key ? listTasks({ limit: 2000 }).find((t) => t.playbook === "dev-lead" && (t.data.ticket?.key ?? "").toUpperCase() === key && t.data.contract) : undefined;

    // tests that can't run on this computer don't stop the work (same rule as building a ticket)
    const env = ctx.project.conventions?.env;
    const testCmd = ctx.project.local.testCommand;
    // (same rule as building a ticket: a stale "broken" note doesn't count when a working Python is found for the repo)
    const { isPythonBackend, findPython } = await import("./localStack.js");
    if (env?.brokenPython && (!testCmd || testCmd.includes(env.brokenPython)) && !(isPythonBackend(repo) && findPython(repo))) markUntested(ctx, "the project's Python environment can't start on this computer");

    let budget = 120_000;
    const files = pr.files.map((x) => { const patch = x.patch ? truncate(x.patch, Math.max(0, Math.min(15_000, budget))) : undefined; budget -= patch?.length ?? 0; return { ...x, patch }; });
    ctx.save({ ciPending, prInfo: { ...pr, files }, fixItems: items, baseSha: sha, prHeadRef: pr.headRef, ticket, contract: lead?.data.contract ?? null, worktreePath: wt, branchName: branch,
      ciNotes: told || null, fix: f });
    return { status: "ok", note: `${items.length} open item(s) on ${pr.headRef}` };
  },

  /** Decide every item from the Brain, ticket, PRD and code; ask the developer only for real product decisions. */
  async fix_plan(ctx) {
    // a dev-claude ticket's PR: the ticket's own session fixes it (steps/claudeFix.ts); null → the agents below, as before
    { const { claudeFix } = await import("./steps/claudeFix.js"); const viaLead = await claudeFix(ctx); if (viaLead) return viaLead; }
    // §9.1 drift check: the code note from when the ticket was understood – unchanged code is not explored again
    const drift = codeNoteBlock(ctx);
    if (drift.reason) ctx.save({ codeDrift: { status: drift.status, reason: drift.reason, at: new Date().toISOString() } });
    const d = ctx.task.data;
    const pr: PrReviewInfo = d.prInfo;
    const all: FixItem[] = d.fixItems ?? [];
    // checks already fixed by the project's own command need no agent (W9: lint/format → no AI)
    const autoDone = all.filter((i) => i.ciClass === "auto" && i.autoFixed).map((i) => ({ n: i.n, action: "auto", reason: `fixed with \`${i.fixCommand}\``, instruction: `ran \`${i.fixCommand}\``, reply: "" }));
    const items: FixItem[] = all.filter((i) => !autoDone.some((x) => x.n === i.n));
    if (!items.length) {
      ctx.save({ fixPlan: { summary: `Fixed ${autoDone.length} check${autoDone.length === 1 ? "" : "s"} with the project's own commands.`, items: autoDone, cross: [] },
        plan: { summary: `Make the failing CI checks pass on PR #${pr.number}`, steps: autoDone.map((x) => x.instruction), files: [], tests: [], risks: [] } });
      return { status: "ok", note: `${autoDone.length} fixed by local commands (no AI)` };
    }
    const others =(getProject(ctx.project.id)?.group ? (await import("./routing.js")).groupMembers(ctx.project) : [ctx.project]).filter((p) => p.id !== ctx.project.id);
    const brain = buildContextPack(ctx.project.id, `${d.ticket?.title ?? ""}\n${d.ticket?.description ?? ""}\n${items.map((i) => i.body).join("\n")}`, 8000).text;
    const diff = truncate(G.git(ctx.task.worktree!, ["diff", `refs/aiw/base/${pr.baseRef}...HEAD`], { allowFail: true }) || pr.files.map((x) => `### ${x.path}\n${x.patch ?? ""}`).join("\n\n"), 30_000);
    // 2.6 (C4): back after your answers – only the items that were waiting for a decision are decided again; the rest keep
    // their decisions (the resolver does not re-read every item, the diff and the Brain for them)
    const prevPlan: any[] = d.fixPlan?.items ?? [];
    const openNs = new Set(prevPlan.filter((x: any) => x.action === "needs_decision").map((x: any) => x.n));
    const resumeOpen = prevPlan.length > 0 && openNs.size > 0 && (d.clarifications ?? []).length > Number(d.fixPlanClarAt ?? 0);
    const toDecide = resumeOpen ? items.filter((i) => openNs.has(i.n)) : items;
    const list = toDecide.map((i) => `**${i.n}.** ${i.kind === "issue" ? `QA issue #${i.issue}` : i.kind === "check" ? `failing CI check "${i.check}"` : i.kind === "thread" ? `on \`${i.path}\`${i.line ? ` line ${i.line}` : ""}` : i.kind === "request" ? "request from the other repository" : "general comment"} – ${i.author}\n${untrusted(`comment:${i.id}`, i.kind === "check" ? truncateMiddle(i.body, 14_000, 0.3) : truncateMiddle(i.body, 4000, 0.3))}`).join("\n\n");
    // 2.4 (P2): what a fix must keep – the ticket's design document (decisions, contract, criteria) and the team's rules
    const design = ticketDesignFor(ctx);
    const rules = rulesBlock(ctx.project, 3000);
    const prompt = [
      ticketBlock(ctx.task),
      design.doc ? `## The ticket's design document (decisions and contract – a fix keeps them unless an item changes them)\n${design.doc}` : "",
      rules ? `## The team's rules\n${rules}` : "",
      `## Product requirements and project knowledge (PRD sections, standards, past tasks)\n${brain}`,
      d.contract ? `## Contract between the repositories\n${contractText(d.contract)}` : "",
      others.length ? `## Other repositories of this product (read-only, for context)\n${others.map((o) => `- ${o.id}: ${o.local.path}`).join("\n")}` : "",
      `## The pull request #${pr.number}: ${pr.title}\n${untrusted(`pr-description:${pr.number}`, truncate(pr.body, 3000))}\n\n## Its change\n${untrusted("diff", diff)}`,
      drift.block,
      resumeOpen
        ? `## Already decided (keep these – context only)\n${prevPlan.filter((x: any) => x.action !== "needs_decision").map((x: any) => `- item ${x.n}: ${x.action}${x.instruction ? ` – ${x.instruction}` : ""}`).join("\n")}\n\n## Items to decide now, using the developer's answers in the ticket block (${toDecide.length})\n${list}`
        : `## Items to handle (${items.length})\n${list}`,
      (d.feedback ?? []).length ? `## What the developer wants changed in your previous decisions\n${d.feedback.map((x: string) => `- ${x}`).join("\n")}` : "",
      "If a comment asks for something the ticket does not cover (new scope), use action needs_decision, start the question with \"Outside the ticket:\" and offer the options \"Do it in this PR\" and \"Suggest a separate ticket\".",
      "The PR's code is the current directory (read-only in this step). Do not modify anything.",
    ].filter(Boolean).join("\n\n");
    const r = await ctx.agent("comment-resolver", prompt, { cwd: ctx.task.worktree!, dirs: others.map((o) => o.local.path).filter((p) => fs.existsSync(p)), tools: ["Read", "Grep", "Glob"], maxTurns: 30 });
    // G19: a request outside the ticket is done only when your rules allow it; otherwise it is asked, then answered with a new-ticket suggestion
    const directives = d.directives ?? {};
    // 21 Nov (Phase D): auto mode decides an outside-the-ticket request like "scope_creep: do" (and records it)
    const { decide: decideGate } = await import("../policy/gate.js");
    const { recordAutoDecision } = await import("../policy/autoMode.js");
    const creep = decideGate("scope_creep", ctx.task, { settings: ctx.settings, project: ctx.project });
    const outsideOk = !!(directives.scope_creep === "do" || directives.no_questions || (creep.auto && creep.proceed));
    const autoNotes: string[] = [];
    let decisions = (r.data.items ?? []).filter((x: any) => toDecide.some((i) => i.n === x.n)).map((x: any) => {
      if (x.action !== "needs_decision" || !OUTSIDE_TICKET.test(x.question ?? "")) return x;
      if (outsideOk && creep.auto && !(directives.scope_creep === "do" || directives.no_questions)) autoNotes.push(`comment ${x.n}: did the extra request in this PR`);
      return outsideOk ? { ...x, action: "fix", scope: "outside", instruction: x.instruction || x.question.replace(OUTSIDE_TICKET, "").replace(/^[\s:–-]+/, ""), reply: x.reply || "Done in this PR." } : { ...x, scope: "outside" };
    });
    // 21 Nov (Phase D): auto mode takes the resolver's recommended option for a decision – except a product decision it
    // is not sure about (confidence below 0.5), which still comes to you
    decisions = decisions.map((x: any) => {
      if (x.action !== "needs_decision" || x.scope === "outside" || !x.question) return x;
      const q = decideGate("question", ctx.task, { settings: ctx.settings, project: ctx.project, questionKind: "product", confidence: typeof x.confidence === "number" ? x.confidence : 0 });
      if (!(q.auto && q.proceed)) return x;
      const pick = (x.options ?? [])[0] ?? "the safest choice";
      autoNotes.push(`comment ${x.n}: "${x.question}" → ${pick}`);
      return { ...x, action: "fix", decidedBy: "auto_mode", instruction: `${x.instruction || x.question} – use the recommended option: ${pick}`, reply: x.reply || "Changed as discussed." };
    });
    if (autoNotes.length) await recordAutoDecision(ctx.task, "comment_fix", "the comment resolver recommended it and it was sure enough", { what: `decided ${autoNotes.length} review point${autoNotes.length === 1 ? "" : "s"} (${truncate(autoNotes.join("; "), 200)})`, sha: String(pr.headSha ?? pr.number) });
    // 2.6 (C4): the items decided in the earlier round keep their decision
    if (resumeOpen) decisions = [...prevPlan.filter((x: any) => x.action !== "needs_decision" && x.action !== "auto" && !decisions.some((y: any) => y.n === x.n)), ...decisions];
    const ask = decisions.filter((x: any) => x.action === "needs_decision" && x.question);
    if (ask.length && clarifyRoundsLeft(ctx.task, ctx.settings) > 0) {
      ctx.save({ fixPlan: { summary: r.data.summary, items: [...decisions, ...autoDone] }, fixPlanClarAt: (ctx.task.data.clarifications ?? []).length });
      return { status: "need_info", questions: normaliseQuestions(ask.map((x: any) => ({ question: `Comment ${x.n} (${items.find((i) => i.n === x.n)?.author}): ${x.question}`, options: x.options ?? [] })), 3), context: `While working through the comments on PR #${pr.number}` };
    }
    // still undecided after the questions: outside the ticket → reply with a new-ticket suggestion; otherwise the recommended option
    const final = [...decisions.map((x: any) => (x.action !== "needs_decision" ? x
      : x.scope === "outside" ? { ...x, action: "answer", reason: "outside this ticket", reply: x.reply || "Good point – this is outside this ticket, so I suggest a separate ticket for it." }
      : { ...x, action: "fix", instruction: `${x.instruction || x.question} – use the recommended option: ${(x.options ?? [])[0] ?? "the safest choice"}`, reply: x.reply || "Changed as discussed." })), ...autoDone];
    // a fix that belongs in another repository of the ticket: that repository's PR gets it as a request
    const cross: string[] = [];
    for (const x of final.filter((y: any) => y.action === "other_repo" && y.otherRepo)) {
      const target = (await findTicketPrs(d.ticket?.key ?? "")).find((p) => p.project.id === x.otherRepo || p.repo.toLowerCase().endsWith(`/${x.otherRepo}`.toLowerCase()));
      if (target && target.repo.toLowerCase() !== d.fix.repo.toLowerCase()) {
        const { task } = startFixTask(target.project, target.repo, target.num, d.fix.by, d.fix.via, { requests: [`From the review of ${d.fix.repo}#${d.fix.num}: ${x.instruction}`] });
        cross.push(`${x.otherRepo}: ${task.source_ref}`);
      } else cross.push(`${x.otherRepo}: no open PR found – change it there yourself`);
    }
    const fixes = final.filter((x: any) => x.action === "fix");
    ctx.save({
      fixPlan: { summary: r.data.summary, items: final, cross },
      plan: { summary: items.every((i) => i.kind === "check") ? `Make the failing CI checks pass on PR #${pr.number}` : `Address the review feedback on PR #${pr.number}`, steps: fixes.map((x: any) => { const i = items.find((y) => y.n === x.n)!; return `Item ${x.n}${i.check ? ` (CI check "${i.check}")` : i.path ? ` (${i.path}${i.line ? `:${i.line}` : ""})` : ""}: ${x.instruction}`; }), files: [], tests: ["Add or update tests for every behaviour change"], risks: [] },
      // 2.4 (P2): the ticket's own criteria stay next to the items – a fix must not break what the ticket promised
      requirements: { acceptanceCriteria: [...fixes.map((x: any) => `Item ${x.n} is addressed: ${x.instruction}`), ...design.criteria.map((c: string) => `Still true (from the ticket): ${c}`)] },
      contextPack: [rules ? `## The team's rules\n${rules}` : "", design.doc ? `## The ticket's design document\n${design.doc}` : "", brain].filter(Boolean).join("\n\n"),
      // the implementer gets the failing CI output itself, not only the instruction
      ciFailures: items.filter((i) => i.kind === "check" && fixes.some((x: any) => x.n === i.n)).map((i) => truncate(i.body, 8000)),
    });
    return { status: "ok", note: `${fixes.length} to fix, ${final.length - fixes.length} replies only${drift.reason ? ` · code note: ${drift.reason}` : ""}` };
  },

  /** Make the code changes (the normal implement + test loop), only when something needs a change. */
  async fix_apply(ctx) {
    // 2.5 (B6): the code is about to change and be tested – the folder needs its packages now (idempotent)
    if (ctx.task.worktree && fs.existsSync(ctx.task.worktree)) { try { const { ensureNodePackages } = await import("./nodeEnv.js"); await ensureNodePackages(ctx.task.worktree, ctx.project.local.path); } catch { /* the tests report a missing package */ } }
    // A fix planned before the CI rules (W9) existed has check items without a class: "needs a person" checks
    // (baselines, evals) and lock-file updates would be handed to the code agent, which can never make them pass.
    // Look at the PR again with today's rules (fresh checks, fresh classes, fresh plan) before changing any code.
    if (isLegacyCiPlan(ctx.task.data.fixItems) && ctx.task.data.reclassifiedV !== 2) {
      // the old items and plan go too: otherwise fix_prepare sees "workspace reused" and the same old plan comes back
      ctx.save({ reclassified: new Date().toISOString(), reclassifiedV: 2, implementation: null, implementAttempt: 0, stuck: null, fixItems: null, fixPlan: null, baseSha: null, ciFailures: null, feedback: [] });
      ctx.task = { ...ctx.task, data: { ...ctx.task.data, fixItems: null, fixPlan: null, baseSha: null } };
      const prep = await FIX_STEPS.fix_prepare(ctx);
      if (prep.status !== "ok") return prep;
      const plan = await FIX_STEPS.fix_plan(ctx);
      if (plan.status !== "ok") return plan;
    }
    if (!(ctx.task.data.fixPlan?.items ?? []).some((x: any) => x.action === "fix")) return { status: "ok", note: "no code change needed" };
    if ((await import("./steps/claudeFix.js")).fixedByLead(ctx.task)) return { status: "ok", note: "changed by the ticket's session" };
    if (G.headSha(ctx.task.worktree!) !== ctx.task.data.baseSha && ctx.task.data.implementation && !(ctx.task.data.feedback ?? []).length) return { status: "ok", note: "already changed" };
    return STEPS.implement_test(ctx);
  },

  async fix_review(ctx) {
    if (G.headSha(ctx.task.worktree!) === ctx.task.data.baseSha) return { status: "ok", note: "no code change" };
    // a fix made by the ticket's own session still gets the independent reviewer (quality over cost)
    // only the project's own fix commands changed code (lint / format): nothing for a reviewer agent to judge
    if (!(ctx.task.data.fixPlan?.items ?? []).some((x: any) => x.action === "fix")) return { status: "ok", note: "local fix commands only" };
    return STEPS.reviews(ctx);
  },

  /** Show the developer everything: per comment what was done and the reply; the change; the checks. */
  async fix_gate(ctx) {
    // the fix's OWN approval (job-scoped on engine v2) – never the ticket's create_pr approval
    const a = fixApproval(ctx.task);
    if (a?.action === "push_fixes" && a.state === "approved") return { status: "ok", note: "approved" };
    const wt = ctx.task.worktree!;
    // 20 Nov: a fix on an open PR went out after only the quick checks – the PR's CI then failed on jobs never run here
    // (service-backed tests, E2E, the regression replay). Every CI job and the whole suite pass HERE before you are asked
    // to push, exactly like before a new PR. Once per commit. Only when the code agent changed code: a fix made only by
    // the project's own lint / format commands is checked by the quick checks and the PR's CI (like fix_review).
    const codeFix = (ctx.task.data.fixPlan?.items ?? []).some((x: any) => x.action === "fix");
    if (codeFix && G.headSha(wt) !== ctx.task.data.baseSha && ctx.task.data.fixVerifiedHead !== G.headSha(wt)) {
      const { greenOrFix, failureSummary, stuckResult, personCheckStop } = await import("./steps.js");
      const P = await import("./personCheck.js");
      // 3.5 (quick): lint / format / types, the change's tests, the guard tests and the tests GitHub's CI reported failing
      // (ciLogTestFiles) – GitHub's CI re-runs everything on the push and is watched again
      const allChecks = localCiMode(ctx.settings) === "quick"
        ? "Before pushing the fix to the PR: lint / format / types, the tests GitHub's CI reported failing, the change's tests and the guard tests"
        : "Before pushing the fix to the PR: every CI check and the WHOLE test suite";
      let g = await greenOrFix(ctx, wt, allChecks, 2, true);
      // you accepted the new results for this check ("accept results …"): the repository's own command runs now
      if (!g.ok && g.needsPerson && P.acceptFor(ctx.task.id, g.needsPerson)) {
        const pc = await personCheckStop(ctx, wt, g, "Before pushing the fix");
        if (!pc.accepted) return pc.result;
        g = await greenOrFix(ctx, wt, allChecks, 2, true);
      }
      // a person's check (eval / recorded baseline) that the PR ALREADY fails is not made worse by this fix – it must not
      // hold every later fix back (e.g. a comment fix on a PR whose regression replay waits for a re-record); it is named
      let alreadyRed = false;
      if (!g.ok && g.needsPerson) {
        const check = g.needsPerson.trim().toLowerCase();
        try {
          const pr: PrReviewInfo | undefined = ctx.task.data.prInfo;
          const head = pr?.headSha ?? ctx.task.data.baseSha;
          const gh = clients.github();
          const now = head && gh?.prChecks ? await gh.prChecks(ctx.task.data.fix.repo, head) : undefined;
          alreadyRed = !!now?.some((c) => c.state === "failed" && c.name.trim().toLowerCase() === check);
        } catch { /* unknown: treat as new */ }
      }
      const stillRed: string[] = [];
      if (!g.ok && g.needsPerson && alreadyRed) {
        // every OTHER check must still pass before the push
        const info = await P.explainPersonCheck(ctx, { check: g.needsPerson, output: g.personOutput ?? g.failure, report: g.personReport, cwd: wt, head: G.headSha(wt) });
        stillRed.push(`"${g.needsPerson}" still fails – it already failed on the PR before this fix, and you decide it:\n${P.personCheckText(ctx.task.source_ref ?? ctx.task.id, info, g.needsPerson, g.failure)}`);
        g = await greenOrFix(ctx, wt, allChecks, 2, true, [g.needsPerson]);
      }
      if (!g.ok && g.needsPerson) return (await personCheckStop(ctx, wt, g, "Before pushing the fix")).result!;
      if (!g.ok) return stuckResult(ctx, { step: "fix_gate", failed: failureSummary(g.failure), tried: `${g.rounds} fix rounds on every CI check and the whole suite` });
      ctx.save({ fixVerifiedHead: G.headSha(wt), fixCheckNotes: [...stillRed, ...(g.preexisting ?? []).map((p) => `Already failing on the base branch: ${p}`), ...(g.notRun ?? []).map((n) => `Not run here: ${n}`), ...(g.flaky ? ["A test failed once and passed on the re-run (flaky)"] : [])] });
    }
    // F4: money held as a float in the fix – shown with the fix before you approve the push (major when the repo keeps money exactly)
    if (G.headSha(wt) !== ctx.task.data.baseSha) {
      const money = scanMoney(G.diffAgainst(wt, ctx.task.data.baseSha), wt, ctx.task.data.baseSha);
      ctx.save({ scans: { ...(ctx.task.data.scans ?? {}), numeric: money.findings.map(({ file, line, detail, severity }) => ({ file, line, detail, severity })) } });
    }
    const d = ctx.task.data;
    const binding = { repo: d.fix.repo, branch: d.prHeadRef, baseSha: d.baseSha, headSha: G.headSha(wt), diffHash: G.diffHash(wt, d.baseSha) };
    const ap = requestApproval(ctx.task.id, "push_fixes", binding);
    ctx.save({ fixApprovalId: ap.id });
    const pr: PrReviewInfo = d.prInfo;
    const needsYou = (d.fixPlan?.items ?? []).some((x: any) => x.action === "needs_decision");
    // the policy gate: CI fixes follow auto_fix_ci (settings.pr.autoFixCi or your rule), comment fixes auto_resolve;
    // rails (protected branch, secrets, local-only files) refuse; protected paths always ask. The older item-level
    // "no approvals" flag does the same for comment fixes.
    const { canPush } = await import("../policy/gate.js");
    // comment and QA fixes are shown to you first (your rule) unless you set "resolve comments without asking";
    // CI fixes follow auto_fix_ci (pushed straight away by default)
    const g = canPush(ctx.task.id, { branch: d.prHeadRef, files: d.baseSha ? G.changedFiles(wt, d.baseSha) : [], purpose: d.fix?.mode === "ci" ? "ci_fix" : "comment_fix" });
    if (g.verdict === "deny") return { status: "fail", reason: g.reason };
    const byPolicy = g.verdict === "allow" || !!d.directives?.no_approvals;
    if (byPolicy && !needsYou) {
      decide(ap.id, "approved", d.fix?.mode === "ci" ? "policy:auto-fix-ci" : "policy:no-approvals", "policy");
      return { status: "ok", note: d.fix?.mode === "ci" ? "CI fix pushed without asking (your preference)" : "pushed without asking (no approvals)" };
    }
    // 21 Nov (Phase D): auto mode pushes the checked fixes itself (the decisions left open were already asked in
    // fix_plan) – protected paths, someone else's branch and destructive migrations still ask
    if (!needsYou) {
      const { decide: decideGate } = await import("../policy/gate.js");
      const kind = d.fix?.mode === "ci" ? "ci_fix" : "comment_fix";
      const auto = decideGate(kind, ctx.task, { settings: ctx.settings, project: ctx.project, rail: g, diff: d.baseSha ? G.diffAgainst(wt, d.baseSha) : undefined });
      if (auto.auto && auto.proceed) {
        const { approveByPolicy } = await import("../approvals/approvals.js");
        const { recordAutoDecision } = await import("../policy/autoMode.js");
        approveByPolicy(ap.id, "auto_mode");
        await recordAutoDecision(ctx.task, kind, auto.why, { approvalId: ap.id, action: "push_fixes", what: kind === "ci_fix" ? `pushing the CI fix to PR #${pr.number}` : `pushing the review fixes to PR #${pr.number}` });
        return { status: "ok", note: "fixes approved by auto mode" };
      }
    }
    await notify({ kind: "approval_needed", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, approvalId: ap.id, approvalAction: "push_fixes", dedupeKey: ap.id,
      title: `🛠️ Fixes for PR #${pr.number} ready – ${ctx.project.id}`, body: fixPreview(jobScoped(ctx.task) ? ctx.task : getTask(ctx.task.id)!), url: pr.url });
    return { status: "await_approval", approvalId: ap.id };
  },

  /** An open frontend PR without real screenshots gets them (recipe pr_screenshots). */
  async pr_screenshots(ctx) {
    const { prScreenshotsStep } = await import("./screenshots.js");
    return prScreenshotsStep(ctx);
  },

  /** Push to the same PR and reply in each thread (never resolves threads, never merges); then QA runs. */
  async fix_publish(ctx) {
    const a = fixApproval(ctx.task);
    if (!a || a.state !== "approved" || a.action !== "push_fixes") return { status: "fail", reason: "No approval to push the fixes" };
    const wt = ctx.task.worktree!;
    const bind = verifyBinding(a, wt);
    if (!bind.ok) return { status: "pause", reason: `STALE: ${bind.reason}` };
    const gh = clients.github();
    if (!gh) return { status: "fail", reason: "GitHub is not connected" };
    const d = ctx.task.data;
    const url = G.remoteUrl(d.fix.repo);
    const changed = G.headSha(wt) !== d.baseSha;
    let pushed = "";
    let pushedSha = "";
    let changedList: string[] = [];
    if (changed) {
      // someone pushed to the PR meanwhile: put these fixes on top (no force push); a conflict stops here
      const remote = G.git(ctx.project.local.path, ["ls-remote", url, `refs/heads/${d.prHeadRef}`], { extraHeader: gh.gitAuthHeader(), allowFail: true }).split(/\s+/)[0];
      if (remote && remote !== d.baseSha) {
        G.git(wt, ["fetch", "--quiet", url, `refs/heads/${d.prHeadRef}`], { extraHeader: gh.gitAuthHeader() });
        if (!G.rebaseOnto(wt, "FETCH_HEAD")) return { status: "pause", reason: `The PR's branch got new commits that conflict with these fixes. Resolve in ${wt} and say "resume ${ctx.task.source_ref}".` };
      }
      const diff = G.diffAgainst(wt, d.baseSha);
      const marks = attributionInDiff(diff);
      if (marks.length) return { status: "fail", reason: `Hard rule: the change mentions Claude/AI – ${marks.slice(0, 3).map((m) => `${m.file}: "${m.line}"`).join("; ")}` };
      const log = G.git(wt, ["log", "--format=%an <%ae>%n%B", `${d.baseSha}..HEAD`], { allowFail: true });
      if (attributionHits(log).length) return { status: "fail", reason: "Hard rule: a commit message mentions Claude/AI" };
      const secrets = scanDiff(diff);
      if (secrets.length) return { status: "fail", reason: `Possible secrets in the change: ${secrets.map((s) => `${s.rule} in ${s.file}`).join(", ")}` };
      // F4: money as a float never blocks a push you approved (it was shown before) – it is recorded with its evidence
      { const money = scanMoney(diff, wt, d.baseSha).findings; if (money.length) audit("service", "scan.numeric", ctx.task.id, { findings: money.slice(0, 10) }); }
      try { G.git(wt, ["push", "--quiet", url, `HEAD:refs/heads/${d.prHeadRef}`], { extraHeader: gh.gitAuthHeader() }); }   // never forced
      catch (e: any) { const refused = G.pushRefusal(e, d.fix.repo, d.prHeadRef); if (!refused) throw e; return { status: "pause", reason: refused }; }
      pushedSha = G.headSha(wt);
      pushed = pushedSha.slice(0, 7);
      changedList = G.changedFiles(wt, d.baseSha);
      // a frontend PR shows the CURRENT screens: fresh screenshots in its description after every pushed fix
      const { isFrontendProject } = await import("./steps.js");
      if (isFrontendProject(ctx.project)) { const { refreshPrScreenshots } = await import("./screenshots.js"); await refreshPrScreenshots(ctx, d.fix.repo, d.fix.num); }
    }
    // replies: under each review thread; one PR comment for the general comments; on each QA issue
    const items: FixItem[] = d.fixItems ?? [];
    const plan: any[] = d.fixPlan?.items ?? [];
    const general: string[] = [];
    const posted: string[] = [];
    const ids: string[] = [];
    const agreed: string[] = [];
    for (const x of plan) {
      const i = items.find((y) => y.n === x.n);
      if (!i) continue;
      ids.push(i.id);
      if (x.action === "skip" || !x.reply?.trim()) continue;
      const reply = stripAttribution(`${x.reply.trim()}${x.action === "fix" && pushed ? ` (${pushed})` : ""}`);
      if (attributionHits(reply).length) continue;
      const where = i.kind === "thread" ? `${i.path ?? ""}${i.line ? `:${i.line}` : ""}` : i.kind;
      const asked = (String(i.body ?? "").split("\n---\n").pop() ?? "").replace(/\s+/g, " ").slice(0, 160);
      agreed.push(`${where} (${i.author}): ${asked} → ${x.action}: ${reply.replace(/\s+/g, " ").slice(0, 200)}`);
      if (i.kind === "thread" && i.replyTo && gh.replyToReviewComment) { await gh.replyToReviewComment(d.fix.repo, d.fix.num, i.replyTo, reply); posted.push(`thread ${x.n}`); }
      else if (i.kind === "issue" && i.issue && gh.commentOnIssue) { await gh.commentOnIssue(d.fix.repo, i.issue, `${reply}\n\nIn PR #${d.fix.num}.`); posted.push(`issue #${i.issue}`); }
      else if (i.kind === "comment") general.push(`- @${i.author}: ${reply}`);
      // a CI check has nobody to reply to: the re-run of CI is the answer
    }
    if (general.length && gh.commentOnPr) { await gh.commentOnPr(d.fix.repo, d.fix.num, stripAttribution(`Thanks for the review – updates:\n${general.join("\n")}`)); posted.push("one general reply"); }
    setMeta(handledKey(d.fix.repo, d.fix.num), JSON.stringify([...new Set([...handled(d.fix.repo, d.fix.num), ...ids])].slice(-500)));
    rememberReplies(d.fix.repo, d.fix.num, agreed);
    { const last = handledLast(d.fix.repo, d.fix.num); for (const i of items) if (i.kind === "thread" && i.lastId !== undefined && ids.includes(i.id)) last[i.id] = i.lastId; setMeta(handledLastKey(d.fix.repo, d.fix.num), JSON.stringify(last)); }
    // 21 Nov (lessons): each failing CI check fixed here – the check, its first error line and what fixed it – goes into the
    // repository's Brain; it is verified when CI goes green on the PR (ci_watch)
    if (changed) { try { ciFixLessons(ctx, items, plan); } catch { /* a lesson never breaks the push */ } }
    ctx.save({ fixPublished: { pushed: pushed || null, replies: posted, at: new Date().toISOString() } });
    audit("service", "fix.published", ctx.task.id, { repo: d.fix.repo, num: d.fix.num, pushed, replies: posted.length, approvalId: a.id });
    // clean up this task's folder; the PR branch on GitHub has the change
    try { G.removeWorktree(ctx.project.local.path, wt); G.git(ctx.project.local.path, ["branch", "-D", ctx.task.branch!], { allowFail: true }); } catch { /* best effort */ }
    ctx.task = { ...ctx.task, worktree: null, branch: null };
    // W10: the reviewers are asked to look again (both people know: the replies and this request reach the reviewer)
    const reviewers = [...new Set(items.filter((i) => i.kind === "thread" || i.kind === "comment").map((i) => i.author).filter((x) => x && !/\[bot\]$/i.test(x)))];
    let reRequested: string[] = [];
    if (changed && reviewers.length && gh.requestReviewers) {
      try { reRequested = (await gh.requestReviewers(d.fix.repo, d.fix.num, { users: reviewers, teams: [] })).requested; } catch { /* optional */ }
    }
    // CI runs again on the pushed commit: watch it until every check passes (a failing check starts the next round)
    const newSha = pushedSha;
    const watching = !!(changed && newSha && gh.prChecks);
    const fixed = fixedSummary(items, plan, changedList);
    if (watching) watchCi({ projectId: ctx.project.id, repo: d.fix.repo, num: d.fix.num, sha: newSha, by: d.fix.by, via: d.fix.via, round: (d.fix.ciRound ?? 1) + 1, fixed });
    const qa = changed && d.fix.mode !== "ci" && loadSettings().workflow.qaAfterFix !== false;
    let qaRef = "";
    if (qa) {
      const { startQaTask } = await import("./qa.js");
      qaRef = startQaTask(ctx.project, d.fix.repo, d.fix.num, d.fix.by, "after the review fixes").task.source_ref ?? "";
    }
    // G2: a CI fix pushed by your rule gets ONE message – the result after CI ran ("CI green on PR #7 – fixed lint in 2 files")
    if (watching && d.fix.mode === "ci" && a.channel === "policy") return { status: "ok", note: `${pushed} – CI watched` };
    const counts = { fix: 0, reply: 0, "needs-you": 0 } as Record<string, number>;
    for (const x of plan) counts[commentClass(x.action)]++;
    const outside = plan.filter((x) => x.scope === "outside" && x.action !== "fix").map((x) => `comment ${x.n}`);
    await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `fix-done:${ctx.task.id}:${ctx.task.run_no}:${pushed}`,
      title: `✅ Fixes pushed to PR #${d.fix.num}`,
      body: [
        pushed ? `- **Pushed:** ${pushed} to \`${d.prHeadRef}\` (the same PR – nothing merged)` : "- **No code change** – replies only",
        posted.length ? `- **Replied:** ${posted.join(", ")}` : "",
        items.some((i) => i.kind !== "check") ? `- **Comments:** ${counts.fix} fixed, ${counts.reply} answered${counts["needs-you"] ? `, ${counts["needs-you"]} need you` : ""}` : "",
        outside.length ? `- **Outside the ticket:** ${outside.join(", ")} – a separate ticket was suggested` : "",
        reRequested.length ? `- **Review asked again from:** ${reRequested.join(", ")}` : "",
        d.ciNotes ? `\n${d.ciNotes}` : "",
        items.some((i) => i.kind !== "check") ? "- Threads are left for the reviewer to resolve." : "",
        watching ? "\n🔄 I'm watching CI on the new commit and will tell you when every check passes – or fix it again (shown to you first) if one fails." : "",
        qa ? `\n🧪 QA starts now on the updated PR (${qaRef}). Its results come here first.` : "",
        `\n💰 ${costText(ctx.task)}`,
      ].filter(Boolean).join("\n"),
      url: d.prInfo?.url });
    return { status: "ok", note: pushed || "replies only" };
  },
};

// the after-PR steps (ci_watch, rebase, close-out, re-plan) reach STEPS with the fix steps (steps.ts assigns FIX_STEPS)
Object.assign(FIX_STEPS, AFTER_PR_STEPS);

/**
 * Engine v2: answer the questions a job beside an item asked (a comment fix on a ticket's PR asks without moving the
 * item to NEEDS_INFO). The answer goes into the job's own context and the asking step runs again.
 * Returns undefined when no job of that item is waiting for an answer (then answerTask's own rules apply).
 */
export async function answerJob(ref: string, answer: string, by: string, opts: { delegated?: string; perQuestion?: (string | FormAnswer)[]; /** 3.11: only the job that asks exactly these questions */ key?: string } = {}): Promise<{ ok: boolean; message: string } | undefined> {
  const t = getTask(ref);
  if (!t) return undefined;
  const { rowToJob } = await import("../kernel/mailbox.js");
  const rows = dbHandle().prepare("SELECT * FROM jobs WHERE item_id=? AND state='waiting' AND json_extract(data,'$.questions') IS NOT NULL ORDER BY updated_at DESC").all(t.id).map(rowToJob);
  const job = opts.key ? rows.find((j) => questionsKey(normaliseQuestions(j.data.questions, 10)) === opts.key) : rows[0];
  if (!job) return undefined;
  const qs: Question[] = normaliseQuestions(job.data.questions, 10);
  // "you decide" = the recommended option of each question (the agent decides only where there were no options)
  const rec = opts.delegated ? recommendedAnswer(qs, opts.delegated) : undefined;
  const r = rec ? { ok: true as const, answer: rec.answer } : opts.perQuestion ? resolveEach(qs, opts.perQuestion, (await import("./engine.js")).DELEGATED_ANSWER) : resolveReply(qs, answer);
  if (!r.ok) return { ok: false, message: `${t.source_ref ?? t.id}: ${r.message}` };
  const c = job.data.ctx ?? {};
  const clarifications = [...(c.clarifications ?? []), { questions: qs.map((q) => q.question), answer: r.answer, reply: answer.trim(), by, at: new Date().toISOString(), ...(opts.delegated ? { delegated: true } : {}) }];
  const { resumeJob } = await import("../kernel/runner.js");
  resumeJob(job.id, { questions: null, ctx: { ...c, clarifications } });
  audit(`user:${by}`, "job.clarified", t.id, { job: job.id, ...(rec ? { recommended: rec.picked } : {}) });
  if (rec?.picked.length) return { ok: true, message: `👍 Went with the recommended ${rec.picked.length > 1 ? "options" : "option"} for ${t.source_ref ?? t.id}: ${rec.picked.map((p) => `"${p}"`).join(", ")}.` };
  return { ok: true, message: `👍 Thanks – ${t.source_ref ?? t.id} continues with your answer.` };
}

/**
 * 21 Nov (lessons): the failing CI checks a pushed fix round fixed become lessons in the repository's Brain – the check,
 * its first error line (redacted) and what fixed it (the project's own command, or the fix instruction). Source: the
 * PR, so CI going green on it proves them. Checks whose new results a person accepted are recorded by acceptResultsHere.
 */
export function ciFixLessons(ctx: StepCtx, items: FixItem[], plan: any[]): number {
  const d = ctx.task.data;
  if (!d.fix?.repo || !d.fix?.num) return 0;
  const ref = ctx.task.source_ref ?? ctx.task.id;
  let n = 0;
  for (const x of plan) {
    if (x.action !== "fix" && x.action !== "auto") continue;
    const i = items.find((y) => y.n === x.n);
    if (!i || i.kind !== "check" || !i.check || i.acceptBy) continue;
    const lines = String(i.body ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const evidence = lines.find((l) => /\b(error|failed|failure|fail|expected|assert)/i.test(l)) ?? lines[0];
    const auto = x.action === "auto" || (i.ciClass === "auto" && i.autoFixed);
    if (lessonFromCiFix(ctx.project, { check: i.check, word: i.word, command: auto ? i.fixCommand : undefined, instruction: auto ? undefined : x.instruction, evidence, source: `PR ${d.fix.repo}#${d.fix.num}`, refs: [ref] })) n++;
  }
  return n;
}

/** "lint in 2 files", "tests and types in 3 files" – what a CI fix round changed (for the one result message). */
export function fixedSummary(items: FixItem[], plan: any[], files: string[]): string | undefined {
  const done = new Set(plan.filter((x) => x.action === "fix" || x.action === "auto").map((x) => x.n));
  const words = [...new Set(items.filter((i) => i.kind === "check" && done.has(i.n)).map((i) => i.word ?? i.check ?? "a check"))];
  if (!words.length) return undefined;
  const what = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0];
  return files.length ? `${what} in ${files.length} file${files.length === 1 ? "" : "s"}` : what;
}

/** What the developer sees before anything is pushed or replied. */
export function fixPreview(t: Task): string {
  const d = t.data;
  const pr: PrReviewInfo | undefined = d.prInfo;
  const items: FixItem[] = d.fixItems ?? [];
  const blocks: string[] = [`**${pr?.title ?? ""}**\n${d.fix.repo}#${d.fix.num} · ${pr?.headRef ?? ""}${d.ticket?.key ? ` · ticket ${d.ticket.key}` : ""}`];
  if (d.fixPlan?.summary) blocks.push(d.fixPlan.summary);
  blocks.push(`**${items.length} item${items.length === 1 ? "" : "s"}**`);
  for (const x of d.fixPlan?.items ?? []) {
    const i = items.find((y) => y.n === x.n);
    if (!i) continue;
    blocks.push([
      `**${x.n}.** ${ICON[x.action] ?? x.action} · ${i.kind === "issue" ? `issue #${i.issue}` : i.kind === "check" ? `CI check "${i.check}"` : i.path ? `\`${i.path}\`${i.line ? ` line ${i.line}` : ""}` : "general"} · ${i.author}`,
      i.kind === "check" ? `"${i.body.split("\n")[0]}"` : `"${i.body.split("\n---\n").at(-1)!.replace(/^[^:]{1,40}:\s*/, "").replace(/\s+/g, " ")}"`,
      x.action === "fix" ? `→ Changed: ${x.instruction}` : "",
      x.reason && x.action !== "fix" ? `→ Why: ${x.reason}` : "",
      x.reply ? `→ Reply: "${x.reply}"` : "",
    ].filter(Boolean).join("\n"));
  }
  if (d.fixPlan?.cross?.length) blocks.push(`**Other repository**\n${d.fixPlan.cross.map((c: string) => `- ${c}`).join("\n")}`);
  if (d.ciNotes) blocks.push(d.ciNotes);
  const wt = t.worktree;
  if (wt && fs.existsSync(wt) && G.headSha(wt) !== d.baseSha) {
    const files = G.changedFiles(wt, d.baseSha);
    const stat = G.diffStat(wt, d.baseSha);
    blocks.push(`**📄 Changed files (${files.length}, +${stat.added}/-${stat.removed})**\n${files.map((f) => `- ${f}`).join("\n")}`);
  }
  const tests = d.testsUnavailable ? `⚠️ not run on this computer – ${d.testsUnavailable.reason}` : d.tests?.ran ? (d.tests.passed ? "✅ passed" : "❌ failing") : d.implementation ? "no test command" : "no code change";
  const reviews = Object.entries(d.reviews ?? {}).map(([k, v]: any) => `${k} ${v.pass ? "✅" : "⚠️"}`).join(" · ");
  const ci = d.fixVerifiedHead ? `✅ every CI check and the whole test suite passed on this computer${(d.fixCheckNotes ?? []).length ? `\n${(d.fixCheckNotes as string[]).map((x) => `  - ${x}`).join("\n")}` : ""}` : "";
  const money: any[] = d.scans?.numeric ?? [];
  const moneyLine = money.length ? `\n- **Money as a float:** ${money.map((f) => `[${f.severity}] ${f.file}:${f.line} – ${f.detail}`).join("; ")}` : "";
  blocks.push(`**🔎 Checks**\n- **Tests:** ${tests}${ci ? `\n- **CI before pushing:** ${ci}` : ""}${reviews ? `\n- **Review:** ${reviews}` : ""}${moneyLine}`);
  if ((d.ciPending ?? []).length) blocks.push(`⏳ **Still running on GitHub:** ${d.ciPending.join(", ")} – checked again after the push.`);
  const onlyCi = items.every((i) => i.kind === "check");
  blocks.push(onlyCi
    ? "After you approve: the fixes are pushed to the same PR and I watch CI until every check passes. If one fails again, I fix it again and show you first."
    : "After you approve: the fixes are pushed to the same PR, each comment gets its reply, QA runs on the updated PR, and I watch CI until every check passes. Threads are left for the reviewer to resolve.");
  blocks.push(`💰 ${costText(t)}`);
  return blocks.join("\n\n");
}

// ------------------------------------------------------------------ watching CI after a push

/** A PR whose CI is being watched until every check passes. */
interface CiWatch { projectId: string; repo: string; num: number; sha: string; by: string; via: string; round: number; since?: string; fixed?: string }

const WATCH_KEY = "fix.ciwatch";
/** At most this many fix rounds for one PR's CI; then the developer is asked to look. */
export const MAX_CI_ROUNDS = CI_FIX_ROUNDS;

function watches(): CiWatch[] { try { return JSON.parse(getMeta(WATCH_KEY) ?? "[]"); } catch { return []; } }
function saveWatches(w: CiWatch[]) { setMeta(WATCH_KEY, JSON.stringify(w.slice(-50))); }

export function watchCi(w: CiWatch): void {
  // engine v2: the watch is a real ci_watch job on the PR's item (recipes/ci_watch.yaml); v1 keeps the meta list
  if (engineVersion() === "v2") {
    try { if (startCiWatch(w)) return; } catch { /* no kernel item for this PR: fall back to the meta list */ }
  }
  saveWatches([...watches().filter((x) => !(x.repo.toLowerCase() === w.repo.toLowerCase() && x.num === w.num)), { ...w, since: new Date().toISOString() }]);
}

/** engine v2: the watch of this PR ended (green, merged, closed or handed to the developer). */
function watchEnded(repo: string, num: number, error?: string): void {
  if (engineVersion() !== "v2") return;
  void import("../kernel/prs.js").then(({ endCiWatchJob }) => endCiWatchJob(repo, num, error)).catch(() => {});
}

/**
 * Called from the intake loop: for each watched PR, once every check on the watched commit has finished –
 * all passed → tell the developer; something failed → the next fix round (shown first), up to MAX_CI_ROUNDS.
 * A newer commit on the PR (pushed by someone) moves the watch to that commit.
 */
export async function pollCiWatches(): Promise<void> {
  const gh = clients.github();
  if (!gh?.prChecks || !gh.prForReview) return;
  // GitHub down or rate limited (intake/health.ts): the watches wait for the next check
  try { const { isBlockedByConnector } = await import("../intake/healthGate.js"); if (isBlockedByConnector({ id: "", state: "PR_OPEN" }, { type: "ci_watch", recipe: "ci_watch", step_index: 0 })) return; } catch { /* no health table: go on */ }
  if (engineVersion() === "v2") { try { await runCiWatches(); } catch { /* next time */ } }
  const keep: CiWatch[] = [];
  for (const w of watches()) {
    try {
      const pr = await gh.prForReview(w.repo, w.num);
      if (pr.merged || pr.state !== "open") { watchEnded(w.repo, w.num); continue; }
      if (pr.headSha !== w.sha) w.sha = pr.headSha;
      const checks = await gh.prChecks(w.repo, w.sha);
      // GitHub needs a moment to register the runs of a fresh push; give up waiting after 3 hours
      const age = Date.now() - Date.parse(w.since ?? new Date().toISOString());
      if (!checks.length && age < 10 * 60_000) { keep.push(w); continue; }
      if (checks.some((c) => c.state === "pending") && age < 3 * 3_600_000) { keep.push(w); continue; }
      const project = getProject(w.projectId);
      const failed = checks.filter((c) => c.state !== "passed");
      const ref = `FIX-${w.num}@${w.projectId}`;
      if (!failed.length) {
        await notify({ kind: "info", taskRef: ref, dedupeKey: `ci-green:${w.repo}#${w.num}:${w.sha}`, title: w.fixed ? `✅ CI green on PR #${w.num} – fixed ${w.fixed}` : `✅ CI passes on PR #${w.num}`,
          body: `All ${checks.length} checks passed on ${w.sha.slice(0, 7)} (${pr.headRef}).\n\n${checks.map((c) => `- ${c.name} ✅`).join("\n")}\n\nNothing merged – the PR is ready for review.`, url: pr.url });
        audit("service", "fix.ci_green", undefined, { repo: w.repo, num: w.num, sha: w.sha });
        // 21 Nov (lessons): CI green after the fix proves what the fix round learned
        if (project) { try { verifyLessons(project, { source: `PR ${w.repo}#${w.num}`, kinds: ["ci"] }); } catch { /* best effort */ } }
        watchEnded(w.repo, w.num);
        continue;
      }
      const list = failed.map((c) => `- ${c.name} ❌ (${c.state === "pending" ? "still running after 3 hours" : c.conclusion})`).join("\n");
      if (!project || w.round > MAX_CI_ROUNDS || failed.every((c) => c.state === "pending")) {
        await notify({ kind: "failed", taskRef: ref, dedupeKey: `ci-stuck:${w.repo}#${w.num}:${w.sha}`, title: `⚠️ CI still not green on PR #${w.num} – please take a look`,
          body: `${list}\n\n${w.round > MAX_CI_ROUNDS ? `I already tried ${MAX_CI_ROUNDS} rounds of fixes. ` : ""}Say "fix the CI on PR ${w.num}" to try again.`, url: pr.url });
        watchEnded(w.repo, w.num, "CI still failing");
        continue;
      }
      // engine v2: the failure is an event on the PR's item; the reactions start ONE ci_fix job (merged with others)
      if (engineVersion() === "v2") {
        const { itemForPr } = await import("../kernel/prs.js");
        const item = itemForPr(w.repo, w.num);
        if (item && !["DONE", "CANCELLED", "FAILED", "MERGED"].includes(item.state)) {
          const { emit } = await import("../kernel/events.js");
          emit({ type: "ci_failed", idemKey: `ci_failed:${w.repo.toLowerCase()}#${w.num}:${w.sha}`, itemId: item.id,
            payload: { repo: w.repo, num: w.num, sha: w.sha, round: w.round, by: w.by, via: w.via, ours: true, checks: failed.map((c) => c.name) } });
          watchEnded(w.repo, w.num);
          await notify({ kind: "info", taskId: item.id, taskRef: item.source_ref ?? undefined, dedupeKey: `ci-red:${w.repo}#${w.num}:${w.sha}`, title: `❌ CI failed on PR #${w.num} – fixing it (round ${w.round} of ${MAX_CI_ROUNDS})`,
            body: `${list}\n\n${loadSettings().pr?.autoFixCi !== false ? "I'll read the logs, fix it, push the fix and tell you the result." : "I'll read the logs, fix it and show you the fix before anything is pushed."}`, url: pr.url });
          continue;
        }
      }
      const { task, existing } = startFixTask(project, w.repo, w.num, w.by, w.via, { mode: "ci", ciRound: w.round });
      await notify({ kind: "info", taskId: task.id, taskRef: task.source_ref ?? undefined, dedupeKey: `ci-red:${w.repo}#${w.num}:${w.sha}`, title: `❌ CI failed on PR #${w.num} – fixing it (round ${w.round} of ${MAX_CI_ROUNDS})`,
        body: `${list}\n\n${existing ? `Already being fixed in ${task.source_ref}.` : loadSettings().pr?.autoFixCi !== false ? "I'll read the logs, fix it, push the fix and tell you the result." : "I'll read the logs, fix it and show you the fix before anything is pushed."}`, url: pr.url });
    } catch { keep.push(w); }   // GitHub unreachable: try again next time
  }
  saveWatches(keep);
}

export { projectForRepo };
