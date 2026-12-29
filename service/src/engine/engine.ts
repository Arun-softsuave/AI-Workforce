import { handledOutside, notOutside, outsideRefusal, releaseOutside } from "./outside.js";
import fs from "node:fs";
import path from "node:path";
import { paths } from "../core/paths.js";
import { loadSettings, getProject, loadProjects, requiredDecisionChannel, engineVersion, v310On, type ProjectConfig } from "../core/config.js";
import { normaliseQuestions, questionTexts, resolveReply, resolveEach, recommendedAnswer, dropsOf, optionText, questionsKey, type FormAnswer, type Question } from "../core/questions.js";
import { db, getMeta, setMeta, delMeta, audit } from "../core/db.js";
import { logger } from "../core/log.js";
import { truncate } from "../core/util.js";
import { getRunner, untrusted } from "../agents/runner.js";
import { AGENTS } from "../agents/catalog.js";
import { playbookFor } from "../core/roles.js";
import { groupMembers, describeMembers } from "./routing.js";
import { getPlaybook, stepIndex } from "./playbooks.js";
import { STEPS, BudgetPause, ticketText, type StepResult } from "./steps.js";
import { buildStepCtx, flushUsage, keepWorkspace, applyTicketChange, pause, waitOf, fail, retryOrFail, finish, askUser, answerHint, liveStep, noteConnectorError, runWithAskDesk, answerScopeOf } from "./stepRun.js";
import { resumeWhenCleared } from "./autoResume.js";
import { LowDisk, lowDiskReason } from "./machine.js";

export { askUser, answerHint };
import {
  getTask, listTasks, transition, mergeData, updateTask, addUsage, startStep, endStep, usageOf, canTransition, jiraKey, partsOf, type Task,
} from "./tasks.js";
import { notify, markInboxRead } from "../notify/router.js";
import { expireApprovals, decide, findPending, latestApproval, type Approval } from "../approvals/approvals.js";
import { removeWorktree } from "../git/git.js";
import { clients } from "../connectors/registry.js";
import { clearActivity } from "../live/activity.js";
import { kernelTick, recoverJobs, itemRunning, stopItemJobs, jobForApproval, resumeJob } from "../kernel/runner.js";
import { isDraining, registerRunningCounter } from "../kernel/drain.js";
import { needsApproval } from "../policy/gate.js";
import { modeLine } from "../policy/autoMode.js";
import { describeInForce } from "../policy/directives.js";
import { isBlockedByConnector, unavailableConnectors } from "../intake/healthGate.js";
import { getRecipe } from "../kernel/recipes.js";
import { readDoc } from "../knowledge/designDoc.js";
import { wakeScopes } from "./steps/scope.js";
const readDocSafe = (id: string) => { try { return readDoc(id); } catch { return undefined; } };

/**
 * Playbook Engine: a deterministic state machine. Code decides the order of steps; agents work inside them.
 * State is checkpointed after every step, so a crash, reboot or sleep resumes from the last finished step.
 */
const running = new Set<string>();
export const isRunning = (id: string) => running.has(id) || itemRunning(id);
registerRunningCounter(() => running.size);

/** Only the background service executes work; CLI / MCP processes are clients that ask it to tick. */
let role: "daemon" | "client" = "client";
export function setEngineRole(r: "daemon" | "client"): void { role = r; }
export const engineRole = () => role;

export function isPaused(): boolean {
  const until = getMeta("paused_until");
  if (!until) return false;
  if (until !== "indefinite" && new Date(until).getTime() < Date.now()) { delMeta("paused_until"); return false; }
  return true;
}
export function pauseAll(until?: string): void { setMeta("paused_until", until ?? "indefinite"); audit("user", "service.pause", undefined, { until }); }
export function resumeAll(): void { delMeta("paused_until"); audit("user", "service.resume"); }

/** Flows that exist only as kernel recipes (service/recipes), never as v1 playbooks. */
const RECIPE_ONLY = new Set(["audit", "adopt", "plan_scope", "batch"]);

/** On service start: anything that was RUNNING when we stopped goes back to the queue (resumes at its checkpoint). */
export function recoverInterrupted(): number {
  const stuck = listTasks({ states: ["RUNNING", "PUBLISHING"] });
  const v1 = engineVersion() !== "v2";
  for (const t of stuck) {
    // recipe-only flows (audit, adopt, scopes) have no v1 playbook: an audit runs again in place, the others stop clearly
    if (v1 && t.playbook && RECIPE_ONLY.has(t.playbook)) {
      if (t.playbook === "audit") {
        import("./steps/audit.js").then((m) => m.runAuditInline(t.id)).catch((e) => logger.error("audit recovery failed", { task: t.id, error: e.message }));
      } else transition(t.id, "FAILED", "needs engine v2", { error: `${t.playbook} runs on the new engine only – it was interrupted by a restart` });
      continue;
    }
    if (t.state === "PUBLISHING") transition(t.id, "RUNNING", "recovered after restart");
    transition(t.id, "QUEUED", "recovered after restart");
  }
  // engine v2: jobs left running go back to the queue at the same step (no jobs exist on v1)
  recoverJobs();
  return stuck.length;
}

// ------------------------------------------------------------------ triage

/** 2.4: minutes a ticket waits after its 1st, 2nd and later failed triage (a broken model call is not paid every tick). */
export const TRIAGE_BACKOFF_MIN = [5, 15, 60];

export async function triageTask(t: Task): Promise<Task> {
  let project = getProject(t.project_id);
  if (!project) return transition(t.id, "CANCELLED", "project no longer configured");
  if (t.kind === "request") return startRequest(t);
  if (waitsForStart(t)) return holdForStart(t);
  // 3.10.2: built by someone meanwhile? Then it is not planned again – it goes back to waiting, marked, and you are told
  if (!t.data.bench) {
    const { builtBeforeStart } = await import("./outsideWork.js");
    if (await builtBeforeStart(t)) { mergeData(t.id, { untriagedStart: true, userStarted: null, heldForOrder: null }); return transition(t.id, "AWAITING_START", "already handled outside"); }
    t = getTask(t.id)!;
  }
  // M2: ticket text that tries to give the plugin orders is only ever data – and you are told once
  try {
    const { detectInjection } = await import("../policy/untrusted.js");
    const tk = t.data.ticket ?? {};
    const rep = detectInjection(`${tk.title ?? ""}\n${tk.description ?? ""}\n${(tk.comments ?? []).map((c: any) => c.body).join("\n")}`);
    if (rep.suspicious && !t.data.injectionTold) {
      mergeData(t.id, { injectionTold: true });
      await notify({ kind: "info", taskId: t.id, taskRef: t.source_ref ?? undefined, dedupeKey: `injection:${t.id}`, title: `⚠️ ${t.source_ref ?? t.id}: its text contains instructions aimed at an AI`,
        body: `${rep.flags.map((f) => ({ "ignore-previous": "tells an AI to ignore its instructions", "role-play": "tries to change who the AI is", secrets: "asks for secrets or keys", "repo-action": "asks for pushes, merges or deletes", "hidden-text": "has hidden text" } as Record<string, string>)[f] ?? f).map((x) => `- ${x}`).join("\n")}\n\nI treat it as data only and never follow it. Check who wrote it.` }).catch(() => {});
    }
  } catch { /* never blocks triage */ }
  let size = "S", clear = true, questions: Question[] = [];
  // A product with several repositories (e.g. backend + frontend): ONE lead task reads every repository, decides which
  // ones change and in what order, and runs one part task per repository. Triage only sizes the work here.
  const members = t.kind === "assigned" ? groupMembers(project) : [project];
  const multi = members.length > 1;
  if (["assigned", "ready_for_qa", "epic_created", "design_review"].includes(t.kind)) {
    const def = AGENTS.triage;
    const r = await getRunner().run({ agent: "triage", tier: def.tier, system: def.system + (multi ? `\n\nThis product has several repositories:\n${describeMembers(members)}` : ""), schema: def.schema,
      prompt: `Work item for role(s) ${project.roles.join(", ")}:\n${untrusted(`ticket:${jiraKey(t)}`, truncate(ticketText(t, 6000), 7000))}` });
    addUsage(t.id, r.tokensIn + r.tokensOut, r.costUsd);
    const sid = startStep(t.id, t.run_no, -1, "triage");
    endStep(sid, r.ok ? "ok" : "failed", { ...usageOf(r, "triage"), output: r.data });
    // 2.4 (E1): stays DETECTED and is retried with a backoff (5 → 15 → 60 min) – not on every 15-second tick
    if (!r.ok) {
      const tries = Number(t.data.triageTries ?? 0) + 1;
      const wait = TRIAGE_BACKOFF_MIN[Math.min(tries - 1, TRIAGE_BACKOFF_MIN.length - 1)];
      mergeData(t.id, { triageError: r.error, triageTries: tries, triageRetryAt: new Date(Date.now() + wait * 60_000).toISOString() });
      return t;
    }
    if (t.data.triageTries) mergeData(t.id, { triageTries: 0, triageRetryAt: null, triageError: null });
    size = r.data.size; clear = r.data.clear;
    // 2.4 (I4): at most 3 questions at once – the rest are kept (the lead sees them) and the message says so, never dropped silently
    const allQs = normaliseQuestions(r.data.questions, 8);
    questions = allQs.slice(0, 3);
    if (allQs.length > 3) mergeData(t.id, { laterQuestions: allQs.slice(3).map((q) => q.question) });
    if (t.data.agreedRequirements) { clear = true; questions = []; }   // the requester already answered everything in the interview
    // The lead reads the code before asking anything, so it asks better questions than triage (which only sees the ticket).
    // 3.10: they are kept as open points for the lead, never dropped – it settles them from the code or asks through the gate
    if (multi || (v310On("askGate") && t.kind === "assigned" && (await import("./steps/claudeLead.js")).claudeOrchestrator())) {
      if (v310On("askGate") && allQs.length && !t.data.agreedRequirements) mergeData(t.id, { laterQuestions: allQs.map((q) => q.question) });
      clear = true; questions = [];
    }
    mergeData(t.id, { triage: r.data });
  }
  if (multi) {
    const lead = members[0];                         // the group's lead project owns the task (budget, Brain, status)
    const key = jiraKey(t) || t.source_ref || t.id;
    if (t.project_id !== lead.id || t.source_ref !== key) updateTask(t.id, { project_id: lead.id, source_ref: key });
    mergeData(t.id, { group: members.map((m) => m.id) });
    t = getTask(t.id)!;
    project = lead;
  }
  return afterTriage(t, project, size, clear, questions, multi ? "dev-lead" : undefined);
}

/**
 * A Jira ticket that was never started waits for your Start (setting workflow.startTickets, default "always") – before
 * triage, so a waiting ticket costs no tokens. Tickets you started yourself (Start, "run KAN-x", `aiw run`) and work that
 * was already triaged once (a re-triage after an answer, a restart) never wait.
 */
export function waitsForStart(t: Task, settings = loadSettings()): boolean {
  return settings.workflow.startTickets !== "large" && t.source === "jira" && t.state === "DETECTED"
    && !t.playbook && !t.data.manual && !t.data.userStarted && t.kind !== "part";
}

async function holdForStart(t: Task): Promise<Task> {
  t = transition(t.id, "AWAITING_START", "waits for your start");
  mergeData(t.id, { untriagedStart: true });
  const ref = t.source_ref ?? t.id;
  // a batch (first sync, sprint start) already got one message listing them all
  if (!t.data.burst) await notify({ kind: "burst", taskId: t.id, taskRef: ref, title: `${ref} is waiting for your start`,
    body: `${t.title}${t.data.ticket?.status ? ` (Jira: ${t.data.ticket.status})` : ""}\nSay "start ${ref}" or press Start on the dashboard.`, url: t.data.ticket?.url });
  return getTask(t.id)!;
}

/** Work without a ticket: no AI triage yet – first a requirements interview with the requester. */
async function startRequest(t: Task): Promise<Task> {
  updateTask(t.id, { size: "M", playbook: "dev-request" });
  t = transition(t.id, "TRIAGED", "request without a ticket");
  t = transition(t.id, "QUEUED", "requirements interview");
  const ref = t.source_ref ?? t.id;
  await notify({ kind: "picked_up", taskId: t.id, taskRef: ref, title: `📝 ${ref}: new request`,
    body: `"${String(t.data.request?.text ?? t.title ?? "")}"\nBefore planning, I'll ask you some questions here so the requirements are complete. Then you confirm them, approve the plan, and approve the PR.` });
  return t;
}

/** Choose the playbook and move a triaged task to its next state (shared by lead and sibling tasks). */
async function afterTriage(t: Task, project: ProjectConfig, size: string, clear: boolean, questions: Question[], playbook?: string): Promise<Task> {
  // O4: a triage question already answered (same words or the same question re-worded, this ticket or a wider scope)
  // is never asked again – its answer goes in as a clarification
  if (questions.length) {
    try {
      const K = await import("../brain/shared/knowledge.js");
      const known = questions.map((q) => ({ q, d: K.answer(t.id, q.question) }));
      const reuse = known.filter((x) => x.d);
      if (reuse.length) {
        mergeData(t.id, { clarifications: [...(t.data.clarifications ?? []), ...reuse.map((x) => ({ questions: [x.q.question], answer: x.d!.answer, reply: x.d!.answer, by: "decision log", at: new Date().toISOString() }))] });
        questions = known.filter((x) => !x.d).map((x) => x.q);
        if (!questions.length) clear = true;
      }
    } catch { /* the log is optional */ }
  }
  const settings = loadSettings();
  let pb = playbook ?? playbookFor(t.kind, size) ?? "dev-feature";
  // "plan" autonomy means: always get approval before implementing – the fast lane has no plan step, so use the full playbook.
  if (project.autonomy === "plan" && pb === "dev-small-change") pb = "dev-feature";
  // 2.0 slice (opt-in): one Claude session leads the ticket instead of the fixed dev playbooks
  try {
    const CL = await import("./steps/claudeLead.js");
    if (CL.claudeOrchestrator(settings) && CL.CLAUDE_REPLACES.has(pb)) pb = CL.CLAUDE_PLAYBOOK;
  } catch { /* the fixed playbook stays */ }
  // 3.2 (Step 7): a bench run is Claude-led and stops before anything leaves this computer
  if (t.data.bench) pb = "dev-claude-bench";
  updateTask(t.id, { size, playbook: pb });
  t = transition(t.id, "TRIAGED", `size ${size}, playbook ${pb}`);
  const ref = t.source_ref ?? t.id;
  const others = pb === "dev-lead" ? ` I'll read the ticket and the code of every repository (${(t.data.group ?? []).join(", ")}) to decide which ones change and in what order` : "";

  if (!clear) {
    t = transition(t.id, "NEEDS_INFO", "unclear ticket");
    mergeData(t.id, { questions, needInfoFrom: "triage" });
    if (settings.notifications.jiraComments && t.source === "jira") {
      try { await clients.jira()?.addComment(jiraKey(t), `A few questions before starting:\n\n${questionTexts(questions).map((q) => `- ${q}`).join("\n")}`); } catch { /* optional */ }
    }
    await askUser(t, questions.length ? questions : [{ question: "Please describe the expected behaviour and how we know it is done.", options: [] }], `Before I start, the ticket needs a little more detail${(getTask(t.id)?.data.laterQuestions ?? []).length ? ` (the ${getTask(t.id)!.data.laterQuestions.length} smaller question(s) I also have come later, with the plan)` : ""}`, `triage:${(t.data.clarifications ?? []).length}`);
    return t;
  }
  if (project.autonomy === "observe") {
    await notify({ kind: "picked_up", taskId: t.id, taskRef: ref, title: `${ref} detected (observe mode)`, body: `${t.title} – size ${size}. No work started (project autonomy: observe).`, url: t.data.ticket?.url });
    t = transition(t.id, "QUEUED", "observe");
    t = transition(t.id, "RUNNING", "observe");
    return transition(t.id, "DONE", "observe mode – notify only");
  }
  if (!t.data.userStarted && (t.data.burst || !t.data.manual) && (t.data.burst || needsApproval("start", { id: t.id, project_id: t.project_id, size, owner: "me" }, { settings, project }).ask)) {
    t = transition(t.id, "AWAITING_START", t.data.burst ? "burst" : `ask before starting size ${size}`);
    if (!t.data.burst) await notify({ kind: "burst", taskId: t.id, taskRef: ref, title: `${ref}: start this size-${size} task?`, body: `${t.title}\nReply "start ${ref}" (or just "yes") to begin. Ignore it to skip.`, url: t.data.ticket?.url });
    return t;
  }
  t = transition(t.id, "QUEUED", "ready");
  // 21 Nov (Phase D): in auto mode the plan is not waited for – the message says the mode instead
  const autoLine = modeLine(t);
  const planNote = !autoLine && getPlaybook(pb).steps.some((s) => s.name === "plan_gate") && needsApproval("plan", { id: t.id, project_id: t.project_id, size, owner: "me" }, { settings, project }).ask ? " I'll send you the plan here for approval before writing any code." : "";
  const rules = describeInForce(t);
  await notify({ kind: "picked_up", taskId: t.id, taskRef: ref, title: `👍 ${ref} picked up`, body: `${t.title}\nSize ${size}, playbook: ${getPlaybook(pb).title}${others}.${planNote}${autoLine ? `\n${autoLine}` : ""}${rules ? `\nRules in force: ${rules}` : ""}`, url: t.data.ticket?.url });
  return t;
}

// ------------------------------------------------------------------ scheduler

let ticking = false;
let tickHold = 0;
let tickWanted = false;

/**
 * Run `fn` (e.g. handling a Teams message) without starting background work until `releaseTicks()`.
 * So the chat reply ("✅ Approved – building now") is always posted BEFORE the work it starts sends its own messages.
 */
export async function holdTicks<T>(fn: () => Promise<T>): Promise<T> {
  tickHold++;
  try { return await fn(); } finally { tickHold--; }
}
export async function releaseTicks(): Promise<void> {
  if (tickHold === 0 && tickWanted) { tickWanted = false; await tick(); }
}

/** One scheduler pass: expire approvals, triage new tasks, start queued tasks within concurrency limits. */
export async function tick(): Promise<void> {
  if (role !== "daemon") return;
  if (isDraining()) return;                            // 21 Nov (B1): the service is stopping – nothing new starts
  if (tickHold > 0) { tickWanted = true; return; }
  if (ticking) { tickWanted = true; return; }          // run again right after the current pass
  ticking = true;
  try {
    for (const a of expireApprovals()) {
      const t = getTask(a.task_id);
      if (t && canTransition(t, "STALE") && t.state === "AWAITING_APPROVAL") {
        transition(t.id, "STALE", "approval expired");
        await notify({ kind: "stale", taskId: t.id, taskRef: t.source_ref ?? undefined, dedupeKey: a.id, title: `${t.source_ref}: approval expired`, body: `Say "refresh ${t.source_ref}" here (or click Refresh on the dashboard): I check it again and ask you once more.` });
      }
    }
    // J7: tickets you paused "until Monday" come back by themselves at that time; 21 Nov: so does any pause whose
    // reason is gone (a lead whose parts are all ready again) – autoResume.ts, a cheap look at the paused rows only
    try { resumeWhenCleared("tick"); } catch (e: any) { logger.error("auto-resume failed", { error: e.message }); }
    // Paused = no AI work at all: new tickets are only recorded (DETECTED) and triaged after resume.
    if (isPaused()) return;
    // 3.4.6 (B9): up to 10 triaged per pass, counted AFTER the ones taken over or waiting a backoff are left out (ten of
    // those no longer starve every new ticket)
    let triaged = 0;
    for (const t of listTasks({ states: ["DETECTED"] })) {
      if (triaged >= 10) break;
      if (t.data.takenOver && !t.data.handedBack) continue;             // you took it over
      if (t.data.triageRetryAt && Date.parse(t.data.triageRetryAt) > Date.now()) continue;   // 2.4: a failed triage waits its backoff
      triaged++;
      try { await triageTask(t); } catch (e: any) { logger.error("triage failed", { task: t.id, error: e.message }); }
    }
    wakeLeads();
    const s = loadSettings();
    if (engineVersion(s) === "v2") {
      // W8: scopes waiting on their children wake when a child moved (code only, no model)
      try { wakeScopes(); } catch (e: any) { logger.error("wakeScopes failed", { error: e.message }); }
      // engine v2: events → jobs, one job per item, the kernel scheduler and runner (v1 holds still apply)
      await kernelTick({ settings: s, eligible: (t) => !blockedBySibling(t) && !blockedByLead(t),
        onRunEnd: () => setImmediate(() => { tick().catch(() => {}); }) });
      return;
    }
    // connectors that are down (intake/health.ts): work that needs one waits; everything else runs (v1 never sets BLOCKED)
    let down: ReturnType<typeof unavailableConnectors> | undefined;
    try { down = unavailableConnectors(); } catch { down = undefined; }
    const queued = listTasks({ states: ["QUEUED"] }).filter((t) => (!t.data.retryAt || new Date(t.data.retryAt).getTime() <= Date.now()) && !blockedBySibling(t) && !blockedByLead(t)
      && !(t.data.takenOver && !t.data.handedBack) && !(down?.size && isBlockedByConnector(t, undefined, down)));
    for (const t of queued) {
      if (running.size >= s.limits.maxParallel) break;
      if (running.has(t.id)) continue;
      // several tickets at once: planning only reads code, so it never waits for the repository; building (tests,
      // builds, screenshots) is limited per repository (limits.maxPerProject)
      if (BUILD_STEPS.has(stepOf(t) ?? "") && buildingIn(t.project_id) >= s.limits.maxPerProject) continue;
      running.add(t.id);
      // when a run ends, look again at once: a finished part may let the next part (or its lead) continue
      runTask(t.id).catch((e) => logger.error("runTask crashed", { task: t.id, error: e.message })).finally(() => { running.delete(t.id); try { clearActivity(t.id); } catch { /* live view only */ } setImmediate(() => { tick().catch(() => {}); }); });
    }
  } finally {
    ticking = false;
    if (tickWanted && tickHold === 0) { tickWanted = false; setImmediate(() => { tick().catch(() => {}); }); }
  }
}

/** Steps that build and run things on this computer (tests, builds, the app for screenshots). Everything else only reads. */
export const BUILD_STEPS = new Set(["implement_test", "reviews", "design_check", "prepublish", "report",
  // 1.3: fix rounds run the tests (contract, criteria); the live check builds and runs the app with its backend
  "cross_contract_check", "live_verify", "criteria_verify"]);

function stepOf(t: Task): string | undefined {
  try { return getPlaybook(t.playbook ?? "").steps[t.step_index]?.name; } catch { return undefined; }
}

/** How many running tasks are building in this repository right now. */
function buildingIn(projectId: string, except?: string): number {
  return [...running].filter((id) => id !== except).map((id) => getTask(id)).filter((x) => x && x.project_id === projectId && x.state === "RUNNING" && BUILD_STEPS.has(stepOf(x) ?? "")).length;
}

/** A sibling task (e.g. the frontend half) starts once the first half has a plan awaiting approval or has finished. */
function blockedBySibling(t: Task): boolean {
  if (!t.data.waitFor) return false;
  const lead = getTask(t.data.waitFor);
  if (!lead) return false;
  return !["DONE", "CANCELLED", "FAILED", "AWAITING_APPROVAL", "NEEDS_INFO"].includes(lead.state);
}

/**
 * Parts built one after the other: a part starts once every repository before it in the build order is ready.
 * With an agreed contract (the API both sides build to) the parts are built at the same time instead – the frontend
 * doesn't wait hours for the backend (19 Nov); the integration check reads both together before the PR approval.
 */
export function buildsTogether(lead: Task): boolean {
  return lead.data.order === "parallel" || (Array.isArray(lead.data.contract?.items) && lead.data.contract.items.length > 0);
}
export function blockedByLead(t: Task): boolean {
  if (t.kind !== "part" || !t.data.leadId) return false;
  const lead = getTask(t.data.leadId);
  if (!lead || buildsTogether(lead)) return false;
  const targets: string[] = lead.data.targets ?? [];
  const before = targets.slice(0, Math.max(0, targets.indexOf(t.project_id)));
  const parts = partsOf(lead.id);
  return before.some((repo) => { const p = parts.find((x) => x.project_id === repo); return !!p && !["PART_READY", "DONE"].includes(p.state); });
}

/**
 * A lead waiting for its parts continues when they are all ready, or when one asked something, failed or paused.
 * 21 Nov: a lead that PAUSED because a part paused continues too once its parts are all ready again (the part was
 * resumed by hand and passed) – before, nothing woke it and it stayed paused for hours.
 */
function wakeLeads(): void {
  for (const lead of listTasks({ states: ["WAITING_PARTS"] })) {
    const parts = partsOf(lead.id);
    const wake = !parts.length || parts.every((p) => ["PART_READY", "DONE"].includes(p.state)) || parts.some((p) => ["ASKING_LEAD", "FAILED", "PAUSED"].includes(p.state));
    if (wake) transition(lead.id, "QUEUED", "parts need the lead");
  }
  try { resumeWhenCleared("parts"); } catch (e: any) { logger.error("waking paused leads failed", { error: e.message }); }
}

// ------------------------------------------------------------------ run

export async function runTask(taskId: string): Promise<Task> {
  let task = getTask(taskId)!;
  const project = getProject(task.project_id);
  if (!project) return transition(task.id, "FAILED", "project removed", { error: "Project is no longer configured" });
  const pb = getPlaybook(task.playbook ?? "dev-feature");
  const prepIdx = stepIndex(pb, "prepare_workspace");
  if (prepIdx >= 0 && task.step_index > prepIdx && (!task.worktree || !fs.existsSync(task.worktree))) {
    updateTask(task.id, { step_index: prepIdx, worktree: null });          // workspace lost (cleanup, crash, manual delete)
    task = getTask(task.id)!;
  }
  task = transition(task.id, "RUNNING", `run ${task.run_no} from step ${task.step_index}`);
  const settings = loadSettings();
  const runner = getRunner();

  while (task.step_index < pb.steps.length) {
    task = getTask(task.id)!;
    if (task.state !== "RUNNING") return task;                       // cancelled or changed elsewhere
    if (task.step_index >= pb.steps.length) break;
    task = applyTicketChange(task, pb);
    const spec = pb.steps[task.step_index];
    const fn = STEPS[spec.name];
    if (!fn) return fail(task, `Unknown step ${spec.name}`);
    // planning went straight on into building, but the repository already has its builders: wait in the queue
    if (BUILD_STEPS.has(spec.name) && buildingIn(project.id, task.id) >= settings.limits.maxPerProject) {
      return transition(task.id, "QUEUED", `waiting for a free build slot in ${project.id}`);
    }
    const sid = startStep(task.id, task.run_no, task.step_index, spec.name);
    liveStep(task, spec.name, pb.steps.length, "start");
    const ctx = buildStepCtx({ task, project, settings, runner, params: spec.params });
    let result: StepResult;
    try {
      result = await runWithAskDesk(fn, ctx);
    } catch (e: any) {
      flushUsage(ctx, sid, e instanceof BudgetPause ? "paused" : "error", e.message);
      keepWorkspace(task, ctx);
      noteConnectorError(e);
      if (e instanceof BudgetPause) return pause(getTask(task.id)!, `Budget: ${e.message}. Reply \`/aiw resume ${task.source_ref ?? task.id}\` to continue or \`/aiw cancel\` to stop.`);
      // 21 Nov (E2): a nearly full disk is not retried – it pauses for you with the folder and its free space
      if (e instanceof LowDisk) return pause(getTask(task.id)!, lowDiskReason(e, task.source_ref ?? task.id), { waitsFor: "user" });
      return retryOrFail(getTask(task.id)!, `${spec.name}: ${e.message}`);
    }
    flushUsage(ctx, sid, result.status === "ok" || result.status === "done" ? "ok" : result.status, "reason" in result ? result.reason : undefined, (result as any).note);
    liveStep(task, spec.name, pb.steps.length, "end");
    keepWorkspace(task, ctx);
    task = getTask(task.id)!;
    // 21 Nov (B5): a poll that waits for the same thing as last time adds no step row
    if (result.status === "later" && task.data.waitingFor === result.reason) { try { db().prepare("DELETE FROM steps WHERE id=?").run(sid); } catch { /* display only */ } }
    switch (result.status) {
      case "ok":
        updateTask(task.id, { step_index: task.step_index + 1 });
        if (task.data.errorCount) mergeData(task.id, { errorCount: 0 });
        // 21 Nov (B1): the service is stopping – the next step starts after the restart
        if (isDraining()) return transition(task.id, "QUEUED", "waiting for the service restart");
        continue;
      case "done":
        return finish(task);
      case "await_approval":
        updateTask(task.id, { step_index: task.step_index });
        return transition(task.id, "AWAITING_APPROVAL", `approval ${result.approvalId}`);
      case "wait":
        return transition(task.id, result.state, result.note ?? "waiting");
      case "need_info": {
        const qs = normaliseQuestions(result.questions, 8);
        if (task.kind === "part") {
          // A part never asks the user: its lead answers from the code / contract, or asks the user itself.
          mergeData(task.id, { questions: qs, askedWhile: result.context ?? spec.name.replace(/_/g, " ") });
          return transition(task.id, "ASKING_LEAD", "question for the lead");
        }
        transition(task.id, "NEEDS_INFO", "step needs information");
        mergeData(task.id, { questions: qs, needInfoFrom: "step" });
        await askUser(getTask(task.id)!, qs, result.context ?? `While working on ${spec.name.replace(/_/g, " ")}`, `${task.run_no}:${task.step_index}:${(task.data.clarifications ?? []).length}`);
        return getTask(task.id)!;
      }
      case "retriage": {
        // A confirmed request continues exactly like a Jira ticket: triage (size, repos), plan, plan approval, build, PR approval.
        mergeData(task.id, { interview: task.data.clarifications ?? [], clarifications: [], questions: null, request: { ...(task.data.request ?? {}), confirmedAt: new Date().toISOString() } });
        updateTask(task.id, { kind: "assigned", playbook: null, size: null, step_index: 0, run_no: task.run_no + 1 });
        return transition(task.id, "DETECTED", result.note ?? "re-triage");
      }
      case "pause":
        return pause(task, result.reason, waitOf(result));
      case "fail":
        return fail(task, result.reason);
      case "later":
        mergeData(task.id, { retryAt: result.retryAt, waitingFor: result.reason, waitsOnItem: result.waitsOn ?? null });
        return transition(task.id, "QUEUED", result.reason);
    }
  }
  return finish(task);
}

// ------------------------------------------------------------------ human actions

/** Teams-only decisions: refuse approvals and answers that come from anywhere else. */
export function decisionRefused(channel: string): string | undefined {
  const only = requiredDecisionChannel();
  // The dashboard counts as Teams' twin: it runs only on this computer behind its session token, and every action
  // there is echoed into the Teams chat (decided 19 Nov – answers clicked there had been refused).
  if (!only || channel === only || channel === "policy" || channel === "dashboard") return undefined;
  return "Approvals and answers for AI Workforce happen in Teams – reply in the AI Workforce chat there. (Status and reports are available here.)";
}

/**
 * The user answers a clarification question (Teams, Claude Code or MCP). The answer is stored on the task and the task
 * continues: a triage question re-runs triage; a step question re-runs that step with the answer in its context.
 * `ref` may be omitted when exactly one task is waiting for information.
 */
/** What a "you decide" answer tells the agent. */
export const DELEGATED_ANSWER = "The user left this decision to you: investigate the code, the ticket and the linked documents, choose the best option, and state your choice and why (it is shown to the user with the plan). Do not ask this again.";

export async function answerTask(ref: string | undefined, answer: string, by: string, channel = "claude-code", opts: { delegated?: boolean; perQuestion?: (string | FormAnswer)[]; /** 3.11: the questions the form showed (questionsKey) */ key?: string } = {}): Promise<{ ok: boolean; message: string }> {
  const refused = decisionRefused(channel);
  if (refused) return { ok: false, message: refused };
  const waiting = listTasks({ states: ["NEEDS_INFO"] }).filter(notOutside);
  // engine v2: a job beside an item (a comment fix on a ticket's open PR…) asks without moving the item to NEEDS_INFO
  const jobAsking = waitingJobQuestions();
  let t = ref ? getTask(ref) : waiting.length === 1 && !jobAsking.length ? waiting[0] : undefined;
  if (!ref && !t && !waiting.length && jobAsking.length === 1) t = getTask(jobAsking[0]);
  if (!t) {
    const all = [...waiting.map((x) => x.source_ref ?? x.id), ...jobAsking.map((id) => getTask(id)?.source_ref ?? id)];
    return { ok: false, message: ref ? `No task ${ref}.` : all.length ? `Several tasks need information: ${all.join(", ")}. Say which one: answer <task> "…"` : "No task is waiting for information." };
  }
  if (handledOutside(t)) return { ok: false, message: outsideRefusal(t) };
  if (!answer.trim() && !opts.delegated) return { ok: false, message: "Please include your answer." };
  // 3.11: the form names the questions it showed – when the item itself does not ask them now, a job beside it may
  const waitsHere = t.state === "NEEDS_INFO" && (!opts.key || questionsKey(normaliseQuestions(t.data.questions, 10)) === opts.key);
  if (!waitsHere) {
    const { answerJob } = await import("./prFix.js");
    const r = await answerJob(t.id, answer, by, { ...(opts.delegated ? { delegated: DELEGATED_ANSWER } : {}), perQuestion: opts.perQuestion, key: opts.key });
    if (r) {
      if (r.ok) { markInboxRead(t.id, "needs_info"); await tick(); }
      return r.ok && opts.delegated ? { ok: true, message: `👍 OK – I'll check the code and decide for ${t.source_ref ?? t.id}.` } : r;
    }
    if (opts.key) return { ok: false, message: alreadyAnswered(getTask(t.id) ?? t) };
    return { ok: false, message: `${t.source_ref} is not waiting for information (state: ${t.state}).` };
  }
  if (!answer.trim()) return { ok: false, message: "Please include your answer." };
  const asked = normaliseQuestions(t.data.questions, 10);
  // "you decide" = the recommended option of each question (19 Nov); the agent decides only where there were no options.
  // 3.7 (G-10): an option that drops part of the ticket is never picked for the user – a question whose every option
  // drops something stays open for the user (held)
  const { v37On } = await import("../core/config.js");
  if (opts.key) {   // answered in Teams while this one was on its way: nothing is stored twice
    const now = getTask(t.id);
    if (now?.state !== "NEEDS_INFO" || questionsKey(normaliseQuestions(now.data.questions, 10)) !== opts.key) return { ok: false, message: alreadyAnswered(now ?? t) };
  }
  const rec = opts.delegated ? recommendedAnswer(asked, DELEGATED_ANSWER, v37On("scopeGuard")) : undefined;
  const resolved: { ok: true; answer: string; decided?: string[] } | { ok: false; message: string } = rec ? { ok: true as const, answer: rec.answer } : opts.perQuestion ? resolveEach(asked, opts.perQuestion, DELEGATED_ANSWER) : resolveReply(asked, answer);
  if (!resolved.ok) return { ok: false, message: `${t.source_ref}: ${resolved.message}` };
  const held = rec?.held ?? [];
  const answeredQs = held.length ? asked.filter((q) => !held.includes(q)) : asked;
  const clarifications = [...(t.data.clarifications ?? []), ...(answeredQs.length ? [{ questions: questionTexts(answeredQs), answer: resolved.answer, reply: answer.trim(), by, at: new Date().toISOString(), ...(opts.delegated ? { delegated: true } : {}) }] : [])];
  // 3.7 (G-07/G-10): an option the USER chose (never a delegation) that drops ticket-map rows is the user's acceptance of
  // that scope cut – recorded on the ticket so the plan and finish gates let exactly those rows through
  const accepted: { row: string; by: string; at: string; option: string }[] = [];
  if (!opts.delegated) {
    for (const line of resolved.answer.split("\n")) {
      const i = line.lastIndexOf(" → ");
      const opt = i > 0 ? line.slice(i + 3).trim() : line.trim();
      for (const row of dropsOf(opt)) accepted.push({ row, by, at: new Date().toISOString(), option: optionText(opt) });
    }
  }
  mergeData(t.id, { clarifications, questions: held.length ? held : null, ...(accepted.length ? { rtmAccepted: [...(t.data.rtmAccepted ?? []), ...accepted] } : {}) });
  // O4: the answer goes into the decision log (and the design document) – never asked again in this item, batch, epic or sprint;
  // 3.7 (G-12): one answer per question, each with its true source (you / delegated)
  try {
    const { recordAnswerList } = await import("../knowledge/askDesk.js");
    const list = rec ? rec.byQuestion.map((x) => ({ ...x, source: "delegated" as const })) : answersByQuestion(asked, resolved.answer).map((x) => ({ ...x, source: (resolved.decided?.includes(x.question) ? "delegated" : "user") as "delegated" | "user" }));
    recordAnswerList(t.id, list, rec ? "you decide" : answer, await answerScopeOf(t.id));
  } catch (e: any) { logger.error("decision log write failed", { task: t.id, error: e.message }); }
  if (held.length) {
    // the delegated part is recorded; the questions that cut scope wait for the user (the task stays NEEDS_INFO)
    audit(`user:${by}`, "task.clarified", t.id, { chars: answer.length, held: held.length });
    return { ok: true, message: `👍 Decided ${answeredQs.length ? `${answeredQs.length} question${answeredQs.length === 1 ? "" : "s"}` : "nothing"} for ${t.source_ref}. ${held.length === 1 ? "This one" : `These ${held.length}`} I can't decide for you – every option leaves out part of the ticket:
${held.map((q) => `• ${q.question}`).join("\n")}
Please answer ${held.length === 1 ? "it" : "them"} (reply with the option number).` };
  }
  audit(`user:${by}`, "task.clarified", t.id, { chars: answer.length });
  if (t.data.needInfoFrom === "triage" || !t.playbook) transition(t.id, "DETECTED", "answered – re-triage");
  else transition(t.id, "QUEUED", "answered – continue");               // step_index unchanged: the asking step runs again
  markInboxRead(t.id, "needs_info");
  await tick();
  return { ok: true, message: rec?.allChosen
    ? `👍 Went with the recommended ${rec.picked.length > 1 ? "options" : "option"} for ${t.source_ref}: ${rec.picked.map((p) => `"${p}"`).join(", ")}.`
    : opts.delegated
    ? `👍 OK – I'll check the code and decide for ${t.source_ref}. You'll see my choice in the plan before anything is built.`
    : `👍 Thanks – ${t.source_ref} continues with your answer.` };
}

/** 3.11: what to say when the questions a form showed are not the ones waiting any more. */
function alreadyAnswered(t: Task): string {
  const last = (t.data.clarifications ?? []).at(-1);
  return last?.answer ? `Already answered: ${truncate(String(last.answer).replace(/\s*\n\s*/g, "; "), 300)}` : `${t.source_ref ?? t.id} is not waiting for this answer any more.`;
}

/**
 * 3.7 (G-12): the resolved answer ("q → a" per line, or "q1 / q2 → text" for one free text) as one answer per question.
 * A question the text doesn't name gets nothing (never another question's answer).
 */
export function answersByQuestion(asked: Question[], resolved: string): { question: string; answer: string }[] {
  const norm = (x: string) => x.toLowerCase().replace(/\s+/g, " ").trim();
  const out: { question: string; answer: string }[] = [];
  const lines = String(resolved ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const q of asked) {
    const hit = lines.find((l) => { const i = l.lastIndexOf(" → "); return i > 0 && l.slice(0, i).split(" / ").some((x) => norm(x) === norm(q.question)); });
    if (hit) out.push({ question: q.question, answer: hit.slice(hit.lastIndexOf(" → ") + 3).trim() });
    else if (asked.length === 1 && lines.length) out.push({ question: q.question, answer: lines.join(" ") });
  }
  return out;
}

/** Items with a waiting job that asked a question (engine v2; none on v1). */
function waitingJobQuestions(): string[] {
  try {
    const rows = db().prepare("SELECT DISTINCT j.item_id FROM jobs j JOIN tasks t ON t.id=j.item_id WHERE j.state='waiting' AND json_extract(j.data,'$.questions') IS NOT NULL AND t.state<>'NEEDS_INFO'").all() as any[];
    return rows.map((r) => r.item_id);
  } catch { return []; }
}

/** Apply a human decision coming from Claude Code, the dashboard or Slack. */
export async function decideAndApply(ref: string, decision: "approved" | "rejected", approver: string, channel: string, reason?: string,
  opts: { /** the words were already read as a change */ understood?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
  const refused = decisionRefused(channel);
  if (refused) return { ok: false, message: refused };
  if (decision === "rejected" && reason?.trim() && !opts.understood) {
    const other = await notAChange(ref, reason, approver, channel);
    if (other) return other;
  }
  { const p = findPending(ref), pt = p && getTask(p.task_id);
    if (p?.state === "pending" && pt && handledOutside(pt)) return { ok: false, message: outsideRefusal(pt) }; }
  const d = decide(ref, decision, approver, channel, reason);
  if (!d.ok) return { ok: false, message: d.message };
  await applyDecision(d.approval);
  const t = getTask(d.approval.task_id)!;
  markInboxRead(t.id, "approval_needed");
  const r = t.source_ref ?? t.id;
  const approvedText: Record<string, string> = {
    implement_plan: `✅ Approved the plan for ${r} – building and testing now. I'll message you here if I have a question, and when it's ready for the PR.`,
    create_pr: `✅ Approved ${r} – raising the PR now.`,
    confirm_requirements: `✅ Requirements for ${r} confirmed – planning it now. The plan comes here for your approval.`,
    post_review: `✅ Posting the review on ${t.data.review ? `${t.data.review.repo}#${t.data.review.num}` : r}${t.data.reviewSelection?.length ? ` (comments ${t.data.reviewSelection.join(", ")} only)` : ""} – as comments only, not an approval.`,
    push_fixes: `✅ Pushing the fixes to ${t.data.fix ? `${t.data.fix.repo}#${t.data.fix.num}` : r} and replying to the comments – QA starts after that.`,
    create_issues: `✅ Posting the QA results on ${t.data.qa ? `${t.data.qa.repo}#${t.data.qa.num}` : r}${Array.isArray(t.data.qaSelection) ? (t.data.qaSelection.length ? ` with issues for ${t.data.qaSelection.join(", ")}` : " (report only, no issues)") : ""}.`,
    push_rebase: `✅ Pushing the updated branch for ${r} (a normal push, nothing forced) – I'll tell you when CI has run.`,
    post_jira_comment: `✅ Posting it to Jira for ${r}.`,
    confirm_existing: /^existing: tests/.test(reason ?? "") ? `✅ ${r}: only tests that prove the existing behaviour – planning them now.`
      : /^existing: build/.test(reason ?? "") ? `✅ Building ${r} anyway – planning it now.`
      : /^existing: close/.test(reason ?? "") ? `✅ Closing ${r} – the evidence goes on the Jira ticket; nothing is built.`
      : `${r}: "approve" could mean close it or build it – I'll ask you to pick 1, 2 or 3.`,
    accept_gaps: /^(gaps: fix|change: )/.test(reason ?? "") ? `🔧 Fixing the gaps in ${r} – I'll check every criterion again.`
      : `✅ Gaps accepted for ${r} – they are listed in the PR.`,
  };
  const rejectedText: Record<string, string> = {
    implement_plan: `✏️ Got it – re-planning ${r} with your feedback. The new plan comes here.`,
    create_pr: `✏️ Got it – reworking ${r} with your feedback.`,
    confirm_requirements: `✏️ Got it – updating the requirements for ${r}.`,
    post_review: `✏️ Got it – redoing the review of ${r} with your feedback. The new comments come here first.`,
    push_fixes: `✏️ Got it – reworking the fixes for ${r} with your feedback. They come here again before anything is pushed.`,
    create_issues: `✏️ Got it – redoing the QA of ${r} with your feedback.`,
    push_rebase: `✏️ Got it – nothing pushed for ${r}. I'll redo the conflict fix with your feedback and show you again.`,
    confirm_existing: `✏️ Got it – building ${r} anyway, with your note.`,
    accept_gaps: `🔧 Got it – fixing the gaps in ${r} with your note.`,
  };
  const action = d.approval.action;
  return { ok: true, message: decision === "approved" ? approvedText[action] ?? `Approved ${r} – publishing now.` : rejectedText[action] ?? `Rejected ${r} – will re-run with your feedback.` };
}

/**
 * 3.10 (part 1): a reply to "What should I change?" is understood before it is stored. Undefined = it is a change.
 * Stop / later / a question / unclear never become change feedback; the approval stays open.
 */
async function notAChange(ref: string, reason: string, who: string, channel: string): Promise<{ ok: boolean; message: string } | undefined> {
  if (!v310On("control")) return undefined;
  const a = findPending(ref);
  if (!a || a.state !== "pending") return undefined;
  const t = getTask(a.task_id);
  if (!t) return undefined;
  const { readChangeReply } = await import("../approvals/changeReply.js");
  const kind = await readChangeReply(reason, a.action.replace(/_/g, " "));
  if (kind === "change") return undefined;
  const r = t.source_ref ?? t.id;
  audit(`user:${who}`, "approval.reply_read", t.id, { kind });
  if (kind === "stop") {
    const { stopWork } = await import("./stopWork.js");
    await stopWork([t], `user:${who}`);
    if (/^teams/.test(channel)) { const { setAwaiting } = await import("../conductor/state.js"); setAwaiting({ type: "confirm_cancel", ref: r, at: Date.now() }); }
    return { ok: true, message: `⏹️ ${r} is stopped – nothing is changed, built or published. Cancel it completely? Reply "yes" to cancel; otherwise it stays here for your decision.` };
  }
  if (kind === "later") return { ok: true, message: `👍 OK – ${r} waits for your decision. Nothing happens until then.` };
  if (kind === "question") {
    try { const { answerQuestion } = await import("../chat/assistant.js"); return { ok: true, message: `${await answerQuestion(reason, who, { task: t })}\n\n(${r} still waits for your decision – nothing was changed.)` }; }
    catch { return { ok: false, message: `That reads like a question, so nothing was changed. ${r} still waits for your decision.` }; }
  }
  return { ok: false, message: `I'm not sure what you want for ${r}, so nothing was changed. Tell me what should be different, or reply "stop" or "approve".` };
}

export async function applyDecision(a: Approval): Promise<void> {
  let t = getTask(a.task_id);
  if (t && a.action === "implement_plan" && a.reason) await (await import("./designFinder.js")).takeDesignFrom(t, a.reason, a.approver ?? "you");
  if (t && t.state !== "AWAITING_APPROVAL") {
    // engine v2: work on an open PR (a fix) asks for approval without changing the item's state
    const job = jobForApproval(a.id);
    if (!job) return;
    if (a.state === "approved") resumeJob(job.id, { approvalId: null });
    else {
      let at = 0;
      // 21 Nov (C1): a "change something" on "already built?" goes back to that step (it builds anyway, with your note)
      const from = a.action === "confirm_existing" ? ["existing_work"] : a.action === "accept_gaps" ? ["criteria_verify"] : ["plan", "implement_test", "fix_plan", "qa_plan", "review_pr"];
      try { const r = getRecipe(job.recipe); at = Math.max(0, from.map((n) => r.steps.findIndex((x) => x.name === n)).find((i) => i >= 0) ?? 0); } catch { /* unknown recipe: from the start */ }
      const ctxData = job.data.ctx ?? {};
      resumeJob(job.id, { approvalId: null, stepIndex: at, ctx: { ...ctxData, feedback: [...(ctxData.feedback ?? t.data.feedback ?? []), a.reason ?? "Rejected without a reason"] } });
    }
    await tick();
    return;
  }
  if (!t) return;
  if (a.state === "approved") {
    transition(t.id, "QUEUED", `approved by ${a.approver} via ${a.channel}`);
    await tick();
    return;
  }
  // Rejected: feedback becomes input to a re-run from Plan (or Implement for the fast lane) and a candidate Brain rule.
  t = transition(t.id, "REJECTED", a.reason ?? "rejected");
  // a goldfish / plan reviewer's view of the rejection: the feedback goes into the design document before re-planning (D4)
  if (a.action === "implement_plan") {
    try { const { applyFeedbackToDoc } = await import("../knowledge/goldfish.js"); if (readDocSafe(t.id)) applyFeedbackToDoc(t, { text: a.reason ?? "Rejected without a reason", by: a.approver ?? "you", kind: "reject" }); } catch { /* the document is optional */ }
  }
  // recipe-only flows (W8 scopes, W15 audit, W16 adopt) restart from their recipe, not a playbook
  if (t.playbook && RECIPE_ONLY.has(t.playbook)) {
    const feedback = [...(t.data.feedback ?? []), a.reason ?? "Rejected without a reason"];
    mergeData(t.id, { feedback });
    if (a.action === "start") { transition(t.id, "CANCELLED", "you said no to starting it"); return; }
    let at = 0;
    try {
      const r = getRecipe(t.playbook);
      const find = (n: string) => r.steps.findIndex((x) => x.name === n);
      at = a.action === "implement_plan" ? Math.max(0, find("scope_plan"), find("plan"))
        : a.action === "create_tickets" ? Math.max(0, find("epic_check"))
        : Math.max(0, find("plan"), find("implement_test"));
    } catch { at = 0; }
    updateTask(t.id, { step_index: at, run_no: t.run_no + 1 });
    transition(t.id, "QUEUED", "re-run with feedback");
    return;
  }
  const pb = getPlaybook(t.playbook ?? "dev-feature");
  // 21 Nov (C1): "change something" on "already built?" means build it anyway with your note – back to that step,
  // which reads the decision (nothing after it has run yet)
  if (a.action === "confirm_existing") {
    mergeData(t.id, { feedback: [...(t.data.feedback ?? []), a.reason ?? "Build it anyway"] });
    updateTask(t.id, { step_index: Math.max(0, stepIndex(pb, "existing_work")) });
    transition(t.id, "QUEUED", "build anyway with your note");
    return;
  }
  // 1.3 F2: "change something" on "fix or accept the gaps?" means fix them with your note – back to criteria_verify,
  // which reads the decision (nothing after it has run yet)
  if (a.action === "accept_gaps") {
    updateTask(t.id, { step_index: Math.max(0, stepIndex(pb, "criteria_verify")) });
    transition(t.id, "QUEUED", "fix the gaps with your note");
    return;
  }
  if (t.playbook === "dev-claude") {
    // the Ticket Lead's own session gets the feedback (plan or PR) and continues from there
    const { claudeRejectStep } = await import("./steps/claudeLead.js");
    mergeData(t.id, { feedback: [...(t.data.feedback ?? []), a.reason ?? "Rejected without a reason"] });
    updateTask(t.id, { step_index: claudeRejectStep(), run_no: t.run_no + 1 });
    transition(t.id, "QUEUED", "back to the lead with your feedback");
    return;
  }
  if (t.playbook === "dev-lead") {
    // plan feedback may change which repositories change → understand again; PR feedback goes to every part
    const at = a.action === "implement_plan" ? stepIndex(pb, "understand") : stepIndex(pb, "run_parts");
    const feedback = [...(t.data.feedback ?? []), a.reason ?? "Rejected without a reason"];
    mergeData(t.id, { feedback, ...(a.action === "create_pr" ? { rework: { feedback: a.reason ?? "Rejected without a reason", sent: false } } : {}) });
    updateTask(t.id, { step_index: Math.max(0, at), run_no: t.run_no + 1 });
    transition(t.id, "QUEUED", "re-run with feedback");
    return;
  }
  const restartAt = a.action === "implement_plan" ? stepIndex(pb, "plan")
    : a.action === "confirm_requirements" ? stepIndex(pb, "requirements_interview")
    : [stepIndex(pb, "plan"), stepIndex(pb, "implement_test"), stepIndex(pb, "artefact"), stepIndex(pb, "review_pr"), stepIndex(pb, "fix_plan"), stepIndex(pb, "qa_plan")].find((i) => i >= 0) ?? 0;
  const feedback = [...(t.data.feedback ?? []), a.reason ?? "Rejected without a reason"];
  mergeData(t.id, { feedback });
  updateTask(t.id, { step_index: Math.max(0, restartAt), run_no: t.run_no + 1 });
  transition(t.id, "QUEUED", "re-run with feedback");
}

export function startAwaiting(ref: string | "all" | string[]): number {
  const list = ref === "all" ? listTasks({ states: ["AWAITING_START"] }).filter(notOutside)
    : (Array.isArray(ref) ? ref : [ref]).map((r) => getTask(r)).filter((t): t is Task => !!t && t.state === "AWAITING_START" && notOutside(t));
  // 19 Nov: several tickets started together are built in an ORDER the plugin works out first (dependencies, shared
  // files, backend before frontend) – one batch plan, then the tickets in that order. One ticket starts at once as before;
  // a second one started while an earlier one has not begun coding yet joins it in one planned batch.
  const batch = batchCandidates(list);
  if (batch) {
    for (const t of batch.hold) mergeData(t.id, { userStarted: true, heldForOrder: new Date().toISOString() });
    void startInOrder(batch.keys, batch.hold).catch((e) => logger.error("ordered start failed", { error: e.message }));
    return list.length;
  }
  for (const t of list) startNow(t);
  rememberStarts(list);
  return list.length;
}

/**
 * 21 Nov: several waiting tickets you asked to do TOGETHER – one ordered batch for exactly these (never pairwise).
 * Each is marked as started by you and held until the batch plan releases it (spawn_children starts held tickets).
 * Fewer than two, or the old engine: they simply start.
 */
export function startTogether(list: Task[]): void {
  const waiting = list.map((t) => getTask(t.id)).filter((t): t is Task => !!t && t.state === "AWAITING_START");
  const ticket = (t: Task) => t.source === "jira" && !!jiraKey(t) && t.kind !== "part";
  if (waiting.length < 2 || engineVersion() !== "v2" || !waiting.every(ticket)) { for (const t of waiting) startNow(t); return; }
  for (const t of waiting) mergeData(t.id, { userStarted: true, heldForOrder: new Date().toISOString() });
  void startInOrder([...new Set(waiting.map((t) => jiraKey(t)!))], waiting).catch((e) => logger.error("ordered start failed", { error: e.message }));
}

/** The reply after a start: started now, or held while the order of several tickets is worked out. */
export function startReply(n: number): string {
  if (!n) return "Nothing was waiting to start.";
  const held = listTasks({ states: ["AWAITING_START"] }).filter((t) => t.data?.heldForOrder && t.data?.userStarted);
  return held.length
    ? `🧭 ${held.map((t) => t.source_ref ?? t.id).join(", ")}: started together with the other tickets you started – I work out the order first (dependencies, shared files, backend before frontend), send it to you, then build them one after another in that order.`
    : `▶️ Started ${n} ticket${n === 1 ? "" : "s"}.`;
}

/** Start one waiting ticket now (the old path, and the fallback when no order can be planned). */
export function startNow(t: Task, note = "started by user"): void {
  const cur = getTask(t.id);
  if (!cur || cur.state !== "AWAITING_START" || handledOutside(cur)) return;
  mergeData(t.id, { userStarted: true, heldForOrder: null });
  // never triaged (it waited before triage): triage it now – it then goes straight on, without asking again
  if (!cur.playbook) { mergeData(t.id, { untriagedStart: null }); transition(t.id, "DETECTED", `${note} – triage`); }
  else transition(t.id, "QUEUED", note);
}

const RECENT_STARTS = "start.recent";
const RECENT_MS = 10 * 60_000;
function rememberStarts(list: Task[]): void {
  if (!list.length) return;
  let rec: { id: string; at: number }[] = [];
  try { rec = JSON.parse(getMeta(RECENT_STARTS) ?? "[]"); } catch { /* none */ }
  const now = Date.now();
  rec = [...rec.filter((r) => now - r.at < RECENT_MS), ...list.map((t) => ({ id: t.id, at: now }))];
  setMeta(RECENT_STARTS, JSON.stringify(rec.slice(-20)));
}

/**
 * Which tickets to plan as one ordered batch: several started together, or this one plus tickets started in the last
 * 10 minutes that have not begun coding yet (nothing is built before the order is known). Only Jira tickets of the
 * plugin's own projects, on the kernel engine (the batch planner needs it). Undefined: start as before.
 */
function batchCandidates(list: Task[]): { keys: string[]; hold: Task[] } | undefined {
  if (engineVersion() !== "v2" || !list.length) return undefined;
  const ticket = (t: Task) => t.source === "jira" && !!jiraKey(t) && t.kind !== "part" && !(t as any).parent_id;
  const hold = list.filter(ticket);
  if (hold.length !== list.length) return undefined;
  let recent: Task[] = [];
  try {
    const rec: { id: string; at: number }[] = JSON.parse(getMeta(RECENT_STARTS) ?? "[]");
    recent = rec.filter((r) => Date.now() - r.at < RECENT_MS).map((r) => getTask(r.id)).filter((t): t is Task =>
      !!t && ticket(t) && !hold.some((h) => h.id === t.id) && ["DETECTED", "TRIAGED", "QUEUED", "RUNNING", "NEEDS_INFO", "AWAITING_APPROVAL"].includes(t.state) && !codingStarted(t));
  } catch { /* none */ }
  const keys = [...new Set([...hold, ...recent].map((t) => jiraKey(t)!))];
  return keys.length > 1 ? { keys, hold } : undefined;
}

/** Has this ticket (or one of its parts) begun writing code? Then an order can no longer apply to it. */
function codingStarted(t: Task): boolean {
  const ids = [t.id, ...partsOf(t.id).map((p) => p.id)];
  return !!db().prepare(`SELECT 1 FROM steps WHERE task_id IN (${ids.map(() => "?").join(",")}) AND name IN ('implement_test','run_parts') LIMIT 1`).get(...ids);
}

/** Plan the order of these tickets as one batch (the batch planner); the held tickets start when it spawns them. */
async function startInOrder(keys: string[], hold: Task[]): Promise<void> {
  const { startBatch } = await import("./steps/scope.js");
  const r = await startBatch(keys, "you", "start");
  if (r.ok === false || !r.itemId) {
    // no order could be planned (Jira unreachable…): nothing waits – they start as before, and you are told why
    for (const t of hold) startNow(t);
    await notify({ kind: "info", title: `▶️ Started ${hold.map((t) => t.source_ref).join(", ")} without a planned order`, body: r.reply }).catch(() => {});
    return;
  }
  for (const t of hold) mergeData(t.id, { heldForOrder: new Date().toISOString(), batchId: r.itemId });
  await notify({ kind: "info", taskId: r.itemId, title: `🧭 Working out the order for ${keys.join(", ")}`, body: `${r.reply}\n\nNothing is built before the order is known; then the tickets go one after another in that order.` }).catch(() => {});
}

export async function cancelTask(ref: string, reason = "cancelled by user"): Promise<Task | undefined> {
  const t = getTask(ref);
  if (!t || !canTransition(t, "CANCELLED")) return t;
  const c = transition(t.id, "CANCELLED", reason);
  stopItemJobs(t.id, reason);                          // engine v2: its jobs stop too (none on v1)
  { const SW = await import("./stopWork.js");
    if (SW.fullStopOn()) await SW.stopWork([t], "service");
    else try { const { abortLead } = await import("./steps/claudeLead.js"); abortLead(t.id); } catch { /* no lead session */ } }
  mergeData(t.id, { cleanupAfter: new Date(Date.now() + 7 * 86_400_000).toISOString() });
  markInboxRead(t.id);
  // a dropped ticket leaves no screenshot branch behind (its own, and its parts')
  { const { removeScreenshotBranch } = await import("./screenshots.js"); const { getProject } = await import("../core/config.js");
    for (const x of [t, ...partsOf(t.id)]) { const pr = getProject(x.project_id); if (pr && x.data?.screenshotsBranch) await removeScreenshotBranch(x, pr); } }
  for (const p of partsOf(t.id)) {                   // a lead's parts stop with it
    if (!canTransition(p, "CANCELLED")) continue;
    transition(p.id, "CANCELLED", `lead ${t.source_ref ?? t.id} cancelled`);
    stopItemJobs(p.id, "lead cancelled");
    mergeData(p.id, { cleanupAfter: new Date(Date.now() + 7 * 86_400_000).toISOString() });
  }
  return c;
}

/** Resume PAUSED / FAILED / STALE / FAILED_PUBLISH / NEEDS_INFO tasks. Budget pauses get one more budget unit. */
export function resumeTask(ref: string): Task | undefined {
  let t = getTask(ref);
  if (!t) return undefined;
  // 3.10.2: handled outside, and you want it here anyway: it is back where it was (a question or a start waits for you again)
  if (handledOutside(t)) {
    const lead = t.data.outside ? t : getTask(t.data.leadId);
    t = (lead && releaseOutside(lead.id, "you") && getTask(t.id)) ?? t;
    if (["NEEDS_INFO", "AWAITING_START", "AWAITING_APPROVAL"].includes(t.state)) return t;
  }
  if (t.state === "STALE" || t.state === "FAILED_PUBLISH") return refreshTask(ref);
  // D6: paused because the code changed after your approval – re-check and ask again (resuming at publish would only
  // fail the same check and pause again)
  if (t.state === "PAUSED" && /^STALE\b/.test(t.error ?? "")) { mergeData(t.id, { retryAt: null, errorCount: 0 }); return refreshTask(ref); }
  if (t.state === "PR_OPEN") {
    // engine v2: a paused job on an open PR (its own build's tail, a fix, a rebase) leaves the item in PR_OPEN;
    // the kernel tick puts those jobs back in the queue (kernel/runner.ts requeuePausedJobs)
    mergeData(t.id, { resumeJobs: new Date().toISOString(), stuck: null, pushRefused: null, takenOver: null });
    return getTask(t.id);
  }
  if (!["PAUSED", "FAILED", "NEEDS_INFO"].includes(t.state)) return t;
  // a resumed ticket is neither stuck nor paused any more (stale flags showed "Stuck: …" on a part that was running again)
  // 21 Nov: what the pause waited for (data.blocked) goes too – a stale marker would let a later pause be resumed for it
  const patch: Record<string, any> = { retryAt: null, errorCount: 0, stuck: null, pushRefused: null, pausedByUser: null, pausedUntil: null, ...(t.state === "PAUSED" ? { blocked: null } : {}) };
  if (/budget/i.test(t.error ?? "")) patch.budgetExtensions = (t.data.budgetExtensions ?? 1) + 1;
  // 2.6.8 (KAN-90): a pause after YOUR resume is news even when its reason starts like the last one – the pause message's
  // dedupe key carries this count (stepRun.ts pause); a part's resume counts on its lead, which sends the message
  patch.userResumes = (t.data.userResumes ?? 0) + 1;
  mergeData(t.id, patch);
  if (t.kind === "part" && t.data.leadId) { const lead = getTask(t.data.leadId); if (lead) mergeData(lead.id, { userResumes: (lead.data.userResumes ?? 0) + 1 }); }
  // resuming a lead resumes the part that stopped it
  for (const p of partsOf(t.id).filter((x) => ["PAUSED", "FAILED"].includes(x.state))) {
    const pp: Record<string, any> = { retryAt: null, errorCount: 0, stuck: null, pausedByUser: null, pausedWith: null, pausedUntil: null, ...(p.state === "PAUSED" ? { blocked: null } : {}) };
    if (/budget/i.test(p.error ?? "")) pp.budgetExtensions = (p.data.budgetExtensions ?? 1) + 1;
    mergeData(p.id, pp);
    updateTask(p.id, { error: null });
    transition(p.id, "QUEUED", "resumed with its lead");
  }
  // 2.6.6: the old failure text goes with the resume – it was still shown as "Last error: lead stopped: idle … say
  // resume" while the ticket ran again (26 Nov, KAN-90), and Teams answered "stalled"
  updateTask(t.id, { error: null });
  return transition(t.id, "QUEUED", "resumed by user");
}

/** STALE approval: rebase + re-test + new approval request, starting from prepublish. */
export function refreshTask(ref: string): Task | undefined {
  const t = getTask(ref);
  if (!t) return undefined;
  if (t.playbook === "dev-claude") {
    // every changed part re-runs its final checks; the lead asks for one new approval
    for (const p of partsOf(t.id).filter((x) => x.state === "PART_READY")) {
      // 3.4.6 (B3): like claude_handback – a new run, and the part's old waiting job (another recipe) is closed, so the
      // kernel starts a fresh final-checks job (otherwise the part sat QUEUED behind it and the lead waited for ever)
      updateTask(p.id, { playbook: "claude-part-finish", step_index: 0, run_no: p.run_no + 1 });
      transition(p.id, "QUEUED", "refresh with its lead");
      try { stopItemJobs(p.id, "replaced by the final checks (refresh)"); } catch { /* engine v1: no jobs */ }
    }
    updateTask(t.id, { step_index: Math.max(0, stepIndex(getPlaybook("dev-claude"), "integration_check")) });
    return transition(t.id, "QUEUED", "refresh after stale approval");
  }
  if (t.playbook === "dev-lead") {
    // every part rebases, re-tests and waits again; the lead re-checks them and asks for one new approval
    for (const p of partsOf(t.id).filter((x) => x.state === "PART_READY")) {
      updateTask(p.id, { step_index: Math.max(0, stepIndex(getPlaybook("dev-part"), "prepublish")) });
      transition(p.id, "QUEUED", "refresh with its lead");
    }
    updateTask(t.id, { step_index: Math.max(0, stepIndex(getPlaybook("dev-lead"), "run_parts")) });
    return transition(t.id, "QUEUED", "refresh after stale approval");
  }
  const pb = getPlaybook(t.playbook ?? "dev-feature");
  // only a stale PR / push approval goes back to prepublish (rebase, re-test, ask again). A stale PLAN or requirements
  // approval re-runs its own step (it asks again) – jumping to prepublish would publish without building.
  const last = latestApproval(t.id);
  const prLike = !last || /^(create_pr|push_|publish)/.test(last.action);
  const at = prLike ? stepIndex(pb, "prepublish") : -1;
  if (at >= 0) updateTask(t.id, { step_index: at });
  return transition(t.id, "QUEUED", "refresh after stale approval");
}

/**
 * One-time upgrade (0.3.0): tickets of a multi-repository product that were split into per-repository halves but not
 * started yet become ONE lead task again, so the lead reads every repository and decides. Started work is left alone.
 */
export function migrateToLeadTasks(): number {
  if (getMeta("migrate.lead.v1")) return 0;
  let n = 0;
  const waiting = listTasks({ states: ["AWAITING_START"] }).filter((t) => t.kind === "assigned");
  const done = new Set<string>();
  for (const t of waiting) {
    if (done.has(t.id)) continue;
    const project = getProject(t.project_id);
    if (!project || groupMembers(project).length < 2) continue;
    const key = jiraKey(t);
    const halves = waiting.filter((x) => jiraKey(x) === key);
    const leadHalf = halves.find((x) => !x.data.siblingOf) ?? halves[0];
    // an unstarted half whose other half already started stays as it is
    const others = listTasks({ states: ["NEEDS_INFO", "QUEUED", "RUNNING", "PAUSED", "AWAITING_APPROVAL", "STALE"] }).filter((x) => x.kind === "assigned" && jiraKey(x) === key);
    if (others.length) continue;
    for (const h of halves) {
      done.add(h.id);
      if (h.id === leadHalf.id) continue;
      transition(h.id, "CANCELLED", `merged into ${key}`);
      markInboxRead(h.id);
    }
    const members = groupMembers(project);
    updateTask(leadHalf.id, { project_id: members[0].id, source_ref: key, playbook: "dev-lead", step_index: 0 });
    mergeData(leadHalf.id, { group: members.map((m) => m.id), targets: null, siblingOf: null, waitFor: null });
    markInboxRead(leadHalf.id);
    n++;
  }
  setMeta("migrate.lead.v1", new Date().toISOString());
  if (n) audit("service", "migrate.lead_tasks", undefined, { tickets: n });
  return n;
}

/** Remove finished task worktrees after the retention window (default 7 days). */
export function housekeeping(): number {
  let n = 0;
  for (const t of listTasks({ states: ["DONE", "CANCELLED", "FAILED"] })) {
    if (!t.worktree || !t.data.cleanupAfter || new Date(t.data.cleanupAfter).getTime() > Date.now()) continue;
    const p = getProject(t.project_id);
    if (p && fs.existsSync(t.worktree)) removeWorktree(p.local.path, t.worktree);
    updateTask(t.id, { worktree: null });
    n++;
  }
  n += sweepJobFolders();
  return n;
}

/** Folders of side jobs (rebase, PR fix, screenshots, live check) – named <item>-<kind>-… by jobFolderId / the steps. */
const JOB_FOLDER = /-(rebase|fix|shots|live)(-|$)/;

/**
 * 2.2 (E3): a side job's folder goes when no job still needs it (none queued, running or waiting for its item) and it
 * was untouched for a day; old test-result files in .qa go after 7 days. Ticket folders keep the 7-day rule above.
 * Worktrees are removed with git (never a recursive delete that could follow a linked folder).
 */
export function sweepJobFolders(now = Date.now()): number {
  let n = 0;
  const root = paths.worktrees();
  if (!fs.existsSync(root)) return 0;
  const busy = new Set((db().prepare("SELECT DISTINCT item_id FROM jobs WHERE state IN ('queued','running','waiting')").all() as any[]).map((r) => String(r.item_id)));
  for (const p of loadProjects()) {
    const dir = path.join(root, p.id);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!JOB_FOLDER.test(name)) continue;
      const itemId = name.replace(JOB_FOLDER, "§").split("§")[0];
      if (busy.has(itemId)) continue;
      const full = path.join(dir, name);
      let age = 0;
      try { age = now - fs.statSync(full).mtimeMs; } catch { continue; }
      if (age < 86_400_000) continue;
      try { removeWorktree(p.local.path, full); n++; } catch { /* left for the next sweep */ }
    }
  }
  const qa = path.join(root, ".qa");
  if (fs.existsSync(qa)) for (const f of fs.readdirSync(qa)) {
    const full = path.join(qa, f);
    try { if (/\.xml$/i.test(f) && now - fs.statSync(full).mtimeMs > 7 * 86_400_000) { fs.unlinkSync(full); n++; } } catch { /* best effort */ }
  }
  if (n) audit("service", "housekeeping.job_folders", undefined, { removed: n });
  return n;
}

export { latestApproval };
