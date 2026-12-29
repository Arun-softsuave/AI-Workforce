import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardTests } from "../brain/guardTests.js";
import { detectCiPipeline as detectCiPipelineSync } from "../brain/ciPipeline.js";
import { loadSettings, getProject, engineVersion, judgmentOn, localCiMode, v37On, type ProjectConfig, type Settings } from "../core/config.js";
import { normaliseQuestions, questionTexts, type Question } from "../core/questions.js";
import { paths, ensureDir } from "../core/paths.js";
import { truncate, truncateMiddle, slugify, sha256 } from "../core/util.js";
import { audit, getMeta, setMeta } from "../core/db.js";
import { logger } from "../core/log.js";
import { recordActivity } from "../live/activity.js";
import { type Runner, type AgentResult, untrusted, outOfTurns } from "../agents/runner.js";
import { AGENTS, effortFor, type Effort } from "../agents/catalog.js";
import { compact as compactOutput, failingTestIds, type CompactProfile } from "../agents/tools/compact.js";
import { buildContextPack, proposeFacts, recordTaskMemory, refreshProject } from "../brain/brain.js";
import { syncHandbookInto } from "../brain/handbook.js";
import * as Knowledge from "../brain/shared/knowledge.js";
import { lessonsFromConflict, lessonsFromEnvironment, lessonsFromFlaky, lessonsFromIntegration, noteReviewFindings, verifyLessons } from "../brain/lessons.js";
import { loadCodeMap } from "../brain/codemap.js";
import * as G from "../git/git.js";
import { commitMerge } from "../git/hookGate.js";
import { scanDiff } from "../git/secretScan.js";
import { scanMoney, numericFindingText } from "../git/numericScan.js";
import { clients } from "../connectors/registry.js";
import { failingSection } from "../connectors/github.js";
import { figmaFileSummary, figmaKeyFromText, figmaFramesFor, notionLinksIn, notionPageText } from "../connectors/docs.js";
import { figmaNodeFromText } from "../connectors/figmaDesktop.js";
import { isConnected } from "../connectors/registry.js";
import { getSecret } from "../core/secrets.js";
import { requestApproval, latestApproval, verifyBinding, decide, approveByPolicy, pendingChanges, markChangesApplied } from "../approvals/approvals.js";
import { needsApproval, canCreatePr, protectedHits as policyProtectedHits, decide as decideGate, isAutoMode } from "../policy/gate.js";
import { recordAutoDecision } from "../policy/autoMode.js";
import { prEvidenceBlockers } from "../policy/evidenceGate.js";
import { notify, markInboxRead } from "../notify/router.js";
import { reportDigest } from "./personCheck.js";
import { checkBudget, budgetNote } from "./budget.js";
import { mergeData, getTask, jiraKey, partsOf, createTask, transition, updateTask, addStepUsage, type Task } from "./tasks.js";
import { groupMembers, describeMembers, heuristicTargets } from "./routing.js";
import { getPlaybook, stepIndex } from "./playbooks.js";
import { branchNameFor, commitMessageFor, rulesBlock, prTemplateText, expandCheck } from "../brain/conventions.js";
import { stripAttribution, attributionHits, attributionInDiff, NO_ATTRIBUTION_RULE } from "../core/attribution.js";
import { captureScreenshots, screenshotsLine, withScreenshots } from "./screenshots.js";
import { scopeRules, scopePrompt, scopeViolations, repoExcluded } from "../policy/scopeGuard.js";
import { classifyFile, docstringLine, NEVER_PUSH } from "../brain/standards.js";
import { extraAgentCommands, dependencyFiles, addedDependencies, missingDocstrings } from "./standardsGuard.js";
import { ensureLockedEnv, lockedPython, useLockedPython, isPythonBackend, findPython, profileTestCommand, suiteEnvironment, testsNeedDatabase, testsForChange, testFilesForRunner, NO_TESTS_FOUND, withResults, testRunPassed, withTestDbLock, type TestResults, testDbLockKey, startCiServices, withBrowserLock, isBrowserCommand, browserSpecsForChange } from "./localStack.js";
import { cachedPass, commandKey, reusedLine, passedBeforeNonCodeChanges } from "../git/cmdCache.js";
import { failingTests, ciFailuresText, ciFailuresDoc, failedOnlyCommand, type CiFailure } from "./ciFailures.js";
import { ciJobMinutes, recordJobMinutes } from "./ciTimings.js";
import { testWorkers, capTestWorkers, killedForMemory, UsageLimit, usageLimitText, machine, leaseTestWorkers } from "./machine.js";
import { ensureNodePackages } from "./nodeEnv.js";
import { failureSignature, sameInARow, historyBlock, implementTurns, FIX_TURNS, type Attempt, type LoopState } from "./attempts.js";
import { ensureProfile, profileOf, decidedRole } from "./testProfile.js";
import { writePlan, writeUnderstanding, writeContract, docBlock } from "./steps/design_doc.js";
import { selfReviewSection, selfReviewAppendix, reviewHold } from "./steps/selfReview.js";
import { readDoc as readDesignDoc } from "../knowledge/designDoc.js";
const docVersion = (id: string) => { try { return readDesignDoc(id)?.version ?? 0; } catch { return 0; } };
import { writeCodeNote } from "../knowledge/codeNote.js";
import { itemFramePointers } from "../knowledge/figma.js";

/** tokensIn = freshIn + cacheRead + cacheWrite (the split is also written to the running step row call by call). */
export interface Usage { tokensIn: number; tokensOut: number; cost: number; agents: string[]; model?: string; freshIn?: number; cacheRead?: number; cacheWrite?: number; effort?: string }

export interface StepCtx {
  task: Task;
  project: ProjectConfig;
  settings: Settings;
  runner: Runner;
  params: Record<string, any>;
  usage: Usage;
  agent(name: string, prompt: string, opts?: { cwd?: string; dirs?: string[]; tools?: string[]; allow?: string[]; tier?: "small" | "medium" | "large"; maxTurns?: number; system?: string;
    /** Default: the effort table (agents/catalog.ts), by ticket size for the implementer. */
    effort?: Effort;
    /** Compact run_tests / run_lint / git_diff_stat tools in the worktree (needs cwd). */
    compact?: CompactProfile;
    /** 21 Nov (B1): an agent that ran out of turns returns { ok: false, outOfTurns: true } instead of throwing (its work stays in the folder). */
    softMaxTurns?: boolean }): Promise<AgentResult & { outOfTurns?: boolean }>;
  save(patch: Record<string, any>): Task;
}

export type StepResult =
  | { status: "ok"; note?: string }
  | { status: "await_approval"; approvalId: string }
  | { status: "need_info"; questions: Question[]; context?: string }
  | { status: "retriage"; note?: string }
  /** waitsFor: what the pause waits for (engine/autoResume.ts resumes it when that is done); none = you ("user"). */
  | { status: "pause"; reason: string; waitsFor?: WaitsFor; waitIds?: string[] }
  | { status: "fail"; reason: string }
  | { status: "done"; note?: string }
  /** Not yet – try this same step again at retryAt (e.g. another ticket is changing the same files right now). */
  | { status: "later"; reason: string; retryAt: string; /** the item it waits for: its next move wakes this one at once */ waitsOn?: string }
  /** Multi-repository work: the lead waits for its parts (WAITING_PARTS), a finished part waits for the lead (PART_READY). */
  | { status: "wait"; state: "WAITING_PARTS" | "PART_READY"; note?: string };

/**
 * What a paused item waits for (data.blocked.waitsFor). 21 Nov: a lead stayed paused for hours with "the frontend part
 * is paused" although both parts were green by then – nothing knew what the pause was waiting for. Every pause now says
 * it; engine/autoResume.ts resumes the item once that is done. "user" (the default) is never resumed by itself.
 */
export type WaitsFor = "part_ready" | "credentials" | "base_merged" | "env" | "pr_green" | "retry_at" | "user";

export class BudgetPause extends Error {}

/** Agents that get the read-only lookup tools. Reviewers deliberately don't: they judge only the ticket, plan and diff. */
export const LOOKUP_AGENTS = new Set(["pr-reviewer", "comment-resolver", "qa-planner", "qa-triager", "explorer", "analyst", "planner", "implementer", "interviewer", "lead", "contract", "lead-planner", "coordinator", "integration-reviewer", "ask-gate"]);

/**
 * Agents that understand, plan, build or fix an item also get the knowledge broker (W5 / §9.1: figma, code_search,
 * code_read, code_map, ticket, prd, contract, history, ask) scoped to this item. Reviewers never do.
 */
export const BROKER_AGENTS = new Set(["explorer", "analyst", "planner", "implementer", "lead", "contract", "lead-planner", "coordinator", "comment-resolver", "interviewer", "ask-gate"]);

/** The lookup scope of one agent call: the same fields in the same order every time, so the tool list stays byte-stable. */
export function lookupScopeFor(ctx: StepCtx, base: string): import("../agents/lookup.js").LookupScope {
  const lead = ctx.task.playbook === "dev-lead" || ctx.task.playbook === "dev-claude";
  const scope: import("../agents/lookup.js").LookupScope = { repo: ctx.project.github?.repo, codeRepos: lead ? groupMembers(ctx.project).map((m) => m.id) : [ctx.project.id] };
  if (!BROKER_AGENTS.has(base)) return scope;
  const repos: Record<string, string> = {};
  if (lead) for (const m of groupMembers(ctx.project)) repos[m.id] = m.local.path;
  repos[ctx.project.id] = ctx.task.worktree ?? ctx.project.local.path;
  return { ...scope, itemId: ctx.task.id, projectId: ctx.project.id, repos };
}

/** Budget-checked agent call used by every AI step. */
export function makeAgentCaller(ctxRef: () => StepCtx) {
  return async (name: string, prompt: string, opts: Parameters<StepCtx["agent"]>[2] = {}): Promise<AgentResult & { outOfTurns?: boolean }> => {
    const ctx = ctxRef();
    const b = checkBudget(ctx.project, ctx.task);
    if (!b.ok) throw new BudgetPause(`${b.reason} (${b.used.toLocaleString()} / ${b.limit.toLocaleString()} tokens)`);
    // E12: at 80 % you are WARNED once and the work goes on; only the full budget stops it (when you chose budget stops)
    if (b.warn) {
      ctx.save({ budgetWarned: true });
      // 3.3 (E3): the note says what the numbers say
      notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `budget80:${ctx.task.id}:${ctx.task.data.budgetExtensions ?? 1}`,
        ...budgetNote(ctx.task.source_ref ?? ctx.task.id, b.used, b.limit) }).catch(() => {});
    }
    const base = name.split(":")[0];
    const def = AGENTS[base];
    if (!def) throw new Error(`Unknown agent ${name}`);
    const tools = opts.tools ?? (opts.cwd ? def.tools : []);
    if (tools?.some((t) => /^(Edit|Write|Bash)/.test(t)) && !opts.cwd) throw new Error(`${name}: refusing to run a writing agent without an isolated workspace`);
    // extra folders (other repositories) are only ever given to read-only agents
    if (opts.dirs?.length && [...(tools ?? []), ...(opts.allow ?? [])].some((t) => /^(Edit|Write|Bash)/.test(t))) throw new Error(`${name}: extra folders are read-only`);
    const effort = opts.effort ?? effortFor(name, ctx.task.size, ctx.settings.cost?.effort);
    const r = await ctx.runner.run({
      agent: name, tier: opts.tier ?? def.tier, system: `${opts.system ?? def.system}\n\n${NO_ATTRIBUTION_RULE}`, prompt, schema: def.schema,
      cwd: opts.cwd, additionalDirectories: opts.dirs, tools, allow: opts.allow, maxTurns: opts.maxTurns, effort,
      compact: opts.cwd ? opts.compact : undefined,
      // the agents that understand and build the change may look up linked tickets, PRs, designs and pages (read-only)
      // code graph: a lead task may look at every repository of the product, a single task at its own
      lookup: LOOKUP_AGENTS.has(base) ? lookupScopeFor(ctx, base) : undefined,
    });
    ctx.usage.tokensIn += r.tokensIn; ctx.usage.tokensOut += r.tokensOut; ctx.usage.cost += r.costUsd;
    ctx.usage.agents.push(name); ctx.usage.model = r.model;
    // fresh input vs prompt-cache reads / writes (a runner that doesn't split counts everything as fresh)
    const cacheRead = r.cacheRead ?? 0, cacheWrite = r.cacheWrite ?? 0;
    const freshIn = r.freshIn ?? Math.max(0, r.tokensIn - cacheRead - cacheWrite);
    ctx.usage.freshIn = (ctx.usage.freshIn ?? 0) + freshIn;
    ctx.usage.cacheRead = (ctx.usage.cacheRead ?? 0) + cacheRead;
    ctx.usage.cacheWrite = (ctx.usage.cacheWrite ?? 0) + cacheWrite;
    ctx.usage.effort = r.effort ?? effort ?? ctx.usage.effort;
    addStepUsage(ctx.task.id, { freshIn, cacheRead, cacheWrite, effort: r.effort ?? effort });
    // keep the budget view current between calls
    ctx.task = { ...ctx.task, tokens_used: ctx.task.tokens_used + r.tokensIn + r.tokensOut, cost_usd: ctx.task.cost_usd + r.costUsd };
    // 21 Nov (B1): out of turns (after its own continuations) is not a crash for a step that can go on from the folder –
    // measured: the implementer hit 60 turns 3 times and the whole step started again with a fresh session
    if (!r.ok && opts.softMaxTurns && outOfTurns({ result: { subtype: r.error, result: r.text }, error: r.error })) return { ...r, outOfTurns: true };
    // 3.2 (Step 5): a usage limit is not a crash – the step pauses until the reset (KAN-127: "implementer agent failed: success")
    if (!r.ok) { const lim = usageLimitText(r.text, r.error); if (lim) throw new UsageLimit(lim); }
    if (!r.ok) throw new Error(`${name} agent failed: ${r.error === "success" && r.text ? truncate(r.text, 300) : r.error ?? "unknown error"}`);
    return r;
  };
}

// ---------------------------------------------------------------- helpers

/**
 * The whole ticket as an agent reads it. 2.4: nothing the ticket says is dropped – acceptance-criteria field, epic,
 * linked tickets, sub-tasks, attachments, priority / labels; the assignee's ANSWERS come right after the header and are
 * never cut; when the text is over `max`, the description is shortened first (start + end kept), then the comments.
 */
/**
 * 3.4.6 (B17): may the change name Claude / Anthropic as a product? Yes when the ticket asks for it or the base code
 * already uses it (an SDK import, a model id) outside hidden folders and docs – authorship phrases stay blocked anyway.
 */
export function productNamesAllowed(ctx: StepCtx, wt: string): boolean {
  if (/\b(claude|anthropic)\b/i.test(ticketText(ctx.task))) return true;
  const base = ctx.task.data.baseSha as string | undefined;
  if (!base) return false;
  const kept = ctx.task.data.productNames as { base?: string; allowed?: boolean } | undefined;
  if (kept?.base === base) return !!kept.allowed;
  const found = G.git(wt, ["grep", "-I", "-i", "-l", "-w", "-E", "(anthropic|claude-[a-z0-9.-]+|claude_[a-z_]+)", base, "--", ".",
    ":(exclude,glob).*/**", ":(exclude,glob)**/.*/**", ":(exclude,glob)**/*.md"], { allowFail: true }).trim();
  ctx.save({ productNames: { base, allowed: !!found } });
  return !!found;
}

export function ticketText(t: Task, max = Infinity): string {
  const k = t.data.ticket ?? {};
  const seen = new Set<string>();
  const once = (line: string) => { const key = line.replace(/\s+/g, " ").trim().toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; };
  const answers = [
    ...[...(t.data.leadClarifications ?? []), ...(t.data.clarifications ?? [])].filter((c: any) => !c.gate).map((c: any) => `- Q: ${c.questions?.join(" / ") || "(general)"}\n  A (${c.by}): ${c.answer}`),
    // answered from the decision log before it reached you (O4)
    ...(t.data.decided ?? []).map((d: any) => `- Q: ${d.question}\n  A (decided earlier): ${d.answer}`),
  ].filter(once).join("\n");
  // 3.10: settled by the question gate – shown apart, never as the assignee's word
  const settled = [...(t.data.leadClarifications ?? []), ...(t.data.clarifications ?? [])].filter((c: any) => c.gate).map((c: any) => `- ${c.questions?.join(" / ")} → ${c.answer}`).filter(once).join("\n");
  const meta = [
    k.issueType ? `Type: ${k.issueType}` : "", k.priority ? `Priority: ${k.priority}` : "", k.labels?.length ? `Labels: ${k.labels.join(", ")}` : "",
    k.fixVersions?.length ? `Fix version: ${k.fixVersions.join(", ")}` : "",
    k.parentKey ? `Epic / parent: ${k.parentKey}${k.parentTitle ? ` – ${k.parentTitle}` : ""}` : "",
  ].filter(Boolean).join(" · ");
  const epic = k.parent?.description ? `\n\nEpic goal (${k.parentKey}):\n${truncateMiddle(String(k.parent.description), 1500)}` : "";
  const linked = (k.linkedIssues ?? []).map((l: any) => `- ${l.how}: ${l.key} ${l.title}${l.status ? ` (${l.status})` : ""}`).join("\n");
  const subtasks = (k.subtasks ?? []).map((s: any) => `- ${s.key} ${s.title}${s.status ? ` (${s.status})` : ""}`).join("\n");
  const files = (k.attachments ?? []).map((a: any) => `- ${a.name}${a.mime ? ` (${a.mime})` : ""}`).join("\n");
  const head = [
    `${k.key ?? t.source_ref ?? ""}: ${k.title ?? t.title ?? ""}`,
    meta,
    answers ? `Clarifications from the assignee (use these – they override assumptions and the text below):\n${answers}` : "",
    settled ? `Settled without asking the assignee (found in the project, or a small choice – correct it when you can prove it wrong):\n${settled}` : "",
    k.acceptanceCriteria ? `Acceptance criteria (from the ticket's field):\n${k.acceptanceCriteria}` : "",
  ].filter(Boolean).join("\n\n");
  const tail = [
    linked ? `Linked tickets:\n${linked}` : "", subtasks ? `Sub-tasks:\n${subtasks}` : "", files ? `Attachments:\n${files}` : "",
  ].filter(Boolean).join("\n\n");
  let description = String(k.description ?? "");
  let comments = (k.comments ?? []).map((c: any) => `- ${c.author}: ${truncateMiddle(String(c.body ?? ""), 600)}`).join("\n");
  const build = () => [head, epic.trim(), description ? `Description:\n${description}` : "", comments ? `Recent comments:\n${comments}` : "", tail].filter(Boolean).join("\n\n").trim();
  let text = build();
  if (text.length > max) {
    const over = text.length - max;
    description = truncateMiddle(description, Math.max(800, description.length - over), 0.7);
    text = build();
    if (text.length > max) { comments = truncateMiddle(comments, Math.max(600, comments.length - (text.length - max)), 0.2); text = build(); }
  }
  return text;
}

/**
 * Clarification rounds are capped so a task never asks forever (settings.workflow.questionRounds, all steps together);
 * after the cap it proceeds with the recommended options and states its assumptions.
 */
export const clarifyRoundsLeft = (t: Task, s: Settings = loadSettings()) => s.workflow.questionRounds - (t.data.clarifications ?? []).filter((c: any) => !c.gate).length;

export const TICKET_BLOCK_CHARS = 9000;
/** The ticket as data. 2.4: the description is shortened before anything else – the answers are never cut. */
export const ticketBlock = (t: Task) => untrusted(`ticket:${t.source_ref ?? t.id}`, truncate(ticketText(t, TICKET_BLOCK_CHARS), TICKET_BLOCK_CHARS + 2000));
const json = (o: unknown) => JSON.stringify(o, null, 1);

/** The design document is the source of truth (W5a). Writing it never stops the work. */
function docWrite(fn: () => unknown): void {
  try {
    const r = fn() as any;
    if (r && typeof r.catch === "function") r.catch((e: any) => logger.error("design document write failed", { error: e?.message }));
  } catch (e: any) { logger.error("design document write failed", { error: e?.message }); }
}
/**
 * 2.6.3: is `branch` already part of `base` on the remote (merged), or gone from the remote (merged and deleted, or
 * closed)? Then nothing may be stacked on it. Fetches both refs first; unknown (no network) = not merged.
 */
export function branchMerged(repo: string, branch: string, base: string): boolean {
  try {
    if (!fs.existsSync(repo)) return false;
    G.git(repo, ["fetch", "-q", "origin", base], { allowFail: true });
    const fetched = G.git(repo, ["fetch", "-q", "origin", branch], { allowFail: true });
    const remote = G.git(repo, ["ls-remote", "--heads", "origin", branch]).trim();   // throws without network → "not merged"
    void fetched;
    if (!remote) {
      // gone from GitHub: merged-and-deleted only when its last known commit (local branch or the old remote-tracking
      // ref) is already inside the base; never pushed, or closed unmerged, keeps the stack
      const tip = G.git(repo, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`], { allowFail: true }).trim()
        || G.git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { allowFail: true }).trim();
      if (!tip) return false;
      G.git(repo, ["merge-base", "--is-ancestor", tip, `origin/${base}`]);
      return true;
    }
    G.git(repo, ["merge-base", "--is-ancestor", `origin/${branch}`, `origin/${base}`]);
    return true;                                                                    // exit 0: fully contained in base
  } catch { return false; }
}

/**
 * W7 / W8 stacked PRs: a child that needs its parent's work branches from the parent's branch and opens its PR against
 * it (close.ts retarget_stacked moves it to the base branch after the parent merges). Undefined = the base branch.
 */
export async function stackBaseOf(t: Task): Promise<string | undefined> {
  // 2.6.3: a stack is only valid while the parent's branch is NOT merged yet. The plugin's own record of the parent's
  // PR can be stale (26 Nov: KAN-54's PR merged on 23 Nov still read "PR open", so KAN-90 was stacked on it) – git decides.
  if (t.data.stackBase?.branch) {
    const p = getProject(t.project_id);
    if (p?.local?.path && branchMerged(p.local.path, String(t.data.stackBase.branch), p.github?.baseBranch ?? "main")) return undefined;
    return String(t.data.stackBase.branch);
  }
  if (!(t as any).parent_id && !(t as any).root_id && !t.data.scope) return undefined;
  try { const { stackBaseFor } = await import("./steps/scope.js"); return stackBaseFor(t.id)?.branch; } catch { return undefined; }
}
/** The PR body with the scope's merge order (between hidden markers), when the item is part of a batch / epic / sprint. */
async function withMergeOrder(t: Task, body: string): Promise<string> {
  try {
    const { mergeNoteFor, prBodyWithMergeOrder } = await import("./steps/scope.js");
    const note = mergeNoteFor(t.id);
    return note ? prBodyWithMergeOrder(body, note) : body;
  } catch { return body; }
}

/** The design document block for a step (a part reads its lead's document). Empty when there is none. */
export function designDocFor(t: Task, role: string): string {
  try { return docBlock(t.data.leadId ?? t.id, role); } catch { return ""; }
}
/** The scope plan's note for one child of an epic / sprint / batch (W8): title, wave, shared contracts. */
export const scopeNoteBlock = (t: Task) => (t.data.scopeNote ? `\n\n## Part of a larger scope (follow its shared contracts)\n${truncate(typeof t.data.scopeNote === "string" ? t.data.scopeNote : JSON.stringify(t.data.scopeNote), 2000)}` : "");
/** After understanding: a short code note per repository, so a fix days later re-reads only what changed (§9.1 drift check). */
function noteCode(t: Task, findings: any, roots: Record<string, string>): void {
  docWrite(() => {
    const ids = Object.keys(roots);
    for (const r of (Array.isArray(findings?.repos) ? findings.repos : []) as any[]) {
      const id = r.repo && roots[r.repo] ? r.repo : ids.length === 1 ? ids[0] : undefined;
      if (!id || !roots[id] || !fs.existsSync(roots[id])) continue;
      const files = [...new Set<string>((r.relevant ?? []).map((x: any) => String(x.file ?? "")).filter(Boolean))];
      if (files.length) writeCodeNote(t.id, id, roots[id], findingsText({ repos: [r] }, id), files);
    }
  });
}
/**
 * The test command of a project. A Python backend whose configured command uses a broken environment gets one with its
 * WORKING Python instead (e.g. .venv-local). Its tests always run through runTests (a temporary database).
 */
export const testCommandOf = (ctx: StepCtx) => {
  const cmd = ctx.project.local.testCommand ?? loadCodeMap(ctx.project.id)?.stack.testCommand;
  if (ctx.project.qa?.testCommand) return ctx.project.qa.testCommand;
  // no command, or one that uses a broken environment: the repository's test profile (with a working runtime filled in)
  const broken = ctx.project.conventions?.env?.brokenPython;
  // a bare `python …` / `py …` would run the computer's own Python inside a task workspace (no virtualenv there):
  // use the project's working one from its main clone instead
  const bare = !!cmd && /^(python3?|py)(\.exe)?\s/i.test(cmd.trim()) && isPythonBackend(ctx.project.local.path);
  const out = !cmd || bare || (broken && cmd.includes(broken)) ? profileTestCommand(ctx.project) ?? cmd : cmd;
  // the task folder's own lockfile environment when it is built (20 Nov: the main clone's old one lacked packages)
  return out ? useLockedPython(out, ctx.task.worktree ?? undefined) : out;
};

/** Which database a test suite uses: the .env one (default, your decision) or a temporary one (workflow.testDatabase: temp). */
const testDbMode = (ctx: StepCtx): "env" | "temp" => (ctx.settings.workflow.testDatabase === "temp" ? "temp" : "env");
/** Only a TEMPORARY test database is set up by the plugin, so then the agent must not run the suite itself. */
export const isSafeTestsOnly = (ctx: StepCtx) => testsNeedDatabase(ctx.project) && testDbMode(ctx) === "temp";
/**
 * The environment the agent's run_tests tool gets for a suite that needs a database: the .env one (quiet settings,
 * saved secrets), or – with a temporary test database – a temporary one of its own, dropped by cleanup() after the
 * agent's round. ok: false only when no temporary database could be made (then the plugin runs the suite instead).
 */
export async function agentTestEnv(ctx: StepCtx, wt: string): Promise<{ ok: boolean; env?: Record<string, string>; cleanup: () => void }> {
  const none = () => {};
  if (!testsNeedDatabase(ctx.project)) return { ok: true, cleanup: none };
  const mode = testDbMode(ctx);
  const te = await suiteEnvironment(ctx.project, wt, `${ctx.task.id}-agent`, mode);
  if ("error" in te) return mode === "temp" ? { ok: false, cleanup: none } : { ok: true, cleanup: none };
  return { ok: true, env: te.env, cleanup: te.cleanup };
}

/**
 * Run the project's tests. For a Python backend every database variable points at a TEMPORARY database (local
 * PostgreSQL first, Docker second) that is dropped afterwards – never the .env one. envError: no safe database.
 */
export async function runTests(ctx: StepCtx, cmd: string, wt: string, only?: string[] | "all", opts: { noFallback?: boolean } = {}): Promise<{ code: number; output: string; envError?: string; scope?: string; where?: string; timedOut?: boolean; command?: string; envNames?: string[]; results?: TestResults }> {
  // the tests for the change (changed test files + tests named after the changed modules); the whole suite only when none
  // match – a backend's full suite can take most of an hour, and CI runs it anyway. `only`: just these test files (the
  // re-run of the ones that failed).
  // "all": the whole suite, as CI runs it (the final check before a PR)
  await ensureLockedEnv(wt);
  cmd = useLockedPython(cmd, wt);
  // only files THIS runner can run (20 Nov: an E2E spec went to the unit runner – "No test files found" – and stuck a fix;
  // browser specs are run by the CI's E2E job in the checks)
  const files = only === "all" ? [] : only?.length ? testFilesForRunner(wt, only, cmd) : ctx.task.data.baseSha ? testsForChange(wt, G.changedFiles(wt, ctx.task.data.baseSha), 25, cmd) : [];
  if (only !== "all" && only?.length && !files.length) return { code: 0, output: "No unit tests to re-run: the failed files belong to another test runner (the CI's browser-test job runs them).", scope: "nothing for this runner" };
  const prof = profileOf(ctx.project);
  const commandFor = (fs_: string[]) => !fs_.length ? cmd
    : profileTestCommand(ctx.project) === cmd ? profileTestCommand(ctx.project, fs_)!
    : `${cmd} ${/^(npm|yarn|pnpm)\s/.test(cmd) || prof.testFiles === "after-dashdash" ? "-- " : ""}${fs_.join(" ")}`;
  const once = async (fs_: string[]) => {
    const scope = fs_.length ? `targeted: ${fs_.length} test file${fs_.length > 1 ? "s" : ""} for the change` : "the whole suite";
    // every test passed and only a whole-suite rule (coverage minimum) failed: that says nothing about the change
    const res = withResults(commandFor(fs_), wt);                   // exact pass / fail counts (and 3.7: test ids) where the runner can give them
    // 3.4.0: a run stopped by its time limit is never a pass (nor a failure of the code – see timedOut)
    // 3.5.1: the exact command it ran (the failure report and run_tests({ failed: true }) repeat it)
    const finish = (r: { code: number; output: string; timedOut?: boolean }) => { const results = res.read(); return { ...r, code: !r.timedOut && testRunPassed(r, results) ? 0 : r.code || 1, scope, command: commandFor(fs_), ...(results ? { results } : {}) }; };
    // 21 Nov (B4): the whole suite that already passed on exactly this code is not run again (a targeted run is cheap)
    const cache = fs_.length ? {} : { cacheKey: "tests", cacheCmd: commandFor(fs_), cacheEnv: {} };
    const limit = suiteTimeoutMs(ctx.project, !fs_.length);
    if (!testsNeedDatabase(ctx.project)) return finish(await G.runCommand(res.cmd, wt, limit, {}, cache));
    if (!fs_.length && cachedPass(commandKey(commandFor(fs_), wt, {}, "tests"))) return finish(await G.runCommand(res.cmd, wt, limit, {}, cache));
    const te = await suiteEnvironment(ctx.project, wt, ctx.task.id, testDbMode(ctx));
    if ("error" in te) return { code: 1, output: te.error, envError: te.error, scope };
    try { return { ...finish(await withTestDbLock(testDbLockKey(te.env), () => G.runCommand(res.cmd, wt, limit, te.env, cache))), where: te.where, envNames: Object.keys(te.env ?? {}).sort() }; } finally { te.cleanup(); }
  };
  // 3.7.4: a long file list is run in batches – one command line holding hundreds of files went past the Windows limit
  // ("The command line is too long") and no test ran at all
  const batches = testBatches(files, cmd.length);
  const r = batches.length > 1 ? mergeTestRuns(await (async () => { const out = []; for (const b of batches) out.push(await once(b)); return out; })(), files.length) : await once(files);
  // the runner found none of the named files (not its tests): that is not a failure of the code – run its whole suite
  if (!opts.noFallback && files.length && r.code !== 0 && !("envError" in r && r.envError) && NO_TESTS_FOUND.test(r.output)) {
    audit("service", "tests.untargeted", ctx.task.id, { files: files.slice(0, 10), why: "the runner found no tests in the named files" });
    return once([]);
  }
  return r;
}

/**
 * 3.4.0: the time limit of a test run. A targeted run: 30 min. The whole suite: the sum of the minutes this project's CI
 * test jobs took here (recorded by runChecks), x1.5, at least 30 and at most 180 min – KAN-141's backend suite outgrew the
 * fixed 30 min and every run was killed. Without recorded times: 30 min (a run without a database used to get 15).
 */
export function suiteTimeoutMs(project: { id: string }, whole: boolean): number {
  if (!whole) return 30 * 60_000;
  const mins = Object.values(ciJobMinutes(project.id)).filter((x) => x.test).reduce((a, x) => a + x.minutes, 0);
  return Math.round(Math.min(180, Math.max(30, mins * 1.5)) * 60_000);
}

/** 3.4.0: this check's CI test jobs passed on this code (none stopped by a time limit) – the whole suite is not run again. */
export function suiteCoveredByCi(checks: { ok: boolean; testJobsPassed?: string[]; timedOut?: string[] }): boolean {
  return checks.ok && !!checks.testJobsPassed?.length && !checks.timedOut?.length;
}

/** 3.4.0: the shortest time limit of one CI job (45 min); tests set it lower. */
let ciJobMinLimitMs = 45 * 60_000;
export function setCiJobMinLimitForTests(ms: number | null): void { ciJobMinLimitMs = ms ?? 45 * 60_000; }

/** Text for a run stopped by its time limit: what it means, never "the tests fail". */
export function timedOutText(what: string, output: string): string {
  const mins = /no result after (\d+) min/.exec(output)?.[1];
  return `${what} was stopped by its time limit${mins ? ` (${mins} min)` : ""} before it finished – unproven, not a failure of the code. No test failed in the part that ran.`;
}

/**
 * The test files that failed in a run (from its compact failures), relative to the workspace with forward slashes – for
 * re-running only those. Undefined (= re-run everything) when the output can't be read, or a failure has no test file
 * (a collection error, a crash): then only the full set says whether it was flaky.
 */
/** 21 Nov (lessons): the test files that failed once and passed on the re-run are remembered in the Brain (by name). */
function noteFlaky(ctx: StepCtx, files: string[] | undefined): void {
  if (!files?.length) return;
  try { lessonsFromFlaky(ctx.project, { files, source: ctx.task.source_ref ?? ctx.task.id }); } catch { /* never breaks the run */ }
}

export function failedTestFiles(output: string, code: number, wt: string): string[] | undefined {
  let c: ReturnType<typeof compactOutput>;
  try { c = compactOutput(output, code); } catch { return undefined; }
  if (!c.failures.length) return undefined;
  const files = new Set<string>();
  for (const f of c.failures) {
    const raw = f.file ?? (/^([^:\s]+\.\w+)::/.exec(f.name)?.[1]);
    if (!raw) return undefined;
    let rel = path.isAbsolute(raw) ? path.relative(wt, raw) : raw;
    rel = rel.replace(/\\/g, "/");
    if (rel.startsWith("..") || !fs.existsSync(path.join(wt, rel))) return undefined;
    if (!/(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.\w+$|(^|\/)test_[^/]+\.py$/i.test(rel)) return undefined;   // an app file, not a test
    files.add(rel);
  }
  return files.size ? [...files] : undefined;
}

/**
 * Test output that means "the tests could not run on this computer" (missing interpreter, package, database, Docker),
 * not "the code is wrong". Returns a short reason, or undefined.
 */
const ENV_FAILURES: [RegExp, string][] = [
  [/trampoline failed|No Python at|is not recognized as an internal or external command|command not found|cannot find the path specified/i, "the interpreter or test tool is missing"],
  [/No module named '?(pytest|jest|vitest|mocha)/i, "the test tool is not installed"],
  [/ConnectionRefusedError|could not connect to server|Connect call failed|ECONNREFUSED|password authentication failed/i, "the test database or service is not reachable"],
  [/docker[\s\S]{0,80}(not running|daemon|cannot connect)/i, "Docker is not running"],
  // 2.7: the cloud sign-in of THIS computer (expired SSO, no keys) – CI runs with its own credentials
  [/ExpiredToken(Exception)?\b|The security token included in the request is (expired|invalid)|Unable to locate credentials|NoCredentialsError|Token has expired and refresh failed|The SSO session associated with this profile has expired|UnrecognizedClientException/i, "the cloud credentials on this computer are missing or expired"],
];
/** 2.7: the line of a run's output that says this computer's cloud credentials are missing or expired, else "". */
export function cloudCredentialsMissing(output: string): string {
  const re = ENV_FAILURES[ENV_FAILURES.length - 1][0];
  const line = String(output ?? "").split(/\r?\n/).find((l) => re.test(l));
  return line ? truncate(line.trim(), 160) : "";
}
export function environmentFailure(output: string): string | undefined {
  for (const [re, why] of ENV_FAILURES) if (re.test(output ?? "")) return why;
  return undefined;
}

/** Record (once) that this task's tests cannot run here; every later message and the PR say so. */
export function markUntested(ctx: StepCtx, reason: string, fix?: string): void {
  if (ctx.task.data.testsUnavailable) return;
  ctx.save({ testsUnavailable: { reason, fix, at: new Date().toISOString() } });
  audit("service", "task.untested", ctx.task.id, { reason });
}

/** The tests line for Teams messages. */
function testsLine(d: Record<string, any>): string {
  if (d.testsUnavailable) return `⚠️ NOT run on this computer – ${d.testsUnavailable.reason}. The change and its tests were checked by reading only; the PR's CI must pass before merging.${d.testsUnavailable.fix ? `\nTo test locally: ${d.testsUnavailable.fix}` : ""}`;
  return d.tests?.ran ? (d.tests.passed ? `✅ passed${d.tests.attempts ? ` (attempt ${d.tests.attempts})` : ""}${d.tests.scope ? ` – ${d.tests.scope}` : ""}${d.tests.where ? ` on ${d.tests.where.replace(/^the /, "the ")}` : ""}${d.tests.flaky ? ", one flaky run" : ""}${d.tests.preexisting ? `, ${d.tests.preexisting} already failing on the base (not this change)` : ""}` : "❌ failing") : "no test command in this repo";
}
/**
 * E13: an agent is stuck after its round limit. The item pauses (not fails – "resume" retries from here) with
 * data.stuck for the dashboard ("Stuck") and ONE short message: what failed, what it tried, the options.
 */
/**
 * What failed, for a person: the failing check or test plus its first real error lines (19 Nov: the message said only
 * "Project checks failed (fix them; …):" and nothing about which check or why).
 */
export function failureSummary(text: string, max = 600): string {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "the checks or tests failed (no output)";
  const head = lines[0].replace(/\s*\(fix them;[^)]*\)\s*:?\s*$/i, ":");
  const detail = lines.slice(1).filter((l) => /CI check|^\$ |error|fail|✖|✘|expected|not found|assert|Traceback|:\d+(:\d+)?\b|\bE\d{3}\b|\bTS\d{3,5}\b/i.test(l)).slice(0, 4);
  return truncate(`${head} ${(detail.length ? detail : lines.slice(1, 4)).join(" · ")}`.trim(), max);
}

export function stuckResult(ctx: StepCtx, s: { step: string; failed: string; tried: string }): StepResult {
  const ref = ctx.task.source_ref ?? ctx.task.id;
  ctx.save({ stuck: { ...s, at: new Date().toISOString() } });
  return { status: "pause", waitsFor: "user", reason: `Stuck: ${s.failed}\nTried: ${s.tried}.\nReply "resume ${ref}" to retry, "take over ${ref}" to finish it yourself, or "cancel ${ref}".` };
}

const feedbackBlock = (t: Task) => {
  const out: string[] = [];
  // 2.5 (A4): every point, each once – the same feedback written twice is shown once (nothing else is dropped)
  if (t.data.feedback?.length) out.push(`\n## Human feedback from earlier review (must be addressed)\n${[...new Map((t.data.feedback as unknown[]).map((f) => [String(f).replace(/\s+/g, " ").trim().toLowerCase(), String(f)])).values()].filter((f) => f.trim()).map((f) => `- ${f}`).join("\n")}`);
  // D4: "yes, but skip the email part" – the owner approved with a change; it must be applied without another round
  const changes = [...new Set([
    ...(t.data.planChanges ?? []).map((c: any) => String(c?.text ?? c)),
    ...(t.data.approvedChanges ?? []).filter((c: any) => c?.action === "implement_plan").map((c: any) => String(c.change)),
  ].filter(Boolean))];
  if (changes.length) out.push(`\n## Changes the owner asked for when approving the plan (must be applied)\n${changes.map((c) => `- ${c}`).join("\n")}`);
  // W13: the design changed while building (Figma); the plan was not redone for a minor change
  const dc = (t.data.designChanges ?? []) as any[];
  if (dc.length) out.push(`\n## Design changes since the plan (follow the newer design)\n${dc.slice(-5).map((c) => `- ${truncate(String(c?.summary ?? c?.text ?? JSON.stringify(c)), 300)}`).join("\n")}`);
  return out.join("");
};

/**
 * Environment doctor before a build (W2 12a). With settings.workflow.untestedWork "pause", a repository whose tests
 * can't run here stops the task as "Blocked: environment" with a short report – never a failed build. With "continue"
 * (default) nothing is checked up front; the report is used later as the fix hint when the tests can't run.
 */
async function environmentGate(ctx: StepCtx): Promise<StepResult | undefined> {
  if (ctx.settings.workflow.untestedWork !== "pause") return undefined;
  let report = await environmentReport(ctx);
  // 3.8 (D2): the Mechanic repairs the environment first; only what it cannot fix blocks the ticket
  if (report && ctx.project.local.path) {
    try {
      const M = await import("./mechanic.js");
      const r = await M.runMechanic({ taskId: ctx.task.id, projectId: ctx.project.id, repo: ctx.project.local.path, problem: report });
      if (r.fixed) report = await environmentReport(ctx, true);
      else if (r.needsUser.length) report = `${report}\nOnly you can do: ${r.needsUser.map((n) => n.question).join(" / ")}`;
    } catch { /* the report stands */ }
  }
  if (!report) {
    if (ctx.task.data.blocked?.reason === "environment") {
      // 21 Nov (lessons): the setup that was missing is in place now – what was learned about it is proven
      try { verifyLessons(ctx.project, { source: ctx.task.source_ref ?? ctx.task.id, kinds: ["environment"] }); } catch { /* best effort */ }
      ctx.save({ blocked: null });
    }
    return undefined;
  }
  ctx.save({ blocked: { reason: "environment", report, at: new Date().toISOString() } });
  return { status: "pause", waitsFor: "env", reason: `Blocked: environment. ${report}` };
}

/** The doctor's short report when this repository's tests can't run here, else undefined (cached 1 h; never throws). */
async function environmentReport(ctx: StepCtx, force = false): Promise<string | undefined> {
  const repo = ctx.project.local.path;
  if (!repo || !fs.existsSync(repo)) return undefined;
  try {
    const { checkEnvironment, envReport } = await import("./envDoctor.js");
    const env = await checkEnvironment(repo, { project: ctx.project, force });
    // 21 Nov (lessons): what this repository's tests need on the computer, remembered in its Brain
    if (!env.ok) { try { lessonsFromEnvironment(ctx.project, { checks: env.checks.filter((c) => !c.ok && !c.warn), source: ctx.task.source_ref ?? ctx.task.id }); } catch { /* best effort */ } }
    return env.ok ? undefined : envReport(env);
  } catch (e: any) {
    logger.warn("environment check failed", { project: ctx.project.id, error: e.message });
    return undefined;
  }
}

/** The change itself for the reporter (it has no tools, so it can't read files): cut to keep the call small. */
function reportDiff(ctx: StepCtx): string {
  const wt = ctx.task.worktree, base = ctx.task.data.baseSha;
  if (!wt || !base || !fs.existsSync(wt)) return "";
  try { const diff = G.diffAgainst(wt, base); return diff.trim() ? `## The change (diff, may be cut)\n${untrusted("diff", truncate(diff, 12_000))}` : ""; } catch { return ""; }
}

export function implementerAllow(testCmd?: string, extra: string[] = []): string[] {
  const allow = ["Read", "Edit", "Write", "Glob", "Grep", "Bash(git status:*)", "Bash(git diff:*)", "Bash(ls:*)", "Bash(dir:*)"];
  if (testCmd) allow.push(`Bash(${testCmd}:*)`, `Bash(${testCmd})`);
  // R-STD / E5 / E10: the repository's own lint-fix and format commands, and its package manager (lock file kept right)
  for (const c of extra) allow.push(`Bash(${c}:*)`);
  return allow;
}

/**
 * 3.9 Shared Brain (M9): right before the push, commit .claude/aiw/ on the ticket's PR branch (never a separate branch
 * or push); not set up yet → the one-time question is sent instead. Recorded like the other plugin commits after the
 * approval. Never fails the publish.
 */
export async function gitLayerOnPrBranch(ctx: StepCtx, projectId: string, wt: string): Promise<void> {
  try {
    const GL = await import("../brain/shared/gitLayer.js");
    if (GL.gitShareOf(projectId) === undefined) { if (getProject(projectId)?.brain) await GL.askGitShareOnce(projectId); return; }
    const c = await GL.commitGitLayer(projectId, wt, jiraKey(ctx.task) || "");
    if (c) ctx.save({ gitLayerAfterApproval: c });
  } catch (e: any) { logger.warn("shared code knowledge not committed", { project: projectId, error: e?.message }); }
}

/** Commit with the team's message convention (e.g. "feat(buyer): validate input length KAN-42"). */
export function commitWithConvention(ctx: StepCtx, wt: string, summary: string, typeOverride?: string, opts: { trackedOnly?: boolean } = {}): void {
  const files = G.changedFiles(wt, ctx.task.data.baseSha ?? "HEAD~1");
  const status = G.git(wt, ["status", "--porcelain"], { allowFail: true }).split("\n").map((l) => l.slice(3).trim()).filter(Boolean);
  // fixes on a PR (review comments, CI, QA issues) are "fix" commits under the PR's ticket
  const type = typeOverride ?? (ctx.task.kind === "pr_fix" ? "bug" : ctx.task.data.triage?.type);
  const key = (ctx.task.kind === "pr_fix" ? ctx.task.data.ticket?.key : undefined) || jiraKey(ctx.task) || ctx.task.id;
  const msg = commitMessageFor(ctx.project.conventions, /^PR-\d+$/.test(key) ? "" : key, type, summary, [...new Set([...status, ...files])]);
  G.commitAll(wt, msg, ctx.settings.profile.name || "Developer", opts);
}

/** New files of this change that never belong in a PR (brain/standards.ts NEVER_PUSH + the team's test layout). */
export function strayFiles(ctx: StepCtx, wt: string): { file: string; why: string }[] {
  const base = ctx.task.data.baseSha;
  if (!base) return [];
  const layout = ctx.project.conventions?.standards?.tests;
  const imageDirs = ["public/", "assets/", "static/", "src/assets/", "app/assets/", "images/"];
  // 3.5 (KAN-141): a NEW file inside a folder the repository's CI commands write results to (from the workflow, any job)
  let outDirs: string[] = [];
  try {
    const ci = detectCiPipelineSync(wt);
    outDirs = [...ciOutputFiles((ci?.jobs ?? []).flatMap((j) => j.runs ?? j.commands)), ...TEST_OUTPUT_EXCLUDES].filter((d) => d.endsWith("/"));
  } catch { /* no CI files */ }
  return G.changedFiles(wt, base).filter((f) => fs.existsSync(path.join(wt, f))).flatMap((f) => {
    const existed = G.git(wt, ["ls-tree", "--name-only", base, "--", f], { allowFail: true }).trim() !== "";
    const out = !existed && outDirs.find((d) => f === d.slice(0, -1) || f.startsWith(d) || f.includes(`/${d}`));
    if (out) return [{ file: f, why: `test output of the CI commands (${out}) – never part of a PR` }];
    const v = classifyFile(f, layout, existed, imageDirs);
    return v.kind === "junk" ? [{ file: f, why: v.why }] : [];
  });
}

/** The change's diff text (for the PR's dependency line), or "" when the workspace is gone. */
function reportDiffRaw(ctx: StepCtx): string {
  const wt = ctx.task.worktree, base = ctx.task.data.baseSha;
  if (!wt || !base || !fs.existsSync(wt)) return "";
  try { return G.diffAgainst(wt, base); } catch { return ""; }
}

/**
 * L2 / B8: before building, another ticket changing the same files in this repository either goes first (this one waits
 * and says so) or – when its PR is already open – this one is stacked on its branch. Checked once per build.
 */
/**
 * 2.9 (KAN-90): one live line on the dashboard for work the service does itself (merging the base, CI jobs, fix rounds)
 * – on this item's card and its ticket's. These steps used to write nothing, so a 55-minute final check looked idle.
 * The important moments are written at once (force); the rest follow the usual write throttle. Never throws.
 */
export function liveLine(ctx: Pick<StepCtx, "task" | "project">, step: string, line: string, progress?: number, force = false): void {
  try {
    recordActivity(ctx.task.id, "service", step, line, progress ?? null, null, { force });
    const lead = ctx.task.data?.leadId;
    if (lead && lead !== ctx.task.id) recordActivity(lead, "service", step, `${ctx.project.id}: ${line}`, progress ?? null, null, { force });
  } catch { /* the live view is optional */ }
}

/**
 * 3.0: Claude reads a failure the code could not place (no comparison with the base, a CI job that needs services)
 * before it becomes a fix round. Only a HIGH-confidence verdict with quoted evidence counts; anything else (or a model
 * error, or settings.judgment.failureReader = false) returns undefined and the old path decides. Cached per commit and
 * failure text; every verdict is audited (failure.read).
 */
export async function readFailure(ctx: StepCtx, wt: string, failure: string, why: string): Promise<{ verdict: "change" | "environment" | "preexisting" | "flaky"; evidence: string; why: string } | undefined> {
  if (!judgmentOn("failureReader", ctx.settings)) return undefined;
  const key = `failread:${G.headSha(wt)}:${sha256(failure).slice(0, 16)}`;
  let v: any;
  const cached = getMeta(key);
  if (cached) { try { v = JSON.parse(cached); } catch { v = undefined; } }
  if (!v) {
    try {
      liveLine(ctx, "checks", "reading the failure before fixing it", undefined, true);
      const r = await ctx.agent("failure-reader", [
        `## Why you are asked\nThe plugin could not decide on its own: ${why}.`,
        `## The change\n${ctx.project.id}, folder ${wt}, base ${ctx.task.data.baseSha ?? "?"}.`,
        `## The failure (data)\n${untrusted("check-output", truncate(failure, 8000))}`,
      ].join("\n\n"), { cwd: wt, tools: ["Read", "Grep", "Glob"], maxTurns: 12 } as any);
      v = r?.data;
    } catch { return undefined; }
    if (!v || typeof v !== "object" || !v.verdict) return undefined;
    setMeta(key, JSON.stringify(v));
    audit("service", "failure.read", ctx.task.id, { verdict: v.verdict, confidence: v.confidence, why, evidence: truncate(String(v.evidence ?? ""), 300) });
  }
  if (v.confidence !== "high" || !String(v.evidence ?? "").trim() || v.verdict === "unsure") return undefined;
  if (!["change", "environment", "preexisting", "flaky"].includes(v.verdict)) return undefined;
  return { verdict: v.verdict, evidence: String(v.evidence), why: String(v.why ?? "") };
}

/** 2.7: "resolve" (default) – every conflict with the base is resolved before the PR question; "ask" – the old pause. */
export function baseConflictsMode(s?: { workflow?: { baseConflicts?: "resolve" | "ask" } }): "resolve" | "ask" {
  return s?.workflow?.baseConflicts === "ask" ? "ask" : "resolve";
}

/** 2.7: "never" (default) – every ticket starts from the latest base; "open-pr" – stack on another ticket's open PR (old). */
export function stackingMode(s?: { workflow?: { stacking?: "never" | "open-pr" } }): "never" | "open-pr" {
  return s?.workflow?.stacking === "open-pr" ? "open-pr" : "never";
}

export async function overlapCheckFor(ctx: StepCtx, wt: string): Promise<StepResult | undefined> { return overlapCheck(ctx, wt); }
async function overlapCheck(ctx: StepCtx, wt: string): Promise<StepResult | undefined> {
  if (ctx.task.data.overlapChecked || ctx.task.kind === "pr_fix") return undefined;
  const { areasFromFiles, overlappingItem, setAreas, stackOn } = await import("./overlap.js");
  const areas = areasFromFiles(ctx.task.data.plan?.files ?? []);
  if (!areas.length) { ctx.save({ overlapChecked: true }); return undefined; }
  const hit = overlappingItem(ctx.task as any, areas);
  const ref = ctx.task.source_ref ?? ctx.task.id;
  // 2.7 (KAN-90): every ticket starts from the latest base – another ticket on the same files is only noted (never waited
  // for, never stacked on); the final merge of the base before the PR question resolves any conflict between the two
  if (stackingMode(ctx.settings) === "never") {
    if (hit) {
      await notify({ kind: "info", taskId: ctx.task.id, taskRef: ref, dedupeKey: `overlap-note:${ctx.task.id}:${hit.id}`, title: `ℹ️ ${ref} and ${hit.ref} change the same area`,
        body: `Both change ${areas.slice(0, 3).join(", ")} in ${ctx.project.id}. ${ref} is built from the latest ${ctx.project.github?.baseBranch ?? "base branch"} as always; before I ask you about its PR I merge the latest base and resolve any conflict with ${hit.ref}.` }).catch(() => {});
    }
    if (ctx.task.data.waitsOnItem) ctx.save({ waitsOnItem: null });
    setAreas(ctx.task.id, areas);
    ctx.save({ overlapChecked: true });
    return undefined;
  }
  if (hit && !hit.prOpen) {
    const reason = `waiting for ${hit.ref} – it is changing the same files right now`;
    await notify({ kind: "info", taskId: ctx.task.id, taskRef: ref, dedupeKey: `overlap:${ctx.task.id}:${hit.id}`, title: `⏳ ${ref} waits for ${hit.ref}`,
      body: `Both change ${areas.slice(0, 3).join(", ")} in ${ctx.project.id}. I build ${ref} as soon as ${hit.ref}'s PR is raised (stacked on it), so the two never clash.` }).catch(() => {});
    // 21 Nov (B5): woken by the other item's next move (engine/wake.ts); the hour is only a fallback (was a 10-minute poll)
    if (ctx.task.data.waitsOnItem !== hit.id) ctx.save({ waitsOnItem: hit.id });
    return { status: "later", reason, retryAt: new Date(Date.now() + 60 * 60_000).toISOString(), waitsOn: hit.id };
  }
  if (ctx.task.data.waitsOnItem) ctx.save({ waitsOnItem: null });
  // 2.6.3: never stack on a branch that is already merged (the record of its PR can be stale) – build on the base
  if (hit?.prOpen && hit.branch && G.headSha(wt) === ctx.task.data.baseSha && !branchMerged(ctx.project.local.path, hit.branch, ctx.project.github?.baseBranch ?? "main")) {
    const repo = ctx.project.local.path;
    const target = G.resolveBase(repo, hit.branch);
    G.git(wt, ["reset", "--hard", "-q", target.ref]);
    ctx.save({ stackBase: { branch: hit.branch, ref: hit.ref, item: hit.id }, baseSha: target.sha, baseRef: target.ref });
    stackOn(ctx.task.id, hit);
    await notify({ kind: "info", taskId: ctx.task.id, taskRef: ref, dedupeKey: `stacked:${ctx.task.id}:${hit.id}`, title: `🧱 ${ref} is built on top of ${hit.ref}`,
      body: `They change the same files, and ${hit.ref}'s PR is still open – so ${ref}'s PR will target ${hit.branch}. When ${hit.ref} merges I move it to the base branch.` }).catch(() => {});
  }
  setAreas(ctx.task.id, areas);
  ctx.save({ overlapChecked: true });
  return undefined;
}

/**
 * C5: claims from the ticket, the PRD and Figma that disagree (the analyst lists them) → questions with options, the
 * recommended source first (Figma for how it looks, the ticket for behaviour). Topics already decided are skipped.
 */
async function sourceConflictQuestions(ctx: StepCtx, claims: unknown): Promise<{ question: string; options: string[] }[]> {
  if (!Array.isArray(claims) || claims.length < 2) return [];
  const { findConflicts } = await import("../knowledge/askDesk.js");
  const valid = claims.filter((c: any) => c && typeof c.topic === "string" && typeof c.value === "string" && /^(ticket|prd|figma|code)$/i.test(String(c.source)))
    .map((c: any) => ({ topic: c.topic, source: String(c.source).toLowerCase(), value: c.value }));
  const asked = new Set((ctx.task.data.clarifications ?? []).map((x: any) => String(x.question ?? x.q ?? "").toLowerCase()));
  const out = findConflicts(valid).map((c) => {
    const best = c.claims.find((x) => x.source === c.recommend)!;
    const others = c.claims.filter((x) => x !== best);
    return { question: `${c.topic}: ${c.claims.map((x) => `the ${x.source === "prd" ? "PRD" : x.source === "figma" ? "design" : x.source} says ${x.value}`).join(", ")}. Which is right? (I'd follow the ${c.recommend === "prd" ? "PRD" : c.recommend === "figma" ? "design" : c.recommend} – ${c.why}.)`,
      options: [`${best.value} (${best.source})`, ...others.map((x) => `${x.value} (${x.source})`)] };
  }).filter((q) => !asked.has(q.question.toLowerCase()));
  if (out.length) ctx.save({ sourceConflicts: out.map((q) => q.question) });
  return out;
}

/**
 * F4: behaviour the acceptance criteria leave open (the analyst's specGaps) → product questions through the ask-desk.
 * High impact = the answer changes the API shape, the stored data or what the user sees. Normal mode asks them (up to
 * `slots`, high impact first); auto mode asks only the high-impact ones – once, with the step's other questions – and
 * takes the recommended answer for the rest, recorded as an assumption. Gaps are asked once per item: after that the
 * recorded answer, else the recommended one, is used. Saves data.specGaps = [{question, impact, answer?}].
 */
export async function routeSpecGaps(ctx: StepCtx, raw: unknown, slots: number): Promise<{ questions: Question[]; assumed: string[] }> {
  const gaps = (Array.isArray(raw) ? raw : [])
    .filter((g: any) => g && typeof g.question === "string" && g.question.trim())
    .map((g: any) => ({ question: String(g.question).trim(), impact: (g.impact === "high" ? "high" : "low") as "high" | "low", recommended: typeof g.recommended === "string" ? g.recommended.trim() : "" }))
    .sort((a, b) => (a.impact === b.impact ? 0 : a.impact === "high" ? -1 : 1))
    .slice(0, 5);
  if (!gaps.length) return { questions: [], assumed: [] };
  const { ask } = await import("../knowledge/askDesk.js");
  const K = await import("../brain/shared/knowledge.js");
  const canAsk = !ctx.task.data.specGapsAsked && clarifyRoundsLeft(ctx.task, ctx.settings) > 0;
  const questions: Question[] = [];
  const assumed: string[] = [];
  const saved: { question: string; impact: "high" | "low"; answer?: string }[] = [];
  let left = slots;
  for (const g of gaps) {
    const options = g.recommended ? [g.recommended] : [];
    if (canAsk && left > 0) {
      const r = await ask(g.question, { itemId: ctx.task.id, projectId: ctx.project.id, kind: "product", impact: g.impact, options });
      if (r.route === "ask_user") {
        left--;
        questions.push({ question: g.question, options: (r.queued?.options?.length ? r.queued.options : options).slice(0, 4) });
        saved.push({ question: g.question, impact: g.impact });
        continue;
      }
      saved.push({ question: g.question, impact: g.impact, ...(r.answer ? { answer: r.answer } : {}) });
      if (r.route === "assumption" && r.answer) assumed.push(`${g.question} – assumed: ${r.answer}`);
      continue;
    }
    // asked once already, no question rounds left, or no room in this message: the earlier answer, else the recommended one
    const d = K.answer(ctx.task.id, g.question);
    const answer = d?.answer || g.recommended;
    saved.push({ question: g.question, impact: g.impact, ...(answer ? { answer } : {}) });
    if (!d && answer) assumed.push(`${g.question} – assumed: ${answer}`);
  }
  ctx.save({ specGaps: saved, ...(questions.length ? { specGapsAsked: true } : {}) });
  if (questions.length || assumed.length) audit("service", "analyse.spec_gaps", ctx.task.id, { asked: questions.length, assumed: assumed.length, high: gaps.filter((g) => g.impact === "high").length });
  return { questions, assumed };
}

/**
 * E8 (before the PR, nothing pushed): merge the latest base into the work; a small conflict (few files and hunks, no lock
 * or binary files) is resolved by the coding agent and committed in the team's message style. Returns true when the
 * base is in, else a short reason (the merge is undone).
 */
/** The reason text for a conflict too big to resolve without an OK (prepublish turns it into the offer). */
const BIG_CONFLICT = "bigger than I resolve without your OK";

/** 27 Nov (KAN-90): a merge committed without the local hooks (they named only the base branch's own files) is recorded and shown. */
function noteHookBypass(ctx: StepCtx, bypassed?: { hooks: string[]; files: string[] }): void {
  if (!bypassed) return;
  audit("service", "prepublish.base_hook_bypass", ctx.task.id, bypassed);
  ctx.save({ baseHookBypass: bypassed }); // shown in the PR approval's warnings (prepublish)
}

async function resolveBaseConflict(ctx: StepCtx, wt: string, baseRef: string, baseBranch: string): Promise<true | string> {
  const { conflictStats, isSimpleConflict, mustStayWithYou } = await import("./steps/rebase.js");
  const msg = commitMessageFor(ctx.project.conventions, jiraKey(ctx.task) || "", "chore", `merge ${baseBranch} into ${ctx.task.branch ?? "the branch"}`, []);
  let error = "";
  try { G.git(wt, ["merge", "--no-ff", "-m", msg, baseRef]); return true; } catch (e: any) { error = String(e?.message ?? e); }
  const names = G.git(wt, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const abort = (why: string) => { G.git(wt, ["merge", "--abort"], { allowFail: true }); return why; };
  if (!names.length) {
    // 27 Nov (KAN-90): a merge with no conflicts that a hook refused is still pending – the same base-only rule applies
    if (G.git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { allowFail: true })) {
      const done = commitMerge(wt, msg, baseRef);
      if (done.ok) { noteHookBypass(ctx, done.bypassed); return true; }
      return abort(done.reason);
    }
    return abort(/hook|Failed/i.test(error) ? `the git hook refused the merge: ${truncate(error.replace(/\s+/g, " "), 300)}` : "git refused the merge");
  }
  // 21 Nov (lessons): which files conflict with the base (resolved or not) – the seen count in the Brain says how often
  try { lessonsFromConflict(ctx.project, { files: names, base: baseBranch, source: ctx.task.source_ref ?? ctx.task.id }); } catch { /* never breaks the merge */ }
  const allFiles = names.map((p) => { let t = ""; try { t = fs.readFileSync(path.join(wt, p), "utf8"); } catch { /* binary */ } return { path: p, ...conflictStats(t) }; });
  const simple = isSimpleConflict(allFiles);
  // 2.7: "resolve" (default) – before the PR every conflict is resolved here (you asked for it, 30 Nov); "ask" – the old
  // pause for a bigger one. Lock files are rebuilt by the package manager; binaries and recorded results stay yours.
  const resolveAll = baseConflictsMode(ctx.settings) === "resolve";
  const { lockRegenFor, regenerateLockfile } = await import("./steps/rebase.js");
  const locks = resolveAll ? names.filter((n) => lockRegenFor(n)) : [];
  const files = allFiles.filter((f) => !locks.includes(f.path));
  if (!simple) {
    // 21 Nov: a bigger conflict before the PR (nothing is pushed yet) is resolved too when you said go ahead – "resume"
    // after it stopped here – or in auto mode; the tests run on the result and the PR approval comes after. Lock files,
    // binaries and recorded expected output stay yours. (KAN-56: its stacked base moved, and "resume" stopped again.)
    // your OK is the "resume" after prepublish stopped and offered it (baseConflictAsked is set only there – the early CI
    // run, which just skips the rebase, never counts as asking you)
    const goAhead = ctx.task.data.baseConflictAsked === true || resolveAll;
    const auto = goAhead ? undefined : decideGate("big_conflict", ctx.task, { settings: ctx.settings, project: ctx.project });
    if (!goAhead && !auto?.proceed) return abort(`${names.length} file${names.length === 1 ? "" : "s"} conflict – ${BIG_CONFLICT}`);
    const yours = names.filter((n) => !locks.includes(n)).map((n) => ({ n, why: mustStayWithYou(n) })).filter((x) => x.why);
    if (yours.length) return abort(`these conflicted files must be resolved by you: ${yours.map((x) => `${x.n} (${x.why})`).join("; ")}`);
    if (auto?.auto) await recordAutoDecision(ctx.task, "big_conflict", auto.why, { what: `resolving ${names.length} conflicted file${names.length === 1 ? "" : "s"} with the latest ${baseBranch} (before the PR – nothing pushed)` });
  }
  liveLine(ctx, "base", `resolving ${names.length} conflicted file${names.length === 1 ? "" : "s"} with the latest ${baseBranch}`, undefined, true);
  if (files.length) await ctx.agent("implementer", [
    `Merging the latest ${baseBranch} into this work hit conflicts. Resolve ONLY the conflicts in the files below: keep the intent of both sides (this work AND what landed on ${baseBranch}), remove every conflict marker, change nothing else, do not commit.`,
    files.map((f) => `### ${f.path}\n${untrusted(`conflict:${f.path}`, truncate(fs.readFileSync(path.join(wt, f.path), "utf8"), 8000))}`).join("\n\n"),
  ].join("\n\n"), { cwd: wt, tools: ["Read", "Edit", "Grep", "Glob"], maxTurns: simple ? 20 : 60 });
  const left = files.filter((f) => { try { return /^(<<<<<<<|>>>>>>>)( |$)/m.test(fs.readFileSync(path.join(wt, f.path), "utf8")); } catch { return true; } });
  if (left.length) return abort("some conflicts could not be resolved safely");
  // lock files last: re-locked against the manifest the agent just merged
  const stuckLocks = locks.filter((l) => !regenerateLockfile(wt, l));
  if (stuckLocks.length) return abort(`these conflicted files must be resolved by you: ${stuckLocks.map((l) => `${l} (lock file – its package manager could not re-lock it here)`).join("; ")}`);
  { const resolution = G.git(wt, ["diff", "HEAD", "--", ...names], { allowFail: true });
    if (attributionInDiff(resolution).length) return abort("the resolution mentioned AI authorship");
    // 3.4.6 (B10): a resolution may run after your PR approval – it never brings in something that looks like a secret
    if (scanDiff(resolution).length) return abort("the resolution adds something that looks like a secret"); }
  try { G.git(wt, ["add", "-A"]); } catch (e: any) { return abort(`git could not stage the resolution: ${truncate(String(e?.message ?? e), 200)}`); }
  const done = commitMerge(wt, msg, baseRef);
  if (!done.ok) return abort(done.reason);
  noteHookBypass(ctx, done.bypassed);
  audit("service", "prepublish.conflict_resolved", ctx.task.id, { files: names });
  ctx.save({ baseConflictResolved: names, baseConflictAsked: null });
  return true;
}

/**
 * Bring the latest base branch into the work (rebase; a small conflict is resolved by the coding agent). Shared by the
 * early CI run in implement_test (B3, 21 Nov) and prepublish. ok: false with a short reason when it could not (the work
 * is left as it was).
 */
export async function bringInLatestBase(ctx: StepCtx, wt: string): Promise<{ ok: true; baseBranch: string; moved: boolean } | { ok: false; baseBranch: string; why: string }> {
  // 3.2 (bench): the base stays frozen so every run of a bench builds on the same code
  if (ctx.task.data.bench) return { ok: true, baseBranch: ctx.project.github?.baseBranch ?? "main", moved: false };
  const baseBranch = (await stackBaseOf(ctx.task)) ?? ctx.project.github?.baseBranch ?? "main";
  const latest = G.resolveBase(ctx.project.local.path, baseBranch);
  if (latest.sha === ctx.task.data.baseSha) return { ok: true, baseBranch, moved: false };
  liveLine(ctx, "base", `bringing in the latest ${baseBranch}`, undefined, true);
  // 2.7 (KAN-90): the base is MERGED in (nothing is pushed yet, so the history style is free) – the commits that already
  // passed stay in the branch, so their cached test results still count; a team that rebases keeps its rebase
  const { teamUpdateStyle } = await import("./steps/rebase.js");
  const rebased = teamUpdateStyle(ctx.project) === "rebase" && G.rebaseOnto(wt, latest.ref);
  if (!rebased) {
    // E8: nothing is pushed yet – bring the latest base in and let the coding agent resolve a SMALL conflict; the
    // checks and tests run again on the result. A bigger one still stops and tells you.
    const resolved = await resolveBaseConflict(ctx, wt, latest.ref, baseBranch);
    if (resolved !== true) return { ok: false, baseBranch, why: resolved };
  }
  ctx.save({ baseSha: latest.sha });
  // B7: a lockfile the base changed gets its own packages (the link moves)
  await ensureNodePackages(wt, ctx.project.local.path);
  return { ok: true, baseBranch, moved: true };
}

/**
 * 3.4.1 (KAN-141): before the lead's full CI run, the latest base is merged in (or rebased onto, when the team rebases),
 * so the final CI checks what the PR will be – before, dev moved overnight, the pre-PR step merged it, two migrations
 * had the same number and everything ran again. A conflict is NEVER resolved here (no coding agent inside a lead tool
 * call): the merge is undone and the lead gets the conflicted files to resolve itself. moved: new base commits came in.
 */
export async function syncBaseForLead(ctx: StepCtx, wt: string): Promise<{ moved: boolean; baseBranch: string; conflict?: string[]; why?: string; fetchFailed?: string }> {
  const baseBranch = (await stackBaseOf(ctx.task)) ?? ctx.project.github?.baseBranch ?? "main";
  if (ctx.task.data.bench) return { moved: false, baseBranch };
  let latest: { ref: string; sha: string; fetchFailed?: string };
  try { latest = G.resolveBase(ctx.project.local.path, baseBranch); } catch { return { moved: false, baseBranch }; }
  // 3.4.6 (B16): the latest base could not be fetched – said, never silently checked against an older copy
  if (latest.fetchFailed) return { moved: false, baseBranch, fetchFailed: latest.fetchFailed };
  if (!latest.sha || latest.sha === ctx.task.data.baseSha) return { moved: false, baseBranch };
  // already in the branch (a merge by hand): only the record moves
  if (G.git(wt, ["merge-base", latest.sha, "HEAD"], { allowFail: true }).trim() === latest.sha) { ctx.save({ baseSha: latest.sha }); return { moved: false, baseBranch }; }
  const { teamUpdateStyle } = await import("./steps/rebase.js");
  if (teamUpdateStyle(ctx.project) === "rebase" && G.rebaseOnto(wt, latest.ref)) {
    ctx.save({ baseSha: latest.sha }); await ensureNodePackages(wt, ctx.project.local.path); return { moved: true, baseBranch };
  }
  const msg = commitMessageFor(ctx.project.conventions, jiraKey(ctx.task) || "", "chore", `merge ${baseBranch} into ${ctx.task.branch ?? "the branch"}`, []);
  let merged = false;
  try { G.git(wt, ["merge", "--no-ff", "-m", msg, latest.ref]); merged = true; } catch { /* conflict or a hook */ }
  if (!merged) {
    const names = G.git(wt, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true }).split("\n").map((x) => x.trim()).filter(Boolean);
    if (!names.length && G.git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { allowFail: true })) {
      const done = commitMerge(wt, msg, latest.ref);
      if (done.ok) { merged = true; noteHookBypass(ctx, done.bypassed); }
    }
    if (!merged) {
      G.git(wt, ["merge", "--abort"], { allowFail: true });
      return { moved: false, baseBranch, ...(names.length ? { conflict: names } : { why: "git refused the merge" }) };
    }
  }
  ctx.save({ baseSha: latest.sha });
  await ensureNodePackages(wt, ctx.project.local.path);
  return { moved: true, baseBranch };
}

/**
 * 2.7 (KAN-90): right before the push after your PR approval – the latest base merged in, so the PR never opens with a
 * conflict (KAN-90: approved 11:30, PRs 12:04, conflict alerts 12:22 and 14:21). A clean merge goes on (CI runs
 * everything on the PR); a merge with conflicts is resolved and the change's tests run (fix rounds as usual). When that
 * fails the approved code is pushed exactly as approved (the PR's conflict job takes over) – never worse than before.
 * The merge is recorded (data.baseAfterApproval) so the approval binding accepts it, even after a restart.
 */
export async function mergeBaseAfterApproval(ctx: StepCtx, wt: string, approvedHead: string): Promise<{ merged: boolean; resolved: string[]; baseBranch?: string; kept?: string }> {
  if (baseConflictsMode(ctx.settings) !== "resolve") return { merged: false, resolved: [] };
  if (G.git(wt, ["status", "--porcelain", "--untracked-files=no"], { allowFail: true }).trim()) return { merged: false, resolved: [], kept: "uncommitted changes in the folder" };
  const before = G.headSha(wt);
  const oldBase = (getTask(ctx.task.id) ?? ctx.task).data.baseSha;
  ctx.save({ baseConflictResolved: null });
  let b: Awaited<ReturnType<typeof bringInLatestBase>>;
  try { b = await bringInLatestBase(ctx, wt); } catch (e: any) { b = { ok: false, baseBranch: "", why: String(e?.message ?? e) }; }
  const undo = (why: string) => {
    G.git(wt, ["merge", "--abort"], { allowFail: true });
    G.git(wt, ["reset", "--hard", "-q", before], { allowFail: true });
    ctx.save({ baseSha: oldBase });
    audit("service", "publish.base_after_approval_kept", ctx.task.id, { why: truncate(why, 300) });
    return { merged: false, resolved: [] as string[], baseBranch: b.baseBranch, kept: why };
  };
  if (!b.ok) return undo(b.why);
  if (!b.moved) return { merged: false, resolved: [], baseBranch: b.baseBranch };
  const resolved: string[] = (getTask(ctx.task.id) ?? ctx.task).data.baseConflictResolved ?? [];
  if (resolved.length) {
    const g = await greenOrFix(ctx, wt, `After merging the latest ${b.baseBranch} (after your PR approval)`, fixRoundsFor(ctx.settings), false).catch((e: any) => ({ ok: false as const, failure: String(e?.message ?? e), rounds: 0 }));
    if (!g.ok) return undo(`the tests failed after resolving: ${truncate(g.failure, 300)}`);
  }
  ctx.save({ baseAfterApproval: { from: before, to: G.headSha(wt), approved: approvedHead, base: b.baseBranch, resolved, at: new Date().toISOString() } });
  audit("service", "publish.base_after_approval", ctx.task.id, { base: b.baseBranch, resolved });
  return { merged: true, resolved, baseBranch: b.baseBranch };
}

/** 2.7: one Teams line for what mergeBaseAfterApproval did that you should know (conflicts resolved, or kept as approved). */
async function tellBaseAfterApproval(ctx: StepCtx, merges: { ref: string; r: { merged: boolean; resolved: string[]; baseBranch?: string; kept?: string } }[]): Promise<void> {
  const lines = merges.flatMap(({ ref, r }) => r.merged && r.resolved.length
    ? [`- ${ref}: ${r.baseBranch ?? "the base"} moved after your OK – merged it in and resolved ${r.resolved.length} file${r.resolved.length === 1 ? "" : "s"} (${r.resolved.slice(0, 5).join(", ")}${r.resolved.length > 5 ? ", …" : ""}); the tests pass`]
    : r.kept && r.kept !== "uncommitted changes in the folder" ? [`- ${ref}: could not bring the latest ${r.baseBranch ?? "base"} in (${r.kept}) – pushed exactly as you approved; I handle the conflict on the PR`] : []);
  if (!lines.length) return;
  const ref = ctx.task.source_ref ?? ctx.task.id;
  await notify({ kind: "info", taskId: ctx.task.id, taskRef: ref, dedupeKey: `base-after-approval:${ctx.task.id}:${sha256(lines.join("|")).slice(0, 12)}`,
    title: `🔀 ${ref}: brought the latest base in before the push`, body: lines.join("\n") }).catch(() => {});
}

/**
 * B3 (21 Nov): once the change is green on its own tests – the latest base in first, then the FULL CI once (every job,
 * cheapest first; the change's browser specs before the whole E2E suite), so lint / type / E2E problems are found inside
 * the build loop instead of at the final check (measured: lint failed only at prepublish, after a rebase). The results
 * are cached (B4), so the final check reuses them while the code is unchanged. A person's check (eval / recorded
 * results) is left for the final check, which asks you.
 */
async function earlyCiRun(ctx: StepCtx, wt: string): Promise<{ ok: true } | { ok: false; failure: string }> {
  if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) return { ok: true };   // never rebase over uncommitted work
  let base: Awaited<ReturnType<typeof bringInLatestBase>>;
  try { base = await bringInLatestBase(ctx, wt); } catch (e: any) { base = { ok: false, baseBranch: "", why: String(e?.message ?? e) }; }
  if (!base.ok) audit("service", "build.early_ci_no_rebase", ctx.task.id, { why: truncate(base.why, 300) });
  const checks = await runChecks(ctx, wt, { withServices: true, browserSpecsFirst: true });
  audit("service", "build.early_ci", ctx.task.id, { ok: checks.ok || !!checks.needsPerson, rebased: base.ok && base.moved, ran: checks.ran.length });
  if (checks.ok || checks.needsPerson) return { ok: true };
  return { ok: false, failure: `The full CI run${base.ok && base.moved ? ` (after bringing in the latest ${base.baseBranch})` : ""} fails – fix it (it runs on the PR exactly like this):\n${checks.output}` };
}

/** N2: one Jira story per proposed story (QUESTION lines stay as a comment). Undefined when there is nothing to create. */
async function createStories(ctx: StepCtx, jira: { createIssue: (p: any) => Promise<{ key: string; url: string }>; addComment: (k: string, t: string) => Promise<void> }): Promise<StepResult | undefined> {
  if (ctx.task.data.published?.stories) return { status: "ok", note: "stories already created" };
  const items: string[] = (ctx.task.data.artefact?.markdown ?? "").split("\n").map((l: string) => l.replace(/^-\s*/, "").trim()).filter((l: string) => /^As an? /i.test(l));
  if (!items.length) return undefined;
  const projectKey = (jiraKey(ctx.task) || "").split("-")[0] || ctx.project.jira?.keys?.[0];
  if (!projectKey) return { status: "fail", reason: "No Jira project to create the stories in" };
  const epic = ctx.task.kind === "epic_created" && jiraKey(ctx.task) ? jiraKey(ctx.task) : undefined;
  const created: string[] = [];
  for (const s of items.slice(0, 20)) {
    const [story, ac] = s.split(/\s*\|\s*AC:\s*/i);
    const summary = stripAttribution(story.replace(/\s+/g, " ")).slice(0, 240);
    const r = await jira.createIssue({ projectKey, summary, description: stripAttribution(`${story}${ac ? `\n\nAcceptance criteria:\n${ac.split(/;\s*/).map((x) => `- ${x}`).join("\n")}` : ""}`), issueType: "Story", ...(epic ? { parentKey: epic } : {}) });
    created.push(r.key);
  }
  ctx.save({ published: { stories: created } });
  audit("service", "publish.stories", ctx.task.id, { created });
  await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `stories:${ctx.task.id}`, title: `📝 Created ${created.length} stor${created.length === 1 ? "y" : "ies"} in Jira${epic ? ` under ${epic}` : ""}`, body: created.join(", ") });
  return { status: "ok", note: `created ${created.join(", ")}` };
}

/**
 * 2.6.7: the lead's ci_checks tool – every CI job of each repository (the whole suite included) run ONCE by the plugin on
 * the committed code, exactly as the final check runs it, so the final check reuses the passes instead of running it all
 * again. 26 Nov (KAN-90): the helpers and the lead started the whole backend suite 7 times (only 1 finished) with their
 * own commands on uncommitted code – none of it counted, and the final check ran 33 CI jobs again.
 */
export async function ciChecksForParts(lead: Task, parts: Task[], repo?: string, opts: { failedOnly?: boolean } = {}): Promise<string> {
  const chosen = parts.filter((p) => p.worktree && fs.existsSync(p.worktree) && (!repo || p.project_id.toLowerCase() === repo.toLowerCase() || (getProject(p.project_id)?.github?.repo ?? "").toLowerCase().endsWith(repo.toLowerCase())));
  if (!chosen.length) return `No repository "${repo}" in this ticket – use one of: ${parts.map((p) => p.project_id).join(", ")}.`;
  // 3.4.4: one repository's check – its own text and result (a `continue` inside ends this repository only)
  const one = async (p0: Task): Promise<{ out: string[]; allOk: boolean }> => {
  const out: string[] = [];
  let allOk = true;
  do {
    const p = getTask(p0.id) ?? p0;
    const project = getProject(p.project_id);
    const wt = p.worktree!;
    if (!project) { out.push(`## ${p.project_id}\nNo project settings – not checked.`); allOk = false; continue; }
    const dirty = G.git(wt, ["status", "--porcelain", "--untracked-files=normal"], { allowFail: true }).trim();
    if (dirty) { out.push(`## ${p.project_id}\nNot run: uncommitted changes – commit first (CI runs the committed code):\n${truncate(dirty, 800)}`); allOk = false; continue; }
    const ctx = { task: p, project, settings: loadSettings(), params: {}, save: (x: Record<string, any>) => { mergeData(p.id, x); ctx.task = getTask(p.id)!; return ctx.task; } } as unknown as StepCtx;
    // 3.5 (11 Dec): workflow.localCi "quick" – the quick check (minutes); the full CI runs on GitHub after the PR
    if (localCiMode(ctx.settings) === "quick") {
      // 3.7 (G-24): the quick check also checks what the PR will be – the latest base first (it was only done in full mode,
      // so a branch could fall days behind and conflict only on GitHub)
      if (v37On("preflight", ctx.settings)) {
        const sync = await syncBaseForLead(ctx, wt);
        if (sync.conflict?.length || sync.why) {
          out.push(`## ${p.project_id}\nNot run: the latest ${sync.baseBranch} ${sync.conflict?.length ? `conflicts with this branch in ${sync.conflict.slice(0, 10).join(", ")}${sync.conflict.length > 10 ? ", …" : ""}` : `could not be merged in (${sync.why})`}. Merge origin/${sync.baseBranch} into the branch yourself, resolve it (keep both sides' intent; a migration goes after the base's newest), run the affected tests, commit, then call ci_checks.`);
          allOk = false; continue;
        }
        if (sync.moved) out.push(`## ${p.project_id}\nBrought in the latest ${sync.baseBranch} first (it had moved).`);
        if (sync.fetchFailed) out.push(`## ${p.project_id}\nCould not fetch the latest ${sync.baseBranch} (${truncate(sync.fetchFailed, 120)}) – checked against this computer's copy.`);
      }
      const q = await quickLeadCheck(ctx, wt, lead); out.push(q.text); allOk &&= q.ok; continue;
    }
    const before = (p.data.leadCi ?? {}) as { ok?: boolean; head?: string; failures?: CiFailure[]; failedJobs?: string[]; failedOnly?: { ok?: boolean; head?: string }; fullRefused?: string };
    const fixable = (before.failures ?? []).filter((f) => !f.person);
    const notes: string[] = [];
    let failedOnly = !!opts.failedOnly;
    if (!failedOnly) {
      // 3.4.1: the full run checks what the PR will be – the latest base first (a conflict goes back to the lead)
      const sync = await syncBaseForLead(ctx, wt);
      if (sync.conflict?.length || sync.why) {
        out.push(`## ${p.project_id}\nNot run: the latest ${sync.baseBranch} ${sync.conflict?.length ? `conflicts with this branch in ${sync.conflict.slice(0, 10).join(", ")}${sync.conflict.length > 10 ? ", …" : ""}` : `could not be merged in (${sync.why})`}. Merge origin/${sync.baseBranch} into the branch yourself, resolve it (keep both sides' intent; a migration goes after the base's newest), run the affected tests, commit, then call ci_checks.`);
        allOk = false; continue;
      }
      if (sync.moved) notes.push(`Brought in the latest ${sync.baseBranch} first (it had moved) – this run checks the branch with it.`);
      if (sync.fetchFailed) notes.push(`Could not fetch the latest ${sync.baseBranch} (${truncate(sync.fetchFailed, 120)}) – this run checks against the copy this computer already had.`);
      // 3.4.1: after a failing run, only the tests that failed run first (minutes), then the full run (KAN-141: the lead went
      // straight to two more full runs of 95 and 118 min). Twice in a row on the same commit runs anyway – never a loop.
      const head0 = G.headSha(wt);
      const targetable = fixable.some((f) => failedOnlyCommand(f.command, f.tests) !== undefined);
      if (before.ok === false && fixable.length && !(before.failedOnly?.head === head0 && before.failedOnly?.ok) && before.fullRefused !== head0 && !sync.moved) {
        if (targetable) {
          mergeData(p.id, { leadCi: { ...(getTask(p.id)!.data.leadCi ?? {}), fullRefused: head0 } });
          out.push(`## ${p.project_id}\nNot run yet: the last ci_checks here failed (${fixable.map((f) => `"${f.job}"`).join(", ")}). Run ci_checks with failed_only first – only those tests, minutes – and the full run once they pass.`);
          allOk = false; continue;
        }
        // nothing to target (lint, types, build…): only the failed jobs now, the full run after them
        failedOnly = true;
        notes.push(`Only the jobs that failed last time ran (they have no single tests to pick) – call ci_checks again for the full run once they pass.`);
      }
    }
    // 3.3.3 (failed_only): only the tests that failed last time, with each job's own command – minutes, not the whole suite
    if (failedOnly && !fixable.length) { out.push(`## ${p.project_id}\nNothing failed in the last ci_checks here – run ci_checks (without failed_only) for the full run.`); allOk = false; continue; }
    const targets: CiTargets = {};
    if (failedOnly) for (const f of fixable) targets[f.job.trim().toLowerCase()] = { step: f.step, command: failedOnlyCommand(f.command, f.tests) ?? f.command };
    const started = Date.now();
    const r = await runChecks(ctx, wt, failedOnly
      ? { withServices: true, onlyJobs: fixable.map((f) => f.job), targets }
      : { withServices: true, browserSpecsFirst: true, firstJobs: before.failedJobs });
    const ok = r.ok || !!r.needsPerson;
    const head = G.headSha(wt);
    // the complete list, for the builders to read by section (the inline text is capped)
    let fullList: string | undefined;
    if (r.failures?.length) {
      try {
        const dir = path.join(os.tmpdir(), "claude", "aiw-ci");
        fs.mkdirSync(dir, { recursive: true });
        fullList = path.join(dir, `${slugify(lead.source_ref ?? lead.id)}-${slugify(p.project_id)}.md`);
        fs.writeFileSync(fullList, ciFailuresDoc(p.project_id, head, r.failures));
      } catch { fullList = undefined; }
    }
    const failedJobs = [...new Set([...(r.failures ?? []).map((f) => f.job), ...(failedOnly ? before.failedJobs ?? [] : [])])];
    if (failedOnly) {
      // never a pass of the CI jobs: only the failures are kept up to date (the full run proves the rest)
      mergeData(p.id, { leadCi: { ...(p.data.leadCi ?? {}), failures: r.failures ?? [], failedJobs, failedOnly: { ok: r.ok, head, at: new Date().toISOString() } } });
    } else {
      allOk &&= ok;
      // 3.4.3: a test failing far from the change is a guard test of this repository – the next ticket gets it before coding
      if (r.failures?.length) {
        try {
          const { noteGuardFailures } = await import("../brain/guardTests.js");
          const changed = G.changedFiles(wt, getTask(p.id)!.data.baseSha);
          noteGuardFailures(p.project_id, r.failures.flatMap((f) => (f.person ? [] : f.tests.map((t) => t.file ?? "").filter(Boolean))), changed, testsForChange(wt, changed, 200), jiraKey(lead) || lead.source_ref || lead.id);
        } catch { /* a lesson never breaks the check */ }
      }
      mergeData(p.id, { leadCi: { ok, head, at: new Date().toISOString(), minutes: Math.round((Date.now() - started) / 60_000), failures: r.failures ?? [], failedJobs,
        testJobsPassed: r.testJobsPassed ?? [], testJobsTotal: r.testJobsTotal ?? 0, ...(r.timedOut?.length ? { timedOut: r.timedOut } : {}), preexisting: r.preexisting ?? [] } });
    }
    audit("service", "lead.ci_checks", p.id, { ok, failedOnly: failedOnly, ran: r.ran.length, notRun: r.notRun?.length ?? 0, failingJobs: r.failures?.length ?? 0, failingTests: (r.failures ?? []).reduce((n, f) => n + f.tests.length, 0), minutes: Math.round((Date.now() - started) / 60_000), timedOut: r.timedOut ?? [] });
    // 3.3.1 (8 Dec, KAN-141): "passes" only for what RAN – when no test ran here at all, the header says so, so a run of
    // set-up steps alone is never read as green tests
    // 3.4.0: decided by the CI jobs' kind (any runner), not by runner names
    const noTests = !failedOnly && r.ok && !(r.testJobsPassed?.length) && (r.testJobsTotal ?? 0) > 0;
    if (noTests) allOk = false;
    if (failedOnly) allOk &&= r.ok;
    const fixText = r.failures?.length ? fixAllText(r.failures, ciFailuresText(r.failures, 6000, fullList), failedOnly) : r.output;
    out.push([
      `## ${p.project_id}: ${failedOnly
        ? (r.ok ? "the tests that failed before now PASS – now run ci_checks once (the full run, every job) to confirm" : "still failing (only the tests that failed before were run)")
        : noTests ? "the jobs that ran here pass, but NO TEST JOB RAN on this computer (see Not run) – the tests are unproven" : r.ok ? "every CI job passes" : r.needsPerson ? `passes, except "${r.needsPerson}" – recorded results the user decides on at the final check` : "FAILS"}`,
      r.ok || (r.needsPerson && !failedOnly) ? "" : fixText,
      r.ran.length ? `Ran:\n${r.ran.map((x) => `- ${x}`).join("\n")}` : "",
      r.notRun?.length ? `Not run on this computer (GitHub CI runs them; named in the PR):\n${r.notRun.map((x) => `- ${x}`).join("\n")}` : "",
      r.preexisting?.length ? `Already failing on the base branch (not caused by this change):\n${r.preexisting.map((x) => `- ${x}`).join("\n")}` : "",
      ...notes,
    ].filter(Boolean).join("\n"));
  } while (false);
  return { out, allOk };
  };
  // 3.4.4: the repositories' CI at the same time when this computer has the memory for each (the browser and the shared
  // test database still go one at a time through their locks); otherwise one after another, as before
  const minGb = Number(loadSettings().limits?.minFreeGbForHeavy ?? 2.5) || 0;
  const together = chosen.length > 1 && machine().freeMemBytes() >= chosen.length * minGb * 2 ** 30;
  const results: { out: string[]; allOk: boolean }[] = [];
  if (together) results.push(...await Promise.all(chosen.map(one)));
  else for (const p0 of chosen) results.push(await one(p0));
  const out = results.flatMap((r) => r.out);
  const allOk = results.every((r) => r.allOk);
  return `${allOk ? "ci_checks: PASSED" : "ci_checks: NOT PASSED"}\n\n${out.join("\n\n")}`;
}

/**
 * 3.5 (11 Dec): the lead's ci_checks in workflow.localCi "quick" – the CI jobs' lint / format / type work, the team's
 * checks, and the tests of the changed files plus the guard tests near them (never the whole suite, E2E, coverage or
 * service-backed jobs: GitHub's CI runs those on the PR, and a red result there is fixed from its log). Minutes, so no
 * failed_only step. The result is recorded as data.leadCi (quick: true) for the finish gate.
 */
/** 3.7.4: the longest command line a test run gets (Windows stops at 8,191 characters; room is left for the runner's own flags). */
export const MAX_TEST_COMMAND_CHARS = 6000;

/** Test files split so each command stays under MAX_TEST_COMMAND_CHARS; one batch (or none) when they fit. */
export function testBatches(files: string[], baseLength: number, max = MAX_TEST_COMMAND_CHARS): string[][] {
  if (!files.length) return [];
  const room = Math.max(500, max - baseLength - 200);
  const out: string[][] = [[]];
  let len = 0;
  for (const f of files) {
    if (out[out.length - 1].length && len + f.length + 1 > room) { out.push([]); len = 0; }
    out[out.length - 1].push(f); len += f.length + 1;
  }
  return out;
}

/** Batched runs as one result: failed when any batch failed, counts and ids added up, every batch's output kept. */
export function mergeTestRuns<R extends { code: number; output: string; timedOut?: boolean; envError?: string; scope?: string; command?: string; results?: TestResults }>(runs: R[], fileCount: number): R {
  const failed = runs.find((r) => r.code !== 0);
  const withResults = runs.filter((r) => r.results);
  const results: TestResults | undefined = withResults.length === runs.length ? withResults.reduce<TestResults>((a, r) => ({
    tests: a.tests + r.results!.tests, failures: a.failures + r.results!.failures, errors: a.errors + r.results!.errors, skipped: a.skipped + r.results!.skipped,
    passed: [...a.passed, ...r.results!.passed], failed: [...a.failed, ...r.results!.failed],
  }), { tests: 0, failures: 0, errors: 0, skipped: 0, passed: [], failed: [] }) : undefined;
  const base = failed ?? runs[runs.length - 1];
  return {
    ...base,
    code: failed ? failed.code || 1 : 0,
    timedOut: runs.some((r) => r.timedOut) || undefined,
    output: runs.map((r, i) => `── batch ${i + 1} of ${runs.length}: ${r.code === 0 ? "passed" : "FAILED"}\n${r.output}`).join("\n\n"),
    scope: `targeted: ${fileCount} test files for the change, in ${runs.length} batches`,
    command: runs.map((r) => r.command).filter(Boolean).join("\n"),
    ...(results ? { results } : { results: undefined }),
  };
}

export async function quickLeadCheck(ctx: StepCtx, wt: string, lead: Task): Promise<{ ok: boolean; text: string }> {
  const p = ctx.task;
  const started = Date.now();
  const r = await runChecks(ctx, wt, { quick: true });
  const failures: CiFailure[] = [...(r.failures ?? [])];
  const ran = [...r.ran];
  const preexisting = [...(r.preexisting ?? [])];
  const testCmd = p.data.testsUnavailable ? undefined : testCommandOf(ctx);
  const files = testCmd ? quickTestFiles(ctx, wt, testCmd) : [];
  let untested: string | undefined;
  let lastTestCmd: string | undefined, lastTestOutput: string | undefined, lastTestEnvNames: string[] = [];
  let results: TestResults | undefined;
  if (testCmd && files.length) {
    ran.push(`the change's tests and guard tests (${files.length} file${files.length === 1 ? "" : "s"}): ${files.slice(0, 6).join(", ")}${files.length > 6 ? ", …" : ""}`);
    const t = await runTests(ctx, testCmd, wt, files, { noFallback: true });
    lastTestCmd = t.command ?? testCmd; lastTestOutput = t.output; lastTestEnvNames = t.envNames ?? [];
    results = t.results;
    const env = t.envError ? `no test database: ${t.envError}` : t.timedOut ? timedOutText("The change's tests", t.output) : t.code !== 0 ? environmentFailure(t.output) : undefined;
    if (env) untested = env;
    else if (t.code !== 0) {
      const cmp = await compareTestsWithBase(ctx, testCmd, wt, t);
      if (cmp?.preexisting.length) preexisting.push(`the change's tests: ${cmp.preexisting.length} failing on ${baseLabel(ctx)} too – not caused by this change (${cmp.preexisting.slice(0, 3).join("; ")})`);
      if (!cmp || cmp.newOnes.length) {
        const tests = failingTests(t.output, t.code);
        const keep = cmp ? tests.filter((x) => cmp.newOnes.some((n) => n === x.id || n.endsWith(x.id) || x.id.endsWith(n))) : tests;
        failures.push({ job: "the change's tests", step: -1, command: testCmd, tests: keep.length ? keep : tests, text: `Tests fail:\n${compactOutput(t.output, t.code).text || truncate(failingSection(t.output), 4000)}` });
      }
    }
  } else if (testCmd) ran.push("the project's tests: no test file for the changed files or guard test here – GitHub CI runs the suite on the PR");
  const ok = !failures.some((f) => !f.person);
  const head = G.headSha(wt);
  const githubOnly = r.githubOnly ?? [];
  // 3.5.1 (L31): the failure evidence goes into a file the lead hands to the helper that fixes it – the exact command,
  // the NAMES of its environment (never values) and each failing section; ci_checks_result serves it again
  const report = ok ? undefined : writeFailureReport(lead.id, p.project_id, { head, command: lastTestCmd ?? testCmd, envNames: lastTestEnvNames, failures, preexisting, outputs: lastTestOutput });
  // 3.5.1 (L33): a failure the user accepted stays accepted across re-runs (the finish check compares ids and head)
  if (stoppedMeanwhile(lead)) return { ok: false, text: `ci_checks for ${p.project_id} was stopped (the ticket was paused or cancelled) – nothing recorded.` };
  const prevAccepted = p.data.leadCi?.accepted;
  mergeData(p.id, { leadCi: { ok, head, at: new Date().toISOString(), quick: true, minutes: Math.round((Date.now() - started) / 60_000), failures, failedJobs: [...new Set(failures.map((f) => f.job))],
    testJobsPassed: [], testJobsTotal: 0, testFiles: files.length, totalTestFiles: repoTestFiles(wt).length, githubOnly,
    // 3.7 (G-33): the runner's own report – counts and test ids – or nothing (then only the exit code is known, and said)
    ...(results ? { tests: { passed: results.passed.length, failed: results.failures + results.errors, skipped: results.skipped, total: results.tests, ids: results.passed.slice(0, 1500), failedIds: results.failed.slice(0, 200) } } : { tests: null }), preexisting, ...(untested ? { untested } : {}), ...(report ? { report } : {}), ...(prevAccepted ? { accepted: prevAccepted } : {}) } });
  audit("service", "lead.ci_checks", p.id, { ok, quick: true, ran: ran.length, githubOnly: githubOnly.length, failingJobs: failures.length, failingTests: failures.reduce((n, f) => n + f.tests.length, 0), minutes: Math.round((Date.now() - started) / 60_000), lead: lead.id });
  const text = [
    `## ${p.project_id}: ${ok ? `the quick checks PASS – ${files.length} of ${repoTestFiles(wt).length} test files ran (the change's tests, every guard test, tests importing changed code), plus lint / format / types. This is NOT the full CI` : "the quick checks FAIL"} – the full CI runs on GitHub after the PR`,
    results ? `Test results (the runner's own report): ${results.passed.length} passed, ${results.failures + results.errors} failed, ${results.skipped} skipped of ${results.tests}. Cite test ids from this run as evidence.` : testCmd && files.length ? "Test results: exit code only – this runner wrote no report, so test ids and counts are not proven." : "",
    ok ? "" : `${ciFailuresText(failures, 6000)}\n\nFix ALL of it in ONE round (group by root cause), commit, then call ci_checks again – it takes minutes.${report ? `\nFailure details (command, environment names, full failing output): ${report} – give this path to the helper that fixes it; it reproduces with run_tests({ failed: true }) first.` : ""}`,
    ran.length ? `Ran:\n${ran.map((x) => `- ${x}`).join("\n")}` : "",
    untested ? `Tests not run on this computer: ${untested}` : "",
    githubOnly.length ? `Runs on GitHub CI after the PR (not here): ${githubOnly.join(", ")}` : "",
    preexisting.length ? `Already failing on the base branch (not caused by this change):\n${preexisting.map((x) => `- ${x}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");
  return { ok, text };
}

/**
 * 3.5.1 (L31): the quick check's failure report for one repository – items/<lead>/ci/<repo>.md: the exact test command,
 * the names of the variables it ran with (never values), the failing tests with their full sections and what also
 * fails on the base branch. Returns its path (undefined when it can't be written).
 */
export function writeFailureReport(leadId: string, repo: string, o: { head: string; command?: string; envNames?: string[]; failures: CiFailure[]; preexisting?: string[]; outputs?: string }): string | undefined {
  try {
    if (!/^[A-Za-z0-9_.@-]{1,120}$/.test(leadId) || leadId.includes("..")) return undefined;
    const dir = ensureDir(path.join(paths.home(), "items", leadId, "ci"));
    const file = path.join(dir, `${repo.replace(/[^A-Za-z0-9_.-]/g, "_")}.md`);
    const ids = failingIdsOf(o.failures);
    const body = [
      `# Quick check failures – ${repo} @ ${o.head.slice(0, 12)}`,
      `Command: \`${o.command ?? "(CI job steps)"}\``,
      o.envNames?.length ? `Environment variables set for it (names only): ${o.envNames.join(", ")}` : "",
      ids.length ? `Failing test ids (run_tests({ failed: true }) re-runs exactly these):\n${ids.map((i) => `- ${i}`).join("\n")}` : "",
      ...o.failures.map((f) => `## ${f.job}${f.command && f.command !== o.command ? ` – \`${f.command}\`` : ""}\n${f.tests.map((t) => `- ${t.id}${t.line ? `:${t.line}` : ""} – ${t.message ?? ""}`).join("\n")}\n\n${truncate(f.text ?? "", 8000)}`),
      o.preexisting?.length ? `## Also failing on the base branch (not this change)\n${o.preexisting.map((x) => `- ${x}`).join("\n")}` : "",
      o.outputs ? `## Full failing output\n\`\`\`\n${truncate(failingSection(o.outputs) || o.outputs, 30_000)}\n\`\`\`` : "",
    ].filter(Boolean).join("\n\n");
    fs.writeFileSync(file, body + "\n", "utf8");
    return file;
  } catch (e: any) { logger.warn("failure report not written", { repo, error: e.message }); return undefined; }
}

/** 3.5.1 (L34): the ticket was paused or cancelled while its check ran – the killed run says nothing about the code. */
export function stoppedMeanwhile(lead: Task): boolean {
  const s = getTask(lead.id)?.state;
  return s === "PAUSED" || s === "CANCELLED";
}

/** 3.5.1: the failing test ids of a check (unique, sorted) – what run_tests({ failed: true }) and the finish check use. */
export function failingIdsOf(failures: CiFailure[]): string[] {
  return [...new Set(failures.filter((f) => !f.person).flatMap((f) => f.tests.map((t) => String(t.id ?? "").trim())).filter(Boolean))].sort();
}

/**
 * 3.3.3: what to do with a failing ci_checks – the WHOLE list in one fix round, then only the failed tests, then one full
 * run. Never "fix only this" (that found KAN-141's 124 failures one CI run at a time).
 */
export function fixAllText(failures: CiFailure[], listText: string, failedOnly: boolean): string {
  const fixable = failures.filter((f) => !f.person);
  return `${listText}\n\n${fixable.length
    ? `This list is complete${failedOnly ? " for the tests that failed before" : ": every CI job ran"}. Fix ALL of it in ONE round – brief one builder per repository with the whole list (not job by job), and do not look for more failures by running other folders. The builder re-runs only these tests with run_tests (plus the tests of the files it changed) until they pass, then commits. Then call ci_checks with failed_only (only these tests, minutes); when that passes, ci_checks once more without it (the full run). After a code change every test job runs again, so do not call the full run to find out whether a fix worked.`
    : "Only a person's check fails – it is decided by the user at the final check."}`;
}

/** 2.6.7: generated files a deleted copy of can never change a result (coverage data, test output, logs, OS files). */
export function isJunkFile(f: string): boolean {
  return NEVER_PUSH.some((n) => n.re.test(f) && /coverage|test \/ coverage|log \/ temporary|system file/.test(n.why));
}

/** 2.6.7: the first line saying a test could not connect to a service ("ConnectionRefusedError …", "ECONNREFUSED …"), or "". */
export function serviceUnreachable(output: string): string {
  const line = output.split(/\r?\n/).find((l) => /ConnectionRefusedError|ECONNREFUSED|Connection refused|could not connect to (server|host)|Name or service not known|getaddrinfo (ENOTFOUND|EAI_AGAIN)|Failed to establish a new connection/i.test(l));
  return line ? truncate(line.trim(), 160) : "";
}

/**
 * 2.6.7: test output a run writes into the folder (coverage data under any name, caches, reports) is never offered to
 * `git add` – written to the repository's LOCAL exclude file (.git/info/exclude: never committed, never pushed, not the
 * team's .gitignore). 26 Nov: a coverage file went into KAN-90's branch three times through `git add -A`.
 */
export const TEST_OUTPUT_EXCLUDES = [".coverage", ".coverage.*", "*.coverage", "cov-data*", ".cov-data*", "coverage-data*", "htmlcov/", ".pytest_cache/", "coverage.xml", "junit.xml", "lcov.info", ".nyc_output/", "test-results/", "playwright-report/",
  // 3.3.1: per-job JUnit reports of a CI matrix (junit-0.xml …) and other runners' report names
  "junit*.xml", "*.junit.xml", "TEST-*.xml"];
const EXCLUDE_MARK = "# AI Workforce: test output (local only)";
/**
 * 3.3.1: the files the repository's own CI commands write their results to (`--junitxml=…`, `--junit-xml …`,
 * `--cov-report=xml:…`, `--outputFile=…`, a job's COVERAGE_FILE) – read from the commands, so any name is kept out of git.
 * Only plain relative file names; anything with a folder of the source tree is left alone.
 */
export function ciOutputFiles(commands: string[], env: Record<string, string>[] = []): string[] {
  const out = new Set<string>();
  const add = (f: string | undefined) => {
    const v = String(f ?? "").replace(/^["']|["']$/g, "").trim();
    // a file name (no folders); an output FOLDER (ends with /) may be a relative path
    if (v && !/^[\/]|^[A-Za-z]:|\.\.|\$|\{/.test(v) && (/^[\w.-]+$/.test(v) || /^[\w.\/-]+\/$/.test(v))) out.add(v);
  };
  for (const c of commands) {
    // 3.5 (KAN-141): vitest's shard results (`--reporter=blob` → .vitest-reports/ unless --outputFile says otherwise),
    // and any runner's output folder (`--outputDir`, `--output-dir`, `--output`, `--reportsDirectory`, `--results-dir`)
    if (/--reporter[= ]blob\b/.test(c) && !/--outputFile/.test(c)) { out.add(".vitest-reports/"); out.add("blob-report/"); }
    for (const m of c.matchAll(/--(?:outputDir|output-dir|output|reportsDirectory|coverage\.reportsDirectory|results-dir|resultsDir)[= ]("[^"]+"|'[^']+'|\S+)/g)) add(`${m[1].replace(/^["']|["']$/g, "").replace(/\/+$/, "")}/`);
    for (const m of c.matchAll(/--(?:junitxml|junit-xml|junit_xml|outputFile|output-file|reporter-options=output)[= ]("[^"]+"|'[^']+'|\S+)/gi)) add(m[1]);
    for (const m of c.matchAll(/--cov-report[= ](?:xml|lcov|json):("[^"]+"|'[^']+'|\S+)/gi)) add(m[1]);
  }
  for (const e of env) add(e.COVERAGE_FILE);
  return [...out];
}

export function excludeTestOutputs(wt: string, extra: string[] = []): void {
  try {
    const rel = G.git(wt, ["rev-parse", "--git-path", "info/exclude"], { allowFail: true }).trim();
    if (!rel) return;
    const file = path.isAbsolute(rel) ? rel : path.join(wt, rel);
    const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const have = new Set(now.split(/\r?\n/).map((l) => l.trim()));
    const add = [...new Set([...TEST_OUTPUT_EXCLUDES, ...extra])].filter((p) => !have.has(p));
    if (!add.length) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${now && !now.endsWith("\n") ? "\n" : ""}${have.has(EXCLUDE_MARK) ? "" : `${EXCLUDE_MARK}\n`}${add.join("\n")}\n`);
  } catch { /* best effort: prepublish still removes such files */ }
}

/** Run the project's detected lint / format / type checks on the changed files. */
export interface ChecksResult { ok: boolean; output: string; ran: string[]; needsPerson?: string; personOutput?: string; personReport?: string; notRun?: string[]; preexisting?: string[]; failures?: CiFailure[];
  /** 3.4.0: CI jobs of kind "test" that passed in this check (run or reused on this code) – the tests are proven */
  testJobsPassed?: string[];
  /** 3.4.0: jobs stopped by their time limit – unproven, never a failure of the code */
  timedOut?: string[];
  /** 3.4.0: how many CI jobs of kind "test" this repository's CI has (run here or not) */
  testJobsTotal?: number;
  /** 3.5 (quick): the CI jobs (or their test / build part) left to GitHub's CI on the PR */
  githubOnly?: string[];
  /** 3.5: this was the quick local check (lint / format / types, targeted and guard tests) */
  quick?: boolean }
/** 3.3.3: a failed job's step run again on only the tests that failed (ci_checks failed_only) – keyed by job name, lower case. */
export type CiTargets = Record<string, { step: number; command: string }>;
/** 3.4.6 (B4): the names of what is checked before the CI jobs – listed with the CI failures, step -1 */
export const PRE_CHECK_JOBS = { attribution: "No AI mentions", config: "Team check settings", team: "Team check" } as const;
async function runChecks(ctx: StepCtx, wt: string, opts: { withServices?: boolean; skipJobs?: string[]; browserSpecsFirst?: boolean; onlyJobs?: string[]; firstJobs?: string[]; targets?: CiTargets;
  /** 3.5: only the lint / format / type work of the CI jobs (workflow.localCi "quick") – the rest is GitHub's */ quick?: boolean } = {}): Promise<ChecksResult> {
  if (opts.quick === undefined && localCiMode(ctx.settings) === "quick") opts = { ...opts, quick: true, withServices: false, browserSpecsFirst: false };
  const files = G.changedFiles(wt, ctx.task.data.baseSha).filter((f) => fs.existsSync(path.join(wt, f)));
  const ran: string[] = [];
  const notRun: string[] = [];
  const preexisting: string[] = [];
  // 3.4.6 (B4): what fails before the CI jobs (AI mentions, the team's check settings, the team's own checks) is
  // collected and the CI jobs still run – ONE complete list, never "fix the lint, then find the tests one run later"
  const preFailures: CiFailure[] = [];
  const preTimedOut: string[] = [];
  const marks = attributionInDiff(G.diffAgainst(wt, ctx.task.data.baseSha), { allowNames: productNamesAllowed(ctx, wt) });
  if (marks.length) {
    ran.push("no-ai-attribution");
    preFailures.push({ job: PRE_CHECK_JOBS.attribution, step: -1, command: "no-ai-attribution", tests: [],
      text: `Remove every mention of Claude / AI / AI Workforce from the code and comments (hard rule):\n${marks.slice(0, 10).map((m) => `${m.file}: ${m.line}`).join("\n")}` });
  }
  // the team's lint / format / type / test / CI settings are not the agent's to change (19 Nov: a fix edited
  // eslint.config.mjs to get past a failing check) – put back unless the ticket or plan asks for it
  { const back = revertProtectedConfig(ctx, wt); if (back.length) { ran.push("protected-config"); preFailures.push({ job: PRE_CHECK_JOBS.config, step: -1, command: "protected-config", tests: [],
    text: `You changed the team's check settings, which is not allowed – they were put back: ${back.join(", ")}. Make the code pass the checks as they are (if a check itself is wrong, say so in your summary instead).` }); } }
  // like a fresh CI checkout: nothing an earlier check produced (reports, build output) is checked by the next one
  G.cleanCheckOutputs(wt);
  excludeTestOutputs(wt);
  for (const raw of ctx.project.conventions?.checks ?? []) {
    // 3.3.1: the team's checks run with the branch's lockfile Python too (a fixed .venv path in them may be out of date)
    const expanded = expandCheck(raw, files);
    const cmd = expanded ? (await import("./localStack.js")).useLockedPythonIfAble(expanded, wt) : expanded;
    if (!cmd) continue;
    ran.push(raw);
    // 21 Nov (B4): a check that passed on exactly this code is not run again
    const r = await G.runCommand(cmd, wt, 10 * 60_000, {}, { cacheKey: "check" });
    // a check stopped by its time limit is unproven (this computer was slow), never broken code
    if (r.timedOut) { preTimedOut.push(`${PRE_CHECK_JOBS.team}: ${raw}`); continue; }
    // only the errors with file:line (compact), not the whole log – collected, the CI jobs still run (3.4.6, B4)
    if (r.code !== 0) preFailures.push({ job: `${PRE_CHECK_JOBS.team}: ${truncate(raw, 80)}`, step: -1, command: raw, tests: [], text: `$ ${raw}\n${compactOutput(r.output, r.code).text}` });
  }
  // the repository's own CI jobs, exactly as CI runs them – read from THIS branch's workflows – so a PR goes out only
  // when they already pass here (19 Nov: CI ran `mypy app/`, an E2E suite and a regression eval the plugin had not)
  const { localCiJobs, detectCiPipeline } = await import("../brain/ciPipeline.js");
  // the BRANCH's workflows are what GitHub runs on the PR; the saved summary only when the folder can't be read at all
  // (20 Nov: a branch without workflows ran the saved project's "Regression replay" here – a job its PR never runs)
  const ci = fs.existsSync(path.join(wt, ".git")) && !fs.existsSync(path.join(wt, ".github", "workflows")) ? undefined : detectCiPipeline(wt) ?? ctx.project.conventions?.ci;
  await ensureLockedEnv(wt);
  // 3.3.1: a job whose real work (its tests, lint…) can't run here is named as not run – never counted as passed
  const skippedJobs: import("../brain/ciPipeline.js").SkippedCiJob[] = [];
  const githubOnlyJobs: import("../brain/ciPipeline.js").GithubOnlyJob[] = [];
  const jobs = localCiJobs(ci, lockedPython(wt) ?? findPython(ctx.project.local.path), { withServices: opts.withServices, changedFiles: prChangedFiles(ctx, wt), skipped: skippedJobs, quick: opts.quick, githubOnly: githubOnlyJobs });
  const githubOnly = [...githubOnlyJobs.map((j) => j.job), ...(opts.quick ? skippedJobs.map((j) => j.job) : [])].filter((x, i, a) => a.indexOf(x) === i);
  // 3.3.1: the report files these CI commands write (junit-0.xml of a matrix job…) never reach git
  excludeTestOutputs(wt, ciOutputFiles(jobs.flatMap((j) => j.steps.map((s) => s.command)), jobs.flatMap((j) => [j.env, ...j.steps.map((s) => s.env)])));
  if (!opts.quick) for (const s of skippedJobs) notRun.push(`${s.job} (its ${s.kinds.filter((k) => k !== "other").join("/") || "work"} step can't run on this computer – ${s.reason}: \`${truncate(s.command, 120)}\` – GitHub CI runs it)`);
  // CI's JS commands (build, E2E) need the folder's OWN packages – a folder made before 19 Nov still links them
  // 21 Nov (B7): from the lockfile's shared environment (installed once, asynchronously; relinked when a rebase changed it)
  if (jobs.some((j) => j.steps.some((s) => !/^"?[A-Za-z]:|python/i.test(s.command)))) await ensureNodePackages(wt, ctx.project.local.path);
  // one build per check run (19 Nov: the same PR showed the app built for "Build", again for "E2E" and again for the
  // screenshots): code-only jobs (lint / format / types) first, each on a clean folder; then the build and test jobs one
  // after another on ONE clean folder – nothing changes the code in between, so a command already run (e.g. the build)
  // is reused instead of run again.
  const codeOnly = (j: (typeof jobs)[number]) => !j.kinds.some((k) => ["build", "test", "eval", "baseline"].includes(k));
  // a person's check the PR already fails (named by the caller) is reported there, not run again
  const skip = new Set((opts.skipJobs ?? []).map((s) => s.trim().toLowerCase()));
  // 2.7: a quick re-check after a fix runs only the job(s) that failed (the full run follows once they pass)
  const only = opts.onlyJobs?.length ? new Set(opts.onlyJobs.map((s) => s.trim().toLowerCase())) : undefined;
  // 3.3.3: the jobs that failed last time first (within their group), so their result is known early – the rest still run
  const first = new Set((opts.firstJobs ?? []).map((s) => s.trim().toLowerCase()));
  const firstOf = (j: (typeof jobs)[number]) => (first.has(j.job.trim().toLowerCase()) ? 0 : 1);
  const ordered = [...jobs.filter(codeOnly), ...jobs.filter((j) => !codeOnly(j))]
    .map((j, i) => ({ j, i })).sort((a, b) => (codeOnly(a.j) === codeOnly(b.j) ? firstOf(a.j) - firstOf(b.j) : 0) || a.i - b.i).map((x) => x.j)
    .filter((j) => !skip.has(j.job.trim().toLowerCase()) && (!only || only.has(j.job.trim().toLowerCase())));
  const done = new Set<string>();
  // 3.3.3: every CI job runs and every failure is collected (GitHub runs them all) – never only the first failing job's
  const failures: CiFailure[] = [...preFailures];
  const person: { job: string; output: string; report?: string }[] = [];
  // a step that failed in one job is not run again by a later job: that job is named as blocked by it
  const failedSteps = new Map<string, string>();
  let buildPhase = false;
  // 21 Nov (B4): the variables that decide a CI step's result – not the folder path or a service's random port
  // 3.4.2: a step's folder is part of what it is (the same command in two folders is two checks)
  const keyEnv = (job: (typeof jobs)[number], s: (typeof jobs)[number]["steps"][number]) => ({ CI: "true", ...job.env, ...s.env, ...(s.cwd ? { AIW_STEP_DIR: s.cwd } : {}) });
  const dirOf = (s: { cwd?: string }) => (s.cwd ? path.join(wt, s.cwd) : wt);
  const shown = (s: { command: string; cwd?: string }) => (s.cwd ? `(in ${s.cwd}) ${s.command}` : s.command);
  const browserSpecs = opts.browserSpecsFirst ? browserSpecsForChange(wt, G.changedFiles(wt, ctx.task.data.baseSha)) : [];
  const testJobsPassed: string[] = [];
  const timedOut: string[] = [...preTimedOut];
  const isTestJob = (j: (typeof jobs)[number]) => j.kinds.includes("test");
  const minutesOf = ciJobMinutes(ctx.project.id);
  // 3.4.4: this check's share of the computer's test workers (other checks running now get theirs)
  const lease = leaseTestWorkers(`${ctx.task.id}-${path.basename(wt)}`);
  try {
    for (const [ji, job] of ordered.entries()) {
      liveLine(ctx, "checks", `CI job "${job.job}" (${ji + 1} of ${ordered.length})`, Math.round((ji / Math.max(1, ordered.length)) * 100));
      // 21 Nov (B4): a whole CI job that already passed on exactly this code (every step) is reused, not run again – a job
      // is reused only whole, so a later step never misses what an earlier one built
      // 2.6.7: …or on an earlier commit when every commit since changed no code (a junk file removed, docs, .gitignore for
      // a job that does not lint) – 26 Nov: KAN-90 re-ran 11 passing jobs after removing a coverage file
      const ignoreAware = job.kinds.some((k) => ["lint", "format", "types"].includes(k));
      const passedAt = job.steps.map((s) => cachedPass(commandKey(s.command, dirOf(s), keyEnv(job, s), `ci:${job.job}`))
        ?? passedBeforeNonCodeChanges(s.command, dirOf(s), keyEnv(job, s), { ignoreAware, isJunk: isJunkFile }));
      if (job.steps.length && passedAt.every(Boolean)) { ran.push(`CI ${job.job}: ${reusedLine(passedAt[passedAt.length - 1]!)}`); if (isTestJob(job)) testJobsPassed.push(job.job); continue; }
      // every code-only job starts from a fresh checkout; the build / test phase starts clean once and keeps its build
      if (codeOnly(job) || !buildPhase || job.services.length) G.cleanCheckOutputs(wt);
      if (!codeOnly(job)) buildPhase = true;
      let services: Awaited<ReturnType<typeof startCiServices>> | undefined;
      if (job.services.length) {
        services = await startCiServices(job.services, `${ctx.task.id}-${job.job}`.slice(0, 40));
        if ("error" in services) { notRun.push(`${job.job} (${services.error})`); continue; }
      }
      // 3.4.0: a job's own time limit – twice what it took here before, at least 45 min (was a fixed 45)
      const jobLimit = Math.max(ciJobMinLimitMs, Math.round((minutesOf[job.job]?.minutes ?? 0) * 2 * 60_000));
      const jobStart = Date.now();
      let completed = true, targeted = false;
      try {
        for (const [si, s] of job.steps.entries()) {
          const key = `${s.cwd ?? ""}|${s.command}|${JSON.stringify(s.env)}`;
          if (!job.services.length && failedSteps.has(key)) { completed = false; notRun.push(`${job.job} (needs \`${truncate(s.command, 100)}\`, which failed in "${failedSteps.get(key)}" – runs again once that is fixed)`); break; }
          if (!job.services.length && done.has(key)) { ran.push(`CI ${job.job}: ${s.command} (reused – already ran on this commit)`); continue; }
          done.add(key);
          ran.push(`CI ${job.job}: ${shown(s)}`);
          const env = { PYTHONPATH: wt, CI: "true", ...(services && "env" in services ? services.env({ ...job.env, ...s.env }) : { ...job.env, ...s.env }) };
          // 21 Nov (B6): one browser run at a time on this computer; B3: the browser specs of the change first (minutes,
          // not the whole suite) – their failure is reported at once
          const browser = isBrowserCommand(wt, s.command);
          // 2.6.7: parallel test workers that fit this computer's free memory (the result is the same with fewer workers,
          // so the cache key keeps CI's own command); a run killed for lack of memory runs once more with half
          let workers = lease.workers;
          const run = async (cmd: string, cache: boolean) => {
            const once = (w: number) => {
              const capped = capTestWorkers(cmd, w);
              const go = () => G.runCommand(capped.command, dirOf(s), jobLimit, { ...capped.env, ...env }, cache ? { cacheKey: `ci:${job.job}`, reuse: false, cacheEnv: keyEnv(job, s), cacheCmd: cmd } : {});
              return browser ? withBrowserLock(go) : go();
            };
            let res = await once(workers);
            if (res.code !== 0 && killedForMemory(res.output, res.code) && workers > 1) {
              workers = Math.max(1, Math.floor(workers / 2));
              ran.push(`CI ${job.job}: killed for lack of memory – once more with ${workers} worker${workers === 1 ? "" : "s"}`);
              res = await once(workers);
              // 3.4.4: killed again with fewer workers – once more ALONE (one worker); still killed: the computer, not the code
              if (res.code !== 0 && killedForMemory(res.output, res.code) && workers > 1) {
                workers = 1;
                ran.push(`CI ${job.job}: killed for lack of memory again – once more with 1 worker`);
                res = await once(1);
              }
              if (res.code !== 0 && killedForMemory(res.output, res.code)) return { ...res, memoryKilled: true };
            }
            return res;
          };
          let r: { code: number; output: string; timedOut?: boolean; memoryKilled?: boolean } = { code: 1, output: "" };
          // 3.3.3 (failed_only): this job's failing step on only the tests that failed – never recorded as the job's pass
          const target = opts.targets?.[job.job.trim().toLowerCase()];
          if (target && target.step === si && target.command !== s.command) {
            ran.push(`CI ${job.job}: ${target.command} (only the tests that failed before)`);
            targeted = true;
            r = await run(target.command, false);
          } else if (browser && browserSpecs.length) {
            const targeted = `${s.command}${/^(npm|pnpm|yarn|bun)\s/.test(s.command.trim()) ? " --" : ""} ${browserSpecs.join(" ")}`;
            ran.push(`CI ${job.job}: ${targeted} (the change's browser specs first)`);
            const t = await run(targeted, false);
            if (t.code !== 0 && !NO_TESTS_FOUND.test(t.output)) r = t;
            else r = await run(s.command, true);
          } else r = await run(s.command, true);
          if (r.code !== 0) {
            completed = false;
            // 3.4.0: stopped by the time limit – nothing failed, it did not finish: unproven, never a fix round
            if (r.timedOut) {
              timedOut.push(job.job);
              notRun.push(`${job.job} (stopped by its time limit after ${Math.round(jobLimit / 60_000)} min before it finished – unproven, not a failure of the change; GitHub CI runs it)`);
              break;
            }
            if (r.memoryKilled) {
              timedOut.push(job.job);
              notRun.push(`${job.job} (killed – out of memory on this computer, even with 1 worker; unproven, not a failure of the change; GitHub CI runs it)`);
              break;
            }
            const scan = job.kinds.includes("security");
            // a scanner that is not installed here (pip-audit, osv-scanner…): named in the PR as not run, never a failure
            if (scan && environmentFailure(r.output)) { notRun.push(`${job.job} (${environmentFailure(r.output)}: \`${s.command.split(" ")[0]}\`)`); break; }
            // 2.6.7: a job with service containers whose tests could not CONNECT to a service (healthy or not, it did not
            // serve here – Docker on Windows, a scanner still loading its database): left to GitHub CI, which runs it with
            // its own service, never a failure of the change (26 Nov: ClamAV paused KAN-90 twice)
            if (job.services.length && serviceUnreachable(r.output)) { notRun.push(`${job.job} (its service did not answer on this computer: ${serviceUnreachable(r.output)} – GitHub CI runs this job with its own service)`); break; }
            // 2.7: a job that failed only because this computer's cloud sign-in is missing or expired (SSO, keys) – GitHub
            // CI runs it with its own credentials; never a fix round for the change
            if (cloudCredentialsMissing(r.output) && !failingTestIds(r.output).length) { notRun.push(`${job.job} (this computer's cloud credentials are missing or expired: ${cloudCredentialsMissing(r.output)} – GitHub CI runs it)`); break; }
            if (killedForMemory(r.output, r.code)) { notRun.push(`${job.job} (killed for lack of memory on this computer, also with ${workers} worker${workers === 1 ? "" : "s"} – GitHub CI runs it)`); break; }
            // only failures THIS change causes block it: the same step on the base branch's latest commit (once per
            // commit, cached) – what fails there too comes from this computer or was already broken (19 Nov: WebKit
            // sign-in tests fail on Windows, pass on CI's Linux, and blocked a frontend fix). A dependency scan has no test
            // names: the whole step is compared.
            let newOnes: string[] | undefined;
            const whole = scan || (job.fixable === "human" && !job.services.length);   // no test names to compare: the whole step
            const mine = whole ? [WHOLE_STEP] : !job.services.length ? failingTestIds(r.output) : [];
            if (mine.length) {
              const theirs = await baseFailures(ctx, job, si, wt);
              if (theirs) {
                newOnes = mine.filter((m) => !theirs.includes(m));
                const old = mine.filter((m) => theirs.includes(m));
                if (old.length) preexisting.push(`${job.job}: ${old.length} failing here on ${baseLabel(ctx)} too – not caused by this change (${old.slice(0, 3).join("; ")}${old.length > 3 ? "; …" : ""})`);
                if (!newOnes.length) { ran.push(`CI ${job.job}: only failures ${baseLabel(ctx)} has too – not blocking`); completed = true; continue; }
              }
            }
            const detail = newOnes ? `New failures (they pass on ${baseLabel(ctx)}):\n${newOnes.slice(0, 20).join("\n")}\n\n` : "";
            // what the page really showed at the failure (read now – the folder is cleaned after the check)
            const pages = failurePageSnapshots(wt, r.output);
            const output = `CI check "${job.job}" fails – \`${s.command}\` (this exact command runs on the PR):\n${detail}${compactOutput(r.output, r.code).text || truncate(r.output.split(/\r?\n/).filter(Boolean).slice(-25).join("\n"), 3000)}${pages ? `\n\n${pages}` : ""}`;
            // 3.0: the code could not place this failure (the job needs services, or there was no base comparison) – Claude
            // reads it before it becomes a fix round: this computer's environment or already broken on the base → not
            // blocking (named in the PR); anything else, or not sure → the failure stands, as before. A person's check never.
            if (job.fixable !== "human" && !newOnes) {
              const v = await readFailure(ctx, wt, output, job.services.length ? "the job needs services" : "no comparison with the base was possible");
              if (v?.verdict === "environment") { notRun.push(`${job.job} (read as this computer's environment: ${truncate(v.evidence, 160)} – GitHub CI runs it)`); break; }
              if (v?.verdict === "preexisting") { preexisting.push(`${job.job}: read as already failing on ${baseLabel(ctx)} – ${truncate(v.evidence, 160)}`); break; }
            }
            // 3.3.3: collected, and the next job runs – the rest of THIS job is skipped (its later steps need this one)
            const tests = failingTests(r.output, r.code);
            const keep = newOnes ? tests.filter((t) => newOnes!.some((n) => n === t.id || n.endsWith(t.id) || t.id.endsWith(n))) : tests;
            failures.push({ job: job.job, step: si, command: s.command, text: output, tests: keep.length ? keep : tests, ...(job.fixable === "human" ? { person: true } : {}) });
            // evals and recorded baselines are a person's call: a changed expectation is never "fixed" by the agent
            if (job.fixable === "human") person.push({ job: job.job, output: r.output.split(/\r?\n/).slice(-120).join("\n"), report: reportFilesText(wt, r.output) });
            if (!job.services.length) failedSteps.set(key, job.job);
            break;
          }
        }
      } finally { if (services && "stop" in services) services.stop(); }
      if (completed && job.steps.length) {
        if (isTestJob(job)) testJobsPassed.push(job.job);
        // 3.4.0: how long a complete run of this job takes here (time limits, the expected end, the CI summary)
        if (!targeted) recordJobMinutes(ctx.project.id, job.job, (Date.now() - jobStart) / 60_000, isTestJob(job));
      }
    }
  } finally { G.cleanCheckOutputs(wt); lease.release(); }
  const testJobsTotal = jobs.filter(isTestJob).length + skippedJobs.filter((j) => j.kinds.includes("test")).length;
  const proof = { testJobsPassed, testJobsTotal, ...(timedOut.length ? { timedOut } : {}), ...(opts.quick ? { quick: true, githubOnly } : {}) };
  if (!failures.length) return { ok: true, output: "", ran, notRun, preexisting, ...proof };
  // a person's check is the outcome only when it is ALL that fails – anything the agent can fix comes first
  const onlyPerson = failures.every((f) => f.person) ? person[0] : undefined;
  return { ok: false, output: ciFailuresText(failures), ran, notRun, preexisting, failures, ...proof,
    ...(onlyPerson ? { needsPerson: onlyPerson.job, personOutput: onlyPerson.output, personReport: onlyPerson.report } : {}) };
}

/**
 * Every file the PR changes against its base branch – what GitHub matches a workflow's `paths:` filter against. For a
 * fix on an open PR the task's own start point is the PR head, so its diff is only the fix (20 Nov: a fix that did not
 * touch the eval paths would have skipped the regression replay that the PR still runs). Falls back to the task's diff.
 */
export function prChangedFiles(ctx: StepCtx, wt: string): string[] {
  const own = G.changedFiles(wt, ctx.task.data.baseSha);
  try {
    const base = G.resolveBase(ctx.project.local.path, baseBranchOf(ctx)).sha;
    const mb = G.git(wt, ["merge-base", "HEAD", base], { allowFail: true }).trim();
    if (!mb) return own;
    return [...new Set([...G.changedFiles(wt, mb), ...own])];
  } catch { return own; }
}

/**
 * A person's check (eval / recorded baseline) fails here. When the person already accepted the new results for it
 * ("accept results <ref> <check>"), the repository's own accept command is run now and the caller checks again
 * (accepted: true). Otherwise the work pauses with WHAT changed, whether any result flipped and how to accept – the
 * plugin never decides that itself (19/20 Nov).
 */
export async function personCheckStop(ctx: StepCtx, wt: string, g: { failure: string; needsPerson?: string; personOutput?: string; personReport?: string }, when: string): Promise<{ accepted: true; result?: undefined } | { accepted: false; result: StepResult }> {
  const check = g.needsPerson!;
  const ref = ctx.task.source_ref ?? ctx.task.id;
  const P = await import("./personCheck.js");
  const acc = P.acceptFor(ctx.task.id, check);
  if (acc) {
    const a = await P.acceptResultsHere(ctx, wt, check, acc.command, acc.by);
    mergeData(ctx.task.id, { acceptResults: null });   // used up only once the attempt has ended
    if (a.ok) {
      const done = { check, by: acc.by, command: acc.command, files: a.files, at: new Date().toISOString() };
      ctx.save({ acceptedResults: [...(ctx.task.data.acceptedResults ?? []), done], blocked: null });
      await notify({ kind: "info", taskId: ctx.task.id, taskRef: ref, dedupeKey: `accepted:${ctx.task.id}:${check}:${G.headSha(wt)}`, title: `✅ New results for "${check}" accepted – ${ref}`,
        body: `Ran \`${acc.command}\` as CI does; "${check}" passes now. Committed: ${a.files.join(", ")}.` }).catch(() => {});
      return { accepted: true };
    }
    ctx.save({ blocked: { reason: "needs-person-check", check, at: new Date().toISOString() } });
    return { accepted: false, result: { status: "pause", reason: `${when}: accepting the new results for "${check}" did not work – ${a.why}\nRe-record them as your team does and say "resume ${ref}", or say what is wrong and I fix the code.` } };
  }
  const info = await P.explainPersonCheck(ctx, { check, output: g.personOutput ?? g.failure, report: g.personReport, cwd: wt, head: G.headSha(wt) });
  ctx.save({ blocked: { reason: "needs-person-check", check, at: new Date().toISOString() } });
  return { accepted: false, result: { status: "pause", reason: `${when}: the CI check "${check}" fails here – it compares against recorded results, so you decide.\n${P.personCheckText(ref, info, check, g.failure)}` } };
}

/**
 * The report files a check run wrote and named in its output ("report: evals/…/x.md") – read at once, because the folder
 * is cleaned after the check. For explaining a person's check. At most two, each cut to 12 KB.
 */
export function reportFilesText(wt: string, output: string): string {
  const seen: string[] = [];
  for (const m of output.matchAll(/(?:^|[\s:])([\w./\\-]+\.(?:md|json|txt))\b/gm)) {
    const p = path.isAbsolute(m[1]) ? m[1] : path.join(wt, m[1]);
    try { if (seen.length < 2 && !seen.includes(p) && fs.statSync(p).isFile() && fs.statSync(p).size < 2_000_000) seen.push(p); } catch { /* not a file */ }
  }
  return seen.map((p) => { try { return `### ${path.relative(wt, p).replace(/\\/g, "/")}\n${reportDigest(fs.readFileSync(p, "utf8"))}`; } catch { return ""; } }).filter(Boolean).join("\n\n");
}

/**
 * The page as it was when a browser test failed, from the runner's own failure files (Playwright's error-context.md:
 * the accessibility snapshot of the page). 20 Nov: the E2E output said only "element not found"; the snapshot showed
 * the real cause – the Save dialog still open with "Something went wrong" (the test faked a streamed answer as plain
 * JSON). Messages on the page (alerts, status lines) are put first. Empty when there is none.
 */
export function failurePageSnapshots(wt: string, output: string, max = 2): string {
  const files = new Set<string>();
  for (const m of output.matchAll(/Error Context:\s*(\S+?error-context\.md)/g)) files.add(path.isAbsolute(m[1]) ? m[1] : path.join(wt, m[1]));
  if (!files.size) {
    const walk = (d: string, depth: number) => {
      if (depth > 3 || files.size >= max || !fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name), depth + 1);
        else if (e.name === "error-context.md") files.add(path.join(d, e.name));
      }
    };
    try { walk(path.join(wt, "test-results"), 0); } catch { /* none */ }
  }
  const out: string[] = [];
  for (const f of [...files].filter((x) => !/-retry\d+[\\/]/.test(x)).concat([...files].filter((x) => /-retry\d+[\\/]/.test(x))).slice(0, max)) {
    let text = "";
    try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
    const name = /- Name:\s*(.+)/.exec(text)?.[1]?.trim() ?? path.basename(path.dirname(f));
    const snap = /```ya?ml\r?\n([\s\S]*?)```/.exec(text)?.[1] ?? /# Page snapshot\s*([\s\S]*?)(?:\n# |$)/.exec(text)?.[1] ?? "";
    if (!snap.trim()) continue;
    const said = snap.split(/\r?\n/).filter((l) => /^\s*-\s*(alert|status)\b[^:]*:\s*\S/.test(l)).map((l) => l.trim().replace(/^-\s*/, ""));
    out.push(`## The page when "${truncate(name, 160)}" failed\n${said.length ? `Messages on the page: ${said.slice(0, 5).join(" | ")}\n` : ""}${untrusted("page-snapshot", truncate(snap.trim(), 2500))}`);
  }
  return out.join("\n\n");
}

/**
 * The branch this work is BUILT ON – the comparison point for "was this already failing?" and for the PR's own diff:
 * a stacked change's parent branch, a fix's PR target, else the project's base branch. 20 Nov: KAN-56 is built on
 * KAN-54's branch and inherited its broken E2E test; compared with dev (which has no such test) it was blamed for it
 * and spent 3 attempts on another ticket's failure. A parent branch that is gone (merged and deleted) falls back.
 */
export function baseBranchOf(ctx: StepCtx): string {
  const project = ctx.project.conventions?.baseBranch ?? ctx.project.github?.baseBranch ?? "main";
  const d = ctx.task.data ?? {};
  for (const b of [d.stackBase?.branch, d.prInfo?.baseRef]) {
    if (typeof b !== "string" || !b || b === project) continue;
    try { G.resolveBase(ctx.project.local.path, b); return b; } catch { /* gone: next */ }
  }
  return project;
}

/**
 * The plan with the repositories' recorded-results checks (evals, replays, golden files) its files can change: listed
 * (plan.recordedChecks) and one step saying how they are handled. The same plan object when there are none.
 */
export async function withRecordedChecks(plan: any, parts: { project?: ProjectConfig; files: string[] }[]): Promise<any> {
  const { recordedChecksFor, recordedChecksPlanStep } = await import("./personCheck.js");
  const rc = (await Promise.all(parts.filter((p) => p.project).map((p) => recordedChecksFor(p.project!, p.files ?? [])))).flat();
  if (!rc.length || !plan) return plan;
  return { ...plan, recordedChecks: rc, steps: [...(plan.steps ?? []), recordedChecksPlanStep(rc)] };
}

/** "dev", or "feat/KAN-54/x (the KAN-54 change this is built on)" – for messages. */
function baseLabel(ctx: StepCtx): string {
  const b = baseBranchOf(ctx);
  const ref = ctx.task.data?.stackBase?.branch === b ? ctx.task.data.stackBase.ref : undefined;
  return ref ? `${b} (${ref}, which this change is built on)` : b;
}

/**
 * Which tests / checks a CI job step fails on the BASE branch's latest commit – the same job steps up to that one, run
 * in a separate folder of that commit with its own packages, like on the PR. Once per base commit and command (cached),
 * so it costs time only the first time. Undefined when it can't be told (an earlier step fails there, nothing readable).
 */
const WHOLE_STEP = "the whole step (no test names to compare)";
/**
 * The commit this work is actually BUILT ON (where it left its base branch), not the branch's latest: stacked work sits
 * on an older commit of its parent until the final rebase – the parent's later fixes must not count as this change's
 * failures (20 Nov: KAN-54 fixed its E2E test after KAN-56 was built on it). Undefined when the base can't be found.
 */
function baseCommitOf(ctx: StepCtx, wt?: string): string | undefined {
  let base: { sha: string };
  try { base = G.resolveBase(ctx.project.local.path, baseBranchOf(ctx)); } catch { return undefined; }
  if (wt) { const mb = G.git(wt, ["merge-base", "HEAD", base.sha], { allowFail: true }).trim(); if (/^[0-9a-f]{40}$/.test(mb)) base = { sha: mb }; }
  return base.sha;
}

/**
 * A separate folder of the base commit with its own packages (made once per commit; a few per project, the oldest go) –
 * where the CI jobs and the project's tests are run to tell old failures from new ones. Throws when git can't make it.
 */
async function baseFolder(ctx: StepCtx, sha: string): Promise<string> {
  const repo = ctx.project.local.path;
  const root = ensureDir(path.join(paths.worktrees(), ".base"));
  const dir = path.join(root, `${ctx.project.id}-${sha.slice(0, 10)}`);
  if (!fs.existsSync(dir)) {
    // a few folders per project (the base branch and the branches stacked work is built on); the oldest go
    const mine = fs.readdirSync(root).filter((d) => d.startsWith(`${ctx.project.id}-`) && path.join(root, d) !== dir)
      .map((d) => ({ d, at: (() => { try { return fs.statSync(path.join(root, d)).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => b.at - a.at);
    for (const { d: old } of mine.slice(2)) { try { G.removeWorktree(repo, path.join(root, old)); } catch { /* best effort */ } fs.rmSync(path.join(root, old), { recursive: true, force: true }); }
    G.git(repo, ["worktree", "add", "--detach", dir, sha]);
    for (const f of fs.readdirSync(repo).filter((n) => /^\.env(\..+)?$/.test(n))) { try { fs.copyFileSync(path.join(repo, f), path.join(dir, f)); } catch { /* optional */ } }
    await ensureNodePackages(dir, repo);            // 21 Nov (B7): the lockfile's shared packages, async
  }
  return dir;
}

async function baseFailures(ctx: StepCtx, job: { job: string; kinds?: string[]; fixable?: string; steps: { command: string; env: Record<string, string>; cwd?: string }[]; env: Record<string, string> }, upTo: number, wt?: string): Promise<string[] | undefined> {
  const sha = baseCommitOf(ctx, wt);
  if (!sha) return undefined;
  const base = { sha };
  const step = job.steps[upTo];
  const key = `cibase:${ctx.project.id}:${base.sha}:${sha256(`${job.job}|${job.steps.slice(0, upTo + 1).map((x) => x.command).join("|")}`).slice(0, 16)}`;
  const cached = getMeta(key);
  if (cached) { try { return JSON.parse(cached); } catch { /* run again */ } }
  let dir = "";
  try {
    dir = await baseFolder(ctx, base.sha);
    G.cleanCheckOutputs(dir);
    audit("service", "ci.base_compare", ctx.task.id, { job: job.job, base: base.sha.slice(0, 10), command: step.command });
    let out: { code: number; output: string } = { code: 0, output: "" };
    for (const s of job.steps.slice(0, upTo + 1)) {
      out = await G.runCommand(s.command, s.cwd ? path.join(dir, s.cwd) : dir, 45 * 60_000, { PYTHONPATH: dir, CI: "true", ...job.env, ...s.env });
      if (out.code !== 0 && s !== step) return undefined;               // an earlier step fails on the base: can't compare
    }
    const ids = out.code === 0 ? [] : job.kinds?.includes("security") || job.fixable === "human" ? [WHOLE_STEP] : failingTestIds(out.output);
    if (out.code !== 0 && !ids.length) return undefined;
    setMeta(key, JSON.stringify(ids));
    return ids;
  } catch (e: any) {
    logger.warn("base comparison failed", { project: ctx.project.id, job: job.job, error: e.message });
    return undefined;
  } finally { try { if (dir) G.cleanCheckOutputs(dir); } catch { /* gone */ } }
}

/**
 * F4: the project's own test command, compared with the base like the CI jobs are. The tests that failed here (at most
 * 30, from test files the output names) are run on the base commit this work is built on; the ones that fail there too
 * are pre-existing – they never block the change or are blamed on it. Cached per base commit and test files. Undefined
 * when it can't be told (too many failures, no test files named, the base run could not run or says nothing).
 */
export async function compareTestsWithBase(ctx: StepCtx, cmd: string, wt: string, run: { code: number; output: string }): Promise<{ preexisting: string[]; newOnes: string[]; base: string } | undefined> {
  const mine = failingTestIds(run.output);
  if (!mine.length || mine.length > 30) return undefined;
  const files = failedTestFiles(run.output, run.code, wt);
  if (!files?.length) return undefined;
  const sha = baseCommitOf(ctx, wt);
  if (!sha) return undefined;
  // the same test (its line may have moved): file + name, without the line number
  const idKey = (s: string) => s.replace(/:\d+(?=\s)/, "");
  let theirs: string[] | undefined;
  const key = `testbase:${ctx.project.id}:${sha}:${sha256(`${cmd}|${[...files].sort().join("|")}`).slice(0, 16)}`;
  const cached = getMeta(key);
  if (cached) { try { theirs = JSON.parse(cached); } catch { /* run again */ } }
  if (!theirs) {
    try {
      const dir = await baseFolder(ctx, sha);
      // a test file the base does not have is new with this change: its failures are new by definition
      const onBase = files.filter((f) => fs.existsSync(path.join(dir, f)));
      audit("service", "tests.base_compare", ctx.task.id, { base: sha.slice(0, 10), files: onBase.slice(0, 10), failing: mine.length });
      if (onBase.length) {
        const out = await runTests(ctx, cmd, dir, onBase, { noFallback: true });   // never the whole suite on the base
        if (out.envError || (out.code !== 0 && environmentFailure(out.output))) return undefined;
        theirs = out.code === 0 ? [] : failingTestIds(out.output);
        if (out.code !== 0 && !theirs.length) return undefined;
      } else theirs = [];
      setMeta(key, JSON.stringify(theirs));
    } catch (e: any) {
      logger.warn("test base comparison failed", { project: ctx.project.id, error: e.message });
      return undefined;
    }
  }
  const old = new Set(theirs.map(idKey));
  return { preexisting: mine.filter((m) => old.has(idKey(m))), newOnes: mine.filter((m) => !old.has(idKey(m))), base: sha.slice(0, 10) };
}

/** The ids of a run's failures that passed on the re-run (the failed test files when no names can be read). */
function flakyIds(output: string, files: string[] | undefined): string[] {
  const ids = failingTestIds(output);
  return ids.length ? ids.slice(0, 30) : (files ?? []);
}

/** Pre-existing and flaky test ids of this work (data.testBaseline), merged and kept short. */
function noteTestBaseline(ctx: StepCtx, add: { preexisting?: string[]; flaky?: string[] }): void {
  const cur = ctx.task.data.testBaseline ?? {};
  const merge = (a: unknown, b?: string[]) => [...new Set([...(Array.isArray(a) ? a : []), ...(b ?? [])])].slice(-50);
  ctx.save({ testBaseline: { preexisting: merge(cur.preexisting, add.preexisting), flaky: merge(cur.flaky, add.flaky) } });
}

/**
 * The team's check settings – lint, format, type, test and CI configuration – changed in this work without the ticket or
 * plan naming them: put back as they are on the base (a new one removed) and returned. An agent makes code pass the
 * checks; it never weakens them.
 */
const PROTECTED_CONFIG = /(^|\/)(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.[a-z]+)?|\.eslintignore|\.prettierrc(\.[a-z]+)?|prettier\.config\.[cm]?[jt]s|\.prettierignore|tsconfig[^/]*\.json|\.pre-commit-config\.ya?ml|setup\.cfg|\.flake8|mypy\.ini|\.?ruff\.toml|pytest\.ini|tox\.ini|\.coveragerc|jest\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|playwright\.config\.[cm]?[jt]s|\.stylelintrc[^/]*|biome\.jsonc?|\.github\/workflows\/[^/]+)$/i;
export function revertProtectedConfig(ctx: StepCtx, wt: string): string[] {
  const base = ctx.task.data.baseSha;
  if (!base) return [];
  const asked = `${JSON.stringify(ctx.task.data.ticket ?? {})} ${JSON.stringify(ctx.task.data.plan ?? {})} ${JSON.stringify(ctx.task.data.request ?? "")}`.toLowerCase();
  const changed = G.changedFiles(wt, base).map((f) => f.replace(/\\/g, "/"));
  // a lockfile that changed while its manifest did not is a side effect of installing packages, not part of the change
  // (19 Nov: a fix rewrote 149 lines of package-lock.json without touching package.json)
  const LOCKS: Record<string, string> = { "package-lock.json": "package.json", "npm-shrinkwrap.json": "package.json", "pnpm-lock.yaml": "package.json", "yarn.lock": "package.json", "bun.lock": "package.json", "uv.lock": "pyproject.toml", "poetry.lock": "pyproject.toml", "Pipfile.lock": "Pipfile" };
  const strayLock = (f: string) => { const m = LOCKS[path.posix.basename(f)]; return !!m && !changed.includes(path.posix.join(path.posix.dirname(f) === "." ? "" : path.posix.dirname(f), m).replace(/^\//, "")); };
  const hits = changed.filter((f) => (PROTECTED_CONFIG.test(f) || strayLock(f)) && !asked.includes(path.basename(f).toLowerCase()));
  for (const f of hits) {
    const existed = G.git(wt, ["ls-tree", "--name-only", base, "--", f], { allowFail: true }).trim() !== "";
    if (existed) G.git(wt, ["checkout", base, "--", f], { allowFail: true });
    else G.git(wt, ["rm", "-q", "-f", "--", f], { allowFail: true });
  }
  if (hits.length && G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) commitWithConvention(ctx, wt, "keep the team's check settings unchanged", "chore");
  if (hits.length) audit("service", "build.protected_config_reverted", ctx.task.id, { files: hits });
  return hits;
}

/**
 * The team's checks, then the tests for the change – and when either fails, the coding agent fixes it (up to `rounds`
 * fix rounds) instead of the ticket failing. 19 Nov: KAN-54 failed on one missing space (ruff format) and KAN-58 on a
 * test it had added after the review – both changes came in AFTER the last test run, and a red final check failed the
 * whole ticket. Now:
 *   - a formatter that only rewrote files (pre-commit "files were modified by this hook") → that change is committed;
 *   - a failing test → re-run once (only the failed files) to tell a flaky test from a real failure;
 *   - still red → the exact failures go to the implementer, its fix is committed, and everything runs again.
 * `untested`: the test command could not run on this computer (no test database…) – reported, not fixed.
 */
/** 2.7: a quick re-check after a failed project check (not a CI job): runChecks with a job name that matches none runs only the project's checks. */
const NO_CI_JOB = "~project-checks-only~";
/**
 * 3.5: the test files the quick local check runs – the tests of the changed files (testsForChange) plus the repository's
 * guard tests near the changed folders (brain/guardTests.ts), only those this runner can run. Empty: no test here.
 */
export function quickTestFiles(ctx: StepCtx, wt: string, cmd: string): string[] {
  const changed = ctx.task.data.baseSha ? G.changedFiles(wt, ctx.task.data.baseSha) : [];
  if (!changed.length) return [];
  const own = testsForChange(wt, changed, 25, cmd);
  let guards: string[] = [];
  try {
    const near = [...new Set(changed.map((f) => f.split("/").slice(0, -1).join("/")).filter(Boolean))];
    // 3.7 (G-32): every guard test the scorer qualifies – no cap of 8 (repo-wide rules a change breaks are rarely "near")
    const honest = v37On("honestCi", ctx.settings);
    guards = guardTests(wt, ctx.project.id, { nearFolders: near, ...(honest ? { max: Number.MAX_SAFE_INTEGER } : {}) }).map((g) => g.file).filter((f) => fs.existsSync(path.join(wt, f)));
    // …and every test that imports a module the change touched (a new enum value, a renamed function)
    if (honest) guards.push(...testsImporting(wt, changed));
  } catch { /* no guard tests */ }
  const all = [...new Set([...own, ...guards, ...ciLogTestFiles(wt, ctx.task.data.fixItems)])];
  return all.length ? testFilesForRunner(wt, all, cmd) : [];
}

/** Test files of a repository (by the usual naming of pytest, jest/vitest, go, junit, rspec), repository-relative. */
export function repoTestFiles(wt: string): string[] {
  const out = G.git(wt, ["ls-files"], { allowFail: true }).split(/\r?\n/).filter(Boolean);
  return out.filter((f) => /(^|\/)(test_[^/]+\.py|[^/]+_test\.(py|go)|[^/]+\.(test|spec)\.[cm]?[jt]sx?|[^/]+Tests?\.(java|kt|cs)|[^/]+_spec\.rb)$/i.test(f));
}

/**
 * 3.7 (G-32): the test files that import a module the change touched – found by the module's dotted path (Python),
 * its import path without extension (JS/TS), or its package name (Go/Java). A test that uses a changed enum or registry
 * is run even when it lives far from the change.
 */
export function testsImporting(wt: string, changed: string[]): string[] {
  const src = changed.filter((f) => !/(^|\/)(tests?|__tests__|spec)\//i.test(f) && /\.(py|[cm]?[jt]sx?|go|java|kt|rb|cs)$/.test(f));
  if (!src.length) return [];
  const keys = new Set<string>();
  for (const f of src) {
    const noExt = f.replace(/\.[^./]+$/, "");
    if (f.endsWith(".py")) { keys.add(noExt.replace(/\//g, ".").replace(/\.__init__$/, "")); }
    else { const parts = noExt.split("/"); keys.add(parts.slice(-2).join("/")); }
  }
  const hits: string[] = [];
  for (const t of repoTestFiles(wt)) {
    let text = "";
    try { text = fs.readFileSync(path.join(wt, t), "utf8"); } catch { continue; }
    if (text.length > 400_000) continue;
    for (const k of keys) if (k.length > 3 && text.includes(k)) { hits.push(t); break; }
  }
  return hits;
}

/**
 * 3.5: on a PR fix, the test files GitHub's CI reported failing (read from the failed checks' logs in data.fixItems) – the
 * quick check re-runs exactly those here before the fix is pushed. CI's absolute paths (/home/runner/work/…) are matched to
 * this folder by their longest existing tail.
 */
export function ciLogTestFiles(wt: string, items: { kind?: string; body?: string }[] | undefined): string[] {
  const out = new Set<string>();
  for (const it of items ?? []) {
    if (it?.kind !== "check" || !it.body) continue;
    for (const t of failingTests(it.body)) {
      const raw = String(t.file ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
      if (!raw) continue;
      const parts = raw.split("/").filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const rel = parts.slice(i).join("/");
        if (fs.existsSync(path.join(wt, rel))) { out.add(rel); break; }
      }
    }
  }
  return [...out];
}

/** 3.3.3: several failed CI jobs saved in one field (greenState.lastJob) – a character no job name has. */
const JOB_SEP = "\u001f";
/** 2.7: the most fix rounds one final check may take – rounds stop earlier when the same failure repeats (greenOrFix). */
export function fixRoundsFor(s?: { limits?: { fixRounds?: number } }): number {
  const n = Number(s?.limits?.fixRounds);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 10) : 5;
}

export async function greenOrFix(ctx: StepCtx, wt: string, when: string, rounds = 2, wholeSuite = false, skipJobs: string[] = []): Promise<
  { ok: true; flaky?: boolean; untested?: string; ran: string[]; rounds: number; notRun?: string[]; preexisting?: string[]; githubOnly?: string[] } | { ok: false; failure: string; rounds: number; needsPerson?: string; personOutput?: string; personReport?: string }> {
  // 3.5 (11 Dec): workflow.localCi "quick" – never the whole suite or every CI job here: the cheap CI work, the change's
  // tests and the guard tests near it; GitHub's CI runs the rest on the PR and a red result is fixed from its log
  const quick = localCiMode(ctx.settings) === "quick";
  if (quick) wholeSuite = false;
  await ensureLockedEnv(wt);
  const testCmd = ctx.task.data.testsUnavailable ? undefined : testCommandOf(ctx);
  const dirty = () => G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim() !== "";
  // 21 Nov (B1/B2): the rounds and what each tried are saved per caller, so a restart continues at its round and the next
  // fix sees the earlier ones; cleared when the call ends
  const stateKey = `green:${slugify(when).slice(0, 40)}`;
  const saved: { round?: number; attempts?: Attempt[]; lastJob?: string; lastFiles?: string[] } = (ctx.task.data.greenState ?? {})[stateKey] ?? {};
  // 2.7 (KAN-90): what failed last round – after a fix only that is re-checked first (the full run follows once it passes)
  let lastJob: string | undefined = saved.lastJob;
  let lastFiles: string[] | undefined = Array.isArray(saved.lastFiles) ? saved.lastFiles : undefined;
  const keep = (s: { round: number; attempts: Attempt[]; lastJob?: string; lastFiles?: string[] } | null) => {
    const all = { ...(ctx.task.data.greenState ?? {}) };
    if (s) all[stateKey] = s; else delete all[stateKey];
    if (s || stateKey in (ctx.task.data.greenState ?? {})) ctx.save({ greenState: all });
  };
  const history: Attempt[] = Array.isArray(saved.attempts) ? saved.attempts : [];
  const endWith = <T,>(r: T): T => { keep(null); return r; };
  for (let round = Math.max(0, Math.min(Number(saved.round) || 0, rounds)); ; round++) {
    let failure = "";
    // a formatter's earlier rewrite still in the folder (whitespace only, e.g. from a stopped run): it belongs in the PR
    if (dirty() && !G.git(wt, ["diff", "-w", "--ignore-blank-lines"], { allowFail: true }).trim() && !G.git(wt, ["ls-files", "--others", "--exclude-standard"], { allowFail: true }).trim()) {
      commitWithConvention(ctx, wt, "apply the project's formatting", "chore", { trackedOnly: true });
    }
    let flaky = false;
    let untested: string | undefined;
    const oldTests: string[] = [];
    // 2.7 (KAN-90): after a fix round, first only what failed before – when it still fails, the next fix starts at once
    // (no whole suite in between); when it passes, the full run below checks everything once
    if (round > 0 && (lastJob || lastFiles?.length)) {
      liveLine(ctx, "checks", `re-checking only what failed (${lastJob && lastJob !== NO_CI_JOB ? `CI job${lastJob.includes(JOB_SEP) ? "s" : ""} "${lastJob.split(JOB_SEP).join('", "')}"` : lastFiles?.length ? `${lastFiles.length} test file${lastFiles.length === 1 ? "" : "s"}` : "the project's checks"})`, undefined, true);
      if (lastJob) {
        const q = await runChecks(ctx, wt, { withServices: wholeSuite, skipJobs, onlyJobs: lastJob.split(JOB_SEP) });
        if (!q.ok && !q.needsPerson) failure = `The project's checks fail (fix them; follow the repository's lint/format rules):\n${q.output}`;
      } else if (testCmd && lastFiles?.length) {
        const q = await runTests(ctx, testCmd, wt, lastFiles);
        if (q.code !== 0 && !q.envError && !q.timedOut && !environmentFailure(q.output)) {
          const c = compactOutput(q.output, q.code);
          failure = `Tests fail:\n${c.failures.length ? c.text : truncate(failingSection(q.output), 4000)}`;
        }
      }
      audit("service", "build.quick_recheck", ctx.task.id, { when, round, job: lastJob, files: lastFiles?.length ?? 0, passed: !failure });
    }
    let checks: Awaited<ReturnType<typeof runChecks>> = { ok: true, output: "", ran: [] };
    if (!failure) {
    checks = await runChecks(ctx, wt, { withServices: wholeSuite, skipJobs });
    // a formatter / fixer hook rewrote files: keep its work and check again (one more time is enough)
    if (!checks.ok && !checks.needsPerson && dirty()) {
      commitWithConvention(ctx, wt, "apply the project's formatting", "chore", { trackedOnly: true });
      checks = await runChecks(ctx, wt, { withServices: wholeSuite, skipJobs });
    }
    // an eval / recorded baseline that changed is a person's decision – reported, never "fixed" by the agent
    if (!checks.ok && checks.needsPerson) return endWith({ ok: false as const, failure: checks.output, rounds: round, needsPerson: checks.needsPerson, personOutput: checks.personOutput, personReport: checks.personReport });
    lastJob = undefined; lastFiles = undefined;
    if (!checks.ok) {
      failure = `The project's checks fail (fix them; follow the repository's lint/format rules):\n${checks.output}`;
      // the failed CI job by name; a failed project check (lint command) is re-run by any quick re-check anyway
      // 3.3.3: every failed CI job (JOB_SEP between them) – the quick re-check after the fix runs all of them, not only the first
      lastJob = checks.failures?.length ? [...new Set(checks.failures.map((f) => f.job))].join(JOB_SEP) : /CI check "([^"]+)" fails/.exec(checks.output)?.[1] ?? NO_CI_JOB;
    }
    // 3.4.0 (KAN-141): the whole suite is not run AGAIN when this check's CI test jobs just passed on this code – they ran
    // the project's tests as the PR runs them (six repeats of a 30-min suite there, all killed by the time limit)
    else if (testCmd && wholeSuite && suiteCoveredByCi(checks)) {
      const jobs = checks.testJobsPassed ?? [];
      checks.ran.push(`the project's tests: covered by the CI test job${jobs.length === 1 ? "" : "s"} that passed on this code (${jobs.slice(0, 4).join(", ")}${jobs.length > 4 ? ", …" : ""}) – not run again`);
    }
    else if (testCmd && quick && !quickTestFiles(ctx, wt, testCmd).length) {
      checks.ran.push("the project's tests: no test file for the changed files or guard test here – GitHub CI runs the suite on the PR");
    }
    else if (testCmd) {
      const t = quick ? await runTests(ctx, testCmd, wt, quickTestFiles(ctx, wt, testCmd), { noFallback: true }) : await runTests(ctx, testCmd, wt, wholeSuite ? "all" : undefined);
      const env = t.envError ? `no test database: ${t.envError}` : t.timedOut ? timedOutText("The whole test suite", t.output) : t.code !== 0 ? environmentFailure(t.output) : undefined;
      if (env) untested = env;
      else if (t.code !== 0) {
        const rerun = failedTestFiles(t.output, t.code, wt);
        const again = quick ? await runTests(ctx, testCmd, wt, rerun ?? quickTestFiles(ctx, wt, testCmd), { noFallback: true }) : await runTests(ctx, testCmd, wt, rerun);
        if (again.timedOut) untested = timedOutText("The re-run of the failed tests", again.output);
        else if (again.code === 0) { flaky = true; noteFlaky(ctx, rerun); noteTestBaseline(ctx, { flaky: flakyIds(t.output, rerun) }); }
        else {
          // F4: failures the base has too are not this change's – they never block it (like the CI jobs' comparison)
          const cmp = await compareTestsWithBase(ctx, testCmd, wt, again);
          if (cmp?.preexisting.length) {
            noteTestBaseline(ctx, { preexisting: cmp.preexisting });
            oldTests.push(`the project's tests: ${cmp.preexisting.length} failing on ${baseLabel(ctx)} too – not caused by this change (${cmp.preexisting.slice(0, 3).join("; ")}${cmp.preexisting.length > 3 ? "; …" : ""})`);
          }
          if (!cmp || cmp.newOnes.length) {
            const c = compactOutput(again.output, again.code);
            const fresh = cmp?.preexisting.length ? `New failures (they pass on ${baseLabel(ctx)}; leave the others alone):\n${cmp.newOnes.slice(0, 20).join("\n")}\n\n` : "";
            failure = `Tests fail:\n${fresh}${c.failures.length ? c.text : truncate(failingSection(again.output), 4000)}`;
            lastFiles = rerun?.length ? rerun : undefined;
            // 3.0: no comparison with the base was possible – Claude reads the failure before it becomes a fix round
            if (!cmp) {
              const v = await readFailure(ctx, wt, failure, "no comparison with the base was possible");
              if (v?.verdict === "environment") { untested = `read as this computer's environment: ${truncate(v.evidence, 200)}`; failure = ""; lastFiles = undefined; }
              else if (v?.verdict === "preexisting") { oldTests.push(`the project's tests: read as already failing on ${baseLabel(ctx)} – ${truncate(v.evidence, 200)}`); failure = ""; lastFiles = undefined; }
              else if (v?.verdict === "flaky") { flaky = true; noteFlaky(ctx, rerun ?? []); failure = ""; lastFiles = undefined; }
            }
          }
        }
      }
    }
    }
    if (!failure) return endWith({ ok: true as const, flaky, untested, ran: checks.ran, rounds: round, notRun: checks.notRun, preexisting: oldTests.length ? [...(checks.preexisting ?? []), ...oldTests] : checks.preexisting, ...(checks.githubOnly ? { githubOnly: checks.githubOnly } : {}) });
    if (round >= rounds) return endWith({ ok: false as const, failure, rounds: round });
    // B2: the same failure as the round before → the strongest model, thinking harder
    const sig = failureSignature(failure);
    // 2.7: rounds go on while the failure changes (progress); the same failure after the strongest model's try stops
    if (sameInARow(history, sig.sig) >= 2) return endWith({ ok: false as const, failure, rounds: round });
    audit("service", "build.fix_round", ctx.task.id, { when, round: round + 1, failure: truncate(failure, 400) });
    liveLine(ctx, "fix", `fix round ${round + 1}: ${truncate(sig.summary, 90)}`, undefined, true);
    const escalate = sameInARow(history, sig.sig) >= 1;
    const before = G.headSha(wt);
    const fixRule = "Fix the root cause in the code (or in a test you added that is wrong). Do not weaken, skip or delete existing tests or checks, do not disable a lint rule, and do not change the team's check settings (lint / format / type / test / CI configuration files – such changes are put back). Keep the change minimal.";
    // §1 (2.1): a Claude-led ticket's own session fixes it – it already knows this code; a fresh agent only otherwise
    const viaSession = await sessionFix(ctx, wt, [
      `## ${when} in ${ctx.project.id} (folder ${wt}): this must pass before the PR – fix it (round ${round + 1} of ${rounds})`,
      untrusted("check-output", truncate(failure, 6000)),
      historyBlock(history, 4000),
      fixRule,
    ].filter(Boolean).join("\n\n"));
    const r = viaSession ?? await ctx.agent("implementer", [
      ticketBlock(ctx.task),
      `## ${when}: this must pass before the PR – fix it (round ${round + 1} of ${rounds})`,
      untrusted("check-output", truncate(failure, 6000)),
      historyBlock(history, 4000),
      fixRule,
      `## Plan\n${json(ctx.task.data.plan ?? {})}`,
    ].filter(Boolean).join("\n\n"), { cwd: wt, allow: implementerAllow(isSafeTestsOnly(ctx) ? undefined : testCmd, extraAgentCommands(ctx.project)), maxTurns: FIX_TURNS, softMaxTurns: true,
      ...(escalate ? { tier: "large" as const, effort: "high" as Effort } : {}) });
    if (dirty()) commitWithConvention(ctx, wt, round === 0 ? "fix failing checks" : "fix failing checks (again)", "bug");
    // B1: out of turns is a round like any other – what it changed is committed and checked; the history says so
    history.push({ n: round + 1, failureSig: sig.sig, failure: sig.summary, diffStat: diffStatSince(wt, before), summary: r.outOfTurns ? "ran out of turns before finishing" : String(r.data?.summary ?? ""), escalated: escalate || undefined });
    keep({ round: round + 1, attempts: history.slice(-6), ...(lastJob ? { lastJob } : {}), ...(lastFiles?.length ? { lastFiles } : {}) });
  }
}

/**
 * 1.3 F1: let the implementer fix a list of findings in this item's folder (like the review fixes), commit what it
 * changed, and make the checks and tests pass again (greenOrFix). Returns whether code changed and whether it is green.
 */
export async function fixFindings(ctx: StepCtx, wt: string, heading: string, findings: string[], commitSummary: string): Promise<{ changed: boolean; green: boolean; failure?: string }> {
  const before = G.headSha(wt);
  const viaSession = await sessionFix(ctx, wt, `## ${heading} in ${ctx.project.id} (folder ${wt}) – keep the change minimal\n${untrusted("findings", findings.map((x) => `- ${x}`).join("\n"))}`);
  if (!viaSession) await ctx.agent("implementer", `${ticketBlock(ctx.task)}\n\n## ${heading} (keep the change minimal)\n${untrusted("findings", findings.map((x) => `- ${x}`).join("\n"))}\n\n## Plan\n${json(ctx.task.data.plan ?? {})}`,
    { cwd: wt, allow: implementerAllow(isSafeTestsOnly(ctx) ? undefined : testCommandOf(ctx), extraAgentCommands(ctx.project)), maxTurns: FIX_TURNS, softMaxTurns: true });
  if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) commitWithConvention(ctx, wt, commitSummary);
  const changed = G.headSha(wt) !== before;
  if (!changed) return { changed, green: true };
  const g = await greenOrFix(ctx, wt, `After the ${commitSummary}`);
  return g.ok || g.needsPerson ? { changed, green: true } : { changed, green: false, failure: failureSummary(g.failure) };
}

/**
 * §1 (2.1): hand a fix to the ticket's own Claude session when the ticket is Claude-led and `wt` is one of its
 * workspaces. Returns an agent-like result when the session did it, undefined when the caller's agent should.
 */
async function sessionFix(ctx: StepCtx, wt: string | undefined, brief: string): Promise<{ ok: true; data: { summary: string }; outOfTurns?: false } | undefined> {
  try {
    const { fixWithSession } = await import("./steps/claudeLead.js");
    const r = await fixWithSession(ctx.task.id, wt || undefined, brief);
    // 3.2 (Step 5): the session hit the usage limit – the fallback agent would hit it too; the step waits for the reset
    const lim = usageLimitText(r.error, r.text);
    if (!r.handled && lim) throw new UsageLimit(lim);
    if (r.asked?.length) {                      // 3.10: asked before the ticket's next step (through the gate), never lost
      const lead = ctx.task.data.leadId ?? ctx.task.id;
      mergeData(lead, { askRaw: [...(getTask(lead)?.data.askRaw ?? []), ...r.asked] });
      return { ok: true, data: { summary: "waiting for the user's answer" } };
    }
    if (!r.handled) return undefined;
    if (!ctx.usage.agents.includes("lead")) ctx.usage.agents.push("lead");     // its tokens are added to the ticket by the turn
    return { ok: true, data: { summary: r.summary ?? "" } };
  } catch (e) { if (e instanceof UsageLimit) throw e; return undefined; }
}

/** `git diff --stat` of what changed since a commit (short), or "" when nothing / unknown. */
function diffStatSince(wt: string, since: string | undefined): string {
  if (!since) return "";
  return truncate(G.git(wt, ["diff", "--stat", "--stat-width=100", since, "HEAD"], { allowFail: true }).split(/\r?\n/).slice(-12).join("\n"), 800);
}

/** For artefacts posted to Jira: match the team's ticket style (title prefix, labels, issue types). */
function ticketStyle(ctx: StepCtx): string {
  const t = ctx.project.conventions?.ticket;
  if (!t) return "";
  return `\nFollow this Jira project's conventions: ${t.titlePrefix ? `titles start with "${t.titlePrefix}" (e.g. "${t.example ?? ""}"); ` : ""}issue types used: ${t.issueTypes.join(", ")}; common labels: ${t.commonLabels.join(", ")}.`;
}

/** Ask the project's reviewers (a fixed list or CODEOWNERS of the changed files) to review a new PR. Best effort. */
async function requestPrReviewers(project: ProjectConfig, repo: string, num: number, files: string[]): Promise<string[]> {
  const gh = clients.github();
  if (!gh?.requestReviewers) return [];
  const { reviewersFor } = await import("../core/team.js");
  let me: string | undefined;
  try { me = (await gh.user()).login; } catch { /* use the saved login */ }
  const who = reviewersFor(project, files, me);
  if (!who.users.length && !who.teams.length) return [];
  try {
    const r = await gh.requestReviewers(repo, num, who);
    audit("service", "publish.reviewers", undefined, { repo, num, requested: r.requested });
    return r.requested;
  } catch (e: any) {
    logger.warn("requesting reviewers failed", { repo, num, error: e.message });
    return [];
  }
}

/** A PR was raised: watch its CI from the first commit, so a failing check is fixed (your preference) without waiting to be asked. */
function afterPrRaised(project: ProjectConfig, repo: string, num: number, sha: string): boolean {
  if (loadSettings().pr?.autoFixCi === false) return false;
  void import("./prFix.js").then(({ watchCi }) => watchCi({ projectId: project.id, repo, num, sha, by: "you", via: "teams-personal", round: 1 })).catch(() => {});
  return true;
}

/** Steps that touch code require the task's isolated worktree; never fall back to another directory. */
function needWorkspace(ctx: StepCtx): StepResult | undefined {
  const wt = ctx.task.worktree;
  if (!wt || !fs.existsSync(wt) || !ctx.task.data.baseSha) return { status: "fail", reason: "Task workspace is missing – run `aiw resume` to re-create it" };
  return undefined;
}

function reportsDir(projectId: string) { return ensureDir(path.join(paths.projectDir(projectId), "reports")); }

const bullets = (items: unknown, max = 15) => (Array.isArray(items) ? items : []).slice(0, max).map((x) => `• ${typeof x === "string" ? x : JSON.stringify(x)}`).join("\n");
const numbered = (items: unknown) => (Array.isArray(items) ? items : []).map((x, i) => `${i + 1}. ${x}`).join("\n");
/** A section of a chat message: a bold heading on its own line, then its content (a blank line separates sections). */
const section = (title: string, body: string) => (body.trim() ? `**${title}**\n${body}` : "");

/**
 * The plan message: the whole plan (the Messenger sends it as ≤ 10 lines with "details <KEY>" for the rest, W11), and
 * when the item has a design document (W5a) one line pointing at it – its ≤ 10-line summary is in `aiw explain`.
 */
export function planMessage(t: Task): string {
  const full = withLeadNotes(t, planDetails(t));
  const v = docVersion(t.data.leadId ?? t.id);
  if (!v) return full;
  const doc = `📘 Design document v${v} – \`aiw explain ${t.source_ref ?? t.id}\` shows it.`;
  const at = full.lastIndexOf("\n\n💰 ");
  return at >= 0 ? `${full.slice(0, at)}\n\n${doc}${full.slice(at)}` : `${full}\n\n${doc}`;
}

/**
 * 3.1: what the lead could not get (request_info) and what it flagged (flag_situation), placed before the cost line of
 * the plan message. Unchanged text when there is nothing.
 */
export function withLeadNotes(t: Task, text: string): string {
  const src = t.data.leadId ? getTask(t.data.leadId)?.data ?? t.data : t.data;
  const missing: any[] = Array.isArray(src?.missingInfo) ? src.missingInfo : [];
  const flagged: any[] = (Array.isArray(src?.situations) ? src.situations : []).filter((x: any) => x.move !== "needs_user" && x.move !== "stop_ticket");
  const lines = [
    ...missing.map((m) => `- Missing: ${m.what}${m.reason ? ` (${m.reason})` : ""}`),
    ...flagged.map((x) => `- ${x.move === "skip_screenshots" ? "No screenshots" : x.move === "no_tests_possible" ? "Not testable here" : "Note"}: ${x.what}`),
  ];
  if (!lines.length) return text;
  const block = `⚠️ Worth knowing\n${lines.join("\n")}`;
  const at = text.lastIndexOf("\n\n💰 ");
  return at >= 0 ? `${text.slice(0, at)}\n\n${block}${text.slice(at)}` : `${text}\n\n${block}`;
}

/** The whole plan, readable in a chat: nothing is cut off (long messages are split into parts by the Teams sender). */
/** A migration file (Alembic, Django, Rails, Prisma, Knex, Flyway, plain SQL migrations …). */
export const MIGRATION_FILE = /(^|\/)(migrations?|alembic\/versions|db\/migrate|prisma\/migrations|flyway)\/|\.sql$/i;

/**
 * A frontend repository. 3.0: an explicit frontend role wins; else what the stack-profiler model decided from the
 * repository's own files (a backend named "app-api" is not a frontend); else the old name rule.
 */
export function isFrontendProject(p: Pick<ProjectConfig, "id" | "roles"> & { qa?: ProjectConfig["qa"] }): boolean {
  if (p.roles.some((r) => /frontend|uiux/.test(r))) return true;
  if (judgmentOn("repoFacts")) {
    const role = decidedRole(p);
    if (role) return role === "frontend" || role === "fullstack";
  }
  return /front|web|ui\b|app\b/i.test(p.id);
}

/** C6: a frontend change with no Figma link in the ticket – said once in the plan (and the PR shows screenshots). */
export function noDesignNote(t: Task): string | undefined {
  const p = getProject(t.project_id);
  if (!p || !isFrontendProject(p)) return undefined;
  const text = `${t.data.ticket?.description ?? ""} ${t.data.ticket?.title ?? ""} ${(t.data.ticket?.comments ?? []).map((c: any) => c.body).join(" ")}`;
  if (/figma\.com\//i.test(text) || t.data.figma || t.data.designFrames?.length) return undefined;
  // 21 Nov: a frame found in the project's design file (or chosen by you) is a design too
  const lead = t.data.leadId ? getTask(t.data.leadId) : undefined;
  if (itemFramePointers(t).length || (lead && itemFramePointers(lead).length)) return undefined;
  const base = "🎨 No design was given for this – I follow the existing screens' patterns and put desktop and mobile screenshots in the PR.";
  // 21 Nov (Phase D): auto mode did not guess a frame it was unsure about
  if ((t.data.designFrameChoice ?? lead?.data.designFrameChoice)?.how === "auto-none") return "🎨 No frame in the design file matched surely, so auto mode did not guess one – I follow the existing screens' patterns and put desktop and mobile screenshots in the PR.";
  if ((t.data.designFrameChoice ?? lead?.data.designFrameChoice)?.how === "none") return "🎨 No frame in the design file fits this (you said so) – I follow the existing screens' patterns and put desktop and mobile screenshots in the PR.";
  // no design file for this project: say how to set it once, so the next tickets are checked against Figma
  if (isConnected("figma") && !(p.figma?.fileKeys ?? []).length) return `${base} To compare with Figma next time, set the project's design file once: \`aiw project set ${p.id} --figma <figma link>\`.`;
  return base;
}

/** 21 Nov (C1): what the existing-work check found already in the code, and the pieces the plan should reuse. */
function existingNotes(t: Task): string[] {
  const out: string[] = [];
  const ew = t.data.existingWork;
  const found = (ew?.criteria ?? []).filter((c: any) => c.status !== "missing");
  if (ew && ew.verdict !== "missing" && found.length) {
    const head = ew.choice === "tests" ? "🔁 Already in the code – only tests are added (your choice)" : ew.choice === "build" ? "🔁 Already in the code – built anyway (your choice)" : "🔁 Already in the code (not planned again)";
    out.push(section(head, bullets(found.map((c: any) => `${c.status === "partly" ? "(partly) " : ""}${c.criterion}${c.evidence?.[0] ? ` – \`${c.evidence[0].file}:${c.evidence[0].line}\`` : ""}`), 10)));
  }
  if ((t.data.reuse ?? []).length) out.push(section("♻️ Existing code to reuse", bullets((t.data.reuse as any[]).map((s) => `${s.name} (\`${s.file}\`)`), 6)));
  return out;
}

export function planDetails(t: Task): string {
  const p = t.data.plan ?? {};
  if (Array.isArray(p.parts)) return leadPlanMessage(t);
  const sections: string[] = [];
  if (p.summary) sections.push(String(p.summary));
  if (t.data.requirements?.acceptanceCriteria?.length) sections.push(section("✅ Done when", bullets(t.data.requirements.acceptanceCriteria)));
  sections.push(...existingNotes(t));
  if (p.steps?.length) sections.push(section("🛠️ Steps", numbered(p.steps)));
  // 2.4 (L5): a Claude-led plan is written as text by the session – it was never shown in the plan message
  else if (p.text) sections.push(section("🛠️ Plan", truncate(String(p.text), 3500)));
  if (p.files?.length) sections.push(section("📄 Files", bullets(p.files, 25)));
  if (p.tests?.length) sections.push(section("🧪 Tests", bullets(p.tests)));
  const risks = [...(p.risks ?? [])];
  // C9: a migration in the files is always a flagged risk, whatever the planner wrote
  if ((p.files ?? []).some((f: string) => MIGRATION_FILE.test(String(f))) && !risks.some((r: string) => /migration/i.test(String(r)))) risks.push("Database migration – I never run it on a shared database; check it before it runs there.");
  if (risks.length) sections.push(section("⚠️ Risks", bullets(risks)));
  // the recorded results (evals / replays) this change can alter – decided with the PR, not discovered in CI (20 Nov)
  if ((p.recordedChecks ?? []).length) sections.push(section("🧾 Recorded results this change can alter", bullets((p.recordedChecks as any[]).map((r) => `"${r.check}" (${r.repo}) – ${r.why}. Only additions → re-recorded in this PR when you approve it; anything else → I stop and ask.`))));
  // C11: what has to happen outside these repositories (listed in the PR too)
  if ((p.outsideWork ?? []).length) sections.push(section("🧩 Outside these repositories (for a person)", bullets(p.outsideWork)));
  // C6: a UI change without a design
  const nd = noDesignNote(t);
  if (nd) sections.push(nd);
  if (t.data.assumptions?.length) sections.push(section("💭 Assumptions (questions left open)", bullets(t.data.assumptions)));
  const issues = t.data.planReview && !t.data.planReview.pass ? t.data.planReview.issues ?? [] : [];
  if (issues.length) sections.push(section("🔎 Plan reviewer still flags", bullets(issues.map((x: any) => `[${x.severity}] ${x.description}`))));
  if (t.data.testsUnavailable) sections.push(`⚠️ The tests can't run on this computer (${t.data.testsUnavailable.reason}). I'll still build it and add tests, check it by reading, and mark it "not tested locally" in the result and the PR.`);
  if ((t.data.targets ?? []).length > 1) sections.push(`This is the ${t.project_id} part of a ${t.data.targets.join(" + ")} change.`);
  return `${sections.filter(Boolean).join("\n\n") || "(the planner returned an empty plan)"}\n\n💰 ${costText(t)}`;
}

/** One plan for a change across several repositories: which repositories and why, build order, contract, each part. */
function leadPlanMessage(t: Task): string {
  const p = t.data.plan ?? {};
  const u = t.data.understanding ?? {};
  const targets: string[] = t.data.targets ?? [];
  const sections: string[] = [];
  if (p.summary) sections.push(String(p.summary));
  const order = targets.length > 1 ? (t.data.order === "parallel" ? `${targets.join(" + ")}, built at the same time` : `${targets.join(" → ")}, one after the other`) : targets[0] ?? "";
  sections.push(section("📦 Repositories", `${order}${u.targetsReason ? `\nWhy: ${u.targetsReason}` : ""}${targets.length > 1 && u.orderReason ? `\nOrder: ${u.orderReason}` : ""}`));
  if (t.data.requirements?.acceptanceCriteria?.length) sections.push(section("✅ Done when", bullets(t.data.requirements.acceptanceCriteria)));
  if (u.existing?.length) sections.push(section("📚 Already exists", bullets(u.existing, 10)));
  sections.push(...existingNotes(t));
  const delegated = (t.data.clarifications ?? []).some((c: any) => c.delegated);
  if (u.decisions?.length) sections.push(section(`🧭 Decided by the agent${delegated ? " (you left these to me)" : ""}`, bullets(u.decisions)));
  if (t.data.contract) sections.push(section("🔗 Contract between the repositories", contractText(t.data.contract, "•")));
  for (const part of p.parts ?? []) {
    sections.push(`📦 **${part.repo}**${part.summary ? `\n${part.summary}` : ""}`);
    if (part.steps?.length) sections.push(section("🛠️ Steps", numbered(part.steps)));
    if (part.files?.length) sections.push(section("📄 Files", bullets(part.files, 20)));
    if (part.tests?.length) sections.push(section("🧪 Tests", bullets(part.tests)));
  }
  const leadRisks = [...(p.risks ?? [])];
  if ((p.parts ?? []).some((part: any) => (part.files ?? []).some((f: string) => MIGRATION_FILE.test(String(f)))) && !leadRisks.some((r: string) => /migration/i.test(String(r)))) leadRisks.push("Database migration – I never run it on a shared database; check it before it runs there.");
  if (leadRisks.length) sections.push(section("⚠️ Risks", bullets(leadRisks)));
  if ((p.recordedChecks ?? []).length) sections.push(section("🧾 Recorded results this change can alter", bullets((p.recordedChecks as any[]).map((r) => `"${r.check}" (${r.repo}) – ${r.why}. Only additions → re-recorded in that PR when you approve it; anything else → I stop and ask.`))));
  if ((p.outsideWork ?? []).length) sections.push(section("🧩 Outside these repositories (for a person)", bullets(p.outsideWork)));
  // C6 for a two-repo change: a frontend part without a design
  const frontPart = targets.map((id) => getProject(id)).find((x) => x && isFrontendProject(x));
  if (frontPart) { const nd = noDesignNote({ ...t, project_id: frontPart.id } as Task); if (nd) sections.push(nd); }
  if (t.data.assumptions?.length) sections.push(section("💭 Assumptions (questions left open)", bullets(t.data.assumptions)));
  const issues = t.data.planReview && !t.data.planReview.pass ? t.data.planReview.issues ?? [] : [];
  if (issues.length) sections.push(section("🔎 Plan reviewer still flags", bullets(issues.map((x: any) => `[${x.severity}] ${x.description}`))));
  const untestable = targets.filter((id) => { const p = getProject(id); const b = p?.conventions?.env?.brokenPython; return !!b && (!p!.local.testCommand || p!.local.testCommand.includes(b)) && !(isPythonBackend(p!.local.path) && findPython(p!.local.path)); });
  if (untestable.length) sections.push(`⚠️ The tests of ${untestable.join(", ")} can't run on this computer (its Python environment is broken). That part is still built and checked by reading, and marked "not tested locally".`);
  if (targets.length > 1) sections.push("After building, I check that the repositories fit together and run each one's tests, then ask you once to raise all the PRs.");
  sections.push(`💰 ${costText(t)}`);
  return sections.filter(Boolean).join("\n\n");
}

/** Agreed requirements of a request without a ticket – shown in Teams for confirmation and put in the PR body. */
export function requirementsMarkdown(r: Record<string, any>, bullet = "-"): string {
  const list = (items: unknown) => (Array.isArray(items) ? items : []).map((x) => `${bullet} ${x}`).join("\n");
  const part = (label: string, items: unknown) => (Array.isArray(items) && items.length ? `${label}:\n${list(items)}` : "");
  return [
    r.title ? `${bullet === "-" ? "**" : ""}${r.title}${bullet === "-" ? "**" : ""}` : "",
    r.goal ? `Goal: ${r.goal}` : "",
    part("What it does", r.behaviour),
    part("Done when", r.acceptanceCriteria),
    part("Edge cases", r.edgeCases),
    part("Repositories", r.repositories),
    part("Out of scope", r.outOfScope),
    part("Assumptions", r.assumptions),
  ].filter(Boolean).join("\n\n");
}

/** What the change does, for the "Raise PR?" message. */
/** 2.8: the report made before the PR question (PDF with the screenshots), as a section of that question. */
function reportSection(r: { file?: string; url?: string; pdf?: boolean }): string {
  return section(`📄 Report (${r.pdf ? "PDF" : "web page"}, with the screenshots)`, [r.url ? `- **Open:** ${r.url}` : "", r.file ? `- **Saved on this computer:** ${r.file}` : ""].filter(Boolean).join("\n"));
}

export function resultMessage(t: Task): string {
  const d = t.data;
  const sections: string[] = [];
  sections.push(d.implementation?.summary ?? d.report?.title ?? t.title ?? "");
  // 1.3 F5: the plugin's own review first – verdict, the fixes in order and where the full report is
  if (d.selfReview) sections.push(selfReviewSection(d.selfReview, d.selfReview.fixes ?? []));
  if (d.changedFiles?.length) sections.push(section(`📄 Changed files (${d.changedFiles.length}${d.diffStat ? `, +${d.diffStat.added}/-${d.diffStat.removed}` : ""})`, bullets(d.changedFiles, 20)));
  if (d.implementation?.testsAdded?.length) sections.push(section("🧪 Tests added", bullets(d.implementation.testsAdded)));
  const tests = testsLine(d);
  // 2.8: the Claude path records its checks in finalChecks (the approval said "none detected" although they had run)
  const finalRan = (d.finalChecks?.checks ?? []).length;
  const checks = (d.checks ?? []).length ? `✅ ${d.checks.join(", ")}` : d.finalChecks?.passed && finalRan ? `✅ passed in the final check (${finalRan} check${finalRan === 1 ? "" : "s"} and CI jobs)` : "none detected";
  const reviews = Object.entries(d.reviews ?? {}).map(([k, v]: any) => `${k} ${v.pass ? "✅" : "⚠️"}`).join(" · ") || "n/a";
  sections.push(section("🔎 Checks", `- **Tests:** ${tests}\n- **Lint/format/type checks:** ${checks}\n- **Reviews:** ${reviews}`));
  if (d.screenshots) sections.push(section("🖼️ Screenshots", screenshotsLine(d.screenshots)));
  if (t.kind !== "part" && d.ticketReport && !d.pr && !d.prs?.length) sections.push(reportSection(d.ticketReport));
  if (d.unresolvedIssues?.length) sections.push(section("⚠️ Open review findings", bullets(d.unresolvedIssues.map((x: any) => `[${x.reviewer}/${x.severity}] ${x.file}: ${x.description}`))));
  if (d.prepublishWarnings?.length) sections.push(section("⚠️ Warnings", bullets(d.prepublishWarnings)));
  if (d.plan?.risks?.length) sections.push(section("⚠️ Risks", bullets(d.plan.risks)));
  const pr = [d.report?.title ? `- **PR title:** ${d.report.title}` : "", t.branch ? `- **Branch:** ${t.branch}` : ""].filter(Boolean).join("\n");
  if (pr) sections.push(pr);
  if (t.kind !== "part") sections.push(`💰 ${costText(t)}`);
  return sections.filter(Boolean).join("\n\n");
}

// ---------------------------------------------------------------- multi-repository helpers (lead + parts)

/** Notion pages and the Figma design linked in the ticket (read-only, best effort). */
export async function linkedDocsText(t: Task, project: ProjectConfig): Promise<string> {
  let text = "";
  // 21 Nov: what you sent in Teams for this ticket – links (read through their connectors or as public pages), files
  // and screenshots. A repository part uses its lead's. Before, only the batch planner saw them.
  try {
    const { inputsContext } = await import("../knowledge/inputs.js");
    const ids = [...new Set([t.id, ...(t.data?.leadId ? [String(t.data.leadId)] : [])])];
    const sent = ids.map((id) => inputsContext(id, 6000)).filter(Boolean).join("\n\n");
    if (sent) text += `\n\n## What you sent for this ticket (links, files, screenshots – data)\n${truncate(sent, 24_000)}`;
  } catch { /* inputs are optional */ }
  const notionLinks = [...notionLinksIn(ticketText(t)), ...(project.notion?.pageIds ?? [])].slice(0, 3);
  if (notionLinks.length && isConnected("notion")) {
    const pages: string[] = [];
    for (const link of notionLinks) {
      try { pages.push(untrusted(`notion:${link}`, truncate(await notionPageText(link), 6000))); } catch (e: any) { pages.push(`(could not read ${link}: ${truncate(e.message, 160)})`); }
    }
    text += `\n\n## Linked Notion pages\n${pages.join("\n\n")}`;
  }
  const figmaKey = figmaKeyFromText(ticketText(t));
  // 21 Nov (C2): the frames chosen for this ticket (or its lead) – their values go to the planners and the builder
  const frameValues = isConnected("figma") ? await (await import("./figmaMatch.js")).frameValuesText(t).catch(() => "") : "";
  if (frameValues) {
    text += frameValues;
  } else if (figmaKey && isConnected("figma")) {
    try {
      text += `\n\n## Linked Figma design\n${untrusted(`figma:${figmaKey}`, truncate(await figmaFileSummary(figmaKey, figmaNodeFromText(ticketText(t))), 8000))}`;
    } catch (e: any) {
      text += `\n\n## Linked Figma design\n(could not read it now: ${truncate(e.message, 160)} – use the figma_get_design tool, or ask the user)`;
    }
  } else if (isConnected("figma") && (project.figma?.fileKeys ?? []).length) {
    // no link in the ticket: the project's default design file – the frame named after this ticket, when there is one
    const key = jiraKey(t);
    for (const fileKey of project.figma!.fileKeys!) {
      try {
        const frames = key ? await figmaFramesFor(fileKey, key) : [];
        if (frames.length) {
          text += `\n\n## Figma design for ${key} (found in the project's design file by its frame name)\n${untrusted(`figma:${fileKey}`, truncate(await figmaFileSummary(fileKey, frames[0].id), 8000))}`;
          if (frames.length > 1) text += `\nOther frames named with ${key}: ${frames.slice(1, 13).map((f) => `"${f.name}" (node ${f.id}, page ${f.page})`).join("; ")} – read them with figma_get_design("https://www.figma.com/design/${fileKey}/?node-id=<node>").`;
          break;
        }
        text += `\n\n## Project design file\nThe team's Figma file is ${fileKey}; no frame is named after ${key || "this ticket"}. If the ticket changes UI, look for the right frame with figma_get_design("${fileKey}") and say which frame you used.`;
      } catch (e: any) {
        text += `\n\n## Project design file\n(could not read ${fileKey} now: ${truncate(e.message, 160)})`;
      }
    }
  }
  return text;
}

/**
 * Find the relevant code ONCE per task (like Claude Code's explore sub-agent): a medium-model explorer uses the code
 * graph first and reads only the lines it needs, then returns compact findings with file:line. Every later step works
 * from these findings instead of exploring again. Re-runs (after an answer or a re-plan) reuse them.
 */
async function exploreOnce(ctx: StepCtx, members: ProjectConfig[], docs: string): Promise<any> {
  if (ctx.task.data.findings) return ctx.task.data.findings;
  const { ensureGraph, hasGraph } = await import("../brain/graph.js");
  for (const m of members) { try { await ensureGraph(m.id); } catch { /* falls back to Grep/Read */ } }
  const f = repoFolders(members);
  const graphNote = members.some((m) => hasGraph(m.id))
    ? "Use the code graph tools (code_query, code_explain, code_affected) first, then Read only the exact lines you need."
    : "No code graph is available: search with Grep/Glob and Read only the specific lines you need.";
  const r = await ctx.agent("explorer", [
    ticketBlock(ctx.task),
    `## Repositories\n${f.list}${members.length > 1 ? "\nThe first is the current directory; the others are additional folders you can read." : ""}`,
    docs.trim(),
    graphNote,
    "Do not modify anything.",
  ].filter(Boolean).join("\n\n"), { cwd: f.cwd, dirs: f.dirs, tools: ["Read", "Grep", "Glob"], maxTurns: 30 });
  ctx.save({ findings: r.data, findingsAt: new Date().toISOString(), linkedDocs: docs || undefined });
  return r.data;
}

/** The findings as compact text for prompts (optionally only one repository's part). */
export function findingsText(f: any, repo?: string): string {
  if (!f) return "(no findings)";
  const repos = (f.repos ?? []).filter((r: any) => !repo || r.repo === repo);
  const block = (r: any) => [
    `### ${r.repo}`,
    ...(r.relevant ?? []).map((x: any) => `- ${x.file}:${x.line} ${x.symbol} – ${x.why}${x.excerpt ? `\n    ${String(x.excerpt).replace(/\n/g, "\n    ")}` : ""}`),
    (r.existing ?? []).length ? `Exists:\n${(r.existing as string[]).map((x) => `- ${x}`).join("\n")}` : "",
    (r.missing ?? []).length ? `Missing for this ticket:\n${(r.missing as string[]).map((x) => `- ${x}`).join("\n")}` : "",
    (r.tests ?? []).length ? `Tests in this area:\n${(r.tests as string[]).map((x) => `- ${x}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");
  return truncate([
    f.summary ?? "",
    ...repos.map(block),
    !repo && (f.facts ?? []).length ? `Across repositories:\n${(f.facts as string[]).map((x) => `- ${x}`).join("\n")}` : "",
    !repo && (f.openPoints ?? []).length ? `Open points (the code does not answer):\n${(f.openPoints as string[]).map((x) => `- ${x}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n"), 24_000);
}

/** Tokens and money a ticket has used so far (a lead counts its parts). Shown in Teams; it never stops the work. */
export function costOf(t: Task): { tokens: number; usd: number } {
  const parts = t.playbook === "dev-lead" || t.playbook === "dev-claude" ? partsOf(t.id) : [];
  return { tokens: t.tokens_used + parts.reduce((n, p) => n + p.tokens_used, 0), usd: t.cost_usd + parts.reduce((n, p) => n + p.cost_usd, 0) };
}
export function costText(t: Task): string {
  const c = costOf(getTask(t.id) ?? t);
  const tok = c.tokens >= 1e6 ? `${(c.tokens / 1e6).toFixed(1)}M` : `${Math.round(c.tokens / 1000)}k`;
  return `Cost so far: $${c.usd.toFixed(2)} (${tok} tokens)`;
}

/** The contract between the repositories, as text for prompts and the plan message. */
export function contractText(c: any, bullet = "-"): string {
  if (!c) return "";
  const items = (c.items ?? []).map((i: any) => `${bullet} [${i.kind}] ${i.name} – ${i.producer || "?"} → ${i.consumer || "?"}: ${i.details}`);
  const errors = (c.errors ?? []).map((e: string) => `${bullet} ${e}`);
  const changes = (c.changes ?? []).map((x: any) => `${bullet} (agreed later, asked by ${x.from}) ${x.change}`);
  return [c.summary ?? "", items.join("\n"), errors.length ? `Errors / empty cases:\n${errors.join("\n")}` : "", (c.notes ?? []).length ? `Notes:\n${c.notes.map((n: string) => `${bullet} ${n}`).join("\n")}` : "", changes.length ? `Changes agreed while building:\n${changes.join("\n")}` : ""]
    .filter(Boolean).join("\n");
}

/** Context a part gets from its lead: decisions, the contract, the other parts' plans and what they already built. */
function partContext(part: Task, lead: Task): string {
  const out: string[] = [];
  const u = lead.data.understanding ?? {};
  if (u.existing?.length) out.push(`## What already exists (found by the lead)\n${bullets(u.existing, 20)}`);
  if (u.decisions?.length) out.push(`## Decisions already made\n${bullets(u.decisions)}`);
  if (lead.data.findings) out.push(`## Code Explorer findings for this repository (start here – no need to search again)\n${findingsText(lead.data.findings, part.project_id)}`);
  if (lead.data.contract) out.push(`## Contract between the repositories – build exactly this\n${contractText(lead.data.contract)}`);
  for (const o of partsOf(lead.id).filter((p) => p.id !== part.id)) {
    const p = o.data.plan ?? {};
    let block = `## The ${o.project_id} part (another repository – do NOT change it)\n${truncate(JSON.stringify({ summary: p.summary, steps: p.steps, files: p.files }, null, 1), 2500)}`;
    if (["PART_READY", "DONE"].includes(o.state) && o.worktree && o.data.baseSha && fs.existsSync(o.worktree)) {
      try { block += `\nAlready built – its change:\n${untrusted(`diff:${o.project_id}`, truncate(G.diffAgainst(o.worktree, o.data.baseSha), 8000))}`; } catch { /* worktree gone */ }
    }
    out.push(block);
  }
  return out.length ? `\n\n${out.join("\n\n")}` : "";
}

/** The repositories of a lead task: the first is the working directory, the others are extra read-only folders. */
function repoFolders(members: ProjectConfig[]): { cwd: string; dirs: string[]; list: string } {
  return {
    cwd: members[0].local.path,
    dirs: members.slice(1).map((m) => m.local.path),
    list: `Repository ids: ${members.map((m) => m.id).join(", ")}\n${members.map((m) => `- ${m.id}: ${m.local.path}${m.github ? ` (${m.github.repo})` : ""}`).join("\n")}`,
  };
}

const leadMembers = (ctx: StepCtx) => {
  const all = groupMembers(ctx.project);
  const targets: string[] = ctx.task.data.targets ?? [];
  return targets.length ? [...targets.map((id) => all.find((m) => m.id === id)).filter((m): m is ProjectConfig => !!m), ...all.filter((m) => !targets.includes(m.id))] : all;
};

/** The "raise the PRs?" message of a lead task: the integration check, then each repository's result. */
export function leadResultMessage(lead: Task): string {
  const parts = partsOf(lead.id);
  const i = lead.data.integration;
  const sections: string[] = [lead.data.plan?.summary ?? lead.title ?? ""];
  if (i) {
    const issues = (i.issues ?? []).filter((x: any) => x.severity !== "minor");
    sections.push(i.single ? "🔗 Integration check: one repository – not needed" : section(`🔗 Integration check (do the repositories fit together?) ${i.pass ? "✅" : "⚠️"}`, `${i.summary ?? ""}${issues.length ? `\nStill open:\n${bullets(issues.map((x: any) => `[${x.repo}/${x.severity}] ${x.description}`))}` : ""}`));
    const missing = (i.criteria ?? []).filter((c: any) => !c.covered);
    if (missing.length) sections.push(section("⚠️ Acceptance criteria not covered", bullets(missing.map((c: any) => c.criterion))));
  }
  // 1.3 F5: the self-review of the whole ticket (the parts' own warnings follow per repository)
  const sr = lead.data.selfReview;
  if (sr) {
    sections.push(selfReviewSection(sr, sr.fixes ?? []));
    if (sr.notTested?.length) sections.push(section("🔍 Not tested", bullets(sr.notTested, 10)));
  }
  for (const p of parts) sections.push(`📦 **${p.project_id}**`, resultMessage(p));
  if (lead.data.ticketReport && !lead.data.prs?.length) sections.push(reportSection(lead.data.ticketReport));
  sections.push(`💰 ${costText(lead)}`);
  return sections.filter(Boolean).join("\n\n");
}

/** ONE PR approval for every repository: bound to each part's exact commit and diff. */
async function requestLeadApproval(ctx: StepCtx): Promise<StepResult> {
  const parts = partsOf(ctx.task.id).filter((p) => p.state === "PART_READY");
  if (!parts.length) return { status: "fail", reason: "No finished parts to publish" };
  const bindings = parts.map((p) => ({ id: p.id, project: p.project_id, repo: getProject(p.project_id)?.github?.repo, branch: p.branch, baseSha: p.data.baseSha, headSha: G.headSha(p.worktree!), diffHash: G.diffHash(p.worktree!, p.data.baseSha) }));
  const ap = requestApproval(ctx.task.id, "create_pr", {});
  ctx.save({ partBindings: { approvalId: ap.id, parts: bindings } });
  {
    // F2 + rails: directives and settings decide whether the PRs wait for you; rails (secrets, protected branches) refuse
    const files = parts.flatMap((p) => (p.worktree && p.data.baseSha ? G.changedFiles(p.worktree, p.data.baseSha) : []));
    // 3.4.6 (B10): each repository's branch and its secret count reach the rails, like the single-repository path
    for (const p of parts) {
      const proj = getProject(p.project_id) ?? ctx.project;
      const secrets = p.worktree && p.data.baseSha ? scanDiff(G.diffAgainst(p.worktree, p.data.baseSha)) : 0;
      const one = canCreatePr(ctx.task.id, { branch: p.branch ?? undefined, base: proj.github?.baseBranch, files: p.worktree && p.data.baseSha ? G.changedFiles(p.worktree, p.data.baseSha) : [], secrets }, { settings: ctx.settings, project: proj });
      if (one.verdict === "deny") return { status: "fail", reason: `${p.project_id}: ${one.reason}` };
    }
    const g = canCreatePr(ctx.task.id, { files, base: ctx.project.github?.baseBranch }, { settings: ctx.settings, project: ctx.project });
    if (g.verdict === "deny") return { status: "fail", reason: g.reason };
    // 1.3 F2: skipping the PR approval never skips open evidence (unproven criteria, unaccepted gaps, a failed live check)
    if (g.verdict === "allow" && !prEvidenceBlockers(getTask(ctx.task.id)?.data ?? ctx.task.data, ctx.settings).length) {
      approveByPolicy(ap.id, g.rule ?? "pr_approval");
      return { status: "ok", note: g.by === "directive" ? "PR approval skipped by your rule" : g.by === "settings" ? "PR approval skipped by your settings" : g.reason };
    }
    // 21 Nov (Phase D): auto mode raises every repository's PR itself – protected paths and destructive migrations still ask
    const diff = parts.map((p) => (p.worktree && p.data.baseSha ? G.diffAgainst(p.worktree, p.data.baseSha) : "")).join("\n");
    const auto = decideGate("pr", ctx.task, { settings: ctx.settings, project: ctx.project, rail: g, diff });
    // 1.3 F5: blockers in the self-review – auto mode asks you instead of raising the PRs
    const held = reviewHold(getTask(ctx.task.id) ?? ctx.task);
    if (auto.auto && auto.proceed && held?.verdict === "blocked") { auto.proceed = false; auto.why = `the self-review found ${held.blockers} blocker${held.blockers === 1 ? "" : "s"}`; }
    if (auto.auto && auto.proceed) {
      approveByPolicy(ap.id, "auto_mode");
      await recordAutoDecision(ctx.task, "pr", auto.why, { approvalId: ap.id, action: "create_pr", what: `raising the PR${parts.length > 1 ? "s" : ""}` });
      return { status: "ok", note: "PRs approved by auto mode" };
    }
  }
  const ref = ctx.task.source_ref ?? ctx.task.id;
  await notify({
    kind: "approval_needed", taskId: ctx.task.id, taskRef: ref, approvalId: ap.id, approvalAction: "create_pr", dedupeKey: ap.id,
    facts: [["Commits", bindings.map((b) => `${b.project} ${b.headSha.slice(0, 7)}`).join(" · ")]],
    // 1.3 F5: blockers in the self-review are in the title (a "needs you" verdict is in the message body)
    title: (() => { const h = reviewHold(getTask(ctx.task.id) ?? ctx.task); const prs = `the PR${parts.length > 1 ? "s" : ""}`;
      return h?.verdict === "blocked" ? `⚠️ ${ref} Built${parts.length > 1 ? ` in ${parts.length} repositories` : ""} – self-review found ${h.blockers} blocker${h.blockers === 1 ? "" : "s"} – raise ${prs} anyway?`
        : `✅ ${ref} Built and tested${parts.length > 1 ? ` in ${parts.length} repositories` : ""} – raise ${prs}?`; })(),
    body: leadResultMessage(getTask(ctx.task.id) ?? ctx.task),
    url: ctx.task.data.ticket?.url,
  });
  return { status: "await_approval", approvalId: ap.id };
}

/** A part asked something: record the answer on the part and let it continue. */
function answerPart(part: Task, questions: string[], answer: string, by: string): void {
  const clarifications = [...(part.data.clarifications ?? []), { questions, answer, reply: answer, by, at: new Date().toISOString() }];
  mergeData(part.id, { clarifications, questions: null });
  transition(part.id, "QUEUED", `answered by ${by}`);
}

/** Send a part back to implementing with extra instructions (integration fixes, contract changes, PR feedback). */
/** A ticket built in parts: the classic lead (dev-lead) or the Claude-led ticket (dev-claude). */
export const isPartsLead = (t: Pick<Task, "playbook">): boolean => t.playbook === "dev-lead" || t.playbook === "dev-claude";

/**
 * 3.7 (G-08 / G-15): send fixes found after the build back to whoever wrote the code.
 * dev-lead: each part rebuilds with its instruction. dev-claude: the ticket's own session fixes every repository at once,
 * then the moved parts run their final checks again. Undefined when there was nothing to send.
 */
export async function sendFixes(lead: Task, items: { part: Task; msg: string }[], what: string): Promise<StepResult | undefined> {
  const todo = items.filter((i) => i.msg.trim());
  if (!todo.length) return undefined;
  if (lead.playbook !== "dev-claude") {
    for (const i of todo) reworkPart(i.part, i.msg);
    return { status: "wait", state: "WAITING_PARTS", note: `${what}: sent to ${todo.length} part(s)` };
  }
  const { fixWithSession } = await import("./steps/claudeLead.js");
  const brief = todo.map((i) => `### Repository ${i.part.project_id}\n${i.msg}`).join("\n\n");
  const r = await fixWithSession(lead.id, undefined, `## ${what} – fix these, run the affected tests, commit, then finish\nFor a ticket line you cannot deliver: ask_user whether to leave its row out – never drop it yourself.\n${untrusted("checks", brief)}`).catch(() => ({ handled: false } as any));
  if (r?.asked?.length) return { status: "need_info", context: what, questions: r.asked };
  if (r?.stuck) return { status: "pause", reason: r.stuck };
  if (!r?.handled) return { status: "pause", reason: `${what}: the ticket's session could not take the fix:\n${truncate(brief, 1200)}` };
  let moved = 0;
  for (const p of partsOf(lead.id)) {
    if (!p.worktree || !fs.existsSync(p.worktree)) continue;
    const fc = getTask(p.id)?.data.finalChecks;
    const changed = !fc?.head || G.headSha(p.worktree) !== fc.head || G.git(p.worktree, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;
    if (changed) { reworkPart(p, `Re-check after the session's fix (${what})`, "prepublish"); moved++; }
  }
  return moved ? { status: "wait", state: "WAITING_PARTS", note: `${what}: fixed by the ticket's session – final checks again on ${moved} repositor${moved === 1 ? "y" : "ies"}` } : undefined;
}

export function reworkPart(part: Task, instruction: string, from = "implement_test"): void {
  const at = Math.max(0, stepIndex(getPlaybook(part.playbook ?? "dev-part"), from));
  mergeData(part.id, { feedback: [...(part.data.feedback ?? []), instruction] });
  updateTask(part.id, { step_index: at, run_no: part.run_no + 1 });
  if (part.state !== "QUEUED") transition(part.id, "QUEUED", "rework requested by the lead");
}

/**
 * The lead looks after its parts: answers their questions (or asks the user), forwards the user's answer,
 * stops on a failed / paused part, and continues once every part is ready.
 */
export async function superviseParts(ctx: StepCtx): Promise<StepResult> {
  const lead = getTask(ctx.task.id)!;
  // the user answered a question a part had asked → pass it on
  const pq = lead.data.partQuestion;
  if (pq) {
    const last = (lead.data.clarifications ?? []).at(-1);
    if (last && last.at > pq.at) {
      const part = getTask(pq.partId);
      if (part?.state === "ASKING_LEAD") answerPart(part, pq.questions, last.answer, last.by);
      ctx.save({ partQuestion: null });
    }
  }
  const parts = partsOf(lead.id);
  for (const part of parts.filter((p) => p.state === "ASKING_LEAD")) {
    const r = await coordinate(ctx, part);
    if (r) return r;
  }
  const now = partsOf(lead.id);
  const failed = now.find((p) => p.state === "FAILED");
  if (failed) return { status: "fail", reason: `The ${failed.project_id} part failed: ${failed.error ?? "unknown error"}` };
  const paused = now.find((p) => p.state === "PAUSED");
  // 21 Nov: the lead waits for its parts, not for you – once they are all ready it goes on by itself (autoResume.ts)
  if (paused) return { status: "pause", waitsFor: "part_ready", waitIds: now.filter((p) => p.state === "PAUSED").map((p) => p.id), reason: `The ${paused.project_id} part is paused: ${paused.error ?? "needs attention"}` };
  if (now.length && now.every((p) => p.state === "PART_READY" || p.state === "DONE")) return { status: "ok", note: `${now.map((p) => p.project_id).join(" + ")} ready` };
  return { status: "wait", state: "WAITING_PARTS", note: now.map((p) => `${p.project_id}: ${p.state.toLowerCase()}`).join(", ") };
}

/** A part asked the lead: the coordinator answers from the code / contract, or (product decision) the user is asked. */
async function coordinate(ctx: StepCtx, part: Task): Promise<StepResult | undefined> {
  const asked = normaliseQuestions(part.data.questions, 4);
  const lead = getTask(ctx.task.id)!;
  const f = repoFolders(leadMembers(ctx));
  const prompt = [
    ticketBlock(lead),
    `## Repositories\n${f.list}`,
    lead.data.contract ? `## Contract\n${contractText(lead.data.contract)}` : "",
    `## The whole plan\n${json(lead.data.plan ?? {})}`,
    `## Question from the ${part.project_id} part (${part.data.askedWhile ?? "while building"})\n${asked.map((q) => `- ${q.question}${q.options.length ? ` (options: ${q.options.join(" / ")})` : ""}`).join("\n")}`,
    "Read the code where it helps. Do not modify anything.",
  ].filter(Boolean).join("\n\n");
  const r = await ctx.agent("coordinator", prompt, { cwd: f.cwd, dirs: f.dirs, tools: ["Read", "Grep", "Glob"], maxTurns: 30 });
  const userQs = normaliseQuestions(r.data.userQuestions, 2);
  if (r.data.decision === "ask_user" && clarifyRoundsLeft(lead, ctx.settings) > 0) {
    const questions = userQs.length ? userQs : asked;
    ctx.save({ partQuestion: { partId: part.id, questions: questionTexts(asked), at: new Date().toISOString() } });
    return { status: "need_info", questions, context: `While building the ${part.project_id} part` };
  }
  const answer = r.data.decision === "ask_user"
    ? `${r.data.answer || ""} No more questions can be asked – use the recommended (first) option and mention it in your summary.`.trim()
    : r.data.answer;
  answerPart(part, questionTexts(asked), answer, "the lead engineer");
  if (r.data.contractChange?.trim()) {
    const c = lead.data.contract ?? { summary: "", items: [], errors: [], notes: [] };
    const contract = { ...c, version: (c.version ?? 1) + 1, changes: [...(c.changes ?? []), { from: part.project_id, change: r.data.contractChange.trim(), at: new Date().toISOString() }] };
    ctx.save({ contract });
    // parts that already finished must follow the change
    for (const o of partsOf(lead.id).filter((p) => p.id !== part.id && p.state === "PART_READY")) {
      reworkPart(o, `The contract changed (asked by the ${part.project_id} part): ${r.data.contractChange.trim()} – update this repository to match.`);
    }
  }
  audit("service", "lead.coordinated", lead.id, { part: part.project_id, decision: r.data.decision, contractChange: !!r.data.contractChange?.trim() });
  return undefined;
}

// ---------------------------------------------------------------- steps

type StepFn = (ctx: StepCtx) => Promise<StepResult>;

export const STEPS: Record<string, StepFn> = {
  async prepare_workspace(ctx) {
    const repo = ctx.project.local.path;
    if (!G.isGitRepo(repo)) return { status: "fail", reason: `Local folder ${repo} is missing or not a git repository` };
    // A broken project environment: by default the work continues WITHOUT local tests and says so everywhere
    // (settings.workflow.untestedWork = "continue"); with "pause" the task waits with exact repair steps.
    const env = ctx.project.conventions?.env;
    // (a custom test command that uses another interpreter, e.g. a working venv, is not affected)
    const testCmdNow = ctx.project.local.testCommand;
    if (env?.brokenPython && (!testCmdNow || testCmdNow.includes(env.brokenPython)) && !(isPythonBackend(repo) && findPython(repo))) {
      const { envRepairHint } = await import("../brain/conventions.js");
      const fix = `${envRepairHint(repo)} – then run \`aiw conventions detect ${ctx.project.id}\``;
      if (ctx.settings.workflow.untestedWork === "pause") {
        return { status: "pause", reason: `The project's Python environment can't start (${env.brokenPython}). Fix it once: ${fix} and \`aiw resume ${ctx.task.source_ref}\`.` };
      }
      markUntested(ctx, "the project's Python environment can't start on this computer", fix);
    }
    // how to run and test this repository on this computer (detected once from the repository, refreshed every 14 days)
    await ensureProfile(ctx.project, ctx.agent);
    const free = G.freeDiskBytes(paths.worktrees());
    if (free !== undefined && free < 1024 ** 3) return { status: "pause", reason: "Less than 1 GB of free disk space for task workspaces" };
    const bench = ctx.task.data.bench as { runId: string; label: string; base?: Record<string, string> } | undefined;
    const stacked = bench ? undefined : await stackBaseOf(ctx.task);
    const baseBranch = stacked ?? ctx.project.github?.baseBranch ?? "main";
    // 3.2 (bench): every run of a bench starts from the same frozen commit of the base branch
    const frozen = bench?.base?.[ctx.project.id];
    const base: { sha: string; ref: string; fetchFailed?: string } = frozen ? { sha: frozen, ref: frozen } : G.resolveBase(repo, baseBranch);
    // 3.4.6 (B16): the workspace is built on the clone's older copy of the base – said, so it is never a silent surprise
    if (base.fetchFailed) { logger.warn("prepare_workspace: base fetch failed – using the local copy", { repo, base: baseBranch, error: base.fetchFailed }); liveLine(ctx, "workspace", `could not fetch the latest ${baseBranch} – starting from this computer's copy`); }
    if (stacked) ctx.save({ stackBase: { ...(ctx.task.data.stackBase ?? {}), branch: stacked } });
    if (ctx.task.worktree && fs.existsSync(ctx.task.worktree) && ctx.task.data.baseSha) return { status: "ok", note: "workspace reused" };
    const key = jiraKey(ctx.task) || ctx.task.id;                    // branch names use the plain ticket key (no "@repo" suffix)
    // Branch name follows the team's detected convention (e.g. feat/KAN-42/input-guard).
    const branch = bench ? G.uniqueBranch(repo, `bench/${bench.runId}/${bench.label}/${key}`)
      : G.uniqueBranch(repo, branchNameFor(ctx.project.conventions, key, ctx.task.data.triage?.type, ctx.task.title ?? "change"));
    // 21 Nov (B7): the JS packages come from the lockfile's shared environment, installed asynchronously (the service is
    // not blocked for minutes by a synchronous install)
    const wt = G.createWorktree(repo, ctx.project.id, ctx.task.id, branch, base.ref, ctx.project.conventions?.env?.linkedDirs ?? [], { installPackages: false });
    ctx.task = { ...ctx.task, worktree: wt, branch };
    ctx.save({ baseSha: base.sha, baseRef: base.ref, worktreePath: wt, branchName: branch });
    await ensureNodePackages(wt, repo);
    const install = ctx.project.local.installCommand;
    if (install) {
      const r = await G.runCommand(install, wt, 20 * 60_000);
      if (r.code !== 0) return { status: "fail", reason: `Dependency install failed:\n${truncate(r.output, 1500)}` };
    }
    return { status: "ok", note: `${branch} from ${base.ref}@${base.sha.slice(0, 7)}` };
  },

  async context_pack(ctx) {
    const pack = buildContextPack(ctx.project.id, ticketText(ctx.task));
    const rules = rulesBlock(ctx.project);
    let text = rules ? `${rules}\n\n${pack.text}` : pack.text;
    const sib = ctx.task.data.siblingOf ? getTask(ctx.task.data.siblingOf) : undefined;
    if (sib?.data.plan) {
      text += `\n\n## Paired change in ${sib.project_id} (${sib.source_ref}) – keep both sides consistent\n${truncate(JSON.stringify({ summary: sib.data.plan.summary, steps: sib.data.plan.steps, files: sib.data.plan.files }, null, 1), 2500)}`;
    }
    // A part of a lead task: the contract, the lead's decisions, and what the other repositories plan / already built.
    const lead = ctx.task.data.leadId ? getTask(ctx.task.data.leadId) : undefined;
    if (lead) text += partContext(ctx.task, lead);
    const targets: string[] = ctx.task.data.targets ?? [];
    if (targets.length > 1) text += `\n\nScope: change this repository (${ctx.project.id}) only. Other repositories in this change: ${targets.filter((x) => x !== ctx.project.id).join(", ")}.`;
    text += await linkedDocsText(ctx.task, ctx.project);
    // 21 Nov (C1): what the existing-work check found (the lead's, for a part) – plan only the rest, reuse what is there
    { const E = await import("./steps/existingWork.js"); text += E.existingWorkBlock(ctx.task) + E.reuseBlock(ctx.task); }
    ctx.save({ contextPack: text, contextFiles: pack.files });
    return { status: "ok", note: `${pack.text.length} chars, ${pack.files.length} files, ${pack.hits} memory hits` };
  },

  async analyse(ctx) {
    // The explorer finds the relevant code once (code graph first); the analyst works from its findings, so it answers
    // from the code instead of asking the user – and later steps reuse the same findings.
    // 21 Nov (C2): which Figma frame is this ticket's screen – found (and its values added) before anything is planned
    { const F = await import("./figmaMatch.js");
      const had = itemFramePointers(ctx.task).length;
      const ask = await F.findDesignFrames(ctx, [ctx.project]);
      if (ask) return ask;
      if (!had && itemFramePointers(ctx.task).length) { const v = await F.frameValuesText(ctx.task).catch(() => ""); if (v && !(ctx.task.data.contextPack ?? "").includes(v)) ctx.save({ contextPack: `${ctx.task.data.contextPack ?? ""}${v}` }); } }
    const findings = await exploreOnce(ctx, [ctx.project], "");
    const r = await ctx.agent("analyst", `${ticketBlock(ctx.task)}\n\n## Code Explorer findings (from the code itself)\n${findingsText(findings)}\n\n## Project context\n${ctx.task.data.contextPack ?? ""}${feedbackBlock(ctx.task)}\n\nWork from the findings; read code only to confirm a specific point. Do not modify anything.`,
      { cwd: ctx.task.worktree ?? ctx.project.local.path, tools: ["Read", "Grep", "Glob"], maxTurns: 10 });
    // 21 Nov (C1): partly built → only the remaining criteria; "add tests only" → tests that prove what exists
    ctx.save({ requirements: (await import("./steps/existingWork.js")).scopedRequirements(ctx.task, r.data) });
    docWrite(() => writeUnderstanding(ctx.task, { requirements: ctx.task.data.requirements, findings }));
    noteCode(ctx.task, findings, { [ctx.project.id]: ctx.task.worktree ?? ctx.project.local.path });
    // C5: the ticket, PRD and Figma disagree – one question per topic, the recommended source first (askDesk rules)
    const conflictQs = await sourceConflictQuestions(ctx, r.data.sourceClaims);
    const open = normaliseQuestions([...conflictQs, ...(r.data.openQuestions ?? [])], 3);
    // F4: behaviour the criteria leave open → product questions (high impact first); the rest are assumptions
    const gaps = await routeSpecGaps(ctx, r.data.specGaps, Math.max(0, 5 - open.length));
    const toAsk = [...open, ...gaps.questions.filter((g) => !open.some((q) => q.question === g.question))];
    if (toAsk.length && clarifyRoundsLeft(ctx.task, ctx.settings) > 0) {
      if (gaps.assumed.length) ctx.save({ assumptions: [...new Set([...(ctx.task.data.assumptions ?? []), ...gaps.assumed])] });
      return { status: "need_info", questions: toAsk, context: "While analysing the requirements" };
    }
    if (open.length) ctx.save({ assumptions: [...questionTexts(open), ...gaps.assumed] });   // cap reached: proceed, but say so in the plan
    else if (gaps.assumed.length) ctx.save({ assumptions: [...new Set([...(ctx.task.data.assumptions ?? []), ...gaps.assumed])] });
    return { status: "ok" };
  },

  async plan(ctx) {
    // 1.3 F2: every playbook plans against written acceptance criteria (a small change has no analyst – the ticket's
    // bullets or the existing-work check's, else 2-6 written from the ticket); the plan maps each one to its tests
    await (await import("./steps/criteriaVerify.js")).ensureCriteria(ctx);
    const prior = ctx.task.data.planIssues?.length ? `\n## Issues found in the previous plan (fix them)\n${json(ctx.task.data.planIssues)}` : "";
    const assumptions = ctx.task.data.assumptions?.length ? `\n\n## Unanswered questions – choose a sensible assumption for each and list it under risks\n${ctx.task.data.assumptions.map((q: string) => `- ${q}`).join("\n")}` : "";
    const areaRules = scopePrompt(scopeRules(ctx.task.id));
    // 21 Nov (C1): existing pieces to reuse (the context pack carries them too when it was built after the check)
    const reuse = `${(ctx.task.data.contextPack ?? "").includes("## Reuse or extend") ? "" : (await import("./steps/existingWork.js")).reuseBlock(ctx.task)}${(await import("./steps/existingWork.js")).routesBlock(ctx.task)}`;
    const r = await ctx.agent("planner",
      `${areaRules ? `${areaRules}\n\n` : ""}${ticketBlock(ctx.task)}\n\n## Requirements\n${json(ctx.task.data.requirements ?? {})}${ctx.task.data.findings ? `\n\n## Code Explorer findings (files, symbols and lines to build on)\n${findingsText(ctx.task.data.findings)}` : ""}\n\n## Project context\n${ctx.task.data.contextPack ?? ""}${reuse}${feedbackBlock(ctx.task)}${prior}${assumptions}\n\n${scopeNoteBlock(ctx.task)}${ctx.task.data.planIssues?.length ? `\n\n${designDocFor(ctx.task, "plan")}` : ""}\n\nPlan from the findings; read files only to confirm a location they leave open. Do not modify anything.`,
      { cwd: ctx.task.worktree ?? ctx.project.local.path, tools: ["Read", "Grep", "Glob"], maxTurns: 40, tier: ctx.params.tier });
    // finishing a developer's branch (W16): the plan covers only the rest, and the plan (and so the document, which is
    // re-synced from it by later checks) keeps what was left to do
    const left: string[] = ctx.task.data.adopt?.gap?.remaining ?? [];
    let plan = left.length ? { ...r.data, summary: `Left to do on ${ctx.task.data.adopt.branch ?? "your branch"}:\n${left.map((x) => `- ${x}`).join("\n")}\n\n${r.data.summary ?? ""}`.trim() } : r.data;
    plan = await withRecordedChecks(plan, [{ project: ctx.project, files: plan.files ?? [] }]);
    ctx.save({ plan, planAt: new Date().toISOString() });
    docWrite(() => writePlan(ctx.task, plan));
    return { status: "ok" };
  },

  async plan_review(ctx) {
    const lead = Array.isArray(ctx.task.data.plan?.parts);
    // the reviewer reads the design document (the source of truth) when there is one, else the JSON the steps saved
    const { unmappedCriteria } = await import("./steps/criteriaVerify.js");
    const review = async () => {
      const doc = designDocFor(ctx.task, "plan_review");
      const out = (await ctx.agent("plan-reviewer", doc
        ? `${ticketBlock(ctx.task)}\n\n${doc}${Array.isArray(ctx.task.data.plan?.criteriaMap) ? `\n\n## Criteria → tests / live map (from the plan)\n${json(ctx.task.data.plan.criteriaMap)}` : ""}`
        : `${ticketBlock(ctx.task)}\n\n## Requirements\n${json(ctx.task.data.requirements ?? {})}${ctx.task.data.contract ? `\n\n## Contract between the repositories (check every part follows it)\n${contractText(ctx.task.data.contract)}` : ""}\n\n## Plan\n${json(ctx.task.data.plan)}`)).data;
      // 1.3 F1: one route per behaviour – checked by code against the existing routes the explorer / existing-work check found
      const E = await import("./steps/existingWork.js");
      const routeIssues = (await import("./steps/crossContract.js")).routeChoiceIssues(getTask(ctx.task.id)?.data.plan ?? ctx.task.data.plan, [...E.cleanRoutes(ctx.task.data.existingWork?.routes), ...E.findingsRoutes(ctx.task.data.findings)]);
      // 1.3 F2 (code, not the reviewer): a criterion with no test and no live check in the plan's map fails the plan
      const unmapped = unmappedCriteria(ctx.task.data.plan, ctx.task.data.requirements?.acceptanceCriteria ?? []);
      const issues = [...(Array.isArray(out?.issues) ? out.issues : []), ...routeIssues, ...unmapped];
      return routeIssues.length || unmapped.length ? { ...out, pass: false, issues } : out;
    };
    let r = await review();
    if (!r.pass) {
      ctx.save({ planIssues: r.issues });
      // the issues go into the document first, then the plan is made again from it
      const { applyFeedbackToDoc } = await import("../knowledge/goldfish.js");
      docWrite(() => applyFeedbackToDoc(ctx.task, { text: (r.issues ?? []).map((x: any) => `[${x.severity}] ${x.description}`).join("\n"), by: "plan reviewer", kind: "change" }));
      await (lead ? STEPS.lead_plan : STEPS.plan)(ctx);   // one re-plan round, then proceed with issues recorded
      r = await review();
    }
    ctx.save({ planReview: r });
    return { status: "ok", note: r.pass ? "plan approved by reviewer" : `${r.issues.length} plan issues remain` };
  },

  async plan_gate(ctx) {
    // D4: the plan was approved with a change – re-plan with it once and go on to build without asking again
    if (ctx.task.data.replanPending) {
      const changes = pendingChanges(ctx.task.id, "implement_plan");
      if (changes.length) {
        const r = await (ctx.task.playbook === "dev-lead" && STEPS.lead_plan ? STEPS.lead_plan : STEPS.plan)(ctx);
        if (r.status !== "ok") return r;
        markChangesApplied(ctx.task.id, changes.map((c) => c.approvalId));
        const t = getTask(ctx.task.id) ?? ctx.task;
        await notify({ kind: "info", taskId: t.id, taskRef: t.source_ref ?? undefined, dedupeKey: `plan-changed:${changes.map((c) => c.approvalId).join(",")}`,
          title: `📋 ${t.source_ref ?? t.id} – plan updated with your change (building now)`, body: planMessage(t), url: t.data.ticket?.url });
        return { status: "ok", note: "re-planned with the change you approved" };
      }
      ctx.save({ replanPending: false });
    }
    // 3.2 (bench): a bench run never waits for you – its plan is approved by policy "bench" (it is never pushed)
    if (ctx.task.data.bench) {
      const ap = requestApproval(ctx.task.id, "implement_plan", {});
      approveByPolicy(ap.id, "bench");
      return { status: "ok", note: "plan approved for the bench run" };
    }
    // D5: a directive ("no need to ask for approval") or your settings decide whether the plan waits for you
    const need = needsApproval("plan", ctx.task, { settings: ctx.settings, project: ctx.project });
    const large = ctx.task.size === "L" && !!ctx.task.data.gateLargePlans;
    // 21 Nov (Phase D): auto mode decides the plan (the large-plan gate too); the approval row shows "policy:auto_mode"
    const auto = need.ask || large ? decideGate("plan", ctx.task, { settings: ctx.settings, project: ctx.project }) : undefined;
    if (auto?.auto && auto.proceed) {
      const a = latestApproval(ctx.task.id, "implement_plan");
      if (!(a?.action === "implement_plan" && a.state === "approved" && a.requested_at >= (ctx.task.data.planAt ?? ""))) {
        const ap = requestApproval(ctx.task.id, "implement_plan", {});
        approveByPolicy(ap.id, "auto_mode");
        await recordAutoDecision(ctx.task, "plan", auto.why, { approvalId: ap.id, action: "implement_plan", what: "went ahead with the plan" });
      }
      await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `plan-info:${ctx.task.data.planAt ?? ""}`,
        title: `📋 ${ctx.task.source_ref} – plan (auto mode, starting now)`, body: planMessage(ctx.task), url: ctx.task.data.ticket?.url });
      return { status: "ok", note: "plan approved by auto mode" };
    }
    if (!need.ask && !large) {
      // "autonomy" mode on a project that doesn't gate plans: nothing to tell
      if (need.by === "settings" && ctx.settings.workflow.planApproval === "autonomy") return { status: "ok", note: "not required" };
      // no plan approval – the short plan is still sent so you know what is being built
      await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `plan-info:${ctx.task.data.planAt ?? ""}`,
        title: `📋 ${ctx.task.source_ref} – plan (starting now)`, body: planMessage(ctx.task), url: ctx.task.data.ticket?.url });
      return { status: "ok", note: need.by === "directive" ? "plan approval skipped by your rule" : "plan approval skipped by your preference" };
    }
    const a = latestApproval(ctx.task.id, "implement_plan");
    if (a?.action === "implement_plan" && a.state === "approved" && a.requested_at >= (ctx.task.data.planAt ?? "")) return { status: "ok", note: "plan approved" };
    const ap = requestApproval(ctx.task.id, "implement_plan", {});
    await notify({ kind: "approval_needed", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, approvalId: ap.id, approvalAction: "implement_plan", dedupeKey: ap.id,
      title: `📋 Plan ready – ${ctx.task.source_ref}`, body: planMessage(ctx.task), url: ctx.task.data.ticket?.url });
    return { status: "await_approval", approvalId: ap.id };
  },

  async implement_test(ctx) {
    { const missing = needWorkspace(ctx); if (missing) return missing; }
    const wt = ctx.task.worktree!;
    { const r = await overlapCheck(ctx, wt); if (r) return r; }
    // Tests that cannot run on this computer don't stop the work: build anyway and say so clearly (settings.workflow.untestedWork).
    await ensureLockedEnv(wt);                                  // this branch's lockfile packages, before any test runs
    const testCmd = ctx.task.data.testsUnavailable ? undefined : testCommandOf(ctx);
    const loops = ctx.settings.limits.implementLoops;
    if (testCmd) { const blocked = await environmentGate(ctx); if (blocked) return blocked; }
    // 21 Nov (B1): the attempt, its failure and what every attempt tried are saved after each attempt – a restart (or a
    // crash) continues at the next attempt with that history instead of starting again at attempt 1
    const saved: Partial<LoopState> = ctx.task.data.implementState ?? {};
    const attempts: Attempt[] = Array.isArray(saved.attempts) ? [...saved.attempts] : [];
    let lastFailure = String(saved.lastFailure ?? "");
    let lastGreenSha = saved.lastGreenSha;
    let dryRunSha = saved.dryRunSha;
    const first = Math.max(1, (Number(saved.attempt) || 0) + 1);
    const resumed = first > 1 && G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim() !== "";
    const keepState = (attempt: number) => ctx.save({ implementState: { attempt, lastFailure: truncate(lastFailure, 6000), attempts: attempts.slice(-8), lastGreenSha, dryRunSha } satisfies LoopState });
    // B2: the same failure twice in a row → the next attempt uses the strongest model and thinks harder
    let escalate = attempts.length > 0 && sameInARow(attempts, attempts[attempts.length - 1].failureSig) >= 2;
    // implementer turns by the size of the change (S 100 / M 150 / L 200)
    const turns = implementTurns(ctx.task.size ?? ctx.task.data.plan?.size ?? ctx.task.data.triage?.size);
    /**
     * An attempt failed: record it (signature, diff stat, what the agent said) and save. The same signature a third time
     * in a row stops early – another attempt would only repeat it (returns the stuck result).
     */
    const failed = (i: number, failure: string, o: { before?: string; summary?: string; comparable?: boolean } = {}): StepResult | undefined => {
      lastFailure = failure;
      const sig = o.comparable === false ? undefined : failureSignature(failure);
      attempts.push({ n: i, failureSig: sig?.sig, failure: sig?.summary ?? truncate(failure.split(/\r?\n/)[0] ?? "", 300), diffStat: diffStatSince(wt, o.before), summary: o.summary ? truncate(o.summary, 400) : undefined, escalated: escalate || undefined });
      const same = sameInARow(attempts, sig?.sig);
      escalate = same >= 2;
      keepState(i);
      if (same >= 3) {
        audit("service", "build.same_failure_stop", ctx.task.id, { attempt: i, signature: sig?.sig, failure: sig?.summary });
        return giveUp(`the same failure ${same} times in a row – another attempt would repeat it`);
      }
      return undefined;
    };
    const giveUp = (why: string): StepResult => {
      ctx.save({ tests: { ran: true, passed: false, lastFailure: truncate(lastFailure, 3000) },
        // a resume starts with fresh attempts; the history stays for the prompt but no longer counts as "the same failure"
        implementState: { attempt: 0, lastFailure: truncate(lastFailure, 6000), attempts: attempts.slice(-8).map((a) => ({ ...a, failureSig: undefined })), lastGreenSha, dryRunSha } satisfies LoopState });
      // E13: the agent is stuck – one message with what failed, what it tried and the options
      return stuckResult(ctx, { step: "implement", failed: failureSummary(lastFailure || "tests or project checks"), tried: why });
    };
    /** B3: the first green attempt brings in the latest base and runs the FULL CI once (cheapest first) – a failure there is the next attempt's. */
    const earlyCi = async (i: number): Promise<string | undefined> => {
      const head = G.headSha(wt);
      lastGreenSha = head;
      // 3.5: workflow.localCi "quick" – no full CI here; GitHub's CI runs it on the PR
      if (localCiMode(ctx.settings) === "quick") return undefined;
      if (dryRunSha === head) return undefined;
      const r = await earlyCiRun(ctx, wt);
      if (r.ok) { dryRunSha = G.headSha(wt); lastGreenSha = dryRunSha; keepState(i - 1); return undefined; }
      return r.failure;
    };
    const done = (patch: Record<string, any>, note: string): StepResult => {
      ctx.save({ ...patch, implementState: null });
      return { status: "ok", note };
    };
    for (let i = first; i <= loops; i++) {
      // compact test / lint / diff tools: the agent sees failures with file:line, never a full log (§9.1.2). With a
      // temporary test database the agent gets its OWN one for this round (dropped right after); only when none can be
      // made does the plugin run the suite for it.
      const agentDb = testCmd ? await agentTestEnv(ctx, wt) : { ok: true, cleanup: () => {} };
      const safeOnly = !agentDb.ok;
      const compactProfile: CompactProfile = {
        testCommand: safeOnly ? undefined : testCmd, testFiles: profileOf(ctx.project).testFiles,
        lintCommands: ctx.project.conventions?.checks ?? [], base: ctx.task.data.baseSha, env: agentDb.env, taskId: ctx.task.id,
      };
      const unavailable = ctx.task.data.testsUnavailable;
      const prompt = [
        ticketBlock(ctx.task),
        designDocFor(ctx.task, "implement_test"),
        `## Plan\n${json(ctx.task.data.plan ?? { summary: "Make the minimal change the ticket asks for." })}`,
        ctx.task.data.findings ? `## Code Explorer findings (exact files and lines – open these directly, no need to search again)\n${findingsText(ctx.task.data.findings, ctx.project.id)}` : "",
        `## Project context\n${ctx.task.data.contextPack ?? ""}`,
        scopePrompt(scopeRules(ctx.task.id)),
        extraAgentCommands(ctx.project).length ? `## Repository tools you may run\n${extraAgentCommands(ctx.project).map((c) => `- ${c}`).join("\n")}\nFix lint / format problems with these. A new dependency is added only with the package manager (so its lock file is updated) – never by editing a lock file.` : "",
        feedbackBlock(ctx.task),
        (ctx.task.data.ciFailures ?? []).length ? `## Failing CI checks on GitHub – your change must make each of them pass (find the root cause; do not weaken or delete tests or checks)\n${ctx.task.data.ciFailures.map((x: string) => untrusted("ci-log", x)).join("\n\n")}` : "",
        unavailable
          ? `## Tests\nThe tests CANNOT run on this computer (${unavailable.reason}). Still add or update focused tests in the project's test structure, and check your change and the tests very carefully by reading the code. Do not try to run them.`
          : testCmd && safeOnly ? "## Tests\nAdd or update focused tests in the project's test structure. Do NOT run the test suite yourself: it needs a temporary database that I set up – I run the tests after your change and give you the output if they fail."
          : testCmd ? `## Test command\nRun the tests with the run_tests tool (pass the test files for your change). The command it runs: ${testCmd}` : "## Tests\nNo test command detected – add focused tests where the project has a test structure.",
        // B2: what every earlier attempt tried, not only the last failure
        historyBlock(attempts, 8000 - Math.min(6000, lastFailure.length)),
        resumed && i === first ? "## Continuing after an interruption\nThe folder has changes from an earlier run of this attempt that was interrupted – look at them (git status / git diff) and finish from there." : "",
        lastFailure ? `## Previous attempt failed – fix this\n${untrusted("test-output", truncate(lastFailure, 6000))}` : "",
      ].filter(Boolean).join("\n\n");
      ctx.save({ implementAttempt: i, implementLoops: loops });
      const before = G.headSha(wt);
      // a Python backend's tests need a temporary database the agent cannot set up – the plugin runs them instead
      let r: Awaited<ReturnType<typeof ctx.agent>>;
      try {
        r = await ctx.agent("implementer", prompt, { cwd: wt, allow: implementerAllow(safeOnly ? undefined : testCmd, extraAgentCommands(ctx.project)), maxTurns: turns, compact: compactProfile, softMaxTurns: true,
          ...(escalate ? { tier: "large" as const, effort: "high" as Effort } : {}) });
      } finally { agentDb.cleanup(); }
      if (escalate) audit("service", "build.escalated", ctx.task.id, { attempt: i, why: "the same failure twice in a row" });
      // B1: out of turns is not a crash – what it changed is kept (committed) and the next attempt continues from there
      if (r.outOfTurns) {
        if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) {
          try { commitWithConvention(ctx, wt, "work in progress"); } catch { /* a hook refused: the files stay for the next attempt */ }
        }
        const stat = diffStatSince(wt, before);
        const steps = Array.isArray(ctx.task.data.plan?.steps) ? ctx.task.data.plan.steps.map((s: any) => `- ${String(s)}`).join("\n") : "";
        audit("service", "build.out_of_turns", ctx.task.id, { attempt: i, turns });
        const stop = failed(i, `You ran out of turns before finishing – continue where you stopped (do not start again).\nWhat changed so far (git diff --stat):\n${stat || "(nothing committed yet)"}${steps ? `\nThis is still left – check which of the plan's steps are not done yet:\n${steps}` : ""}`, { before, summary: "ran out of turns before finishing", comparable: false });
        if (stop) return stop;
        continue;
      }
      const asked = normaliseQuestions(r.data?.questions, 3);
      if (asked.length) {
        // Keep the work done so far (committed in the task branch), then ask instead of guessing.
        if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) commitWithConvention(ctx, wt, String(r.data.commitSubject || r.data.summary || "work in progress").split("\n")[0]);
        if (clarifyRoundsLeft(ctx.task, ctx.settings) > 0) return { status: "need_info", questions: asked, context: `While implementing (attempt ${i} of ${loops})` };
        ctx.save({ assumptions: [...(ctx.task.data.assumptions ?? []), ...questionTexts(asked)] });
        lastFailure = `You asked:\n${questionTexts(asked).map((q) => `- ${q}`).join("\n")}\nNo more questions can be asked for this task – use your recommended (first) option for each, finish the change and mention the assumption in your summary.`;
        keepState(i);
        continue;
      }
      const summary = String(r.data?.summary ?? "");
      // E11: the team's git hook refused the commit – the agent fixes what the hook reports in the next round (never skipped)
      try { commitWithConvention(ctx, wt, String(r.data?.commitSubject || r.data?.summary || "implement change").split("\n")[0]); }
      catch (e: any) {
        const out = String(e?.message ?? e);
        if (!/hook|pre-commit|commit-msg|Failed|exit code/i.test(out)) throw e;
        audit("service", "build.hook_failed", ctx.task.id, { attempt: i, output: truncate(out, 400) });
        const stop = failed(i, `The repository's git hook refused the commit. Fix exactly what it reports (do not disable or skip the hook):\n${truncate(out.replace(/^git \S+ failed:\s*/i, ""), 4000)}`, { before, summary });
        if (stop) return stop;
        continue;
      }
      if (!G.changedFiles(wt, ctx.task.data.baseSha).length) { const stop = failed(i, "No files were changed.", { before, summary }); if (stop) return stop; continue; }
      // The team's lint / format / type checks are part of "done", just like the tests.
      const checks = await runChecks(ctx, wt);
      if (!checks.ok && !checks.needsPerson) { const stop = failed(i, `Project checks failed (fix them; follow the repository's lint/format rules):\n${checks.output}`, { before, summary }); if (stop) return stop; continue; }
      if (!testCmd) {
        const u = ctx.task.data.testsUnavailable;
        const ci = await earlyCi(i);
        if (ci) { const stop = failed(i, ci, { before, summary }); if (stop) return stop; continue; }
        return done({ implementation: r.data, tests: { ran: false, ...(u ? { unavailable: u.reason } : {}) }, checks: checks.ran }, u ? `not tested on this computer: ${u.reason}` : "no test command");
      }
      // 3.5 (quick): the change's tests and the guard tests near it – never the whole suite as a fallback
      const qFiles = localCiMode(ctx.settings) === "quick" ? quickTestFiles(ctx, wt, testCmd) : undefined;
      const t: Awaited<ReturnType<typeof runTests>> = !qFiles ? await runTests(ctx, testCmd, wt)
        : qFiles.length ? await runTests(ctx, testCmd, wt, qFiles, { noFallback: true })
        : { code: 0, output: "", scope: "no test file for the changed files – GitHub CI runs the suite on the PR" };
      let green: { flaky?: boolean; where?: string; scope?: string; preexisting?: number } | undefined = t.code === 0 ? { scope: t.scope, where: t.where } : undefined;
      let fresh = "";
      if (!green) {
        // The test command itself could not run here (missing Python, database or Docker…): that says nothing about the code.
        const env = t.envError ? `no safe test database – ${t.envError}` : environmentFailure(t.output);
        if (env && ctx.settings.workflow.untestedWork !== "pause") {
          markUntested(ctx, `the test command could not run here (${env})`, await environmentReport(ctx, true));
          return done({ implementation: r.data, tests: { ran: false, unavailable: ctx.task.data.testsUnavailable.reason }, checks: checks.ran }, `not tested on this computer: ${env}`);
        }
        // flaky check: re-run once before spending another AI round – only the test files that failed (19 Nov: re-running
        // all 14 files cost another 20 minutes); everything when the failures can't be read from the output
        const rerun = failedTestFiles(t.output, t.code, wt);
        const again = await runTests(ctx, testCmd, wt, rerun ?? qFiles, qFiles ? { noFallback: true } : {});
        if (again.code === 0) { green = { flaky: true, where: again.where }; noteFlaky(ctx, rerun); noteTestBaseline(ctx, { flaky: flakyIds(t.output, rerun) }); }
        else {
          // F4: failures the base commit has too are not this change's – they never cost an AI round
          const cmp = await compareTestsWithBase(ctx, testCmd, wt, again);
          if (cmp?.preexisting.length) noteTestBaseline(ctx, { preexisting: cmp.preexisting });
          if (cmp && !cmp.newOnes.length) green = { scope: t.scope, where: again.where, preexisting: cmp.preexisting.length };
          else if (cmp?.preexisting.length) fresh = `New failures (they pass on ${baseLabel(ctx)}; leave the others alone):\n${cmp.newOnes.slice(0, 20).join("\n")}\n\n`;
        }
      }
      if (green) {
        // B3: before the step is done, the latest base and the full CI once – lint / E2E problems surface here, not at
        // the final check
        const ci = await earlyCi(i);
        if (ci) { const stop = failed(i, ci, { before, summary }); if (stop) return stop; continue; }
        return green.flaky
          ? done({ implementation: r.data, tests: { ran: true, passed: true, attempts: i, flaky: true, where: green.where }, checks: checks.ran }, "tests passed on re-run (flaky)")
          : green.preexisting
            ? done({ implementation: r.data, tests: { ran: true, passed: true, attempts: i, scope: green.scope, where: green.where, preexisting: green.preexisting }, checks: checks.ran }, `tests pass except ${green.preexisting} that fail on ${baseLabel(ctx)} too (attempt ${i})`)
            : done({ implementation: r.data, tests: { ran: true, passed: true, attempts: i, scope: green.scope, where: green.where }, checks: checks.ran }, `tests passed (attempt ${i}, ${green.scope})`);
      }
      // only the failures with file:line (about 1.5 KB) when the output is recognised; else the failing section
      const c = compactOutput(t.output, t.code);
      const stop = failed(i, `${fresh}${c.failures.length ? c.text : truncate(failingSection(t.output), 4000)}`, { before, summary });
      if (stop) return stop;
    }
    return giveUp(`${loops} attempts to make the tests and checks pass`);
  },

  async reviews(ctx) {
    { const missing = needWorkspace(ctx); if (missing) return missing; }
    const wt = ctx.task.worktree!;
    const kinds: string[] = ctx.params.reviewers ?? ["code", "security", "qa"];
    const focus: Record<string, string> = {
      // 21 Nov (C1): the existing pieces found before planning are in the design document's Decisions
      code: "Focus: correctness, readability, adherence to project standards, unnecessary complexity. New code that duplicates an existing helper, component or endpoint listed in the design document (\"Existing code to reuse\") is a finding (major) – it should reuse or extend it. Silent no-op (major): an equality / \"same edit\" / dedupe short-circuit that ignores a field the request carries (a reason, notes, metadata) – quote the comparison and the ignored field. Unused path (major): new behaviour added on a route or handler that the callers in this diff or the contract do not use.",
      security: "Focus: input validation, authz, injection, secrets, unsafe data handling, money/PII handling.",
      qa: "Focus: are all acceptance criteria implemented and tested? Missing edge cases?",
      combined: "Check correctness, security and whether the ticket is fully implemented and tested.",
    };
    let pending = kinds;
    const rounds = ctx.settings.limits.reviewRounds;
    const results: Record<string, any> = {};
    let fixed = false;
    // the review's own fixes are code too: checks + tests run on them (and get fixed) before the step is done
    const settle = async (r: StepResult): Promise<StepResult> => {
      if (!fixed) return r;
      const g = await greenOrFix(ctx, wt, "After the review fixes");
      if (!g.ok && g.needsPerson) return r;                      // a person's check is asked about at the final check, before the PR
      if (!g.ok) return stuckResult(ctx, { step: "reviews", failed: failureSummary(g.failure), tried: `${g.rounds} fix rounds after the review fixes` });
      return r;
    };
    const leadTask = ctx.task.data.leadId ? getTask(ctx.task.data.leadId) : undefined;
    const untested = ctx.task.data.testsUnavailable
      ? `\n\n## The tests could NOT be run on this computer (${ctx.task.data.testsUnavailable.reason})\nNobody has executed this change. Check extra carefully, by reading, that the code and the new tests are correct (imports, names, types, edge cases); report anything that would fail at run time as a major issue.`
      : "";
    const contract = `${leadTask?.data.contract ? `\n\n## Contract with the other repositories (this repository's side must match it)\n${contractText(leadTask.data.contract)}` : ""}${untested}`;
    // 21 Nov (lessons): the reviewers see what earlier work in this repository taught (they do not get the context pack)
    const lessons = Knowledge.lessonsText(ctx.project);
    // F4: money held as a float in the diff goes to the code reviewer as findings to confirm (with their evidence)
    let money = "";
    try { const m = scanMoney(G.diffAgainst(wt, ctx.task.data.baseSha), wt, ctx.task.data.baseSha); if (m.findings.length) money = `\n\n## Money scan of the diff (confirm each; a major one must be fixed)\n${m.findings.slice(0, 15).map(numericFindingText).join("\n")}`; } catch { /* a scan never breaks the review */ }
    // 3.0: past the usual rounds the review goes on only while the blocking findings keep dropping (hard cap fixRounds)
    const progress = judgmentOn("progressRounds", ctx.settings);
    const maxRounds = progress ? Math.max(rounds, fixRoundsFor(ctx.settings)) : rounds;
    let lastBlocking = Number.POSITIVE_INFINITY;
    for (let round = 0; round <= maxRounds; round++) {
      const diff = truncate(G.diffAgainst(wt, ctx.task.data.baseSha), 30_000);
      const doc = designDocFor(ctx.task, "reviews");
      const out = await Promise.all(pending.map((k) => ctx.agent(`reviewer:${k}`,
        // 2.5 (A7): the part every reviewer shares first (cacheable across the parallel reviewers), its own focus last
        `${rulesBlock(ctx.project, 3000)}${lessons ? `\n\n${lessons}` : ""}\n\n${ticketBlock(ctx.task)}${doc ? `\n\n${doc}` : ""}\n\n## Acceptance criteria\n${json(ctx.task.data.requirements?.acceptanceCriteria ?? [])}\n\n## Plan\n${json(ctx.task.data.plan ?? {})}${contract}\n\n## Diff\n${untrusted("diff", diff)}\n\n## Your review focus\n${focus[k] ?? ""}${k === "code" ? money : ""}`)));
      pending.forEach((k, i) => (results[k] = out[i].data));
      // 21 Nov (lessons): the first round's findings are counted per repository; one that comes back on a 2nd ticket becomes a lesson
      if (round === 0) { try { noteReviewFindings(ctx.project, ctx.task.source_ref ?? ctx.task.id, Object.fromEntries(pending.map((k) => [k, results[k] ?? {}]))); } catch { /* best effort */ } }
      const asked = normaliseQuestions(pending.flatMap((k) => results[k].questions ?? []), 3);
      if (asked.length && clarifyRoundsLeft(ctx.task, ctx.settings) > 0) {
        ctx.save({ reviews: results });
        return { status: "need_info", questions: asked, context: "While reviewing the change" };
      }
      const failing = pending.filter((k) => !results[k].pass && results[k].issues.some((x: any) => x.severity !== "minor"));
      if (!failing.length) { ctx.save({ reviews: results, unresolvedIssues: [] }); return settle({ status: "ok", note: `${kinds.join(", ")} passed` }); }
      const blocking = failing.reduce((n, k) => n + results[k].issues.filter((x: any) => x.severity !== "minor").length, 0);
      if (round === maxRounds) break;
      if (round >= rounds && !(blocking < lastBlocking)) break;     // no progress past the usual rounds: stop, as before
      if (round >= rounds) liveLine(ctx, "reviews", `review round ${round + 2}: ${blocking} finding${blocking === 1 ? "" : "s"} left (was ${lastBlocking})`, undefined, true);
      lastBlocking = blocking;
      const issues = failing.flatMap((k) => results[k].issues.map((x: any) => ({ reviewer: k, ...x })));
      await ctx.agent("implementer", `${ticketBlock(ctx.task)}\n\n## Fix these review findings (keep the change minimal)\n${json(issues)}\n\n## Plan\n${json(ctx.task.data.plan ?? {})}`,
        // 21 Nov (B1): 60 turns ran out on real tickets; out of turns keeps what it fixed (committed below) instead of crashing the step
        { cwd: wt, allow: implementerAllow(isSafeTestsOnly(ctx) ? undefined : testCommandOf(ctx), extraAgentCommands(ctx.project)), maxTurns: FIX_TURNS, softMaxTurns: true });
      if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) { commitWithConvention(ctx, wt, "address review findings"); fixed = true; }
      pending = failing;
    }
    const unresolved = Object.entries(results).flatMap(([k, r]: any) => (r.pass ? [] : r.issues.map((x: any) => ({ reviewer: k, ...x }))));
    ctx.save({ reviews: results, unresolvedIssues: unresolved });
    // 1.3 F2: an open blocker / major no longer passes silently – it is a gap for criteria_verify (fix or accept, one
    // question) and the PR gate asks while it is open (policy/evidenceGate.ts), in auto mode too
    const severe = unresolved.filter((x: any) => x.severity === "blocker" || x.severity === "major").length;
    return settle({ status: "ok", note: severe ? `${severe} blocker/major review finding(s) remain – to fix or accept before the PR` : `${unresolved.length} minor review issue(s) remain – listed in the PR` });
  },

  async propose_memory(ctx) {
    { const missing = needWorkspace(ctx); if (missing) return missing; }
    const r = await ctx.agent("memory-keeper", [
      `## Task\n${ticketBlock(ctx.task)}`, `## Plan\n${json(ctx.task.data.plan ?? {})}`,
      `## Review findings\n${json(ctx.task.data.reviews ?? {})}`, feedbackBlock(ctx.task),
      `## Existing context\n${truncate(ctx.task.data.contextPack ?? "", 3000)}`,
    ].join("\n\n"));
    // Proposed facts are written to the local Handbook (.ai-workforce/knowledge, never committed into the PR) as unverified.
    const n = proposeFacts(ctx.project.local.path, r.data.facts ?? [], `${ctx.task.source_ref ?? ctx.task.id}`);
    for (const l of r.data.lessons ?? []) proposeFacts(ctx.project.local.path, [{ file: "standards", text: l }], `review of ${ctx.task.source_ref ?? ctx.task.id}`);
    ctx.save({ memory: r.data });
    return { status: "ok", note: `${n} facts, ${(r.data.lessons ?? []).length} lessons proposed` };
  },

  async prepublish(ctx) {
    { const missing = needWorkspace(ctx); if (missing) return missing; }
    const wt = ctx.task.worktree!;
    // the latest base in (a small conflict resolved by the coding agent – shared with the early CI run, B3)
    const based = await bringInLatestBase(ctx, wt);
    if (!based.ok) {
      const big = based.why.includes(BIG_CONFLICT);
      if (big) ctx.save({ baseConflictAsked: true });   // your "resume" now means: go ahead and resolve it
      const offer = big
        ? `Say "resume ${ctx.task.source_ref}" and I'll resolve it myself and run the tests – nothing is pushed before your PR approval. Or resolve it yourself in ${wt} first, then say "resume ${ctx.task.source_ref}".`
        : `Resolve in ${wt} and say "resume ${ctx.task.source_ref}".`;
      return { status: "pause", reason: `Conflicts with the latest ${based.baseBranch}${based.why ? ` (${based.why})` : ""}. ${offer}`, waitsFor: "user" };
    }
    // 2.7 (KAN-90): the final check already passed on exactly this code and this base (a restart, a resume, an upgrade)
    // – nothing runs again; the result and its warnings stand
    { const now = getTask(ctx.task.id) ?? ctx.task; const fc = now.data.finalChecks;
      if (!based.moved && fc?.passed && fc.head === G.headSha(wt) && fc.base && fc.base === now.data.baseSha && Array.isArray(now.data.prepublishWarnings)
        && !G.git(wt, ["status", "--porcelain", "--untracked-files=no"], { allowFail: true }).trim()) {
        audit("service", "prepublish.reused", ctx.task.id, { head: fc.head });
        return { status: "ok", note: `already passed on this code (${String(fc.at ?? "").slice(0, 16).replace("T", " ")}) – not run again${now.data.prepublishWarnings.length ? `; ${now.data.prepublishWarnings.join("; ")}` : ""}` };
      } }
    // 21 Nov (B1): a re-run after a restart on the same code and the same base does not redo the clean-up passes below
    const prep = ctx.task.data.prepublishPrep;
    const reuse = !based.moved && !!prep && prep.head === G.headSha(wt) && prep.base === ctx.task.data.baseSha;
    // your area rules (B20): a changed file they keep out is put back as it was before this work, and listed
    const outOfScope: ReturnType<typeof scopeViolations> = reuse ? (prep.outOfScope ?? []) : scopeViolations(G.changedFiles(wt, ctx.task.data.baseSha), scopeRules(ctx.task.id));
    if (!reuse && outOfScope.length) {
      for (const v of outOfScope) {
        const existed = G.git(wt, ["ls-tree", "--name-only", ctx.task.data.baseSha, "--", v.file], { allowFail: true }).trim() !== "";
        if (existed) G.git(wt, ["checkout", ctx.task.data.baseSha, "--", v.file], { allowFail: true });
        else G.git(wt, ["rm", "-q", "-f", "--", v.file], { allowFail: true });
      }
      if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) commitWithConvention(ctx, wt, "keep files outside the agreed scope unchanged", "chore");
      ctx.save({ scopeReverted: outOfScope });
      audit("service", "scope.reverted", ctx.task.id, { files: outOfScope });
    }
    // R-STD: scratch / debug scripts, logs, local .env files, coverage output and tests outside the team's test layout
    // never go into the PR – taken out of the change (the work itself stays) and listed in the result
    const stray: ReturnType<typeof strayFiles> = reuse ? (prep.stray ?? []) : strayFiles(ctx, wt);
    if (!reuse && stray.length) {
      for (const f of stray) G.git(wt, ["rm", "-q", "-f", "--cached", "--", f.file], { allowFail: true });
      if (G.git(wt, ["diff", "--cached", "--name-only"], { allowFail: true }).trim()) {
        const key = jiraKey(ctx.task) || "";
        G.git(wt, ["commit", "-q", "-m", commitMessageFor(ctx.project.conventions, key, "chore", "remove files that do not belong in the change", stray.map((x) => x.file))], { allowFail: true });
      }
      for (const f of stray) { try { fs.rmSync(path.join(wt, f.file), { force: true }); } catch { /* gone */ } }
      ctx.save({ strayRemoved: stray });
      audit("service", "standards.stray_removed", ctx.task.id, { files: stray });
    }
    // R-STD / E6: new or changed public functions without the doc comment the team writes – one short pass
    const docRules = ctx.project.conventions?.standards?.docstrings ?? [];
    const noDocs = docRules.length && !ctx.task.data.docstringPass ? missingDocstrings(wt, G.diffAgainst(wt, ctx.task.data.baseSha), docRules) : [];
    if (noDocs.length) {
      ctx.save({ docstringPass: { at: new Date().toISOString(), items: noDocs.slice(0, 30) } });
      await ctx.agent("implementer", [
        "Add the missing doc comments ONLY – change no code, no behaviour, no formatting elsewhere. Do not commit.",
        docRules.map((r) => `${docstringLine(r)}${r.example ? `\nExample from this repository:\n${r.example}` : ""}`).join("\n\n"),
        `## Public functions and classes without one\n${noDocs.slice(0, 30).map((d) => `- ${d.file}:${d.line} ${d.name}`).join("\n")}`,
      ].join("\n\n"), { cwd: wt, allow: ["Read", "Edit", "Grep", "Glob"], maxTurns: 15, tier: "small" } as any).catch(() => undefined);
      if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) commitWithConvention(ctx, wt, "add doc comments to new public functions", "docs");
    }
    if (!reuse) ctx.save({ prepublishPrep: { head: G.headSha(wt), base: ctx.task.data.baseSha, outOfScope, stray, at: new Date().toISOString() } });
    const diff = G.diffAgainst(wt, ctx.task.data.baseSha);
    const marks = attributionInDiff(diff, { allowNames: productNamesAllowed(ctx, wt) });
    if (marks.length) return { status: "fail", reason: `Hard rule: the change mentions Claude/AI authorship – ${marks.slice(0, 5).map((m) => `${m.file}: "${m.line}"`).join("; ")}` };
    const log = G.git(wt, ["log", "--format=%an <%ae>%n%B", `${ctx.task.data.baseSha}..HEAD`], { allowFail: true });
    if (attributionHits(log).length) return { status: "fail", reason: `Hard rule: a commit message or author mentions Claude/AI (${attributionHits(log).join(", ")})` };
    const secrets = scanDiff(diff);
    if (secrets.length) return { status: "fail", reason: `Possible secrets in the change: ${secrets.map((s) => `${s.rule} in ${s.file}`).join(", ")}` };
    // F4: money held as a float – major (an unresolved finding) when the repo already keeps money exactly, else a warning
    const money = scanMoney(diff, wt, ctx.task.data.baseSha);
    ctx.save({ scans: { ...(ctx.task.data.scans ?? {}), numeric: money.findings.map(({ file, line, detail, severity }) => ({ file, line, detail, severity })) } });
    { const majors = money.findings.filter((f) => f.severity === "major");
      const others = (ctx.task.data.unresolvedIssues ?? []).filter((x: any) => x?.reviewer !== "money-scan");
      if (majors.length || others.length !== (ctx.task.data.unresolvedIssues ?? []).length) ctx.save({ unresolvedIssues: [...others, ...majors.map((f) => ({ reviewer: "money-scan", severity: "major", file: `${f.file}:${f.line}`, description: f.detail }))] }); }
    const stat = G.diffStat(wt, ctx.task.data.baseSha);
    const files = G.changedFiles(wt, ctx.task.data.baseSha);
    const protectedHits = policyProtectedHits(files);
    const warnings: string[] = [];
    if (money.findings.length) {
      const list = money.findings.slice(0, 5).map((f) => `${f.file}:${f.line} (${f.detail.split(": `")[0]})`).join("; ");
      warnings.push(money.convention
        ? `Money stored as a float (${money.findings.length}) – the repo keeps money exactly (${money.convention}): ${list}`
        : `Money stored as a float (${money.findings.length}) – worth a look: ${list}`);
    }
    // E9: a very large change – suggest splitting it along the plan's parts (one PR each is easier to review)
    if (stat.added + stat.removed > ctx.settings.limits.maxDiffLines) {
      const parts = (ctx.task.data.plan?.steps ?? []).filter((s: string) => /^Part \d+/i.test(String(s))).length;
      warnings.push(`Large change: ${stat.added + stat.removed} lines in ${stat.files} files – consider splitting it${parts > 1 ? ` into the plan's ${parts} parts` : " into smaller PRs"} (say "reject KAN-x split it" and I'll do one part per PR)`.replace("KAN-x", ctx.task.source_ref ?? "it"));
    }
    if (protectedHits.length) warnings.push(`Touches protected paths: ${protectedHits.join(", ")}`);
    // 3.3 (D3): the latest base brought a migration with the same parent as this work's – two heads, `upgrade head` fails.
    // Re-chained here (our migration builds on the base's newest), before the tests run – not found by a failing CI job
    // and a fix round afterwards (KAN-127: ~12 minutes). Anything less simple goes to the fix rounds below as before.
    try {
      const M = await import("./migrationHeads.js");
      const clash = M.migrationClash(wt, G.changedFiles(wt, ctx.task.data.baseSha));
      if (clash) {
        const file = M.rechainMigration(wt, clash);
        audit("service", "prepublish.migration_heads", ctx.task.id, { ours: clash.ours.map((m) => m.file), theirs: clash.theirs.map((m) => m.file), rechained: file ?? null });
        if (file) {
          commitWithConvention(ctx, wt, `build the migration on the latest base (${clash.theirs[0].rev})`, "fix");
          warnings.push(`Migration ${file} now builds on ${clash.theirs[0].file} (it arrived on the base while this work was built) – one migration line again`);
        }
      }
    } catch (e: any) { logger.warn("migration heads check failed", { error: e?.message }); }
    // the final checks + tests on the rebased change; red is FIXED by the coding agent (up to 2 rounds), never a failed
    // ticket on the first try (19 Nov: KAN-54 failed on one missing space, KAN-58 on a test added after the review).
    // A flaky test is noted in the PR, never "fixed" (E3).
    const finalCheck = "Final check before the PR" + (localCiMode(ctx.settings) === "quick"
      ? " (after bringing in the latest base): lint / format / types, the change's tests and the guard tests – the full CI runs on GitHub"
      : " (after rebasing on the latest base): the CI checks and the WHOLE test suite");
    // 23 Nov: a CI job whose LOCAL imitation is broken on this computer (e.g. a port clash with a local database) but whose
    // real steps were run by hand and passed can be left to GitHub's CI for this item – explicit, recorded, named in the PR
    const handVerified: { job: string; why: string; by: string; at: string }[] = Array.isArray(ctx.task.data.ciVerifiedByHand) ? ctx.task.data.ciVerifiedByHand : [];
    for (const h of handVerified) warnings.push(`CI check "${h.job}" was not imitated locally – ${h.why} (run by hand by ${h.by}, ${h.at.slice(0, 16).replace("T", " ")}); GitHub's CI runs it on the PR.`);
    let g = await greenOrFix(ctx, wt, finalCheck, fixRoundsFor(ctx.settings), true, handVerified.map((h) => h.job));
    // a recorded-results check (eval / replay) that the PLAN named, whose new results only ADD to the old ones (no
    // pass/fail change) and that the repository accepts with one command of its own: it does not stop the work – the PR
    // approval message explains it and approving the PR re-records them (20 Nov). Anything else stops and asks.
    const withPr: string[] = [];
    for (let n = 0; !g.ok && g.needsPerson && n < 3; n++) {
      const P = await import("./personCheck.js");
      const check = g.needsPerson;
      if (!P.acceptFor(ctx.task.id, check) && P.plannedRecordedCheck(ctx.task.id, check)) {
        const info = await P.explainPersonCheck(ctx, { check, output: g.personOutput ?? g.failure, report: g.personReport, cwd: wt, head: G.headSha(wt) });
        if (P.acceptableWithPr(info)) {
          ctx.save({ acceptWithPr: { check, command: info.acceptCommand }, acceptWithPrDone: null });
          warnings.push(`Recorded results "${check}" change as planned: ${truncate(info.summary, 500)} – no pass/fail result changed, only additions. Approving this PR also re-records them with the repository's own \`${info.acceptCommand}\` (committed in the PR). Reject if those results are not what you want.`);
          withPr.push(check);
          g = await greenOrFix(ctx, wt, finalCheck, fixRoundsFor(ctx.settings), true, withPr);   // every OTHER check must still pass
          continue;
        }
      }
      const pc = await personCheckStop(ctx, wt, g, "Before the PR");
      if (!pc.accepted) return pc.result;
      g = await greenOrFix(ctx, wt, finalCheck, fixRoundsFor(ctx.settings), true, withPr);
    }
    if (!g.ok && g.needsPerson) return (await personCheckStop(ctx, wt, g, "Before the PR")).result!;
    if (!withPr.length && ctx.task.data.acceptWithPr) ctx.save({ acceptWithPr: null });
    if (!g.ok) return stuckResult(ctx, { step: "prepublish", failed: failureSummary(g.failure), tried: `${g.rounds} fix rounds on the final checks and tests` });
    if (g.untested) {
      if (ctx.settings.workflow.untestedWork === "pause") return { status: "pause", reason: `Blocked: environment. The test command could not run here (${g.untested})` };
      markUntested(ctx, `the test command could not run here (${g.untested})`);
    }
    if (g.flaky) { ctx.save({ tests: { ...(ctx.task.data.tests ?? {}), flaky: true } }); warnings.push("A test failed once and passed on the re-run (flaky) – worth a look, not changed by me"); }
    for (const p of g.preexisting ?? []) warnings.push(`Already failing on the base branch, not caused by this change: ${p}`);
    if (g.rounds) warnings.push(`The final checks needed ${g.rounds} fix round${g.rounds > 1 ? "s" : ""} – fixed and re-tested before the PR`);
    // 3.5 (quick): what this computer checked, and what GitHub's CI runs on the PR (watched; a red result is fixed from its log)
    if (localCiMode(ctx.settings) === "quick" && (g as any).githubOnly?.length) warnings.push(`Full CI runs on GitHub after the PR (checked here: lint / format / types, the change's tests and the guard tests): ${[...new Set((g as any).githubOnly as string[])].join(", ")}`);
    else { const { ciNotCheckedLocally, detectCiPipeline } = await import("../brain/ciPipeline.js"); const notHere = [...ciNotCheckedLocally(detectCiPipeline(wt) ?? ctx.project.conventions?.ci, prChangedFiles(ctx, wt)), ...(g.notRun ?? [])];
      if (notHere.length) warnings.push(`CI checks not run on this computer (secrets or scans – watched on the PR; the change's secrets are checked by the built-in scanner): ${[...new Set(notHere)].join(", ")}`); }
    { const hb = ctx.task.data.baseHookBypass; if (hb) warnings.push(`The repo's commit hook (${(hb.hooks ?? []).join(", ") || "pre-commit"}) flagged only files that came from the base branch unchanged (${(hb.files ?? []).slice(0, 3).join(", ")}) – the merge was committed without the local hooks; GitHub CI still checks the PR`); }
    if (ctx.task.data.testsUnavailable) warnings.push(`Not tested on this computer: ${ctx.task.data.testsUnavailable.reason}`);
    if (stray.length) warnings.push(`Left out of the PR: ${stray.map((x) => `${x.file} (${x.why})`).join("; ")}`);
    if (outOfScope.length) warnings.push(`Put back as they were (outside your rules): ${outOfScope.map((v) => `${v.file} – ${v.why}`).join("; ")}`);
    // 1.3 F5: what the self-review found did not run (the tests-not-run line above already says that part)
    { const nt: string[] = (ctx.task.data.selfReview?.notTested ?? []).filter((x: string) => !(ctx.task.data.testsUnavailable && /could not run on this computer/.test(x)));
      if (nt.length) warnings.push(`Not tested: ${nt.join("; ")}`); }
    // 2.2 (B1): what the final checks PROVED – the PR checklist is ticked from this (the Claude path has no earlier record)
    ctx.save({ finalChecks: { passed: true, head: G.headSha(wt), base: (getTask(ctx.task.id) ?? ctx.task).data.baseSha, checks: g.ran ?? [], tests: g.untested ? "not run" : "passed", scope: "full suite vs base", flaky: !!g.flaky,
      preexisting: g.preexisting ?? [], notRun: g.notRun ?? [], at: new Date().toISOString() },
      scans: { ...(getTask(ctx.task.id)?.data.scans ?? {}), secrets: "clean", attribution: "clean" } });
    // 2.4 (bug): the PR text, the integration check and Teams read data.tests – on the Claude path it was never set, so a
    // passing full suite showed as "no test command". The final check's result is the test result.
    if (!g.untested && !getTask(ctx.task.id)?.data.testsUnavailable) {
      const prev = getTask(ctx.task.id)?.data.tests ?? {};
      ctx.save({ tests: { ...prev, ran: true, passed: true, attempts: prev.attempts ?? (g.rounds ?? 0) + 1, scope: "full suite vs base", flaky: !!g.flaky || !!prev.flaky, ...(g.preexisting?.length ? { preexisting: g.preexisting.length } : {}) } });
    }
    ctx.save({ diffStat: g.rounds ? G.diffStat(wt, ctx.task.data.baseSha) : stat, changedFiles: g.rounds ? G.changedFiles(wt, ctx.task.data.baseSha) : files, prepublishWarnings: warnings });
    return { status: "ok", note: warnings.join("; ") || "clean" };
  },

  async report(ctx) {
    // 19 Nov: screenshots are taken AFTER you approve raising the PR (the publish step, before anything is pushed) – not
    // here: no work on screenshots for a change you might still reject. The approval message says so.
    // 2.8 (30 Nov): with previewBeforeApproval (default) they are taken BEFORE the question and sent with it (preview step)
    if (isFrontendProject(ctx.project)) {
      const { webApp } = await import("./screenshots.js");
      const w = !webApp(ctx.project)
        ? "No screenshots in the PR – the repository has no Playwright set-up (set screenshots.startCommand for this project to enable them)"
        : ctx.settings.workflow.previewBeforeApproval === false
          ? "Screenshots (only those that prove the acceptance criteria) are taken after you approve – before the PR is raised, never without them"
          : "Screenshots (only those that prove the acceptance criteria) are taken before I ask you about the PR and come with that question – the PR uses the same ones";
      if (!(ctx.task.data.prepublishWarnings ?? []).includes(w)) ctx.save({ prepublishWarnings: [...(ctx.task.data.prepublishWarnings ?? []), w] });
    }
    const d = ctx.task.data;
    const template = prTemplateText(ctx.project);
    // 2.6 (C1, P8): a Claude-led repository has no plan / implementation record of its own – the ticket session's result,
    // its evidence per criterion, the design document and this repository's final checks tell the story instead
    const leadT = d.leadId ? getTask(String(d.leadId)) : undefined;
    const lr = leadT?.data?.leadResult;
    const story = [
      lr?.summary ? `## What the ticket session built (its own summary)\n${truncate(String(lr.summary), 2000)}` : "",
      (lr?.criteria ?? []).length ? `## Each acceptance criterion and its evidence\n${(lr.criteria as any[]).map((c) => `- ${c.criterion}: ${c.evidence}`).join("\n")}` : "",
      (lr?.gaps ?? []).length ? `## Gaps the session reported\n${(lr.gaps as string[]).map((g) => `- ${g}`).join("\n")}` : "",
      designDocFor(ctx.task, "report"),
      d.finalChecks ? `## Final checks in this repository\n${json(d.finalChecks)}` : "",
    ].filter(Boolean).join("\n\n");
    const r = await ctx.agent("reporter", [
      template ? `## The team's PR template – the body MUST follow it: keep every heading and checkbox, fill each section. Leave EVERY checkbox as "- [ ]" – the system ticks them from the recorded proof\n${template}` : "",
      ticketBlock(ctx.task), story, `## Plan\n${json(d.plan ?? {})}`, `## Implementation\n${json(d.implementation ?? {})}`,
      `## Tests\n${json(d.tests ?? {})}`, `## Reviews\n${json(d.reviews ?? {})}`, `## Changed files\n${(d.changedFiles ?? []).join("\n")}`,
      reportDiff(ctx),
    ].filter(Boolean).join("\n\n"));
    const reviewLine = Object.entries(d.reviews ?? {}).map(([k, v]: any) => `${k} ${v.pass ? "OK" : "issues"}`).join(", ");
    const checksLine = (d.checks ?? []).length ? `**Project checks:** ${d.checks.join(" · ")} – passed` : "";
    // 1.3 F2: each acceptance criterion with its status and evidence, and the gaps you accepted
    const criteriaMd = (await import("./steps/criteriaVerify.js")).criteriaReportMarkdown(d);
    const appendix = [
      "", "---",
      ctx.task.source === "chat" && d.agreedRequirements ? `**Requirements (agreed before implementation):**\n${requirementsMarkdown(d.agreedRequirements)}` : `**Ticket:** ${d.ticket?.url ?? ctx.task.source_ref ?? ""}`,
      `**Tests:** ${d.testsUnavailable ? `not run locally (${d.testsUnavailable.reason}) – please make sure CI passes before merging` : d.tests?.ran ? (d.tests.passed ? `passed (attempts: ${d.tests.attempts}${d.tests.flaky ? ", flaky test detected" : ""})${d.tests.scope?.startsWith("targeted") ? ` – locally the ${d.tests.scope.replace(/^targeted: /, "")} ran; the full suite runs in CI` : ""}${d.tests.where ? `; tested on ${d.tests.where}` : ""}` : "FAILING") : "no test command"}`,
      `**Reviews:** ${reviewLine || "n/a"}`,
      checksLine,
      d.unresolvedIssues?.length ? `**Unresolved review findings:**\n${d.unresolvedIssues.map((x: any) => `- [${x.reviewer}/${x.severity}] ${x.file}: ${x.description}`).join("\n")}` : "",
      criteriaMd,
      d.prepublishWarnings?.length ? `**Warnings:** ${d.prepublishWarnings.join("; ")}` : "",
      d.designFrameChoice?.how === "auto-none" ? "**Design:** no Figma frame matched this ticket surely – auto mode did not guess one; the UI follows the existing screens' patterns." : "",
      (d.plan?.outsideWork ?? []).length ? `**Outside this repository (for a person):**\n${d.plan.outsideWork.map((x: string) => `- ${x}`).join("\n")}` : "",
      (d.targets ?? []).length > 1 ? `**Multi-repo change:** ${d.targets.join(" + ")} (Jira ${jiraKey(ctx.task)})` : "",
      dependencyFiles(d.changedFiles ?? []).length ? `**Dependencies:** ${(() => { const added = addedDependencies(reportDiffRaw(ctx)); return added.length ? `added ${added.join(", ")}` : "changed"; })()} (${dependencyFiles(d.changedFiles ?? []).join(", ")})` : "",
      `**Change size:** ${d.diffStat ? `${d.diffStat.files} files, +${d.diffStat.added}/-${d.diffStat.removed}` : "n/a"}`,
    ].filter((x) => x !== "").join("\n");
    // Only real Jira keys prefix the PR title; a chat request's TASK-n id means nothing to reviewers.
    const key = ctx.task.source === "jira" ? jiraKey(ctx.task) : "";
    // the reporter sometimes starts the title with the key already ("KAN-52: KAN-52: …" otherwise)
    const bare = String(r.data.title ?? "").replace(key ? new RegExp(`^\\s*\\[?${key}\\]?\\s*[:\\-–]?\\s*`, "i") : /^$/, "");
    const title = stripAttribution(`${key ? `${key}: ` : ""}${bare}`).slice(0, 120);
    // 1.3 F5: the ticket's self-review lines (a part's PR gets its lead's when the PRs are raised – publish_parts)
    const withReview = (b: string) => (ctx.task.kind === "part" || ctx.task.data.leadId ? b : selfReviewAppendix(b, ctx.task));
    let body = stripAttribution(withReview(`${r.data.body}\n${appendix}`));
    // 2.2 (B): the template's checkboxes are ticked by code from the proof – never by the model's guess
    try {
      const PC = await import("./prChecklist.js");
      const lines = PC.checklistLines(body);
      if (lines.length) {
        const lead = ctx.task.data.leadId ? getTask(ctx.task.data.leadId) : undefined;
        const ask = ctx.settings.models.provider === "mock" ? undefined : async (unknown: string[], keys: string[]) => {
          const { getRunner } = await import("../agents/runner.js");
          const res = await getRunner().run({
            agent: "checklist-mapper", tier: "small", effort: "low", maxTurns: 1, tools: [],
            system: "You map PR checklist lines to the evidence key that proves each line. Use ONLY the given keys; \"none\" when no automated step can prove the line. Never invent keys.",
            prompt: `Evidence keys: ${keys.join(", ")}\n\nLines:\n${unknown.map((l) => `- ${l}`).join("\n")}`,
            schema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { line: { type: "string" }, key: { type: "string" } }, required: ["line", "key"] } } }, required: ["items"] },
          } as any);
          try { (await import("./tasks.js")).addUsage(ctx.task.id, (res.tokensIn ?? 0) + (res.tokensOut ?? 0), res.costUsd ?? 0); } catch { /* usage is best effort */ }
          return Object.fromEntries(((res.data?.items ?? []) as any[]).map((x) => [String(x.line).replace(/^-\s*/, ""), String(x.key)]));
        };
        const map = await PC.mapChecklist(ctx.project.id, lines, ask);
        body = PC.fillChecklist(body, map, PC.evidenceFor(getTask(ctx.task.id) ?? ctx.task, lead)).body;
      }
    } catch (e: any) { logger.warn("PR checklist could not be filled – boxes left as written", { error: e.message }); }
    const file = path.join(reportsDir(ctx.project.id), `${ctx.task.source_ref ?? ctx.task.id}.md`);
    fs.writeFileSync(file, `# ${title}\n\n${body}\n`);
    ctx.save({ report: { title, body, file } });
    return { status: "ok" };
  },

  /**
   * 2.8 (30 Nov): BEFORE the "raise the PR?" question – each frontend repository's screenshots (live app; the sign-in
   * follows your reply: SSO, keys, or "use test data"), then the PDF report with them. Both go out WITH the question and
   * the PR reuses them (captureScreenshots reuses a capture of the same commit). previewBeforeApproval: false → nothing
   * here, the old order (screenshots after your approval, PDF after the PR).
   */
  async preview(ctx) {
    if (ctx.settings.workflow.previewBeforeApproval === false) return { status: "ok", note: "screenshots and report after your approval (setting)" };
    const lead = ctx.task.playbook === "dev-lead" || ctx.task.playbook === "dev-claude";
    const { screenshotsForPr } = await import("./screenshots.js");
    const done: string[] = [];
    if (lead) {
      for (const p of partsOf(ctx.task.id).filter((x) => x.state !== "CANCELLED" && x.worktree && fs.existsSync(x.worktree))) {
        const project = getProject(p.project_id);
        if (!project) continue;
        recordActivity(ctx.task.id, "lead", "preview", `taking screenshots of ${p.project_id}`);
        const wait = await screenshotsForPr(ctx, p, project, "before");
        if (wait) return wait;
        if (getTask(p.id)?.data.screenshots?.taken) done.push(p.project_id);
      }
    } else if (ctx.task.worktree && fs.existsSync(ctx.task.worktree)) {
      recordActivity(ctx.task.id, "lead", "preview", "taking screenshots");
      const wait = await screenshotsForPr(ctx, undefined, undefined, "before");
      if (wait) return wait;
      if (getTask(ctx.task.id)?.data.screenshots?.taken) done.push(ctx.project.id);
    }
    let report = "";
    if (ctx.settings.workflow.ticketReport !== false) {
      recordActivity(ctx.task.id, "lead", "preview", "writing the PDF report");
      try {
        const { deliverTicketReport } = await import("../report/ticketReport.js");
        const r = await deliverTicketReport(ctx, `report-preview:${ctx.task.id}:${ctx.task.run_no}`, { quiet: true });
        report = r.pdf ? "PDF report" : "report";
      } catch (e: any) { logger.warn("preview report failed – the question goes out without it", { task: ctx.task.id, error: e?.message }); }
    }
    return { status: "ok", note: [done.length ? `screenshots: ${done.join(", ")}` : "", report].filter(Boolean).join("; ") || "nothing to preview" };
  },

  async request_approval(ctx) {
    const action = ctx.params.action ?? "create_pr";
    const d = ctx.task.data;
    const existing = latestApproval(ctx.task.id, action);
    // an approval is only reused while it still fits the code it was given for (D6: changed since → ask again)
    if (existing && existing.action === action && existing.state === "approved") {
      const fits = !ctx.task.worktree || !existing.head_sha || verifyBinding(existing, ctx.task.worktree).ok;
      if (fits) return { status: "ok", note: "already approved" };
      ctx.save({ reapprove: "The code changed after you approved it" });
    }
    if (ctx.task.playbook === "dev-lead" || ctx.task.playbook === "dev-claude") return requestLeadApproval(ctx);
    const wt = ctx.task.worktree;
    const binding = wt && d.baseSha
      ? { repo: ctx.project.github?.repo, branch: ctx.task.branch ?? undefined, baseSha: d.baseSha, headSha: G.headSha(wt), diffHash: G.diffHash(wt, d.baseSha) }
      : {};
    const ap = requestApproval(ctx.task.id, action, binding);
    let autoAsk = "";
    if (action === "create_pr") {
      // F2 + rails: a directive or your settings may skip the PR approval; protected paths always ask; rails refuse
      const files = wt && d.baseSha ? G.changedFiles(wt, d.baseSha) : (d.changedFiles ?? []);
      const g = canCreatePr(ctx.task.id, { branch: ctx.task.branch ?? undefined, base: ctx.project.github?.baseBranch, files,
        secrets: wt && d.baseSha ? scanDiff(G.diffAgainst(wt, d.baseSha)) : 0 }, { settings: ctx.settings, project: ctx.project });
      if (g.verdict === "deny") return { status: "fail", reason: g.reason };
      // 1.3 F2: a rule or setting that skips the PR approval does not skip open evidence (unproven criteria, gaps, majors)
      const openEvidence = prEvidenceBlockers(getTask(ctx.task.id)?.data ?? d, ctx.settings);
      if (g.verdict === "allow" && !openEvidence.length) {
        approveByPolicy(ap.id, g.rule ?? "pr_approval");
        return { status: "ok", note: g.by === "directive" ? "PR approval skipped by your rule" : g.by === "settings" ? "PR approval skipped by your settings" : g.reason };
      }
      // 21 Nov (Phase D): auto mode raises the PR itself – protected paths and destructive migrations still ask
      const auto = decideGate("pr", ctx.task, { settings: ctx.settings, project: ctx.project, rail: g, diff: wt && d.baseSha ? G.diffAgainst(wt, d.baseSha) : undefined });
      // 1.3 F5: blockers in the self-review – auto mode asks you instead of raising the PR
      const held = reviewHold(getTask(ctx.task.id) ?? ctx.task);
      if (auto.auto && auto.proceed && held?.verdict === "blocked") { auto.proceed = false; auto.why = `the self-review found ${held.blockers} blocker${held.blockers === 1 ? "" : "s"}`; }
      if (auto.auto && auto.proceed) {
        approveByPolicy(ap.id, "auto_mode");
        await recordAutoDecision(ctx.task, "pr", auto.why, { approvalId: ap.id, action: "create_pr", what: "raising the PR", sha: binding.headSha });
        return { status: "ok", note: "PR approved by auto mode" };
      }
      if (isAutoMode(ctx.task, { settings: ctx.settings, project: ctx.project })) autoAsk = `🤖 Auto mode asks you because ${auto.why}.`;
      else if (openEvidence.length) autoAsk = `⚠️ Still open: ${openEvidence.join("; ")}.`;
    }
    const facts: [string, string][] = [];
    if (d.diffStat) facts.push(["Changes", `${d.diffStat.files} files, +${d.diffStat.added}/-${d.diffStat.removed}`]);
    if (d.tests) facts.push(["Tests", d.testsUnavailable ? "NOT run locally" : d.tests.ran ? (d.tests.passed ? "passed" : "failing") : "none"]);
    // 3.7: a Claude-led ticket stores the independent checkers' verdicts as a list – the latest verdict of each, with its commit
    if (Array.isArray(d.verifyReviews)) {
      const latest = new Map<string, any>();
      for (const r of d.verifyReviews) if (r?.checker) latest.set(r.checker, r);
      if (latest.size) facts.push(["Independent checks", [...latest.values()].map((r) => `${r.checker} ${r.verdict === "pass" ? "pass" : "FAIL"}${(r.findings ?? []).length ? ` (${r.findings.length} finding${r.findings.length === 1 ? "" : "s"})` : ""}`).join(", ")]);
    }
    if (d.reviews && !Array.isArray(d.reviews)) facts.push(["Reviews", Object.entries(d.reviews).map(([k, v]: any) => `${k} ${v.pass ? "OK" : "issues"}`).join(", ")]);
    // 3.7: what you accepted on the way is named at the PR question, never hidden
    if (isPartsLead(ctx.task)) {
      const ps = partsOf(ctx.task.id);
      const tests = ps.map((p) => { const t = p.data.leadCi?.tests; return t ? `${p.project_id} ${t.passed} passed / ${t.failed} failed (runner report, quick CI)` : p.data.leadCi ? `${p.project_id} exit code only (quick CI)` : ""; }).filter(Boolean);
      if (tests.length) facts.push(["Local tests", `${tests.join("; ")} – the full CI runs on GitHub`]);
      const acc: string[] = [];
      for (const r of (Array.isArray(d.rtmAccepted) ? d.rtmAccepted : [])) acc.push(`left out ${r.row}`);
      if (d.verifyAccepted?.findings?.length) acc.push(`${d.verifyAccepted.findings.length} checker finding(s)`);
      if (d.integrationAccepted?.issues?.length) acc.push(`${d.integrationAccepted.issues.length} integration issue(s)`);
      for (const p of ps) if (p.data.designAccepted?.blockers?.length) acc.push(`${p.data.designAccepted.blockers.length} design difference(s) in ${p.project_id}`);
      if (acc.length) facts.push(["Accepted by you", acc.join("; ")]);
      // 3.8 (C3): findings the independent judge found mistaken, and (A2) sources not read – shown, never hidden
      const dis = (d.verifyDismissed ?? []) as { checker?: string; description?: string; why?: string }[];
      if (dis.length) facts.push(["Dismissed by the judge", dis.slice(0, 5).map((f) => `${f.checker}: ${String(f.description ?? "").slice(0, 100)} (${String(f.why ?? "").slice(0, 100)})`).join("; ")]);
      try { const SL = await import("./sourceLedger.js"); const sk = SL.skippedSources(ctx.task.id); if (sk.length) facts.push(["Sources not read", sk.map((x) => `${x.id} – ${x.why}`).join("; ")]); } catch { /* none */ }
      // 3.9 (T9): the links and files you sent in Teams, each with whether it was read
      try { const UI = await import("./userInputs.js"); const line = UI.inputsLine(ctx.task.id); if (line) facts.push(["Your inputs", line.replace(/^Your links: /, "")]); } catch { /* none */ }
    }
    // 3.7 (G-34): other open tickets in the same area – migration clashes, merge conflicts and the merge order
    if (action === "create_pr" && v37On("siblings", ctx.settings)) {
      try {
        const SB = await import("./siblings.js");
        const r = SB.siblingReport(getTask(ctx.task.id) ?? ctx.task);
        if (r.migrations.length) facts.push(["Migration clash", r.migrations.map((m) => `${m.ours} vs ${m.sibling}'s ${m.theirs} (${m.why})`).join("; ")]);
        if (r.conflicts.length) facts.push(["Conflicts with", r.conflicts.map((c) => `${c.sibling}: ${c.files.length} file(s) (${c.files.slice(0, 4).join(", ")})`).join("; ")]);
        if (r.order.length > 1) facts.push(["Merge order", r.order.join(" → ")]);
        ctx.save({ siblings: { at: new Date().toISOString(), refs: r.siblings.map((s) => s.ref), migrations: r.migrations, conflicts: r.conflicts, order: r.order } });
      } catch { /* the sibling check never blocks the question */ }
    }
    if (binding.headSha) facts.push(["Commit", binding.headSha.slice(0, 7)]);
    if (d.unresolvedIssues?.length) facts.push(["Needs attention", `${d.unresolvedIssues.length} unresolved review findings`]);
    const hold = action === "create_pr" ? reviewHold(getTask(ctx.task.id) ?? ctx.task) : undefined;
    // 1.3 F5: blockers in the self-review are in the title (a "needs you" verdict is in the message body)
    const what = ctx.task.data.reapprove ? `${ctx.task.data.reapprove} – please look again` : action === "create_pr" ? (hold?.verdict === "blocked" ? `Built – self-review found ${hold.blockers} blocker${hold.blockers === 1 ? "" : "s"} – raise the PR anyway?` : "Built and tested – raise the PR?") : action === "post_jira_comment" ? "Ready – post to Jira?" : "Approval needed";
    if (ctx.task.data.reapprove) ctx.save({ reapprove: null });
    const body = action === "create_pr"
      ? `${autoAsk ? `${autoAsk}\n\n` : ""}${resultMessage(getTask(ctx.task.id) ?? ctx.task)}`
      : `${d.artefact?.summary ?? ctx.task.title ?? ""}${d.artefact?.markdown ? `\n\n${truncate(d.artefact.markdown, 3000)}` : ""}`;
    await notify({
      kind: "approval_needed", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, approvalId: ap.id, approvalAction: action, dedupeKey: ap.id,
      facts: binding.headSha ? [["Commit", binding.headSha.slice(0, 7)]] : facts.slice(0, 1),
      title: `${action === "create_pr" ? "✅ " : ""}${ctx.task.source_ref ?? ""} ${what}`.trim(),
      body,
      url: d.ticket?.url,
    });
    return { status: "await_approval", approvalId: ap.id };
  },

  async publish(ctx) {
    const a = latestApproval(ctx.task.id, ["create_pr", "post_jira_comment"]);
    if (!a || a.state !== "approved") return { status: "fail", reason: "No valid approval" };
    if (a.action === "post_jira_comment") {
      const jira = clients.jira();
      // N2: user stories become real Jira stories after your OK (under the epic when there is one), not only a comment
      if (jira?.createIssue && ctx.task.data.artefact?.kind === "user_stories") {
        const r = await createStories(ctx, jira as any);
        if (r) return r;
      }
      if (!jira || !jiraKey(ctx.task)) return { status: "fail", reason: "Jira is not connected" };
      await jira.addComment(jiraKey(ctx.task), stripAttribution(`${ctx.task.data.artefact?.title ?? "Notes"}\n\n${ctx.task.data.artefact?.markdown ?? ""}`));
      ctx.save({ published: { jiraComment: true } });
      audit("service", "publish.jira_comment", ctx.task.id, { approvalId: a.id });
      return { status: "ok" };
    }
    const missing = needWorkspace(ctx);
    if (missing) return missing;
    const wt = ctx.task.worktree!;
    const P = await import("./personCheck.js");
    const bind = verifyBinding(a, wt);
    // the only commit since the approval is the re-recorded results that approval covered: not a change after it
    if (!bind.ok && !P.onlyAcceptedSinceApproval(ctx.task, a.head_sha, wt) && !P.onlyOursSinceApproval(ctx.task, a.head_sha, wt)) return { status: "pause", reason: `STALE: ${bind.reason}` };
    const gh = clients.github();
    const repo = ctx.project.github?.repo;
    if (!gh || !repo) return { status: "fail", reason: "GitHub is not connected for this project" };
    // 2.7: the latest base merged in right before the push – the PR never opens with a conflict (you approved the change;
    // a merge the plugin makes for it is told, not asked again)
    if (a.head_sha) await tellBaseAfterApproval(ctx, [{ ref: ctx.task.source_ref ?? ctx.task.id, r: await mergeBaseAfterApproval(ctx, wt, a.head_sha) }]);
    // approved → the frontend's screenshots now, before anything is pushed (a PR never goes out without them)
    { const { screenshotsForPr } = await import("./screenshots.js"); const wait = await screenshotsForPr(ctx); if (wait) return wait; }
    // approved → the planned recorded results are re-recorded now, last thing before the push
    { const wait = await P.acceptWithPrNow(ctx, wt, a.approver ?? "you"); if (wait) return wait; }
    // 3.9 Shared Brain (M9): the shared code knowledge (.claude/aiw/) rides on this PR branch – only after the one-time yes
    await gitLayerOnPrBranch(ctx, ctx.project.id, wt);
    try { G.pushBranch(wt, repo, ctx.task.branch!, gh.gitAuthHeader()); }
    catch (e: any) {
      // I2: someone (you) pushed to this branch meanwhile – my unpushed commits go ON TOP of yours, then a normal push;
      // never a force-push. A conflict between the two stops and tells you.
      const remoteRef = `refs/aiw/remote/${ctx.task.branch}`;
      const nonFf = !G.pushRefusal(e, repo, ctx.task.branch ?? undefined) && /non-fast-forward|fetch first|Updates were rejected because/i.test(String(e?.message ?? e));
      if (nonFf) G.git(wt, ["fetch", "--quiet", "--force", G.remoteUrl(repo), `+refs/heads/${ctx.task.branch}:${remoteRef}`], { extraHeader: gh.gitAuthHeader(), allowFail: true });
      if (nonFf && G.git(wt, ["rev-parse", "--verify", "--quiet", remoteRef], { allowFail: true })) {
        if (!G.rebaseOnto(wt, remoteRef)) return { status: "pause", reason: `Someone pushed to ${ctx.task.branch} and it conflicts with my unpushed work. Nothing was overwritten. Bring them together in ${wt}, then say "resume ${ctx.task.source_ref}".` };
        audit("service", "publish.rebased_on_their_commits", ctx.task.id, { branch: ctx.task.branch });
        try { G.pushBranch(wt, repo, ctx.task.branch!, gh.gitAuthHeader()); }
        catch (e2: any) { const refused2 = G.pushRefusal(e2, repo, ctx.task.branch ?? undefined); if (!refused2) throw e2; ctx.save({ pushRefused: { at: new Date().toISOString(), repo, reason: refused2 } }); return { status: "pause", reason: refused2 }; }
      } else {
      const refused = G.pushRefusal(e, repo, ctx.task.branch ?? undefined);
      if (!refused) throw e;
      ctx.save({ pushRefused: { at: new Date().toISOString(), repo, reason: refused } });
      return { status: "pause", reason: refused };
      }
    }
    const raw = ctx.task.data.report ?? { title: ctx.task.title, body: "" };
    const report = { title: stripAttribution(raw.title ?? ""), body: await withMergeOrder(ctx.task, stripAttribution(raw.body ?? "")) };
    const stackedOn = await stackBaseOf(ctx.task);
    if (attributionHits(`${report.title}\n${report.body}`).length) return { status: "fail", reason: "Hard rule: PR text still mentions Claude/AI – fix the report and refresh" };
    report.body = withScreenshots(getTask(ctx.task.id) ?? ctx.task, ctx.project, report.body, gh.gitAuthHeader());     // own branch pr-screenshots/<ticket>; fresh data
    { const { refillChecklist } = await import("./prChecklist.js"); report.body = refillChecklist(report.body, ctx.project.id, getTask(ctx.task.id) ?? ctx.task); }   // 2.2 (B): boxes from the fresh evidence
    const existing = await gh.findOpenPr(repo, ctx.task.branch!);
    const pr = existing
      ? await gh.updatePr(repo, existing.number, { title: report.title, body: report.body })
      : await gh.createPr(repo, { title: report.title, body: report.body, head: ctx.task.branch!, base: stackedOn ?? ctx.project.conventions?.baseBranch ?? ctx.project.github!.baseBranch, draft: !!ctx.settings.pr?.draft });   // never merged by AI Workforce
    ctx.save({ pr, prOpenedAt: ctx.task.data.prOpenedAt ?? new Date().toISOString() });
    audit("service", "publish.pr", ctx.task.id, { approvalId: a.id, pr: pr.url, head: a.head_sha });
    const asked = existing ? [] : await requestPrReviewers(ctx.project, repo, pr.number, G.changedFiles(wt, ctx.task.data.baseSha));
    const watching = afterPrRaised(ctx.project, repo, pr.number, G.headSha(wt));
    const draft = !!ctx.settings.pr?.draft;
    await announcePr(ctx, { kind: "pr_created", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined,
      title: `🚀 ${ctx.task.source_ref ?? ""} PR #${pr.number} ${existing ? "updated" : draft ? "raised (draft)" : "raised"}`,
      body: `${report.title ?? ""}\n\n- **Repository:** ${repo}\n- **Branch:** ${ctx.task.branch}${asked.length ? `\n- **Review requested from:** ${asked.join(", ")}` : ""}\n\n${draft ? "It is a draft – " : ""}Nothing is merged.${watching ? " I'm watching CI – if a check fails I'll fix it and tell you." : ""} I'll tell you here when someone comments or reviews it.\n\n💰 ${costText(ctx.task).replace("so far", "in total")}`, url: pr.url });
    if (ctx.settings.notifications.jiraComments && ctx.task.source === "jira" && jiraKey(ctx.task)) {
      try { await clients.jira()?.addComment(jiraKey(ctx.task), `${ctx.settings.pr?.draft ? "Draft PR" : "PR"} (${ctx.project.github?.repo}): ${pr.url}`); } catch { /* optional */ }
    }
    return { status: "ok", note: pr.url };
  },

  async record_memory(ctx) {
    const d = ctx.task.data;
    const key = ctx.task.source_ref ?? ctx.task.id;
    const parts = ctx.task.playbook === "dev-lead" || ctx.task.playbook === "dev-claude" ? partsOf(ctx.task.id) : [];
    const changed = parts.length ? parts.flatMap((p) => (p.data.changedFiles ?? []).map((f: string) => `${p.project_id}:${f}`)) : d.changedFiles ?? [];
    const content = [
      `# ${key}: ${ctx.task.title ?? ""}`, "",
      `- Date: ${new Date().toISOString().slice(0, 10)}`, `- Playbook: ${ctx.task.playbook}`,
      `- Outcome: ${d.pr?.url ?? (d.prs?.length ? d.prs.map((x: any) => x.url).join(", ") : d.published ? "posted" : "delivered")}`,
      `- Asked: ${truncate((d.ticket?.description ?? "").replace(/\s+/g, " "), 300)}`,
      changed.length ? `- Changed: ${changed.join(", ")}` : "",
      d.plan?.summary ? `- Approach: ${d.plan.summary}` : "",
      d.contract?.summary ? `- Contract: ${truncate(d.contract.summary, 300)}` : "",
      d.artefact?.summary ? `- Result: ${truncate(d.artefact.summary, 300)}` : "",
      ...(d.memory?.lessons ?? []).map((l: string) => `- Lesson: ${l}`),
      ...(d.feedback ?? []).map((f: string) => `- Human feedback: ${f}`),
      ...(d.unresolvedIssues ?? []).map((x: any) => `- Open review finding: ${x.description}`),
    ].filter(Boolean).join("\n");
    // a change across repositories is remembered by every repository it touched
    const projects = parts.length ? [...new Set(parts.map((p) => p.project_id))] : [ctx.project.id];
    for (const pid of projects) {
      recordTaskMemory(pid, key, content, `${key}: ${ctx.task.title ?? ""}`);
      try { refreshProject(pid); } catch { /* map refresh is best effort */ }
    }
    return { status: "ok" };
  },

  // ----------------------------- one ticket across several repositories: the lead task

  /** Understand the ticket completely: ticket, links, Brain and the code of every repository → repositories + build order. */
  async understand(ctx) {
    const members = groupMembers(ctx.project);
    // 21 Nov (C2): the ticket's Figma frame, found before the code is read (a question here costs no lead call)
    { const ask = await (await import("./figmaMatch.js")).findDesignFrames(ctx, members, { lead: true }); if (ask) return ask; }
    const f = repoFolders(members);
    const brain = members.map((m) => `### ${m.id}\n${truncate(buildContextPack(m.id, ticketText(ctx.task)).text, 2500)}`).join("\n\n");
    const docs = ctx.task.data.linkedDocs ?? await linkedDocsText(ctx.task, ctx.project);
    // 1) A cheaper explorer finds the code once (code graph first); 2) the lead decides from its findings.
    //    After the user answers a question only step 2 runs again – nothing is re-read.
    const findings = await exploreOnce(ctx, members, docs);
    const prompt = [
      ticketBlock(ctx.task),
      `## Repositories\n${f.list}\n${describeMembers(members)}`,
      `## Code Explorer findings (from the code itself – your main source)\n${findingsText(findings)}`,
      `## Project Brain notes per repository\n${brain}`,
      docs.trim(),
      feedbackBlock(ctx.task),
      scopeNoteBlock(ctx.task).trim(),
      "Decide from the findings. Read code yourself only to confirm a specific point they leave open. Do not modify anything.",
    ].filter(Boolean).join("\n\n");
    const r = await ctx.agent("lead", prompt, { cwd: f.cwd, dirs: f.dirs, tools: ["Read", "Grep", "Glob"], maxTurns: 30 });
    const ids = members.map((m) => m.id);
    let targets = [...new Set<string>((r.data.targets ?? []).filter((x: string) => ids.includes(x)))];
    if (!targets.length) targets = heuristicTargets(ticketText(ctx.task), members);
    // "only backend" (B20): a repository outside your rule is not changed at all – said in the plan, never built
    const rules = scopeRules(ctx.task.id);
    const left = targets.filter((id) => repoExcluded({ id }, rules, members));
    if (left.length && left.length < targets.length) targets = targets.filter((id) => !left.includes(id));
    if (left.length) ctx.save({ scopeSkipped: left.map((id) => ({ repo: id, why: `you said only ${rules.only}` })) });
    const order = targets.length > 1 && r.data.order === "parallel" ? "parallel" : "sequential";
    // 21 Nov (C1): partly built → only the remaining criteria are planned; existing pieces are reused
    const E = await import("./steps/existingWork.js");
    ctx.save({
      understanding: r.data, targets, order, group: ids,
      requirements: E.scopedRequirements(ctx.task, { requirements: r.data.requirements ?? [], acceptanceCriteria: r.data.acceptanceCriteria ?? [], openQuestions: [] }),
      contextPack: [`${E.existingWorkBlock(ctx.task)}${E.reuseBlock(ctx.task)}`.trim(), `${brain}${docs}`].filter(Boolean).join("\n\n"),
    });
    docWrite(() => writeUnderstanding(ctx.task, { understanding: r.data, findings }));
    noteCode(ctx.task, findings, Object.fromEntries(members.map((m) => [m.id, m.local.path])));
    const open = normaliseQuestions(r.data.questions, 3);
    if (open.length && clarifyRoundsLeft(ctx.task, ctx.settings) > 0) return { status: "need_info", questions: open, context: "While understanding the ticket (I read the ticket, the linked documents and the code of every repository)" };
    if (open.length) ctx.save({ assumptions: questionTexts(open) });
    return { status: "ok", note: `${targets.join(order === "parallel" ? " + " : " → ")}` };
  },

  /** The agreement between the repositories (endpoints, fields, types, errors) that every part is built against. */
  async contract(ctx) {
    const targets: string[] = ctx.task.data.targets ?? [];
    if (targets.length < 2) { ctx.save({ contract: null }); return { status: "ok", note: "one repository – no contract needed" }; }
    const f = repoFolders(leadMembers(ctx));
    const r = await ctx.agent("contract", [
      ticketBlock(ctx.task),
      `## What the lead decided\n${json(ctx.task.data.understanding ?? {})}`,
      `## Code Explorer findings (existing routes, schemas and client calls)\n${findingsText(ctx.task.data.findings)}`,
      `## Repositories\n${f.list}\nTargets in build order: ${targets.join(", ")}`,
      feedbackBlock(ctx.task),
      "Base the contract on the findings and keep the existing names; read code only to confirm an exact type or field the findings leave open. Do not modify anything.",
    ].filter(Boolean).join("\n\n"), { cwd: f.cwd, dirs: f.dirs, tools: ["Read", "Grep", "Glob"], maxTurns: 30 });
    ctx.save({ contract: { ...r.data, version: 1, changes: [] } });
    docWrite(() => writeContract(ctx.task, ctx.task.data.contract));
    return { status: "ok", note: `${(r.data.items ?? []).length} contract items` };
  },

  /** One plan with a part per repository. */
  async lead_plan(ctx) {
    const targets: string[] = ctx.task.data.targets ?? [ctx.project.id];
    const f = repoFolders(leadMembers(ctx));
    const prior = ctx.task.data.planIssues?.length ? `\n## Issues found in the previous plan (fix them)\n${json(ctx.task.data.planIssues)}` : "";
    const assumptions = ctx.task.data.assumptions?.length ? `\n\n## Unanswered questions – choose a sensible assumption for each and list it under risks\n${ctx.task.data.assumptions.map((q: string) => `- ${q}`).join("\n")}` : "";
    const r = await ctx.agent("lead-planner", [
      ticketBlock(ctx.task),
      `## Requirements\n${json(ctx.task.data.requirements ?? {})}`,
      `## What the lead decided\n${json(ctx.task.data.understanding ?? {})}`,
      ctx.task.data.contract ? `## Contract (every part must follow it)\n${contractText(ctx.task.data.contract)}` : "",
      `## Code Explorer findings (files, symbols and lines to build on)\n${findingsText(ctx.task.data.findings)}`,
      `## Repositories\n${f.list}\nTargets in build order: ${targets.join(", ")}`,
      `## Project context\n${truncate(ctx.task.data.contextPack ?? "", 6_000)}${(ctx.task.data.contextPack ?? "").includes("## Reuse or extend") ? "" : (await import("./steps/existingWork.js")).reuseBlock(ctx.task)}${(await import("./steps/existingWork.js")).routesBlock(ctx.task)}${feedbackBlock(ctx.task)}${prior}${assumptions}`,
      "Plan from the findings (exact files and symbols). Read code only to confirm a location they leave open. Do not modify anything.",
    ].filter(Boolean).join("\n\n"), { cwd: f.cwd, dirs: f.dirs, tools: ["Read", "Grep", "Glob"], maxTurns: 40 });
    const parts = targets.map((repo) => {
      const p = (r.data.parts ?? []).find((x: any) => x.repo === repo) ?? {};
      return { repo, summary: p.summary ?? r.data.summary, steps: p.steps ?? [], files: p.files ?? [], tests: p.tests ?? [] };
    });
    const tag = (repo: string, xs: string[]) => targets.length > 1 ? xs.map((x) => `[${repo}] ${x}`) : xs;
    ctx.save({
      plan: { summary: r.data.summary, parts, risks: r.data.risks ?? [], outsideWork: r.data.outsideWork ?? [], ...(r.data.routeChoice?.chosen ? { routeChoice: r.data.routeChoice } : {}), steps: parts.flatMap((p) => tag(p.repo, p.steps)), files: parts.flatMap((p) => tag(p.repo, p.files)), tests: parts.flatMap((p) => tag(p.repo, p.tests)) },
      planAt: new Date().toISOString(),
    });
    // the recorded-results checks each repository's planned files can change (20 Nov)
    { const withRc = await withRecordedChecks(ctx.task.data.plan, parts.map((p) => ({ project: getProject(p.repo), files: p.files }))); if (withRc !== ctx.task.data.plan) ctx.save({ plan: withRc }); }
    docWrite(() => writePlan(ctx.task, ctx.task.data.plan));
    return { status: "ok" };
  },

  /** Build every repository's part (in the decided order); answer their questions; continue when all are ready. */
  async run_parts(ctx) {
    const lead = getTask(ctx.task.id)!;
    const targets: string[] = lead.data.targets ?? [ctx.project.id];
    const existing = partsOf(lead.id);
    // the user asked for changes at the PR approval → every part reworks with that feedback
    if (lead.data.rework && !lead.data.rework.sent) {
      for (const p of existing.filter((x) => x.state === "PART_READY")) reworkPart(p, `Feedback from the reviewer of the whole change: ${lead.data.rework.feedback}`);
      ctx.save({ rework: { ...lead.data.rework, sent: true }, integrationRounds: 0 });
    }
    const key = jiraKey(lead) || lead.source_ref || lead.id;
    for (const repo of targets) {
      if (existing.some((p) => p.project_id === repo)) continue;
      const project = getProject(repo);
      if (!project) return { status: "fail", reason: `Repository ${repo} is no longer configured` };
      const slice = (lead.data.plan?.parts ?? []).find((x: any) => x.repo === repo) ?? { summary: lead.data.plan?.summary, steps: [], files: [], tests: [] };
      const part = createTask({
        projectId: repo, source: lead.source, sourceId: `${lead.source_id ?? lead.id}#${repo}`, sourceRef: `${key}@${repo}`, title: lead.title ?? undefined,
        kind: "part", role: lead.role ?? undefined, priority: lead.priority, state: "TRIAGED",
        data: {
          leadId: lead.id, ticket: lead.data.ticket, triage: lead.data.triage, targets, order: lead.data.order, group: lead.data.group,
          plan: { summary: slice.summary, steps: slice.steps, files: slice.files, tests: slice.tests, risks: lead.data.plan?.risks ?? [] },
          requirements: lead.data.requirements, leadClarifications: lead.data.clarifications ?? [], agreedRequirements: lead.data.agreedRequirements, request: lead.data.request,
        },
      });
      if (part.state === "TRIAGED") {
        updateTask(part.id, { size: lead.size, playbook: "dev-part" });
        transition(part.id, "QUEUED", `part of ${key}`);
      }
    }
    return superviseParts(ctx);
  },

  /** A part is built, tested, reviewed and rebased: it waits for the lead (integration check, one PR approval). */
  async part_ready() {
    return { status: "wait", state: "PART_READY", note: "waiting for the lead" };
  },

  /** Do the repositories fit together? Read every change together + each repository's tests; send fixes back. */
  async integration_check(ctx) {
    const sup = await superviseParts(ctx);
    if (sup.status !== "ok") return sup;
    const parts = partsOf(ctx.task.id).filter((p) => p.state === "PART_READY");
    if (parts.length < 2) {
      ctx.save({ integration: { pass: true, single: true, summary: "One repository – no cross-repository check needed", issues: [], criteria: [] } });
      return { status: "ok", note: "single repository" };
    }
    // 3.7 (G-20): your answer to "fix once more or accept?" – only your own words accept, never a delegated pick
    if (ctx.task.data.integrationAsked) {
      const last = (ctx.task.data.clarifications ?? []).at(-1);
      const accept = last && !last.delegated && /accept/i.test(String(last.answer ?? last.reply ?? ""));
      ctx.save(accept ? { integrationAsked: null, integrationAccepted: { by: last.by, at: new Date().toISOString(), issues: ctx.task.data.integration?.issues ?? [] } } : { integrationAsked: null, integrationRounds: 0 });
      if (accept) return { status: "ok", note: "you accepted the open integration issues – listed in the PR" };
    }
    const changes = parts.map((p) => {
      const tests = p.data.testsUnavailable ? `NOT RUN on this computer (${p.data.testsUnavailable.reason}) – check this side extra carefully` : p.data.tests?.ran ? (p.data.tests.passed ? "passed" : "FAILING") : "no test command";
      return `### ${p.project_id} (branch ${p.branch}) – tests: ${tests}\n${untrusted(`diff:${p.project_id}`, truncate(G.diffAgainst(p.worktree!, p.data.baseSha), 30_000))}`;
    }).join("\n\n");
    // 1.3 F1: the static code scan first – its blockers count without the model; the reviewer gets every finding as evidence
    const CS = await import("./steps/crossContract.js");
    const stat = CS.staticAcross(parts.map((p) => ({ dir: p.worktree!, label: p.project_id, baseSha: p.data.baseSha, projectId: p.project_id })), Object.fromEntries(((ctx.task.data.plan?.parts ?? []) as any[]).map((x) => [x.repo, x])));
    const r = await ctx.agent("integration-reviewer", [
      ticketBlock(ctx.task),
      designDocFor(ctx.task, "integration_check"),
      `## Acceptance criteria\n${json(ctx.task.data.requirements?.acceptanceCriteria ?? [])}`,
      ctx.task.data.contract ? `## Contract\n${contractText(ctx.task.data.contract)}` : "",
      `## Repositories (current directory = ${parts[0].project_id}; additional folders: ${parts.slice(1).map((p) => `${p.project_id} = ${p.worktree}`).join(", ")})`,
      stat.issues.length ? `## Static findings from a code scan (they already count – confirm or refute each, then look for what a scan cannot see)\n${CS.staticLines(stat.issues).join("\n")}` : "",
      // 3.7 (G-20): one severity rubric for every checker
      v37On("verify", ctx.settings) ? `## Severity rubric (use exactly these levels)\n${(await import("./steps/ticketVerify.js")).severityRubric()}` : "",
      // 2.4 (C2): a later round confirms each earlier finding is fixed – and still reviews the whole change independently
      (ctx.task.data.integrationRounds ?? 0) > 0 && (ctx.task.data.integration?.issues ?? []).length
        ? `## Found in the previous round (confirm each one is fixed, then review everything again – new problems count too)\n${(ctx.task.data.integration.issues as any[]).slice(0, 20).map((x: any) => `- [${x.severity ?? "major"}] ${x.repo ? `${x.repo}: ` : ""}${x.description ?? x.message ?? ""}`).join("\n")}`
        : "",
      `## The changes\n${changes}`,
      "Read the changed code where needed. Do not modify anything.",
    ].filter(Boolean).join("\n\n"), { cwd: parts[0].worktree!, dirs: parts.slice(1).map((p) => p.worktree!), tools: ["Read", "Grep", "Glob"], maxTurns: 30 });
    const ids = parts.map((p) => p.project_id);
    // blocking: the reviewer's real issues, the scan's blockers, and every criterion the reviewer found covered by neither side
    const uncovered = (r.data.criteria ?? []).filter((c: any) => c && c.covered === false && String(c.criterion ?? "").trim())
      .map((c: any) => ({ repo: "", severity: "major", description: `Acceptance criterion not covered by any repository: ${c.criterion}${c.where ? ` (${c.where})` : ""}`, fix: "Implement it on the side the plan names" }));
    const blocking = [...(r.data.issues ?? []).filter((x: any) => x.severity !== "minor"), ...CS.blockingIssues(stat.issues), ...uncovered];
    const integ = { ...r.data, issues: [...(r.data.issues ?? []), ...CS.blockingIssues(stat.issues), ...uncovered], static: stat.issues };
    const failingTests = parts.filter((p) => p.data.tests?.ran && !p.data.tests.passed);
    const rounds = ctx.task.data.integrationRounds ?? 0;
    // 21 Nov (lessons): each concrete mismatch is remembered in the repositories' Brain; passing after a fix round proves them
    const lessonRef = ctx.task.source_ref ?? ctx.task.id;
    if (blocking.length) { try { lessonsFromIntegration(ids, blocking, lessonRef); } catch { /* a lesson never breaks the step */ } }
    if (!blocking.length && !failingTests.length) {
      if (rounds > 0) { try { for (const id of ids) verifyLessons(id, { source: lessonRef, kinds: ["integration"] }); } catch { /* best effort */ } }
      ctx.save({ integration: { ...integ, pass: true, rounds } });
      return { status: "ok", note: "the repositories fit together" };
    }
    // 3.0: past the usual 2 rounds the fixing goes on only while the blocking items keep dropping (hard cap fixRounds)
    const lastCount = typeof ctx.task.data.integration?.blockingCount === "number" ? ctx.task.data.integration.blockingCount : Number.POSITIVE_INFINITY;
    const noProgress = rounds >= 2 && (!judgmentOn("progressRounds", ctx.settings) || rounds >= fixRoundsFor(ctx.settings) || !(blocking.length + failingTests.length < lastCount));
    // 3.10: "N rounds are over" is no reason to ask – a fresh judge reads what is stuck: fix it another way, the finding is
    // wrong, or a person must decide (at most 3 more rounds)
    let judged: Awaited<ReturnType<typeof import("./verifyJudge.js").judgeStuck>> | undefined;
    if (noProgress && v37On("verify", ctx.settings) && !ctx.task.data.integrationAccepted && !failingTests.length) {
      const J = await import("./verifyJudge.js");
      judged = await J.judgeStuck(ctx, { used: ctx.task.data.integrationJudged ?? 0, max: 3, rounds, cwd: parts[0].worktree!, dirs: parts.slice(1).map((p) => p.worktree!),
        findings: blocking.map((x: any) => ({ checker: "integration", severity: x.severity ?? "major", description: String(x.description ?? ""), repo: x.repo, fix: x.fix })) });
      if (judged?.verdict === "wrong" && blocking.every((b: any) => judged!.dismissed.some((x) => J.sameFinding(x, String(b.description ?? ""))))) {
        ctx.save({ integration: { ...integ, pass: true, rounds, dismissed: blocking, why: judged.why } });
        return { status: "ok", note: `the remaining integration findings are mistaken (${truncate(judged.why, 160)})` };
      }
      if (judged?.verdict === "fix") ctx.save({ integrationJudged: (ctx.task.data.integrationJudged ?? 0) + 1 });
    }
    if (noProgress && judged?.verdict !== "fix") {
      ctx.save({ integration: { ...integ, pass: false, rounds, blockingCount: blocking.length + failingTests.length } });
      // 3.7 (G-20): blockers left after the fix rounds are not waved through – you decide (accept → listed in the PR)
      if (v37On("verify", ctx.settings) && !ctx.task.data.integrationAccepted) {
        const list = [...blocking.map((x: any) => `- [${x.severity ?? "major"}${x.repo ? ` · ${x.repo}` : ""}] ${x.description}`), ...failingTests.map((p) => `- [${p.project_id}] tests failing`)];
        ctx.save({ integrationAsked: true });
        return { status: "need_info", context: "Integration check", questions: [{
          mustAsk: true,
          question: `After ${rounds} fix rounds the repositories still don't fit together in ${list.length} point${list.length === 1 ? "" : "s"}:\n${list.slice(0, 12).join("\n")}\nWhat should happen?`,
          options: ["Fix them – one more round", "Accept them – list them in the PR and go on"],
          ...(judged?.why ? { why: judged.why } : {}),
        }] };
      }
      return { status: "ok", note: `${blocking.length} integration issues remain – ${ctx.task.data.integrationAccepted ? "you accepted them; " : ""}shown at the PR approval` };
    }
    (integ as any).blockingCount = blocking.length + failingTests.length;
    // §1 (2.1): a Claude-led ticket – its own session fixes every repository's problems (it wrote that code); then each
    // repository's final checks run again and this check follows. Without a session, the parts are reworked as before.
    if (ctx.task.playbook === "dev-claude") {
      const lines = blocking.map((x: any) => `- [${x.repo || "both"}] ${x.description}${x.fix ? ` → fix: ${x.fix}` : ""}`);
      if (failingTests.length) lines.push(...failingTests.map((p) => `- [${p.project_id}] the tests are failing – make them pass`));
      const viaSession = await sessionFix(ctx, "", `## The integration check of ${ids.join(" and ")} found problems (round ${rounds + 1})\nFix each one on the side it names, keep the contract identical on both sides, run the tests of every repository you change, commit, then finish.\n${untrusted("integration", lines.join("\n"))}${judged?.verdict === "fix" ? `\n\n## What to do differently this time\n${untrusted("judge", judged.why)}` : ""}`).catch(() => undefined);
      if (viaSession) {
        // 2.5 (B4): only the repositories the session's fix moved go through the final checks again
        for (const p of parts) {
          const fc = getTask(p.id)?.data.finalChecks;
          const moved = !fc?.head || !p.worktree || G.headSha(p.worktree) !== fc.head || G.git(p.worktree, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;
          if (moved) reworkPart(p, "Re-check after the session fixed the integration problems", "prepublish");
        }
        ctx.save({ integrationRounds: rounds + 1, integration: { ...integ, pass: false, rounds: rounds + 1, fixedBy: "session" } });
        return { status: "wait", state: "WAITING_PARTS", note: `the ticket's session fixed ${lines.length} integration point(s) – final checks again (round ${rounds + 1})` };
      }
    }
    let sent = 0;
    for (const p of parts) {
      const mine = blocking.filter((x: any) => x.repo === p.project_id || !ids.includes(x.repo));
      const failing = failingTests.includes(p);
      if (!mine.length && !failing) continue;
      const lines = mine.map((x: any) => `- ${x.description}${x.fix ? ` → fix: ${x.fix}` : ""}`);
      if (failing) lines.push("- The tests are failing – make them pass.");
      reworkPart(p, `Integration check with ${ids.filter((x) => x !== p.project_id).join(", ")} found problems in this repository:\n${lines.join("\n")}`);
      sent++;
    }
    ctx.save({ integrationRounds: rounds + 1, integration: { ...integ, pass: false, rounds: rounds + 1 } });
    return { status: "wait", state: "WAITING_PARTS", note: `sent fixes to ${sent} part(s), round ${rounds + 1}` };
  },

  /** One approval covered every repository: open one draft PR per repository, linked to each other. Never merged. */
  async publish_parts(ctx) {
    const a = latestApproval(ctx.task.id, "create_pr");
    if (!a || a.state !== "approved" || a.action !== "create_pr") return { status: "fail", reason: "No valid approval" };
    const bind = ctx.task.data.partBindings;
    if (!bind || bind.approvalId !== a.id) return { status: "fail", reason: "The approval does not match the built change – refresh the task" };
    // 3.8 (F3): shadow mode – everything ran here; the push and the PRs are only recorded as "would do"
    {
      const L = await import("./ledger.js");
      const shadowParts = partsOf(ctx.task.id).filter((p) => L.isShadow(p.project_id));
      if (shadowParts.length) {
        for (const p of shadowParts) {
          const repo = getProject(p.project_id)?.github?.repo ?? p.project_id;
          L.ledgerWrite({ taskId: ctx.task.id, target: "git", action: "push", ref: `${repo}:${p.branch ?? ""}`, result: "would do", shadow: true });
          L.ledgerWrite({ taskId: ctx.task.id, target: "github", action: "createPr", ref: repo, result: "would do", shadow: true });
        }
        ctx.save({ shadowRun: { at: new Date().toISOString(), repos: shadowParts.map((p) => p.project_id) } });
        return { status: "ok", note: `shadow mode: nothing pushed – ${shadowParts.map((p) => p.project_id).join(", ")} would get a branch and a PR (see the ledger)` };
      }
    }
    const gh = clients.github();
    if (!gh) return { status: "fail", reason: "GitHub is not connected" };
    // verify every repository first, so nothing is pushed when one of them changed after the approval
    const items: { part: Task; project: ProjectConfig; b: any }[] = [];
    for (const b of bind.parts) {
      const part = getTask(b.id);
      const project = part ? getProject(part.project_id) : undefined;
      if (!part || !project?.github?.repo || !part.worktree || !fs.existsSync(part.worktree)) return { status: "fail", reason: `The ${b.project ?? b.id} part or its workspace is missing` };
      const { onlyAcceptedSinceApproval, onlyOursSinceApproval } = await import("./personCheck.js");
      const changed = G.headSha(part.worktree) !== b.headSha || G.diffHash(part.worktree, b.baseSha) !== b.diffHash;
      if (changed && !onlyAcceptedSinceApproval(part, b.headSha, part.worktree) && !onlyOursSinceApproval(part, b.headSha, part.worktree)) return { status: "pause", reason: `STALE: the ${part.project_id} change was modified after your approval – refresh to approve again` };
      items.push({ part, project, b });
    }
    // 2.7: each repository gets the latest base merged in right before the push (told, not asked again)
    { const merges: { ref: string; r: Awaited<ReturnType<typeof mergeBaseAfterApproval>> }[] = [];
      for (const it of items) {
        const partCtx: StepCtx = { ...ctx, task: getTask(it.part.id) ?? it.part, project: it.project } as StepCtx;
        partCtx.save = (patch) => { partCtx.task = mergeData(it.part.id, patch); return partCtx.task; };
        merges.push({ ref: it.part.source_ref ?? it.part.project_id, r: await mergeBaseAfterApproval(partCtx, it.part.worktree!, it.b.headSha) });
        it.part = getTask(it.part.id) ?? it.part;
      }
      await tellBaseAfterApproval(ctx, merges); }
    const prs: { project: string; repo: string; number: number; url: string; title: string; body: string; existing: boolean }[] = [];
    // approved → each frontend part's screenshots now, before ANY repository is pushed (a PR never goes out without them)
    for (const { part, project } of items) {
      const { screenshotsForPr } = await import("./screenshots.js");
      const wait = await screenshotsForPr(ctx, part, project);
      if (wait) return wait;
    }
    // approved → each part's planned recorded results are re-recorded now, before ANY repository is pushed
    for (const it of items) {
      const { acceptWithPrNow } = await import("./personCheck.js");
      const partCtx: StepCtx = { ...ctx, task: getTask(it.part.id) ?? it.part, project: it.project } as StepCtx;
      partCtx.save = (patch) => { partCtx.task = mergeData(it.part.id, patch); return partCtx.task; };
      const wait = await acceptWithPrNow(partCtx, it.part.worktree!, a.approver ?? "you");
      if (wait) return wait;
      it.part = getTask(it.part.id) ?? it.part;                  // its PR text now says the results were re-recorded
    }
    // 3.9 Shared Brain (M9): each part's shared code knowledge rides on its own PR branch (after the one-time yes)
    for (const it of items) {
      const partCtx: StepCtx = { ...ctx, task: getTask(it.part.id) ?? it.part, project: it.project } as StepCtx;
      partCtx.save = (patch) => { partCtx.task = mergeData(it.part.id, patch); return partCtx.task; };
      await gitLayerOnPrBranch(partCtx, it.project.id, it.part.worktree!);
    }
    // F9: every repository is pushed BEFORE any PR is opened – a refused push stops with one clear message and no half-done pair
    const pushed: string[] = [];
    for (const { part, project } of items) {
      const repo = project.github!.repo;
      const raw = part.data.report ?? { title: part.title, body: "" };
      if (attributionHits(`${stripAttribution(raw.title ?? "")}\n${stripAttribution(raw.body ?? "")}`).length) return { status: "fail", reason: `Hard rule: the ${part.project_id} PR text still mentions Claude/AI` };
      try { G.pushBranch(part.worktree!, repo, part.branch!, gh.gitAuthHeader()); pushed.push(repo); }
      catch (e: any) {
        const refused = G.pushRefusal(e, repo, part.branch ?? undefined);
        if (!refused) throw e;
        const info = { at: new Date().toISOString(), repo, part: part.project_id, reason: refused, pushed };
        ctx.save({ pushRefused: info });
        mergeData(part.id, { pushRefused: info });
        return { status: "pause", reason: `${refused}${pushed.length ? ` (already pushed: ${pushed.join(", ")} – no PR is opened until every repository can be pushed)` : " No PR was opened."}` };
      }
    }
    if (ctx.task.data.pushRefused) ctx.save({ pushRefused: null });
    for (const { part, project } of items) {
      const repo = project.github!.repo;
      const raw = part.data.report ?? { title: part.title, body: "" };
      const report = { title: stripAttribution(raw.title ?? ""), body: stripAttribution(raw.body ?? "") };
      if (attributionHits(`${report.title}\n${report.body}`).length) return { status: "fail", reason: `Hard rule: the ${part.project_id} PR text still mentions Claude/AI` };
      report.body = withScreenshots(getTask(part.id) ?? part, project, report.body, gh.gitAuthHeader());   // fresh: the screenshots were just taken
      { const { refillChecklist } = await import("./prChecklist.js"); report.body = refillChecklist(report.body, project.id, getTask(part.id) ?? part, getTask(ctx.task.id) ?? ctx.task); }   // 2.2 (B)
      report.body = stripAttribution(selfReviewAppendix(report.body, getTask(ctx.task.id) ?? ctx.task));   // 1.3 F5: the ticket's self-review
      const existingPr = await gh.findOpenPr(repo, part.branch!);
      const pr = existingPr
        ? await gh.updatePr(repo, existingPr.number, { title: report.title, body: report.body })
        : await gh.createPr(repo, { title: report.title, body: report.body, head: part.branch!, base: project.conventions?.baseBranch ?? project.github!.baseBranch, draft: !!ctx.settings.pr?.draft });
      mergeData(part.id, { pr, prOpenedAt: part.data.prOpenedAt ?? new Date().toISOString() });
      audit("service", "publish.pr", part.id, { approvalId: a.id, pr: pr.url, lead: ctx.task.id });
      if (!existingPr) await requestPrReviewers(project, repo, pr.number, G.changedFiles(part.worktree!, part.data.baseSha));
      afterPrRaised(project, repo, pr.number, G.headSha(part.worktree!));
      prs.push({ project: part.project_id, repo, number: pr.number, url: pr.url, title: report.title, body: report.body, existing: !!existingPr });
    }
    // link the PRs to each other
    if (prs.length > 1) {
      for (const p of prs) {
        const others = prs.filter((x) => x !== p).map((x) => `- ${x.repo}#${x.number}: ${x.url}`).join("\n");
        try { await gh.updatePr(p.repo, p.number, { body: `${p.body}\n\n**Paired change (merge together):**\n${others}` }); } catch { /* the PR itself exists */ }
      }
    }
    ctx.save({ prs: prs.map(({ body: _b, ...x }) => x), prOpenedAt: new Date().toISOString() });
    for (const { part } of items) {
      // 2.9 (KAN-90): a published repository is "PR open" until its PR merges or closes (v2) – it was DONE and reopened
      // minutes later, which stopped its CI watch ("item is DONE") and showed done on the dashboard while the PR was open
      transition(part.id, engineVersion() === "v2" ? "PR_OPEN" : "DONE", `published by ${ctx.task.source_ref ?? ctx.task.id}`);
      mergeData(part.id, { cleanupAfter: new Date(Date.now() + 7 * 86_400_000).toISOString() });
      markInboxRead(part.id);
    }
    const ref = ctx.task.source_ref ?? ctx.task.id;
    // 3.6.0-A (gap 18): jira.moveOnPr
    void import("./contextUpdates.js").then((CU) => CU.moveJiraFor(getTask(ctx.task.id) ?? ctx.task, "moveOnPr")).catch(() => {});
    await announcePr(ctx, { kind: "pr_created", taskId: ctx.task.id, taskRef: ref,
      title: `🚀 ${ref}: ${prs.length === 1 ? `PR #${prs[0].number} ${prs[0].existing ? "updated" : ctx.settings.pr?.draft ? "raised (draft)" : "raised"}` : `${prs.length} PRs raised${ctx.settings.pr?.draft ? " (draft)" : ""}`}`,
      body: `${prs.map((p) => `- **${p.repo}** – PR #${p.number}: ${p.url}`).join("\n")}\n\n${prs.length > 1 ? "The PRs link to each other – merge them together. " : ""}${ctx.settings.pr?.draft ? "Drafts – " : ""}Nothing is merged.${ctx.settings.pr?.autoFixCi !== false ? " I'm watching CI – if a check fails I'll fix it and tell you." : ""} I'll tell you here when someone comments or reviews them.\n\n💰 ${costText(ctx.task).replace("so far", "in total")}`,
      url: prs[0]?.url });
    if (ctx.settings.notifications.jiraComments && ctx.task.source === "jira" && jiraKey(ctx.task)) {
      try { await clients.jira()?.addComment(jiraKey(ctx.task), `${ctx.settings.pr?.draft ? "Draft PR" : "PR"}${prs.length > 1 ? "s" : ""}:\n${prs.map((p) => `${p.repo}: ${p.url}`).join("\n")}`); } catch { /* optional */ }
    }
    return { status: "ok", note: prs.map((p) => p.url).join(" ") };
  },

  // ----------------------------- work without a ticket: requirements interview

  /** Ask the requester, round by round, until the requirement is complete (or the round limit is reached). */
  async requirements_interview(ctx) {
    const d = ctx.task.data;
    const ref = ctx.task.source_ref ?? ctx.task.id;
    const rounds = (d.clarifications ?? []).length;
    const answers = (d.clarifications ?? []).map((c: any) => `- ${(c.questions ?? []).join(" / ") || "(general)"}\n  → ${c.answer}`).join("\n") || "none";
    const { groupMembers, describeMembers } = await import("./routing.js");
    const prompt = [
      `## The request (from ${d.request?.by ?? "the user"})\n${untrusted(`request:${ref}`, d.request?.text ?? ctx.task.title ?? "")}`,
      `## Answers so far\n${answers}`,
      d.requirementsDraft ? `## Your current understanding\n${json(d.requirementsDraft)}` : "",
      `## Repositories in this product\n${describeMembers(groupMembers(ctx.project))}${d.request?.preferRepo ? `\n(The user asked while working in ${d.request.preferRepo}.)` : ""}`,
      `## Project context\n${truncate(d.contextPack ?? "", 12_000)}`,
      feedbackBlock(ctx.task),
      rounds >= ctx.settings.workflow.interviewRounds - 1 ? "## This is the last round – set done=true and record anything still open under assumptions." : "",
      "You may read files in the current directory to understand the code. Do not modify anything.",
    ].filter(Boolean).join("\n\n");
    const r = await ctx.agent("interviewer", prompt, { cwd: ctx.project.local.path, tools: ["Read", "Grep", "Glob"], maxTurns: 20 });
    ctx.save({ requirementsDraft: r.data.requirements });
    const qs = normaliseQuestions(r.data.questions, 4);
    if (!r.data.done && qs.length && rounds < ctx.settings.workflow.interviewRounds) {
      return { status: "need_info", questions: qs, context: rounds === 0 ? "Before I plan this, I need to understand it fully" : `Follow-up questions (round ${rounds + 1})` };
    }
    return { status: "ok", note: `requirements complete after ${rounds} round(s)` };
  },

  /** The requester confirms the summary (or says what to change, which re-opens the interview). */
  async requirements_confirm(ctx) {
    const a = latestApproval(ctx.task.id, "confirm_requirements");
    if (a?.action === "confirm_requirements" && a.state === "approved") return { status: "ok", note: "requirements confirmed" };
    const ap = requestApproval(ctx.task.id, "confirm_requirements", {});
    // 21 Nov (Phase D): auto mode takes the summarised requirements and goes on (the summary is still sent)
    const auto = decideGate("confirm_requirements", ctx.task, { settings: ctx.settings, project: ctx.project });
    if (auto.auto && auto.proceed) {
      approveByPolicy(ap.id, "auto_mode");
      await recordAutoDecision(ctx.task, "confirm_requirements", auto.why, { approvalId: ap.id, action: "confirm_requirements" });
      await notify({ kind: "info", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `req-info:${ap.id}`,
        title: `📝 ${ctx.task.source_ref}: requirements (auto mode, going on)`, body: requirementsMarkdown(ctx.task.data.requirementsDraft ?? {}, "•") });
      return { status: "ok", note: "requirements confirmed by auto mode" };
    }
    await notify({ kind: "approval_needed", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, approvalId: ap.id, approvalAction: "confirm_requirements", dedupeKey: ap.id,
      title: `📝 ${ctx.task.source_ref}: is this what you want?`, body: requirementsMarkdown(ctx.task.data.requirementsDraft ?? {}, "•") });
    return { status: "await_approval", approvalId: ap.id };
  },

  /** Confirmed: the request becomes a normal ticket-like task (triage, plan, plan approval, build, PR approval). */
  async requirements_handoff(ctx) {
    const d = ctx.task.data;
    const req = d.requirementsDraft ?? {};
    const description = `${requirementsMarkdown(req)}\n\nOriginal request: ${d.request?.text ?? ""}`;
    ctx.save({ agreedRequirements: req, ticket: { ...(d.ticket ?? {}), title: req.title || d.ticket?.title || ctx.task.title, description } });
    return { status: "retriage", note: "requirements confirmed – continuing as a normal task" };
  },

  // ----------------------------- non-developer steps

  async ci_logs(ctx) {
    const gh = clients.github();
    const run = ctx.task.data.ciRun;
    if (!gh || !run) return { status: "fail", reason: "GitHub not connected or CI run missing" };
    const log = await gh.failedJobLog(run.repo, run.id);
    ctx.save({ ciLog: truncate(log, 14_000) });
    return { status: "ok" };
  },

  async pm_collect(ctx) {
    const jira = clients.jira();
    if (!jira || !ctx.project.jira) return { status: "fail", reason: "Jira is not connected" };
    const keys = ctx.project.jira.keys.join(",");
    const done = await jira.search(`project in (${keys}) AND statusCategory = Done AND updated >= -1d ORDER BY updated DESC`, 50);
    const inProgress = await jira.search(`project in (${keys}) AND sprint in openSprints() AND statusCategory = "In Progress" ORDER BY priority DESC`, 50);
    const blocked = await jira.search(`project in (${keys}) AND sprint in openSprints() AND (labels in (blocked, Blocked) OR status = Blocked)`, 30);
    const stale = await jira.search(`project in (${keys}) AND sprint in openSprints() AND statusCategory != Done AND updated <= -3d`, 30);
    const line = (i: any) => `${i.key} [${i.status}] ${i.title} (${i.assigneeName ?? "unassigned"})`;
    const data = `Done in last 24h:\n${done.map(line).join("\n") || "none"}\n\nIn progress:\n${inProgress.map(line).join("\n") || "none"}\n\nBlocked:\n${blocked.map(line).join("\n") || "none"}\n\nNo update for 3+ days:\n${stale.map(line).join("\n") || "none"}`;
    ctx.save({ pmData: data, pmCounts: { done: done.length, inProgress: inProgress.length, blocked: blocked.length, stale: stale.length } });
    return { status: "ok" };
  },

  async design_fetch(ctx) {
    const key = figmaKeyFromText(ticketText(ctx.task)) ?? ctx.project.figma?.fileKeys?.[0];
    if (!key) return { status: "need_info", questions: [{ question: "Which Figma file should be reviewed? Paste the Figma link (or add it to the ticket).", options: [] }] };
    // no frame in the ticket's link: the frame of the default file named after this ticket (if there is one)
    let node = figmaNodeFromText(ticketText(ctx.task));
    if (!node && !figmaKeyFromText(ticketText(ctx.task)) && jiraKey(ctx.task)) {
      try { node = (await figmaFramesFor(key, jiraKey(ctx.task)))[0]?.id; } catch { /* the whole file then */ }
    }
    if (/Skip the design review/i.test(ctx.task.data.clarifications?.at(-1)?.answer ?? "")) return { status: "done", note: "design review skipped by the user" };
    try {
      ctx.save({ figma: await figmaFileSummary(key, node), figmaKey: key });
    } catch (e: any) {
      // Desktop-app mode: the design must be open in the Figma app. Ask instead of failing.
      if (!getSecret("figma.token") && clarifyRoundsLeft(ctx.task, ctx.settings) > 0) {
        return { status: "need_info", context: "To review the design", questions: [{
          question: `Please open this design in the Figma desktop app${node ? " and select the frame from the ticket link" : ""} (with its MCP server on). ${truncate(e.message, 160)}`,
          options: ["Done – it's open now", "Skip the design review"],
        }] };
      }
      throw e;
    }
    return { status: "ok" };
  },

  async artefact(ctx) {
    const kind = ctx.params.kind as string;
    const d = ctx.task.data;
    // N2 / B15: a PRD, Notion page or Figma link in the request is read too (stories from a PRD, a review of a linked page)
    const docs = kind === "user_stories" || kind === "qa_test_plan" ? await linkedDocsText(ctx.task, ctx.project).catch(() => "") : "";
    const briefs: Record<string, string> = {
      qa_test_plan: "Write a QA test plan for this ticket: items = test cases as 'ID | title | steps | expected result | priority', covering every acceptance criterion, boundaries, negative paths and regression risks.",
      ci_root_cause: "Find the root cause of this CI failure from the failing log section. summary = root cause in 2-3 sentences; items = concrete fix steps, file/line hints, and whether it looks flaky or environmental.",
      user_stories: `Split this epic into user stories. items = 'As a … I want … so that …' each followed by ' | AC: ' and testable acceptance criteria. Flag gaps or open questions as items starting with 'QUESTION:'.${ticketStyle(ctx)}`,
      pm_digest: "Write a short daily sprint digest for a project manager. summary = 3 sentence status; items = highlights, blockers, risks and suggested follow-ups (one line each).",
      design_review: "Review this design for consistency (naming, components, styles) and accessibility (contrast, text size, focus order, labels). items = findings as 'severity | where | issue | suggestion'.",
    };
    const input = kind === "ci_root_cause" ? untrusted("ci-log", d.ciLog ?? "")
      : kind === "pm_digest" ? untrusted("jira-sprint-data", d.pmData ?? "")
      : kind === "design_review" ? `${ticketBlock(ctx.task)}\n\n${untrusted("figma", d.figma ?? "")}`
      : ticketBlock(ctx.task);
    const r = await ctx.agent("analyser", `${briefs[kind] ?? "Produce the requested artefact."}\n\n${input}${docs ? `\n\n${docs}` : ""}\n\n## Project context\n${d.contextPack ?? ""}${d.requirements ? `\n\n## Requirements\n${json(d.requirements)}` : ""}`,
      { tier: ctx.params.tier });
    const title = { qa_test_plan: "QA test plan", ci_root_cause: "CI failure analysis", user_stories: "Proposed user stories", pm_digest: "Daily sprint digest", design_review: "Design review" }[kind] ?? "Report";
    const markdown = `${r.data.summary}\n\n${(r.data.items ?? []).map((x: string) => `- ${x}`).join("\n")}`;
    const file = path.join(reportsDir(ctx.project.id), `${ctx.task.source_ref ?? ctx.task.id}-${kind}.md`);
    fs.writeFileSync(file, `# ${title}${ctx.task.source_ref ? ` – ${ctx.task.source_ref}` : ""}\n\n${markdown}\n`);
    ctx.save({ artefact: { kind, title, summary: r.data.summary, markdown, file } });
    return { status: "ok" };
  },

  async deliver(ctx) {
    const a = ctx.task.data.artefact;
    await notify({
      kind: ctx.params.kind ?? "report_ready", taskId: ctx.task.id, taskRef: ctx.task.source_ref ?? undefined, dedupeKey: `run${ctx.task.run_no}`,
      title: `${a?.title ?? "Report"}${ctx.task.source_ref ? ` – ${ctx.task.source_ref}` : ""}`,
      body: `${String(a?.summary ?? "")}\nFull report: ${a?.file ?? "n/a"}`, url: ctx.task.data.ticket?.url ?? ctx.task.data.ciRun?.url,
    });
    return { status: "ok" };
  },
};

// Reviewing someone's pull request (playbook pr-review): fetch_pr, review_pr, review_gate, post_review.
import { REVIEW_STEPS } from "./prReview.js";
Object.assign(STEPS, REVIEW_STEPS);

/**
 * 23 Nov (§6): the "PR raised" message waits for the ticket's report – you get the PDF first, then the PR message
 * (which points to it). Only when this playbook still has its ticket_report step ahead and reports are on; otherwise
 * it goes at once.
 */
async function announcePr(ctx: StepCtx, notice: Parameters<typeof notify>[0]): Promise<void> {
  let later = false;
  try {
    if ((ctx.settings.workflow as any).ticketReport !== false) {
      const names = getPlaybook(ctx.task.playbook ?? "").steps.map((x) => x.name);
      later = names.indexOf("ticket_report") > ctx.task.step_index;
    }
  } catch { later = false; }
  if (later) { ctx.save({ prNotice: notice }); return; }
  await notify(notice);
}

/** The held "PR raised" message, sent after the report (with a pointer to it). Never throws. */
async function sendHeldPrNotice(ctx: StepCtx, reportUrl?: string): Promise<void> {
  const held = getTask(ctx.task.id)?.data.prNotice;
  if (!held) return;
  ctx.save({ prNotice: null });
  try { await notify({ ...held, body: `${held.body}${reportUrl ? `\n\n📄 The ticket report (PDF) is just above: ${reportUrl}` : ""}` }); } catch { /* the PR itself is raised */ }
}

/** After the PR is raised: the ticket's report as a PDF (what was asked, decided, designed and done, with screenshots), sent to Teams – then the PR message. */
STEPS.ticket_report = async (ctx) => {
  if ((ctx.settings.workflow as any).ticketReport === false) { await sendHeldPrNotice(ctx); return { status: "ok", note: "turned off in settings" }; }
  try {
    const { deliverTicketReport } = await import("../report/ticketReport.js");
    const r = await deliverTicketReport(ctx, `report:${ctx.task.run_no}`);
    await sendHeldPrNotice(ctx, getTask(ctx.task.id)?.data.ticketReport?.url);
    return { status: "ok", note: r.file };
  } catch (e: any) {
    ctx.save({ ticketReport: { error: e.message, at: new Date().toISOString() } });
    await sendHeldPrNotice(ctx);
    return { status: "ok", note: `report not created: ${e.message}` };     // never stops the ticket
  }
};

// Fixing review comments / QA issues on a PR (playbook pr-fix) and the QA engineer (playbook pr-qa).
import { FIX_STEPS } from "./prFix.js";
import { QA_STEPS } from "./qa.js";
Object.assign(STEPS, FIX_STEPS, QA_STEPS);
