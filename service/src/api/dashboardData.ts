import { handledOutside, notOutside, outsideOf, OUTSIDE_LABEL } from "../engine/outside.js";
import { outsideList } from "../engine/outsideWork.js";
import { slotPlan } from "../kernel/slots.js";
import { phaseCost } from "../engine/budget.js";
import { db, getMeta } from "../core/db.js";
import { loadSettings, loadProjects, v310On, v311On } from "../core/config.js";
import { safeJson } from "../core/util.js";
import { readRuntime, VERSION } from "../core/runtime.js";
import { pageState } from "../knowledge/pageState.js";
import { normaliseQuestions, approvalChoices, questionsKey, type Question } from "../core/questions.js";
import { rulesList } from "../brain/shared/knowledge.js";
import { actionsFor, asksOf } from "./actions.js";
import { getTask, listTasks, partsOf, stepsFor, type Task, type State } from "../engine/tasks.js";
import { getPlaybook } from "../engine/playbooks.js";
import { getRecipe } from "../kernel/recipes.js";
import { isPaused, buildsTogether } from "../engine/engine.js";
import { latestApproval } from "../approvals/approvals.js";
import { AGENTS } from "../agents/catalog.js";
import { taskNow, etaText, workspaceOnly, workspaceLead, usageView, liveUsage } from "./ops.js";
import { listTimers } from "../core/timers.js";
import { listActivity, progressFrom, type ActivityRow } from "../live/activity.js";
import { snapshot } from "../live/bus.js";
import { getAwaiting } from "../conductor/state.js";

/**
 * Read-side data for the live dashboard (W19, module 5.26). Everything is plain words, not codes:
 * states become labels ("Waiting for you"), steps become stages (Waiting → Understand & plan → Building →
 * Reviewing → PR open → Done), and every action the page can take is described here as {method, path, body}
 * on an EXISTING route, so the page has no logic of its own about what is allowed.
 */

export type Tone = "work" | "you" | "ok" | "bad" | "wait";
export type StageKey = "waiting" | "plan" | "build" | "review" | "pr" | "done";
export interface Action { label: string; method: "POST"; path: string; body?: Record<string, unknown>; ask?: string; primary?: boolean; local?: boolean; /** ask "are you sure?" in the page first */ confirm?: string }

export const STAGES: [StageKey, string][] = [
  ["waiting", "Waiting"], ["plan", "Understand & plan"], ["build", "Building"], ["review", "Reviewing"], ["pr", "PR open"], ["done", "Done"],
];

export const STATE_LABEL: Record<string, string> = {
  DETECTED: "Just arrived", TRIAGED: "Sized", NEEDS_INFO: "Question for you", AWAITING_START: "Waiting for your start",
  QUEUED: "Queued", RUNNING: "Working", PAUSED: "Paused", AWAITING_APPROVAL: "Waiting for you", PUBLISHING: "Raising the PR",
  DONE: "Done", CANCELLED: "Cancelled", FAILED: "Failed", REJECTED: "Changes asked", STALE: "Approval out of date",
  FAILED_PUBLISH: "PR could not be raised", WAITING_PARTS: "Building the repositories", PART_READY: "Ready, waiting for the others",
  ASKING_LEAD: "Asked the lead", PR_OPEN: "PR open",
};

const TONE: Record<string, Tone> = {
  DETECTED: "wait", TRIAGED: "wait", QUEUED: "wait", NEEDS_INFO: "you", AWAITING_START: "you", AWAITING_APPROVAL: "you",
  STALE: "you", PAUSED: "you", REJECTED: "work", RUNNING: "work", PUBLISHING: "work", WAITING_PARTS: "work", PART_READY: "work",
  ASKING_LEAD: "work", DONE: "ok", CANCELLED: "wait", FAILED: "bad", FAILED_PUBLISH: "bad",
};

export const STEP_STAGE: Record<string, StageKey> = {
  prepare_workspace: "plan", context_pack: "plan", analyse: "plan", plan: "plan", plan_review: "plan", plan_gate: "plan",
  requirements_interview: "plan", requirements_confirm: "plan", requirements_handoff: "plan",
  understand: "plan", contract: "plan", lead_plan: "plan", existing_work: "plan",
  fix_prepare: "plan", fix_plan: "plan", qa_prepare: "plan", qa_plan: "plan", fetch_pr: "plan",
  implement_test: "build", run_parts: "build", fix_apply: "build", qa_run: "build",
  reviews: "review", propose_memory: "review", prepublish: "review", report: "review", request_approval: "review", preview: "review",
  integration_check: "review", ticket_verify: "review", fix_review: "review", fix_gate: "review", review_pr: "review", review_gate: "review",
  qa_triage: "review", qa_gate: "review", part_ready: "review",
  publish: "pr", publish_parts: "pr", fix_publish: "pr", post_review: "pr", qa_publish: "pr", ticket_report: "pr", record_memory: "pr", retrospective: "pr",
  self_review: "review",
  // 1.3 checks and the Claude-led path (#1, 23 Nov): every playbook step has a column
  doc_readiness: "plan", design_check: "review", design_check_parts: "review", cross_contract_check: "review", live_verify: "review", criteria_verify: "review",
  claude_setup: "plan", claude_lead: "plan", claude_handback: "review",
  // side jobs on an open PR
  rebase_prepare: "pr", rebase_apply: "pr", rebase_publish: "pr", pr_screenshots: "pr", ci_watch_check: "pr",
};

/** The Claude-led ticket's live phase → its column (report_progress sets data.lead.livePhase as it works). */
const PHASE_STAGE: Record<string, StageKey> = { understand: "plan", plan: "plan", build: "build", review: "review", verify: "review" };
export function leadPhase(t: Pick<Task, "data">): string | undefined {
  return t.data?.lead?.livePhase ?? t.data?.lead?.phase;
}

const STEP_TEXT: Record<string, string> = {
  prepare_workspace: "Prepared the workspace", context_pack: "Read the project notes", analyse: "Understood the ticket",
  plan: "Wrote the plan", plan_review: "Checked the plan", plan_gate: "Plan approval", implement_test: "Built and tested",
  reviews: "Code, security and QA review", propose_memory: "Noted what it learned", prepublish: "Final checks",
  report: "Wrote the PR description", preview: "Took the screenshots and wrote the report", request_approval: "PR approval", publish: "Raised the PR", ticket_report: "Sent the ticket report",
  record_memory: "Updated the project notes", retrospective: "Learned from the ticket", requirements_interview: "Asked about the requirements", requirements_confirm: "Requirements confirmed",
  requirements_handoff: "Handed over to planning", understand: "Read the ticket and every repository", contract: "Agreed how the repositories connect",
  lead_plan: "Planned every repository", run_parts: "Built the repositories", integration_check: "Checked the repositories fit together", ticket_verify: "Independent checks of the ticket",
  publish_parts: "Raised the PRs", part_ready: "Part ready", fix_prepare: "Read the PR comments and checks", fix_plan: "Decided what to fix",
  fix_apply: "Made the fixes", fix_review: "Checked the fixes", fix_gate: "Fixes shown to you", fix_publish: "Pushed the fixes",
  qa_prepare: "Got the PR ready to test", qa_plan: "Wrote the test plan", qa_run: "Ran the tests", qa_triage: "Sorted the findings",
  qa_gate: "QA result shown to you", qa_publish: "Posted the QA result", fetch_pr: "Read the PR", review_pr: "Reviewed the PR",
  review_gate: "Review shown to you", post_review: "Posted the review", existing_work: "Checked what is already built",
  self_review: "Wrote the self-review",
  doc_readiness: "Fresh-eyes check of the plan", design_check: "Compared the screens with Figma", design_check_parts: "Compared the screens with Figma", cross_contract_check: "Checked related tickets in the other repository",
  live_verify: "Clicked through the change in the app", criteria_verify: "Proved every acceptance criterion",
  claude_setup: "Prepared the workspaces", claude_lead: "Claude session: understand, plan, build, review", claude_handback: "Final checks per repository",
  rebase_prepare: "Fetched the latest base", rebase_apply: "Brought the base branch in", rebase_publish: "Pushed the update",
  pr_screenshots: "Took the PR screenshots", ci_watch_check: "Watched the CI",
};

/** The agent that usually does a step (steps.agent is only filled when the step ends). */
const STEP_AGENT: Record<string, string> = {
  analyse: "analyst", plan: "planner", plan_review: "plan-reviewer", implement_test: "implementer", reviews: "reviewer", report: "reporter",
  propose_memory: "memory-keeper", record_memory: "memory-keeper", retrospective: "retrospective", understand: "lead", contract: "contract", lead_plan: "lead-planner",
  run_parts: "coordinator", integration_check: "integration-reviewer", ticket_verify: "ticket-checker", review_pr: "pr-reviewer", fix_plan: "comment-resolver",
  fix_apply: "implementer", fix_review: "reviewer", qa_plan: "qa-planner", qa_run: "qa-tester", qa_triage: "qa-triager",
  requirements_interview: "interviewer", ticket_report: "report-writer", claude_lead: "lead", doc_readiness: "goldfish",
  pr_screenshots: "screenshotter", rebase_apply: "implementer",
};

const AGENT_NAME: Record<string, string> = {
  triage: "Sorter", analyst: "Analyst", planner: "Planner", "plan-reviewer": "Plan checker", implementer: "Implementer", reviewer: "Reviewer",
  reporter: "PR writer", "memory-keeper": "Note keeper", "rules-writer": "Rules writer", onboarder: "Onboarder", "doc-reader": "Document reader",
  intent: "Conductor", interviewer: "Interviewer", explorer: "Explorer", lead: "Lead engineer", contract: "Contract writer",
  "lead-planner": "Lead planner", coordinator: "Coordinator", "integration-reviewer": "Integration checker", analyser: "Analyser",
  "pr-reviewer": "PR reviewer", screenshotter: "Screenshot taker", "ci-explainer": "CI result explainer", "comment-resolver": "Comment fixer", "qa-planner": "QA planner",
  "qa-tester": "QA engineer", "qa-triager": "QA sorter", "stack-profiler": "Setup checker", "report-writer": "Report writer",
};

/** What the ready (idle) agents do, for the Agents view. */
const AGENT_ROLE: [string, string][] = [
  ["intent", "Reads your Teams messages and decides what to do."],
  ["planner", "Reads the ticket, designs and code, then writes the plan."],
  ["implementer", "Writes the code and runs the tests for one repository."],
  ["reviewer", "Checks the change against the plan and the team's standards."],
  ["lead", "Splits a ticket across repositories and keeps them in step."],
  ["pr-reviewer", "Reviews a pull request and shows you the comments first."],
  ["comment-resolver", "Works through review comments and failing checks on your PR."],
  ["qa-tester", "Tests a PR like a user would and drafts issues for you."],
];

export const agentName = (a?: string | null) => (a ? AGENT_NAME[a] ?? a.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()) : "");

/** The model behind an agent, in short words ("Opus", "Sonnet", "Haiku", "Test model"). */
export function agentTier(agent?: string | null, model?: string | null): string {
  const s = loadSettings();
  if (s.models.provider === "mock") return "Test model";
  const m = (model ?? (agent && AGENTS[agent] ? s.models[AGENTS[agent].tier] : "") ?? "").toLowerCase();
  if (m.includes("opus")) return "Opus";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  const tier = agent && AGENTS[agent]?.tier;
  return tier ? tier[0].toUpperCase() + tier.slice(1) : "";
}

function steps(t: Task): string[] {
  try { return getPlaybook(t.playbook ?? "").steps.map((s) => s.name); } catch { /* a recipe-only flow (plan_scope, batch, ...) */ }
  try { return getRecipe(t.playbook ?? "").steps.map((s) => s.name); } catch { return []; }
}
const currentStep = (t: Task) => steps(t)[t.step_index];

export function stateLabel(t: Pick<Task, "state" | "data"> & { playbook?: string | null }): string {
  if (handledOutside(t)) return OUTSIDE_LABEL[outsideOf(t)?.status ?? "done"];
  const held = reviewHeld(t);
  if (held) return held;
  if (workspaceOnly({ state: t.state, playbook: t.playbook ?? null })) return "Workspace ready – the lead session is working";
  if (t.state === "DONE" && hasOpenPr(t)) return STATE_LABEL.PR_OPEN;
  if (t.state === "PAUSED" && t.data?.stuck) return "Stuck";                // E13: an agent hit its round limit
  return STATE_LABEL[t.state] ?? t.state.toLowerCase().replace(/_/g, " ");
}
export const stateTone = (t: Pick<Task, "state" | "data">): Tone => (reviewHeld(t) ? (t.data?.selfReview?.verdict === "blocked" ? "bad" : "you") : TONE[t.state] ?? "wait");

/**
 * 1.3 F5 – honest status: while the self-review (data.selfReview) is not "ready", a ticket waiting for the PR approval
 * or with its PR open is shown "In review" with its blockers – never "Done" or plain "PR open".
 */
export function reviewHeld(t: Pick<Task, "state" | "data">): string | undefined {
  const r = t.data?.selfReview;
  if (!r?.verdict || r.verdict === "ready" || t.data?.merged || t.data?.prMerged) return undefined;
  if (!["AWAITING_APPROVAL", "PUBLISHING", "PR_OPEN", "DONE", "STALE", "FAILED_PUBLISH"].includes(t.state)) return undefined;
  if (t.state === "DONE" && !hasOpenPr(t)) return undefined;
  const n = Number(r.blockers) || 0;
  return r.verdict === "blocked" ? `In review – ${n} blocker${n === 1 ? "" : "s"}` : "In review – needs you";
}

function prUrls(t: Pick<Task, "data">): string[] {
  return [t.data.pr?.url, ...(Array.isArray(t.data.prs) ? t.data.prs.map((x: any) => x?.url) : [])].filter((x): x is string => typeof x === "string" && !!x);
}
const prLabel = (url: string) => { const m = /\/pull\/(\d+)/.exec(url); return m ? `#${m[1]}` : url; };
const hasOpenPr = (t: Pick<Task, "data">) => prUrls(t).length > 0 && !t.data.merged && !t.data.prMerged && !t.data.prClosed;

/** Board stage of a task: where the work is, independent of who it waits for. */
export function stageOf(t: Task): StageKey {
  if (t.state === "DONE") return hasOpenPr(t) ? "pr" : "done";
  if (t.state === "CANCELLED" || t.state === "CLOSED" || t.state === "MERGED") return "done";   // 3.10.2: a closed or merged PR waits for nothing
  if (["DETECTED", "TRIAGED", "AWAITING_START"].includes(t.state)) return "waiting";
  if (t.state === "PUBLISHING" || t.state === "FAILED_PUBLISH") return "pr";
  if (workspaceOnly(t)) { const lead = workspaceLead(t); return lead && lead.id !== t.id ? stageOf(lead) : "plan"; }   // 2.6.3: follows the lead session
  if (t.state === "PART_READY") return "review";
  if (t.state === "WAITING_PARTS") return "build";
  if (t.state === "PR_OPEN") return "pr";                                   // #1: by state, not by a step index that can shift
  const step = currentStep(t);
  if (step === "claude_lead") return PHASE_STAGE[leadPhase(t) ?? ""] ?? "plan";
  if (t.state === "QUEUED" && t.step_index === 0 && !stepsFor(t.id).length) return "waiting";
  if (!step) return t.state === "NEEDS_INFO" ? "plan" : "waiting";
  return STEP_STAGE[step] ?? "plan";
}

/** % of the recipe done for one task. */
function pctOf(t: Task): number {
  // 2.6.3: a workspace prepared for the lead session is not work done – the bar follows the lead's real progress
  if (workspaceOnly(t)) { const lead = workspaceLead(t); return lead && lead.id !== t.id ? pctOf(lead) : 0; }
  if (["DONE", "PART_READY", "PR_OPEN"].includes(t.state)) return 100;
  const all = steps(t).length;
  // the Claude session is one long step: its own reported progress fills that step's share of the bar
  const livePct = Number(t.data?.lead?.livePct);
  if (all && currentStep(t) === "claude_lead" && Number.isFinite(livePct)) return Math.round(((t.step_index + livePct / 100) / all) * 100);
  return progressFrom(t.step_index, all);
}

const nowText = (t: Task) => taskNow(t).now;

// ------------------------------------------------------------------ needs you

export interface NeedItem {
  id: string; kind: "question" | "start" | "approval" | "problem" | "rule"; taskId: string; ref: string; title: string; detail: string;
  options: Action[]; recommended?: number; freeText?: Action; at: string;
  /** Every question with its own options (the dashboard shows one answer box per question; the first option is recommended). */
  questions?: import("../core/questions.js").Question[];
  /** Posting {answers: string[]} here answers every question at once – the same path as a Teams reply. */
  answerAll?: Action;
}

/** The per-question answer action of an item (dashboard → the same answerTask as Teams, echoed to Teams). */
const answerAllAction = (taskId: string, qs: Question[]): Action => ({ label: "Send answers", method: "POST", path: "/api/act", body: { id: taskId, action: "answers", key: questionsKey(qs) }, primary: true });

const short = (s: unknown, n = 220) => { const t = String(s ?? "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const refOf = (t: Task) => t.source_ref ?? t.id;

const APPROVAL_TITLE: Record<string, string> = {
  implement_plan: "Approve the plan?", create_pr: "Raise the PR?", confirm_requirements: "Confirm the requirements?",
  post_review: "Post the review comments?", push_fixes: "Push the fixes?", create_issues: "Post the QA result?", post_jira_comment: "Post the Jira comment?",
};

/** Questions, "start?" for large tasks, approvals and stopped work – each with the actions that answer it. */
export function needsYou(): NeedItem[] {
  const out: NeedItem[] = [];
  for (const t of listTasks({ states: ["NEEDS_INFO", "AWAITING_START", "AWAITING_APPROVAL", "STALE", "PAUSED", "FAILED", "FAILED_PUBLISH"], limit: 100 })) {
    if (handledOutside(t)) continue;
    if (t.kind === "part" && t.state !== "NEEDS_INFO") continue;           // the lead carries approvals for its parts
    const ref = refOf(t);
    const base = { taskId: t.id, ref, at: t.updated_at };
    if (t.state === "NEEDS_INFO") {
      const qs = normaliseQuestions(t.data.questions, 10);
      const one = qs.length === 1 ? qs[0] : undefined;
      out.push({
        ...base, id: `q:${t.id}`, kind: "question",
        title: one ? (one.title ? `${one.title} – ${one.question}` : one.question) : qs.length ? `${qs.length} questions` : "A question for you",
        detail: one ? short(one.why ? `Why: ${one.why}` : t.title ?? "", one.why ? 400 : undefined) : short(qs.map((q, i) => `${i + 1}. ${q.question}`).join("  ")),
        options: actionsFor(t),
        recommended: one?.options.length && !one.noPick ? 0 : undefined,
        questions: qs,
        answerAll: answerAllAction(t.id, qs),
      });
    } else if (t.state === "AWAITING_START" && ["left", "unclear"].includes(outsideOf(t)?.status ?? "") && !outsideOf(t)!.released) {
      const o = outsideOf(t)!;
      out.push({ ...base, id: `s:${t.id}`, kind: "start", title: o.status === "unclear" ? `Was "${short(t.title ?? ref, 80)}" done somewhere else?` : `Start the rest of "${short(t.title ?? ref, 80)}"?`,
        detail: `${o.why}${o.left?.length ? ` Left: ${o.left.join("; ")}` : ""}`, options: actionsFor(t), recommended: 0 });
    } else if (t.state === "AWAITING_START") {
      out.push({
        ...base, id: `s:${t.id}`, kind: "start", title: `Start "${short(t.title ?? ref, 80)}"?${t.size ? ` (size ${t.size})` : ""}`,
        detail: !t.playbook ? `Assigned to you${t.data.ticket?.status ? ` · Jira: ${t.data.ticket.status}` : ""}. Nothing starts until you press Start.` : "Large tasks wait for your go-ahead.",
        options: [...actionsFor(t).filter((x) => (x.body as any)?.action === "start"), { label: "Later", method: "POST", path: "", local: true }, ...actionsFor(t).filter((x) => (x.body as any)?.action !== "start")],
        recommended: 0,
      });
    } else if (t.state === "AWAITING_APPROVAL") {
      const a = latestApproval(t.id);
      if (!a || a.state !== "pending") continue;
      const choices = approvalChoices(a.action);
      out.push({
        ...base, id: `a:${a.id}`, kind: "approval", title: APPROVAL_TITLE[a.action] ?? "Approve?", detail: short(t.title ?? ""),
        options: actionsFor(t),
        recommended: 0,
      });
    } else {
      out.push({
        ...base, id: `p:${t.id}`, kind: "problem", title: stateLabel(t), detail: short(t.error ?? nowText(t)),
        options: actionsFor(t),
        recommended: 0,
      });
    }
  }
  // a side job beside an item (a comment fix on an open PR…) that asked: the item itself is not in NEEDS_INFO
  for (const j of askingJobs()) {
    const t = getTask(j.itemId);
    if (!t || out.some((x) => x.taskId === t.id && x.kind === "question")) continue;
    const qs = normaliseQuestions(j.questions, 10);
    if (!qs.length) continue;
    out.push({
      taskId: t.id, ref: refOf(t), at: j.at, id: `jq:${j.jobId}`, kind: "question",
      title: qs.length === 1 ? qs[0].question : `${qs.length} questions`, detail: short(`${j.type.replace(/_/g, " ")} on ${refOf(t)}`),
      options: [], questions: qs, answerAll: answerAllAction(t.id, qs),
    });
  }
  // the assistant's open choice in Teams ("together or side by side?") – answered here like a reply in Teams
  const conv = conductorChoice();
  if (conv) out.push(conv);
  // 3.11: rules learned from your answers wait here for your yes (before: on the Project memory page)
  if (v311On("knowledgePage")) for (const p of loadProjects()) for (const x of rulesOf(p.id)) {
    const rule = (state: string, label: string, primary = false): Action => ({ label, method: "POST", path: "/api/knowledge/rule", body: { project: p.id, id: x.id, state }, primary });
    out.push({ id: `r:${p.id}:${x.id}`, kind: "rule", taskId: "", ref: p.id, at: x.at, title: `Keep this rule for every ticket? ${x.rule}`, detail: `Learned from ${x.from}${x.ticket ? ` (${x.ticket})` : ""}`, options: [rule("confirmed", "Keep it", true), rule("rejected", "Drop it")], recommended: undefined });
  }
  const order = { question: 0, approval: 1, start: 2, problem: 3, rule: 4 };
  return out.sort((a, b) => order[a.kind] - order[b.kind] || a.at.localeCompare(b.at));
}

const rulesOf = (pid: string) => { try { return rulesList(pid).filter((x) => x.state === "proposed"); } catch { return []; } };

/** Waiting jobs that asked the user something (engine v2: questions kept on the job, the item keeps its state). */
function askingJobs(): { jobId: string; itemId: string; type: string; questions: unknown; at: string }[] {
  try {
    const rows = db().prepare("SELECT id, item_id, type, data, updated_at FROM jobs WHERE state='waiting' AND json_extract(data,'$.questions') IS NOT NULL ORDER BY updated_at").all() as any[];
    return rows.map((r) => { const d = JSON.parse(r.data || "{}"); return { jobId: r.id, itemId: r.item_id, type: r.type, questions: d.questions, at: r.updated_at }; });
  } catch { return []; }
}

/** The Conductor's pending choice (setAwaiting) as a dashboard question; each option is sent as a reply ("1", "2"…). */
function conductorChoice(): NeedItem | undefined {
  try {
    const a = getAwaiting() as any;
    if (!a || a.type !== "conductor" || !a.question) return undefined;
    const opts: string[] = Array.isArray(a.options) ? a.options.map((o: any) => String(o?.label ?? o ?? "")).filter(Boolean) : [];
    return {
      id: `c:${a.at}`, kind: "question", taskId: "", ref: "Assistant", at: new Date(a.at).toISOString(),
      title: short(a.question, 200), detail: "Your assistant is waiting for this choice (asked in Teams).",
      options: opts.length
        ? opts.map((o, i) => ({ label: o, method: "POST" as const, path: "/api/message", body: { text: String(i + 1) }, primary: i === 0 }))
        : a.calls?.length ? [{ label: "Yes", method: "POST" as const, path: "/api/message", body: { text: "yes" }, primary: true }, { label: "No", method: "POST" as const, path: "/api/message", body: { text: "no" } }] : [],
      freeText: { label: "Reply", method: "POST", path: "/api/message", ask: "Your reply" },
      recommended: opts.length ? 0 : undefined,
    };
  } catch { return undefined; }
}

// ------------------------------------------------------------------ working now

export interface WorkingCard {
  taskId: string; ref: string; title: string; repo: string; agent: string; agentLabel: string; tier: string;
  line: string; progress: number; minutes: number; tokens: number; step: string;
}

function runningStep(taskId: string): { name: string; agent: string | null; model: string | null; started_at: string } | undefined {
  return db().prepare("SELECT name, agent, model, started_at FROM steps WHERE task_id=? AND status='running' ORDER BY id DESC LIMIT 1").get(taskId) as any;
}

/** One card per running job: agent, model, ticket and repo, the plain activity line, progress, minutes, tokens. */
export function workingNow(now = Date.now()): WorkingCard[] {
  const act = new Map<string, ActivityRow>(listActivity().map((a) => [a.task_id, a]));
  // an item whose job only waits for a slot (or another ticket) has no agent working on it – it is in the queue view
  return listTasks({ states: ["RUNNING", "PUBLISHING"], limit: 50 }).filter((t) => !slotWait(t)).map((t) => {
    const a = act.get(t.id);
    const st = runningStep(t.id);
    const step = a?.step ?? st?.name ?? currentStep(t) ?? "";
    const agent = a?.agent ?? st?.agent ?? STEP_AGENT[step] ?? "";
    const since = a?.started_at ?? st?.started_at ?? t.updated_at;
    const lead = t.kind === "part" && t.data.leadId ? getTask(t.data.leadId) : undefined;
    return {
      taskId: t.id, ref: lead ? refOf(lead) : refOf(t), title: t.title ?? "", repo: t.project_id,
      agent, agentLabel: agentName(agent) || "Working", tier: agentTier(agent, st?.model),
      line: a?.line ?? nowText(t), progress: a?.progress ?? pctOf(t),
      minutes: Math.max(0, Math.round((now - new Date(since).getTime()) / 60_000)),
      tokens: a?.tokens ?? t.tokens_used, step,
    };
  });
}

// ------------------------------------------------------------------ board

export interface BoardCard {
  id: string; ref: string; title: string; size: string | null; state: State; label: string; tone: Tone; stage: StageKey;
  now: string; parts: { repo: string; pct: number; state: string }[]; prs: { url: string; label: string }[];
  tokens: number; cost: number; updated: string; ticketUrl?: string;
  /** 2.6 (G6): tokens (billed), cost and minutes per phase. */
  phases?: { phase: string; tokens: number; cost: number; minutes: number }[];
  /** The ticket's status in Jira right now (e.g. "In Progress", "Blocked"). */
  jiraStatus?: string;
  /** 3.11: a part of it or a job beside it waits for an answer (the item's own state does not say so) */
  asks?: number;
  /** Dashboard v2: the sprint / epic / batch it belongs to, its wave, merge position and the PR it is stacked on. */
  scope?: { id: string; ref: string; level: string }; wave?: number; merge?: string; stackedOn?: string;
}

/**
 * Waiting for a free agent slot, a repository limit or another ticket on the same files: the item is not being worked
 * on, even though its state is RUNNING (its kernel job is queued). Shown as such – never as "Building".
 */
export function slotWait(t: Pick<Task, "id" | "state">): string | undefined {
  if (t.state !== "RUNNING" && t.state !== "QUEUED") return undefined;
  const held = heldReason(t.id);
  if (!held || !/^(waiting for|all slots|repo limit|budget)/i.test(held)) return undefined;
  return /^waiting for /i.test(held) ? `Waiting for ${held.replace(/^waiting for /i, "").split(/ [–-] /)[0]}` : "Waiting for a free slot";
}

export function boardCard(t: Task): BoardCard {
  const parts = (t.playbook === "dev-lead" || t.playbook === "dev-claude") ? partsOf(t.id) : [];
  const done = t.state === "DONE";
  const wait = slotWait(t);
  // a lead whose parts all wait (none is being built right now) waits too
  const partsWait = t.state === "WAITING_PARTS" && parts.length > 0
    && parts.every((p) => !!slotWait(p) || (["QUEUED", "PAUSED"].includes(p.state) && !p.tokens_used));
  return {
    id: t.id, ref: refOf(t), title: t.title ?? "", size: t.size, state: t.state,
    // the lead says what its parts wait for ("Waiting for KAN-54@nue-backend"), a free slot only when that is the reason
    label: wait ?? (partsWait ? (parts.map((p) => slotWait(p)).find((w) => w && w !== "Waiting for a free slot") ?? "Waiting for a free slot") : stateLabel(t)),
    tone: done && !reviewHeld(t) ? "ok" : wait || partsWait ? "wait" : stateTone(t), stage: stageOf(t), now: nowText(t),
    parts: parts.length ? parts.map((p) => ({ repo: p.project_id, pct: pctOf(p), state: slotWait(p) ?? stateLabel(p) }))
      : (t.playbook === "dev-lead" || t.playbook === "dev-claude") && Array.isArray(t.data.targets) ? t.data.targets.map((r: string) => ({ repo: r, pct: 0, state: "Not started" }))
      : [{ repo: t.project_id, pct: pctOf(t), state: stateLabel(t) }],
    prs: prUrls(t).map((url) => ({ url, label: prLabel(url) })),
    tokens: t.tokens_used + parts.reduce((n, p) => n + p.tokens_used, 0),
    cost: Math.round((t.cost_usd + parts.reduce((n, p) => n + p.cost_usd, 0)) * 100) / 100,
    // 2.6 (G6): where this ticket's tokens and time went, per phase (billable tokens)
    phases: phaseCost([t.id, ...parts.map((p) => p.id)]),
    updated: t.updated_at, ticketUrl: t.data.ticket?.url, jiraStatus: t.source === "jira" ? t.data.ticket?.status : undefined, ...scopeOfCard(t),
    ...(t.state !== "NEEDS_INFO" && v311On("ticketAnswers") ? { asks: [t, ...parts].reduce((n, x) => n + asksOf(x).length, 0) || undefined } : {}),
  };
}

function scopeOfCard(t: Task): Pick<BoardCard, "scope" | "wave" | "merge" | "stackedOn"> {
  const c = colsOf(t.id);
  const root = c.root_id && c.root_id !== t.id ? getTask(c.root_id) : undefined;
  const level = root ? colsOf(root.id).level : "";
  const out: Pick<BoardCard, "scope" | "wave" | "merge" | "stackedOn"> = {};
  if (root && CONTAINERS.includes(level)) out.scope = { id: root.id, ref: refOf(root), level };
  if (t.data.scopeNote?.wave) out.wave = t.data.scopeNote.wave;
  if (t.data.mergePos) out.merge = `${t.data.mergePos.n} of ${t.data.mergePos.of}`;
  if (t.data.stackBase) out.stackedOn = t.data.stackBase.pr ? `#${t.data.stackBase.pr}` : t.data.stackBase.parentRef;
  return out;
}

/** The board: every lane with its cards. Finished work stays visible for `doneDays` days. Containers show in scopes(); a filter keeps one sprint / epic / batch / repo. */
export function board(doneDays = 14, f: ScopeFilter = {}): { stages: { key: StageKey; label: string; items: BoardCard[] }[] } {
  const since = new Date(Date.now() - doneDays * 86_400_000).toISOString();
  const rows = (db().prepare(`SELECT id FROM tasks WHERE kind != 'part' AND COALESCE(level,'ticket') NOT IN ('sprint','epic','batch') AND state != 'CANCELLED' AND (state NOT IN ('DONE','CLOSED') OR updated_at >= ?)
    ORDER BY priority ASC, created_at ASC LIMIT 300`).all(since) as { id: string }[]);
  const cards = rows.map((r) => getTask(r.id)).filter((t): t is Task => !!t && notOutside(t) && inFilter(t, f)).map(boardCard);
  return { stages: STAGES.map(([key, label]) => ({ key, label, items: cards.filter((c) => c.stage === key) })) };
}

/** Why a step ran again, from how its previous run ended. */
export function rerunReason(prev: { status?: string; error?: string | null }): string {
  const e = String(prev?.error ?? "");
  switch (prev?.status) {
    case "interrupted": case "running": return "the service restarted while it ran";
    case "error": return /turns/i.test(e) ? "the agent ran out of steps" : /abort|timeout|stopped/i.test(e) ? "the run was stopped" : "retry after an error";
    case "fail": return "retry after a failed check";
    case "pause": return "resumed after a pause";
    case "need_info": return "after your answer";
    case "await_approval": return "after your decision";
    case "later": case "wait": return "after waiting for another ticket";
    case "ok": return "the change was updated (rework, rebase or a fix)";
    default: return "";
  }
}

// ------------------------------------------------------------------ item timeline (the drawer)

export interface TimelineEntry { at: string | null; title: string; who?: string; mark: "done" | "cur" | "ask" | "bad" | "todo" }

/** Everything about one ticket for the drawer: now, stage, what happened, questions, tokens, cost, PRs, actions. */
export function itemTimeline(id: string) {
  const t = getTask(id);
  if (!t) return undefined;
  const parts = (t.playbook === "dev-lead" || t.playbook === "dev-claude") ? partsOf(t.id) : [];
  const ids = [t.id, ...parts.map((p) => p.id)];
  const ph = ids.map(() => "?").join(",");
  const entries: TimelineEntry[] = [];

  entries.push({ at: t.created_at, title: t.source === "jira" ? "Arrived from Jira" : "Work started", who: [t.size ? `size ${t.size}` : "", t.project_id].filter(Boolean).join(" · "), mark: "done" });

  const stepRows = db().prepare(`SELECT task_id, name, agent, model, status, tokens_in, tokens_out, started_at, ended_at, error FROM steps WHERE task_id IN (${ph}) ORDER BY id`).all(...ids) as any[];
  const lastOf = new Map<string, any>();                       // the previous run of the same step (per repository)
  for (const s of stepRows) {
    if (s.status === "skipped") continue;
    const part = s.task_id !== t.id ? parts.find((p) => p.id === s.task_id)?.project_id : undefined;
    const tokens = (s.tokens_in ?? 0) + (s.tokens_out ?? 0);
    const who = [agentName(s.agent ?? STEP_AGENT[s.name]), part, tokens ? `${Math.round(tokens / 1000)}k tokens` : ""].filter(Boolean).join(" · ");
    const mark: TimelineEntry["mark"] = s.status === "running" ? "cur" : s.status === "failed" || s.status === "error" ? "bad" : s.status === "waiting" ? "ask" : "done";
    // 19 Nov: a step that ran again says WHY (the dashboard showed many builds and tests with no reason)
    const k = `${s.task_id}:${s.name}`;
    const again = lastOf.has(k) ? rerunReason(lastOf.get(k)) : "";
    lastOf.set(k, s);
    entries.push({ at: s.ended_at ?? s.started_at, title: (STEP_TEXT[s.name] ?? s.name.replace(/_/g, " ")) + (again ? ` (again – ${again})` : "") + (mark === "bad" && s.error ? `: ${short(s.error, 100)}` : ""), who, mark });
  }

  for (const a of db().prepare(`SELECT * FROM approvals WHERE task_id IN (${ph}) ORDER BY requested_at`).all(...ids) as any[]) {
    entries.push({ at: a.requested_at, title: `Asked you: ${(APPROVAL_TITLE[a.action] ?? "approve?").replace(/\?$/, "").toLowerCase()}`, mark: a.state === "pending" ? "ask" : "done" });
    if (a.decided_at && (a.state === "approved" || a.state === "rejected")) {
      entries.push({ at: a.decided_at, title: a.state === "approved" ? "You approved" : `You asked for changes${a.reason ? `: ${short(a.reason, 120)}` : ""}`, who: a.channel ? `via ${a.channel}` : undefined, mark: "done" });
    }
  }

  for (const c of (Array.isArray(t.data.clarifications) ? t.data.clarifications : []) as any[]) {
    entries.push({ at: c.at ?? null, title: `You answered: ${short(c.reply ?? c.answer, 120)}`, who: short((c.questions ?? []).join(" / "), 140), mark: "done" });
  }

  const SKIP = new Set(["approval_needed", "needs_info"]);
  const seen = new Set<string>();
  for (const n of db().prepare(`SELECT kind, title, created_at FROM notifications WHERE task_id IN (${ph}) AND channel='inbox' ORDER BY created_at`).all(...ids) as any[]) {
    if (SKIP.has(n.kind) || seen.has(n.title)) continue;
    seen.add(n.title);
    entries.push({ at: n.created_at, title: short(n.title, 140), mark: n.kind === "failed" || n.kind === "paused" ? "bad" : "done" });
  }

  const refs = [t.source_ref, t.id].filter(Boolean) as string[];
  const chat = db().prepare(`SELECT ts, direction, text FROM chat_log WHERE item_id IN (${ph}) OR task_ref IN (${refs.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 20`).all(...ids, ...refs) as any[];
  for (const c of chat.reverse()) entries.push({ at: c.ts, title: c.direction === "in" ? `You said: ${short(c.text, 120)}` : `Sent you: ${short(c.text, 120)}`, who: "Teams", mark: "done" });

  entries.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));

  // what is still to come
  const all = steps(t);
  if (!["DONE", "CANCELLED", "FAILED"].includes(t.state)) {
    const startedNow = stepRows.some((s) => s.task_id === t.id && s.status === "running");
    for (const name of all.slice(t.step_index + (startedNow ? 1 : 0))) entries.push({ at: null, title: STEP_TEXT[name] ?? name.replace(/_/g, " "), mark: "todo" });
  }

  const stage = stageOf(t);
  const a = latestApproval(t.id);
  void a;
  // the same next steps Teams offers, as buttons (api/actions.ts runs the same code as the Teams command)
  const actions = actionsFor(t);
  const { now, waitingFor } = taskNow(t);
  return {
    ...boardCard(t), now, waitingFor, eta: etaText(t), stageIndex: STAGES.findIndex(([k]) => k === stage),
    stages: STAGES.map(([key, label]) => ({ key, label })),
    agent: agentName(runningStep(t.id)?.agent ?? STEP_AGENT[currentStep(t) ?? ""]) || undefined,
    questions: normaliseQuestions(t.data.questions, 10),
    // 3.11: answered right here – the ticket's own questions, those of its repository parts and of jobs beside them
    asks: v311On("ticketAnswers") ? [t, ...parts].flatMap((x) => asksOf(x).map((a) => ({ ...a, from: x.id === t.id ? a.about : [x.project_id, a.about].filter(Boolean).join(" · "), action: answerAllAction(x.id, a.questions) })))
      .filter((a, i, all) => all.findIndex((b) => b.key === a.key) === i) : undefined,
    branch: t.branch, error: t.error ?? undefined, kind: t.kind,
    timeline: entries, actions, deps: dependencyView(t.id),
    // 3.2 (Step 0): tokens the lead and each helper really read, with calls and peak context
    usage: usageView(liveUsage(t) ?? t.data.lead?.usage),
    conflict: t.data.conflict?.state ? { state: t.data.conflict.state, files: t.data.conflict.files ?? [], why: t.data.conflict.why, base: t.data.conflict.base, at: t.data.conflict.at } : undefined,
  };
}

// ------------------------------------------------------------------ dashboard v2: sprint / epic / batch trees (Phase 6)

const CONTAINERS = ["sprint", "epic", "batch"];
const LEVEL_NAME: Record<string, string> = { sprint: "Sprint", epic: "Epic", batch: "Batch" };
const isMergedRow = (t: Pick<Task, "state" | "data">) => t.state === "MERGED" || !!t.data?.mergedAt || (t.state === "DONE" && prUrls(t).length > 0);
interface ItemCols { level: string; parent_id: string | null; root_id: string | null }
const colsOf = (id: string): ItemCols => (db().prepare("SELECT level, parent_id, root_id FROM tasks WHERE id=?").get(id) as any) ?? { level: "ticket", parent_id: null, root_id: null };

/** A small card for the scope tree (one ticket of a wave). */
export interface ScopeCard { id: string; ref: string; title: string; state: State; label: string; tone: Tone; repo: string; pr?: string; prUrl?: string; stackedOn?: string; merge?: string; wave?: number }

function scopeCard(t: Task, wave?: number): ScopeCard {
  const prs = prUrls(t);
  const stack = t.data.stackBase;
  return {
    id: t.id, ref: refOf(t), title: t.title ?? "", state: t.state, label: isMergedRow(t) ? "Merged" : stateLabel(t), tone: isMergedRow(t) || (t.state === "DONE" && !reviewHeld(t)) ? "ok" : stateTone(t),
    repo: t.project_id, pr: prs[0] ? prLabel(prs[0]) : undefined, prUrl: prs[0], stackedOn: stack ? (stack.pr ? `#${stack.pr}` : stack.parentRef) : undefined,
    merge: t.data.mergePos ? `${t.data.mergePos.n} of ${t.data.mergePos.of}` : undefined, wave,
  };
}

/** Edges among a set of items (depends_on / stacks_on / same_area), by ref. */
function edgesAmong(ids: string[]): { from: string; to: string; type: string }[] {
  if (!ids.length) return [];
  const ph = ids.map(() => "?").join(",");
  const rows = db().prepare(`SELECT from_id, to_id, type FROM edges WHERE from_id IN (${ph}) AND to_id IN (${ph}) AND type IN ('depends_on','stacks_on','same_area')`).all(...ids, ...ids) as any[];
  const ref = (id: string) => { const t = getTask(id); return t ? refOf(t) : id; };
  return rows.map((r) => ({ from: ref(r.from_id), to: ref(r.to_id), type: r.type }));
}

/** Waves of a scope's children: Kahn levels over depends_on / stacks_on among them (what the scheduler enforces). */
function wavesOf(kids: Task[]): Task[][] {
  const ids = new Set(kids.map((k) => k.id));
  const needs = new Map(kids.map((k) => [k.id, new Set<string>()]));
  if (kids.length) {
    const ph = kids.map(() => "?").join(",");
    for (const r of db().prepare(`SELECT from_id, to_id FROM edges WHERE type IN ('depends_on','stacks_on') AND from_id IN (${ph})`).all(...kids.map((k) => k.id)) as any[]) {
      if (ids.has(r.to_id) && r.to_id !== r.from_id) needs.get(r.from_id)!.add(r.to_id);
    }
  }
  const done = new Set<string>();
  const waves: Task[][] = [];
  for (;;) {
    const w = kids.filter((k) => !done.has(k.id) && [...needs.get(k.id)!].every((d) => done.has(d)));
    if (!w.length) break;
    waves.push(w);
    w.forEach((k) => done.add(k.id));
  }
  const left = kids.filter((k) => !done.has(k.id));
  if (left.length) waves.push(left);                  // a loop: shown as one last wave (the plan message names it)
  return waves;
}

export interface ScopeFilter { sprint?: string; epic?: string; repo?: string; scope?: string }

/** Does an item belong to the filter? sprint / epic / scope = the container's id or ref; repo = project id. */
function inFilter(t: Task, f: ScopeFilter): boolean {
  if (f.repo && t.project_id !== f.repo) return false;
  const want = f.scope ?? f.sprint ?? f.epic;
  if (!want) return true;
  const c = colsOf(t.id);
  const root = c.root_id ? getTask(c.root_id) : undefined;
  return !!root && (root.id === want || root.source_ref === want) && (!f.sprint || colsOf(root.id).level === "sprint") && (!f.epic || colsOf(root.id).level === "epic");
}

/**
 * Sprint / epic / batch trees for the dashboard: each scope with its waves, merge order, stacked PRs and dependency
 * edges. Before the children exist the planned waves (ticket keys) are shown. Finished scopes stay `doneDays` days.
 */
export function scopes(f: ScopeFilter = {}, doneDays = 14) {
  const since = new Date(Date.now() - doneDays * 86_400_000).toISOString();
  const rows = db().prepare(`SELECT id FROM tasks WHERE level IN ('sprint','epic','batch') AND state != 'CANCELLED' AND (state NOT IN ('DONE','CLOSED') OR updated_at >= ?)
    ORDER BY priority ASC, created_at DESC LIMIT 50`).all(since) as { id: string }[];
  const out = [];
  for (const r of rows) {
    const c = getTask(r.id);
    if (!c) continue;
    const want = f.scope ?? f.sprint ?? f.epic;
    if (want && c.id !== want && c.source_ref !== want) continue;
    const level = colsOf(c.id).level;
    if (f.sprint && level !== "sprint") continue;
    if (f.epic && level !== "epic") continue;
    const sc = c.data.scope ?? {};
    const kids = (db().prepare("SELECT id FROM tasks WHERE parent_id=? AND state != 'CANCELLED' AND kind != 'part' ORDER BY created_at, rowid").all(c.id) as { id: string }[])
      .map((x) => getTask(x.id)).filter((x): x is Task => !!x);
    const shown = f.repo ? kids.filter((k) => k.project_id === f.repo) : kids;
    if (f.repo && !shown.length && !(sc.plan?.tickets ?? []).some((t: any) => t.repo === f.repo)) continue;
    const waves: { n: number; items: ScopeCard[] }[] = kids.length
      ? wavesOf(kids).map((w, n) => ({ n: n + 1, items: w.filter((k) => shown.includes(k)).map((k) => scopeCard(k, n + 1)) })).filter((w) => w.items.length)
      : (sc.plan?.waves ?? []).map((w: string[], n: number) => ({ n: n + 1, items: w.map((key: string) => {
          const i = (sc.issues ?? []).find((x: any) => x.key === key) ?? {};
          return { id: "", ref: key, title: i.title ?? "", state: "DETECTED" as State, label: "Planned", tone: "wait" as Tone, repo: (sc.plan?.tickets ?? []).find((t: any) => t.key === key)?.repo ?? c.project_id, wave: n + 1 };
        }).filter((x: ScopeCard) => !f.repo || x.repo === f.repo) })).filter((w: { items: ScopeCard[] }) => w.items.length);
    const byRef = new Map(kids.map((k) => [refOf(k), k]));
    const orderRefs: string[] = sc.mergeOrder?.length ? sc.mergeOrder : sc.plan?.order ?? [];
    const mergeOrder = orderRefs.map((ref, n) => {
      const k = byRef.get(ref);
      return { n: n + 1, ref, pr: k && prUrls(k)[0] ? prLabel(prUrls(k)[0]) : undefined, label: k ? (isMergedRow(k) ? "Merged" : stateLabel(k)) : "Planned",
        tone: (k ? (isMergedRow(k) ? "ok" : stateTone(k)) : "wait") as Tone, stackedOn: k?.data.stackBase ? (k.data.stackBase.pr ? `#${k.data.stackBase.pr}` : k.data.stackBase.parentRef) : undefined };
    }).filter((m: { ref: string }) => !f.repo || byRef.get(m.ref)?.project_id === f.repo || !byRef.get(m.ref));
    const stacked = kids.filter((k) => k.data.stackBase).map((k) => ({ ref: refOf(k), pr: prUrls(k)[0] ? prLabel(prUrls(k)[0]) : undefined, on: k.data.stackBase.parentRef, onPr: k.data.stackBase.pr ? `#${k.data.stackBase.pr}` : undefined, branch: k.data.stackBase.branch }));
    const done = kids.filter((k) => isMergedRow(k) || k.state === "DONE").length;
    out.push({
      id: c.id, ref: refOf(c), title: c.title ?? refOf(c), level, levelLabel: LEVEL_NAME[level] ?? level, state: c.state, label: stateLabel(c), tone: c.state === "DONE" && !reviewHeld(c) ? "ok" : stateTone(c),
      now: taskNow(c).now, done, total: kids.length || (sc.issues ?? []).length, pct: kids.length ? Math.round((done / kids.length) * 100) : 0,
      waves, mergeOrder, stacked, edges: edgesAmong(kids.map((k) => k.id)),
      repos: [...new Set(kids.length ? kids.map((k) => k.project_id) : (sc.plan?.tickets ?? []).map((t: any) => t.repo))],
      tokens: c.tokens_used + kids.reduce((n, k) => n + k.tokens_used, 0), cost: Math.round((c.cost_usd + kids.reduce((n, k) => n + k.cost_usd, 0)) * 100) / 100,
      ticketUrl: sc.epic?.url, warnings: (c.data.orderWarned ?? []).length,
    });
  }
  return out;
}

/** Choices for the dashboard filters: open sprints, epics and batches, and the repositories. */
export function scopeFilters() {
  const rows = db().prepare(`SELECT id, source_ref, title, level FROM tasks WHERE level IN ('sprint','epic','batch') AND state NOT IN ('CANCELLED')
    ORDER BY created_at DESC LIMIT 60`).all() as any[];
  const pick = (lv: string) => rows.filter((r) => r.level === lv).map((r) => ({ id: r.id, ref: r.source_ref ?? r.id, title: r.title ?? r.source_ref ?? r.id }));
  const repos = (db().prepare("SELECT DISTINCT project_id FROM tasks WHERE kind != 'part' ORDER BY project_id").all() as any[]).map((r) => r.project_id).filter(Boolean);
  return { sprints: pick("sprint"), epics: pick("epic"), batches: pick("batch"), repos };
}

/** The drawer's dependency view: what this item needs, what waits for it, its scope and merge position. */
export function dependencyView(id: string) {
  const t = getTask(id);
  if (!t) return undefined;
  const rows = db().prepare("SELECT from_id, to_id, type FROM edges WHERE (from_id=?1 OR to_id=?1) AND type IN ('depends_on','stacks_on','same_area')").all(t.id) as any[];
  const card = (oid: string, type: string) => { const o = getTask(oid); return o ? { id: o.id, ref: refOf(o), type, label: isMergedRow(o) ? "Merged" : stateLabel(o), pr: prUrls(o)[0] ? prLabel(prUrls(o)[0]) : undefined } : undefined; };
  const needs = rows.filter((r) => r.from_id === t.id && r.type !== "same_area").map((r) => card(r.to_id, r.type)).filter(Boolean);
  const neededBy = rows.filter((r) => r.to_id === t.id && r.type !== "same_area").map((r) => card(r.from_id, r.type)).filter(Boolean);
  const sameArea = rows.filter((r) => r.type === "same_area").map((r) => card(r.from_id === t.id ? r.to_id : r.from_id, r.type)).filter(Boolean);
  const c = colsOf(t.id);
  const root = c.root_id && c.root_id !== t.id ? getTask(c.root_id) : undefined;
  const scope = root && CONTAINERS.includes(colsOf(root.id).level) ? { id: root.id, ref: refOf(root), title: root.title ?? refOf(root), wave: t.data.scopeNote?.wave } : undefined;
  if (!needs.length && !neededBy.length && !sameArea.length && !scope) return undefined;
  return { needs, neededBy, sameArea, scope, mergeNote: t.data.mergeNote ?? undefined, stackedOn: t.data.stackBase ? { ref: t.data.stackBase.parentRef, pr: t.data.stackBase.pr ? `#${t.data.stackBase.pr}` : undefined, branch: t.data.stackBase.branch } : undefined };
}

// ------------------------------------------------------------------ agents, queue

/** Why the scheduler holds this item's queued job right now (kernel), or undefined. */
export function heldReason(itemId: string): string | undefined {
  try { return ((db().prepare("SELECT activity FROM jobs WHERE item_id=? AND state='queued' AND type<>'ci_watch' ORDER BY priority, created_at LIMIT 1").get(itemId) as any)?.activity) || undefined; } catch { return undefined; }
}

function queueReason(t: Task, runningCount: number, maxParallel: number): { why: string; tone: Tone } {
  if (t.state === "AWAITING_START") return { why: "Needs your start", tone: "you" };
  if (isPaused()) return { why: "New work is paused", tone: "you" };
  const held = heldReason(t.id);
  // #11: whatever the scheduler holds the job for is the reason ("low memory …" too) – never a generic "Starting soon"
  if (held) return { why: held.charAt(0).toUpperCase() + held.slice(1), tone: /your|you /.test(held) ? "you" : "wait" };
  if (t.data.retryAt && new Date(t.data.retryAt).getTime() > Date.now()) {
    return { why: `Tries again at ${new Date(t.data.retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, tone: "wait" };
  }
  if (t.data.waitFor) {
    const lead = getTask(t.data.waitFor);
    if (lead && !["DONE", "CANCELLED", "FAILED", "AWAITING_APPROVAL", "NEEDS_INFO"].includes(lead.state)) return { why: `Waits for ${refOf(lead)}`, tone: "wait" };
  }
  if (t.kind === "part" && t.data.leadId) {
    const lead = getTask(t.data.leadId);
    if (lead && !buildsTogether(lead)) {
      const targets: string[] = lead.data.targets ?? [];
      const before = targets.slice(0, Math.max(0, targets.indexOf(t.project_id)));
      const ps = partsOf(lead.id);
      if (before.some((r) => { const p = ps.find((x) => x.project_id === r); return !!p && !["PART_READY", "DONE"].includes(p.state); })) {
        return { why: "Waits for the repository before it", tone: "wait" };
      }
    }
  }
  if (runningCount >= maxParallel) return { why: "Waiting for a free slot", tone: "wait" };
  return { why: "Starting soon", tone: "work" };
}

/** Busy agents, ready agents with what they do, and the queue with why each item waits. */
export function agents() {
  const s = loadSettings();
  const busy = workingNow();
  const busyAgents = new Set(busy.map((b) => b.agent));
  // also tickets whose job went back to the queue to wait (e.g. "waiting for KAN-45 – same files")
  const queued = [...listTasks({ states: ["QUEUED", "AWAITING_START"], limit: 100 }), ...listTasks({ states: ["RUNNING"], limit: 100 }).filter((t) => !!heldReason(t.id) && /^waiting/i.test(heldReason(t.id)!))];
  const queue = queued.map((t, i) => ({ pos: i + 1, taskId: t.id, ref: refOf(t), title: t.title ?? "", repo: t.project_id, ...queueReason(t, busy.length, s.limits.maxParallel) }));
  return {
    slots: (() => { const sp = slotPlan(s); return { used: busy.length, total: sp.slots, cap: sp.cap, limitedBy: sp.limitedBy ?? null, perRepo: s.limits.maxPerProject }; })(),
    busy,
    ready: AGENT_ROLE.filter(([k]) => !busyAgents.has(k)).map(([k, what]) => ({ agent: k, label: agentName(k), tier: agentTier(k), what })),
    queue,
  };
}

// ------------------------------------------------------------------ background timers

export function timers() {
  return listTimers().map((x) => ({
    name: x.name, detail: x.detail ?? "", every: x.every, lastRun: x.lastRun, nextRun: x.nextRun, state: x.state,
    label: x.state === "running" ? "Running" : x.state === "failed" ? "Failed" : x.state === "healthy" ? "Healthy" : "Scheduled",
    tone: (x.state === "running" ? "work" : x.state === "failed" ? "bad" : x.state === "healthy" ? "ok" : "wait") as Tone,
    error: x.error,
  }));
}

// ------------------------------------------------------------------ connections

export interface ConnectionCard {
  provider: string; name: string; tone: Tone; label: string; account: string; checked: string | null; detail?: string;
  usedFor: string; action?: { label: string; href?: string; hint?: string };
}

const CONN: [string, string, string, boolean][] = [   // provider, name, used for, required
  ["jira", "Jira", "Tickets", true], ["github", "GitHub", "Code and pull requests", true], ["figma", "Figma", "Designs", true],
  ["teams", "Microsoft Teams", "Messages and approvals", true], ["notion", "Notion", "Product documents (optional)", false],
  ["slack", "Slack", "Messages (optional)", false],
];
const FORM_PROVIDERS = new Set(["jira", "github", "slack", "teams", "notion", "figma"]);

/** Every tool: state in plain words, account, last check, and the Connect / Reconnect link. */
export function connections(): ConnectionCard[] {
  const rows = new Map((db().prepare("SELECT * FROM connections").all() as any[]).map((r) => [r.provider, r]));
  let health = new Map<string, any>();
  try { health = new Map((db().prepare("SELECT * FROM connector_health").all() as any[]).map((r) => [r.provider, r])); } catch { /* older database */ }
  const out: ConnectionCard[] = [];
  for (const [p, name, usedFor, required] of CONN) {
    let row = rows.get(p);
    let provider = p;
    if (p === "teams" && rows.get("teams-personal")) { row = rows.get("teams-personal"); provider = "teams-personal"; }
    if (!row && p === "slack") continue;                           // Slack is shown only when it is set up
    const meta = safeJson<any>(row?.meta, {});
    const st = row?.status;
    const tone: Tone = !row ? (required ? "you" : "wait") : st === "connected" ? "ok" : st === "error" ? "bad" : "you";
    const label = !row ? "Not connected" : st === "connected" ? "Connected" : st === "expired" ? "Sign-in expired" : st === "pending-admin" ? "Waiting for admin" : "Not working";
    const href = FORM_PROVIDERS.has(provider) ? `/connect/${provider}` : undefined;
    const action = st === "connected" ? undefined : href ? { label: row ? "Reconnect" : "Connect", href }
      : { label: "Reconnect", hint: `Run "aiw connect ${provider}" in a terminal` };
    const detail = provider === "teams-personal" ? (meta.mode === "bot" ? "Two-way chat" : "Your private chat")
      : meta.auth === "figma-desktop" ? "Figma desktop app" : meta.auth ? "Browser sign-in" : meta.source === "gh-cli" ? "GitHub CLI sign-in" : row ? "Access token" : undefined;
    const card: ConnectionCard = { provider, name, tone, label, account: row?.account ?? "", checked: row?.updated_at ?? null, usedFor, action,
      detail: st !== "connected" && meta.lastError ? short(meta.lastError, 120) : detail };
    // the health loop's last check (intake/health.ts): down / rate limited beats the stored connection status
    const h = row ? health.get(provider === "teams-personal" ? "teams" : provider) : undefined;
    if (h?.state === "down") Object.assign(card, { tone: "bad" as Tone, label: "Disconnected", checked: h.since, detail: h.detail ? short(h.detail, 120) : card.detail,
      action: card.action ?? { label: "Reconnect", hint: `Run "aiw connect ${provider === "teams-personal" ? "teams-personal" : provider}" in a terminal` } });
    else if (h?.state === "limited") Object.assign(card, { tone: "wait" as Tone, label: "Rate limited", checked: h.since, detail: h.detail ? short(h.detail, 120) : card.detail });
    else if (h?.state === "up" && h.last_ok) card.checked = h.last_ok;
    out.push(card);
  }
  const s = loadSettings();
  const mock = s.models.provider === "mock";
  out.push({ provider: "model", name: "Model access", tone: mock ? "you" : "ok", label: mock ? "Test model" : "Connected",
    account: s.models.provider === "claude-login" ? "Claude sign-in" : mock ? "No real work is done" : "API key", checked: null, usedFor: "The agents",
    action: mock ? { label: "Set up", hint: 'Run "aiw setup" to choose real model access' } : undefined });
  return out;
}

// ------------------------------------------------------------------ activity feed

export interface FeedLine { at: string; tone: Tone; text: string; ref?: string; taskId?: string; self?: boolean }

const KIND_TONE: Record<string, Tone> = {
  approval_needed: "you", needs_info: "you", awaiting_start: "you", stale: "you", paused: "bad", failed: "bad", connector_problem: "bad",
  done: "ok", published: "ok", pr_raised: "ok",
};

/** Newest first: inbox notifications and the Teams conversation, in plain words. */
export function feed(limit = 40): FeedLine[] {
  const notes = (db().prepare("SELECT task_id, kind, title, created_at FROM notifications WHERE channel='inbox' ORDER BY created_at DESC LIMIT ?").all(limit) as any[])
    .map((n) => ({ at: n.created_at, tone: KIND_TONE[n.kind] ?? (/answer(ed)? .*(itself|without asking)/i.test(n.title) ? "ok" : "work"), text: short(n.title, 160), taskId: n.task_id ?? undefined,
      self: /itself|without asking/i.test(n.title) || undefined }));
  const chat = (db().prepare("SELECT ts, direction, text, task_ref FROM chat_log ORDER BY id DESC LIMIT ?").all(limit) as any[])
    .map((c) => ({ at: c.ts, tone: (c.direction === "in" ? "wait" : "work") as Tone, text: `${c.direction === "in" ? "You" : "Sent you"}: ${short(c.text, 140)}`, ref: c.task_ref ?? undefined }));
  return [...notes, ...chat].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit) as FeedLine[];
}

// ------------------------------------------------------------------ overview (the full snapshot)

function uptimeText(startedAt?: string): string {
  if (!startedAt) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 60_000));
  return m < 60 ? `up ${m} m` : `up ${Math.floor(m / 60)} h ${m % 60} m`;
}

/** The knowledge page's state for the header: built?, published link, changed since when. */
function knowledgeLine(): { built: boolean; upToDate: boolean; url: string | null; changedSince: string | null; changes: string[] } | null {
  try {
    const st = pageState();
    return { built: st.exists, upToDate: st.exists && !st.needsPublish, url: st.url ?? null, changedSince: st.needsPublish ? st.builtAt ?? null : null, changes: st.changes.slice(0, 4) };
  } catch { return null; }
}

/** Everything the page shows at once – also the snapshot the stream sends on connect. */
export function overview() {
  const rt = readRuntime();
  const paused = isPaused();
  const needs = needsYou();
  const working = workingNow();
  const b = board();
  const conns = connections();
  const counts = Object.fromEntries((db().prepare("SELECT state, COUNT(*) AS n FROM tasks WHERE kind != 'part' GROUP BY state").all() as any[]).map((r) => [r.state, r.n]));
  // tickets handled outside are in their own list, not "in progress"
  for (const r of db().prepare("SELECT id, state FROM tasks WHERE kind != 'part' AND json_extract(data,'$.outside.status') IS NOT NULL").all() as any[]) if (handledOutside(getTask(r.id))) counts[r.state]--;
  const n = (...st: string[]) => st.reduce((x, s) => x + (counts[s] ?? 0), 0);
  const s = loadSettings();
  const needConn = conns.filter((c) => c.tone !== "ok" && c.tone !== "wait");
  return {
    at: new Date().toISOString(), features: { knowledge: v311On("knowledgePage") },
    service: { running: true, paused, pausedUntil: paused ? getMeta("paused_until") ?? null : null, version: rt?.version ?? VERSION,
      startedAt: rt?.startedAt ?? null, uptime: uptimeText(rt?.startedAt), mock: s.models.provider === "mock",
      // 21 Nov (Phase D): the auto-mode switch in the header
      mode: s.workflow.mode === "auto" ? "auto" : "normal",
      // 21 Nov: the knowledge page – up to date, or changed since it was last published (Claude Code publishes it)
      knowledge: knowledgeLine() },
    top: {
      needsYou: needs.length, agentsBusy: working.length, slots: slotPlan(s).slots,
      inProgress: n("RUNNING", "QUEUED", "PUBLISHING", "WAITING_PARTS", "NEEDS_INFO", "AWAITING_APPROVAL", "STALE", "PAUSED", "REJECTED", "FAILED_PUBLISH", "ASKING_LEAD"),
      waiting: n("DETECTED", "TRIAGED", "AWAITING_START"),
      connections: { ok: conns.filter((c) => c.tone === "ok").length, total: conns.length, toCheck: needConn.length },
      cost: costTile(),
    },
    needs, working, outside: outsideList(), board: b, feed: feed(), timers: timers(), connections: conns, scopes: scopes(), filters: scopeFilters(),
  };
}

/** Cost of the last 7 days and how much of the model input came from the prompt cache (cheaper, same answers). */
function costTile(): { usd: number; cacheHit: number | null } | null {
  try {
    const r = db().prepare("SELECT COALESCE(SUM(cost_usd),0) AS usd, COALESCE(SUM(cache_read),0) AS cr, COALESCE(SUM(fresh_in),0) AS fi, COALESCE(SUM(cache_write),0) AS cw FROM steps WHERE started_at > ?")
      .get(new Date(Date.now() - 7 * 86_400_000).toISOString()) as any;
    const all = Number(r.cr) + Number(r.fi) + Number(r.cw);
    return { usd: Math.round(Number(r.usd) * 100) / 100, cacheHit: all ? Math.round((Number(r.cr) / all) * 100) : null };
  } catch { return null; }
}

/** The overview, shared between clients for a moment (the bus drops it as soon as something changes). */
export const overviewSnapshot = () => snapshot(overview);

// ------------------------------------------------------------------ routes for api/server.ts

/** ?sprint=&epic=&scope=&repo= (ids or refs; anything else is ignored). */
export function filterOf(u: URL): ScopeFilter {
  const v = (k: string) => { const x = (u.searchParams.get(k) ?? "").trim(); return x && x.length < 80 && /^[\w@.-]+$/.test(x) ? x : undefined; };
  return { sprint: v("sprint"), epic: v("epic"), scope: v("scope"), repo: v("repo") };
}

type Handler = (m: RegExpMatchArray, body: any, url: URL) => unknown;
class NotFound extends Error { status = 404; }

/** Read-only routes for the dashboard. Hook-in: `for (const [m, re, h] of dashboardRoutes) r(m, re, h);` in api/server.ts. */
export const dashboardRoutes: [string, RegExp, Handler][] = [
  ["GET", /^\/api\/overview$/, () => overview()],
  ["GET", /^\/api\/needs$/, () => needsYou()],
  ["GET", /^\/api\/working$/, () => workingNow()],
  ["GET", /^\/api\/board$/, (_m, _b, u) => board(Number(u.searchParams.get("days") ?? 14) || 14, filterOf(u))],
  ["GET", /^\/api\/scopes$/, (_m, _b, u) => ({ scopes: scopes(filterOf(u), Number(u.searchParams.get("days") ?? 14) || 14), filters: scopeFilters() })],
  ["GET", /^\/api\/items\/([^/]+)\/timeline$/, (m) => itemTimeline(decodeURIComponent(m[1])) ?? Promise.reject(new NotFound("item not found"))],
  ["GET", /^\/api\/agents$/, () => agents()],
  ["GET", /^\/api\/timers$/, () => timers()],
  ["GET", /^\/api\/connections$/, () => connections()],
  ["GET", /^\/api\/feed$/, (_m, _b, u) => feed(Math.min(200, Number(u.searchParams.get("limit") ?? 40) || 40))],
  // 3.8 (A3): what each session of a ticket was given and did; (F2) the outward actions; (F4) waiting on you; (E2) project memory
  ["GET", /^\/api\/items\/([^/]+)\/context$/, (m) => itemContext(decodeURIComponent(m[1]))],
  ["GET", /^\/api\/ledger$/, (_m, _b, u) => ({ rows: ledgerRows(u.searchParams.get("item") ?? undefined) })],
  ["GET", /^\/api\/waiting$/, () => waitingRows()],
  ["GET", /^\/api\/projects\/([^/]+)\/memory$/, (m) => projectMemory(decodeURIComponent(m[1]))],
  ["GET", /^\/api\/memory$/, () => allMemory()],
];

/** 3.8 (A3): the Context tab – required sources read / skipped / missing, skills per phase, prompts (with tokens), compactions. */
export async function itemContext(id: string) {
  const t = getTask(id);
  if (!t) throw new NotFound("item not found");
  const E = await import("../engine/sessionEvents.js");
  const SL = await import("../engine/sourceLedger.js");
  const P = await import("../agents/phaseSkills.js");
  const a = E.contextAudit(t.id);
  const required = await SL.requiredSources(t).catch(() => []);
  const unread = new Set((await SL.unreadSources(t.id).catch(() => [])).map((x) => x.id));
  const skipped = new Map(a.sourcesSkipped.map((x) => [x.ref, x.why]));
  const loaded = new Set(a.skills.map((x) => x.skill));
  return {
    sources: required.map((r) => ({ id: r.id, label: r.label, state: skipped.has(r.id) ? "skipped" : unread.has(r.id) ? "missing" : "read", why: skipped.get(r.id) })),
    phases: (["plan", "build", "fix"] as const).map((ph) => ({ phase: ph, required: P.PHASES[ph].required, loaded: P.PHASES[ph].required.filter((x) => loaded.has(x)) })),
    // 3.10 (part 7): in order – every message with its reason and blocks, the driver's choices, the questions that were stopped
    timeline: v310On("contextView") ? E.contextTimeline(t.id) : [],
    skills: a.skills, prompts: a.prompts, compactions: a.compactions, cleared: a.cleared, helperReports: a.helperReports, reopened: a.reopened,
    // 3.9.4 (B6): the brain notes each brief was built from
    brainNotes: a.brainNotes,
    ledger: ledgerRows(t.id),
    // 3.9 (T9): the links, files, folders and notes the owner sent in Teams, each with its read state
    userInputs: (await import("../engine/userInputs.js")).inputsView(t.id),
  };
}

export function ledgerRows(itemId?: string) {
  try { return db().prepare(itemId ? "SELECT * FROM ledger WHERE task_id=? ORDER BY id DESC LIMIT 200" : "SELECT * FROM ledger ORDER BY id DESC LIMIT 200").all(...(itemId ? [itemId] : [])) as any[]; } catch { return []; }
}

/** 3.8: the Project memory view – every project's memory plus what waits on you. */
export async function allMemory() {
  const { loadProjects } = await import("../core/config.js");
  const projects = await Promise.all(loadProjects().map(async (p) => ({ id: p.id, ...(await projectMemory(p.id)) })));
  return { projects, ...(await waitingRows()) };
}

export async function waitingRows() {
  const W = await import("../engine/waiting.js");
  return { waiting: W.waitingOnYou() };
}

/** 3.8 (E2): the Project page – proven profile, confirmed / proposed rules, project-wide answers, lessons, skill feedback. */
export async function projectMemory(pid: string) {
  const PP = await import("../brain/projectProfile.js");
  const A = await import("../engine/askLadder.js");
  const R = await import("../engine/retro.js");
  let lessons: any[] = [];
  const K = await import("../brain/shared/knowledge.js");
  try { lessons = K.lessonList(pid).slice(-30); } catch { lessons = []; }
  return { profile: PP.readProfile(pid) ?? null, rules: K.rulesList(pid), answers: A.projectAnswers(pid), lessons, skillFeedback: R.readSkillFeedback() };
}
