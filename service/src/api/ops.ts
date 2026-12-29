import { handledOutside, outsideLine } from "../engine/outside.js";
import fs from "node:fs";
import { db, getMeta } from "../core/db.js";
import { loadProjects, loadSettings } from "../core/config.js";
import { safeJson } from "../core/util.js";
import { listConnections } from "../connectors/registry.js";
import { getTask, listTasks, stepsFor, partsOf, type Task } from "../engine/tasks.js";
import { latestApproval } from "../approvals/approvals.js";
import { inbox } from "../notify/router.js";
import { isPaused, buildsTogether } from "../engine/engine.js";
import { costReport } from "../engine/budget.js";
import { getPlaybook } from "../engine/playbooks.js";
import { costText } from "../engine/steps.js";
import { normaliseQuestions, questionTexts } from "../core/questions.js";
import { costView, renderCostView } from "../bench/costView.js";
import { listOverrides, renderOverrides } from "../bench/overrides.js";
import { scopeLineFor } from "../engine/steps/scope.js";
import { sessionUsage } from "../agents/sessionUsage.js";

/** Read-side operations shared by the CLI, the MCP server, the hooks and the local API. */
export function statusSnapshot() {
  const counts = db().prepare("SELECT state, COUNT(*) AS n FROM tasks GROUP BY state").all() as { state: string; n: number }[];
  const pausedUntil = getMeta("paused_until");
  return {
    paused: isPaused() ? pausedUntil : null,
    profile: loadSettings().profile,
    provider: loadSettings().models.provider,
    connections: listConnections().map((c) => ({ provider: c.provider, account: c.account, status: c.status, health: healthOf(c.provider) })),
    projects: loadProjects().map((p) => ({ id: p.id, jira: p.jira?.keys, repo: p.github?.repo, path: p.local.path, roles: p.roles, autonomy: p.autonomy, status: p.status })),
    tasks: Object.fromEntries(counts.map((c) => [c.state, c.n])),
    lastPoll: safeJson<{ at: string; items: number; tasks: number; errors: string[] } | null>(getMeta("last_poll"), null),
    setup: db().prepare("SELECT step, status, detail FROM setup_progress ORDER BY updated_at").all(),
  };
}

/** The lead session's phase in plain words ("the lead session is building"). */
const LEAD_PHASE: Record<string, string> = { understand: "understanding the ticket", plan: "planning", build: "building", review: "reviewing and verifying", verify: "reviewing and verifying", finish: "finishing" };
function leadPhaseText(t: Task): string {
  const p = String((t.data as any)?.lead?.livePhase ?? (t.data as any)?.lead?.phase ?? "");
  return `the lead session is ${LEAD_PHASE[p] ?? "working on the ticket"}`;
}

const STEP_LABEL: Record<string, string> = {
  claude_setup: "getting the folders and the brief ready", claude_handback: "final checks per repository", ticket_report: "writing the ticket report",
  prepare_workspace: "preparing the workspace", context_pack: "reading the project Brain", analyse: "analysing the requirements",
  plan: "planning", plan_review: "reviewing the plan", plan_gate: "waiting for plan approval", implement_test: "implementing and testing",
  reviews: "code / security / QA review", propose_memory: "noting what it learned", prepublish: "final checks (rebase, secret scan, tests)",
  report: "writing the PR description", request_approval: "waiting for PR approval", publish: "raising the PR", record_memory: "updating the Brain", retrospective: "learning from the ticket",
  requirements_interview: "asking you about the requirements", requirements_confirm: "waiting for you to confirm the requirements",
  requirements_handoff: "handing over to planning",
  understand: "reading the ticket and the code of every repository", contract: "agreeing how the repositories connect",
  lead_plan: "planning every repository", run_parts: "building the repositories", integration_check: "checking the repositories fit together", ticket_verify: "independent checks of the ticket", design_check_parts: "comparing the screens with Figma",
  publish_parts: "raising the PRs", part_ready: "done – waiting for the other repositories",
  existing_work: "checking whether it is already in the code",
  self_review: "writing the self-review report",
};

/** Plain-language "where is it now" for one task – used by Claude Code (MCP), the Teams chat and the daily check-up. */
/** Why the kernel holds this item's queued job ("waiting for KAN-45 – same files", "all slots busy"), or undefined. */
function heldWhy(itemId: string): string | undefined {
  try { const a = (db().prepare("SELECT activity FROM jobs WHERE item_id=? AND state='queued' AND type<>'ci_watch' ORDER BY priority, created_at LIMIT 1").get(itemId) as any)?.activity; return a && /^(waiting|all slots|repo limit|retrying|budget|blocked)/i.test(a) ? a : undefined; } catch { return undefined; }
}

/**
 * 2.6.3: a repo item of a Claude-led ticket that has only its workspace (playbook claude-part-ws, state PART_READY):
 * nothing is built there yet – the lead session works in it. Its progress, stage and text follow the lead.
 */
export function workspaceOnly(t: Pick<Task, "state" | "playbook">): boolean {
  return t.state === "PART_READY" && t.playbook === "claude-part-ws";
}
export function workspaceLead(t: Pick<Task, "data">): Task | undefined {
  const id = (t.data as any)?.leadId;
  return id ? getTask(id) : undefined;
}

export function taskNow(t: Task): { now: string; waitingFor?: string } {
  if (handledOutside(t)) return { now: outsideLine(t) };
  let total = 0, name = "";
  try { const pb = getPlaybook(t.playbook ?? ""); total = pb.steps.length; name = pb.steps[t.step_index]?.name ?? ""; } catch { /* not triaged yet */ }
  // 2.6.6: plain words only – "(step 2 of 8)" was the plugin's internal counter (the whole lead session is ONE step)
  void total;
  const stepText = name === "claude_lead" ? leadPhaseText(t) : name ? (STEP_LABEL[name] ?? name.replace(/_/g, " ")) : "";
  const attempt = name === "implement_test" && t.data.implementAttempt ? `, attempt ${t.data.implementAttempt} of ${t.data.implementLoops ?? 3}` : "";
  switch (t.state) {
    case "DETECTED": case "TRIAGED": return { now: "just picked up – sizing the work" };
    case "QUEUED": { const why = heldWhy(t.id); return { now: `queued${why ? ` – ${why}` : stepText ? ` – next: ${stepText}` : ""}` }; }
    case "RUNNING": { const why = heldWhy(t.id); return { now: why ?? (`${stepText}${attempt}` || "working") }; }
    case "NEEDS_INFO": return { now: `asked you ${normaliseQuestions(t.data.questions, 10).length > 1 ? "some questions" : "a question"}`, waitingFor: "your answer (here or in Teams)" };
    case "AWAITING_START": return { now: "waiting to start", waitingFor: "you to say start" };
    case "AWAITING_APPROVAL": {
      const a = latestApproval(t.id);
      const what = a?.action === "implement_plan" ? "your approval of the plan" : a?.action === "confirm_requirements" ? "you to confirm the requirements" : a?.action === "create_pr" ? "your OK to raise the PR" : "your approval";
      return { now: `ready – waiting for ${what}`, waitingFor: `${what} in Teams` };
    }
    case "PUBLISHING": return { now: "raising the PR" };
    case "PAUSED": return { now: `paused: ${t.error ?? "needs attention"}`, waitingFor: "you to resume it" };
    case "STALE": return { now: "the approval went out of date (code changed)", waitingFor: "a refresh" };
    case "WAITING_PARTS": return { now: `${stepText || "building the repositories"} – ${partsOf(t.id).map((p) => `${p.project_id}: ${taskNow(p).now}`).join("; ") || "starting"}` };
    case "PART_READY": {
      // 2.6.3: a Claude-led ticket's repo item only PREPARED the workspace – the lead session does the work. Never
      // call that "built and tested": say where the lead really is.
      const lead = workspaceLead(t);
      if (workspaceOnly(t)) return { now: `workspace ready – the lead session is ${lead ? taskNow(lead).now : "working on it"}` };
      return { now: "built and tested – waiting for the other repositories / the integration check" };
    }
    case "ASKING_LEAD": return { now: "asked the lead engineer a question" };
    case "DONE": return { now: t.data.pr?.url ? `done – PR ${t.data.pr.url}` : t.data.prs?.length ? `done – PRs ${t.data.prs.map((x: any) => x.url).join(" ")}` : "done" };
    case "FAILED": return { now: `failed: ${t.error ?? "unknown error"}` };
    // engine v2 (kernel) states
    case "PR_OPEN": { const u = t.data.pr?.url ?? t.data.prs?.map((x: any) => x.url).join(" "); return { now: u ? `PR open – ${u}` : "PR open" }; }
    case "BLOCKED": return { now: `blocked: ${t.error ?? "waiting for a connection or another item"}` };
    case "MERGED": return { now: "PR merged – closing up" };
    case "CLOSED": return { now: "PR closed without merge", waitingFor: "you to reopen or drop it" };
    default: return { now: t.state.toLowerCase().replace(/_/g, " ") };
  }
}

export function taskSummary(t: Task) {
  const { now, waitingFor } = taskNow(t);
  return {
    id: t.id, ref: t.source_ref, title: t.title, project: t.project_id, kind: t.kind, state: t.state, now, waitingFor, size: t.size,
    playbook: t.playbook, step: t.step_index, tokens: t.tokens_used, cost: Math.round(t.cost_usd * 10000) / 10000,
    branch: t.branch, pr: t.data.pr?.url ?? t.data.prs?.map((x: any) => x.url).join(" "), error: t.error, updated: t.updated_at,
    lead: t.data.leadId, targets: (t.playbook === "dev-lead" || t.playbook === "dev-claude") ? t.data.targets : undefined,
    session: leadSessionInfo(t),
  };
}

/** A Claude-led ticket's session: id, phase, turns and the command that opens it in a terminal. */
export function leadSessionInfo(t: Task): { id: string; phase: string; turns: number; cwd?: string; watch: string } | undefined {
  if (t.playbook !== "dev-claude" || !t.data.lead?.sessionId) return undefined;
  const cwd = partsOf(t.id).find((p) => p.worktree)?.worktree ?? undefined;
  const id = String(t.data.lead.sessionId);
  return { id, phase: t.data.lead.phase ?? "plan", turns: t.data.lead.turns ?? 0, cwd, watch: `cd "${cwd ?? "<worktree>"}" && claude --resume ${id}` };
}

/** Rough durations of the steps (wall clock, from real runs) – for "how long will it take?". */
const STEP_MINUTES: Record<string, [number, number]> = {
  understand: [3, 8], contract: [2, 4], lead_plan: [3, 6], plan_review: [1, 3], analyse: [2, 5], plan: [2, 5],
  run_parts: [15, 45], implement_test: [10, 30], reviews: [3, 8], prepublish: [1, 3], report: [1, 2],
  integration_check: [3, 8], requirements_interview: [1, 3],
  // Claude-led tickets: the lead's turns (understand + plan, or build + review + verify) and the parts' final checks
  claude_setup: [1, 3], claude_lead: [10, 60], claude_handback: [3, 10], ticket_verify: [5, 20],
};

/** "Plan in about 5–12 min" while it is working; nothing when it is waiting for you. */
export function etaText(t: Task): string | undefined {
  if (!["RUNNING", "QUEUED", "WAITING_PARTS"].includes(t.state)) return undefined;
  let steps: string[] = [];
  try { steps = getPlaybook(t.playbook ?? "").steps.map((s) => s.name); } catch { return undefined; }
  const rest = steps.slice(t.step_index);
  const gate = rest.findIndex((s) => s === "plan_gate" || s === "request_approval");
  const until = gate >= 0 ? rest.slice(0, gate) : rest;
  const [lo, hi] = until.reduce(([a, b], s) => { const m = STEP_MINUTES[s]; return m ? [a + m[0], b + m[1]] : [a, b]; }, [0, 0]);
  if (!hi) return undefined;
  const what = rest[gate] === "plan_gate" ? "the plan for your approval" : rest[gate] === "request_approval" ? "ready for your PR approval" : "done";
  return `Expected: ${what} in about ${lo}–${hi} min`;
}

/** One short chat answer for "what's the status of KAN-42?". */
export function statusText(ref: string): string | undefined {
  const t = getTask(ref);
  if (!t) return undefined;
  const { now, waitingFor } = taskNow(t);
  const lines = [`- **Now:** ${now}`];
  if (waitingFor) lines.push(`- **Waiting for:** ${waitingFor}`);
  const eta = etaText(t);
  if (eta) lines.push(`- **${eta.replace(/^Expected: /, "Expected:** ")}`);
  if (t.kind !== "part" && t.tokens_used > 0) lines.push(`- **${costText(t).replace(/^Cost so far: /, "Cost so far:** ")}`);
  if (t.data.pr?.url) lines.push(`- **PR:** ${t.data.pr.url}`);
  for (const pr of t.data.prs ?? []) lines.push(`- **PR:** ${pr.url}`);
  if (t.branch) lines.push(`- **Branch:** ${t.branch}`);
  const blocks = [`📌 **${t.source_ref ?? t.id}** – ${t.title ?? ""}`, lines.join("\n")];
  // a ticket across repositories: one line per repository
  const parts = (t.playbook === "dev-lead" || t.playbook === "dev-claude") ? partsOf(t.id) : [];
  if (parts.length) blocks.push(`📦 **Repositories** (${buildsTogether(t) ? "built at the same time" : "built in order"})\n${parts.map((p) => `- ${p.project_id}: ${taskNow(p).now}${p.branch ? ` (branch ${p.branch})` : ""}`).join("\n")}`);
  else if ((t.playbook === "dev-lead" || t.playbook === "dev-claude") && t.data.targets?.length) blocks.push(`📦 **Repositories:** ${t.data.targets.join(buildsTogether(t) ? " + " : " → ")}`);
  // a Claude-led ticket: its session, and how to open it in a terminal (from the folder the session ran in)
  const ls = leadSessionInfo(t);
  if (ls) blocks.push(`🧠 **Claude session** (${ls.phase === "build" ? "building" : "understanding / planning"}, ${ls.turns} turn${ls.turns === 1 ? "" : "s"})\nWatch or talk to it: \`${ls.watch}\``);
  // a child of an epic / sprint / batch: its wave and the merge order (W7 / W8)
  const scope = scopeLine(t.id);
  if (scope) blocks.push(`🧭 ${scope}`);
  return blocks.join("\n\n");
}

export function taskDetail(ref: string) {
  const t = getTask(ref);
  if (!t) return undefined;
  const a = latestApproval(t.id);
  let report: string | undefined;
  const file = t.data.report?.file ?? t.data.artefact?.file;
  if (file) { try { report = fs.readFileSync(file, "utf8"); } catch { /* removed */ } }
  return {
    ...taskSummary(t),
    ticketUrl: t.data.ticket?.url, questions: t.data.questions ? questionTexts(t.data.questions) : undefined,
    plan: t.data.plan, requirements: t.data.agreedRequirements ?? t.data.requirementsDraft, worktree: t.worktree,
    approval: a ? { id: a.id, action: a.action, state: a.state, head: a.head_sha?.slice(0, 7), expires: a.expires_at, approver: a.approver, channel: a.channel } : undefined,
    steps: stepsFor(t.id).map((s) => ({ name: s.name, status: s.status, agent: s.agent, model: s.model, tokens: s.tokens_in + s.tokens_out, error: s.error, note: safeJson<any>(s.output, {})?.note })),
    // 3.2 (Step 0): what the lead and each helper really read (from the transcripts) – calls and peak context per agent
    usage: usageView(liveUsage(t) ?? t.data.lead?.usage),
    report,
  };
}

/**
 * 3.3 (F2): a RUNNING lead's usage so far, read from its session files (the lead and every helper), cached for a minute.
 * Undefined when the item isn't running or its session isn't known yet – the saved usage is shown then.
 */
const liveCache = new Map<string, { at: number; u: any }>();
export function liveUsage(t: Pick<Task, "id" | "state" | "data">): any | undefined {
  const live = t.data?.leadLive;
  if (!live?.sessionId || !["RUNNING", "WAITING_PARTS", "QUEUED"].includes(t.state)) return undefined;
  const hit = liveCache.get(t.id);
  if (hit && Date.now() - hit.at < 60_000) return hit.u;
  try {
    const s = sessionUsage(live.sessionId, live.cwd);
    const u = { tokensIn: s.tokensIn, calls: s.calls, peakContext: s.peakContext, live: true,
      agents: s.agents.map((a: any) => ({ name: a.agent, model: a.model, tokensIn: a.freshIn + a.cacheRead + a.cacheWrite, calls: a.calls, peakContext: a.peakContext })) };
    liveCache.set(t.id, { at: Date.now(), u });
    return u;
  } catch { return undefined; }
}

/** The lead's transcript usage as lines: the total, then the biggest agents first. */
export function usageView(u: any): { total: string; agents: string[] } | undefined {
  if (!u?.calls) return undefined;
  const m = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
  const agents = [...(u.agents ?? [])].sort((a: any, b: any) => b.tokensIn - a.tokensIn).slice(0, 12)
    .map((a: any) => `${a.name}${a.model ? ` (${String(a.model).replace(/^claude-/, "")})` : ""}: ${m(a.tokensIn)} read, ${a.calls} calls, peak context ${m(a.peakContext)}`);
  return { total: `${m(u.tokensIn)} read in ${u.calls} calls (peak context ${m(u.peakContext)})${u.live ? " – this session so far, live" : ""}`, agents };
}

export function tasksList(states?: string[], limit = 50) {
  return listTasks({ states: states as any, limit }).map(taskSummary).reverse();
}

export function inboxView(all = false) {
  return inbox(all).map((i) => ({ id: i.id, task: i.task_id, ref: i.notice.taskRef, kind: i.kind, title: i.title,
    body: i.notice.questions?.length ? `${i.notice.body}\n${questionTexts(i.notice.questions).map((q) => `• ${q}`).join("\n")}` : i.notice.body, at: i.created_at }));
}

export function inboxSummaryLine(): string {
  const items = inbox(false);
  const approvals = items.filter((i) => i.kind === "approval_needed").length;
  const questions = items.filter((i) => i.kind === "needs_info").length;
  const problems = items.filter((i) => ["failed", "paused", "connector_problem", "stale"].includes(i.kind)).length;
  const running = (db().prepare("SELECT COUNT(*) AS n FROM tasks WHERE state IN ('RUNNING','QUEUED')").get() as any).n;
  const parts = [approvals && `${approvals} awaiting approval`, questions && `${questions} question${questions > 1 ? "s" : ""}`, problems && `${problems} need attention`, running && `${running} in progress`].filter(Boolean);
  return parts.length ? `AIW: ${parts.join(" · ")}` : "AIW: all clear";
}

/**
 * Cost (§9.1.9): the old report (kept for older callers) plus the cost view – by day, ticket, agent and recipe, fresh
 * input vs cache reads, cache-hit rate, alerts (e.g. a recipe with no cache hits) – and the model / effort overrides.
 */
export function cost(days = 7) {
  const base = costReport(days);
  let view: ReturnType<typeof costView> | undefined;
  let overrides: ReturnType<typeof listOverrides> = [];
  try { view = costView({ days }); } catch { view = undefined; }
  try { overrides = listOverrides(); } catch { overrides = []; }
  return { ...base, view, overrides };
}

/** `aiw cost` / MCP aiw_cost: the cost view as plain text, then the overrides. */
export function costViewText(days = 7): string {
  const parts: string[] = [];
  try { parts.push(renderCostView(costView({ days }))); } catch (e: any) { parts.push(`Cost view unavailable: ${e.message}`); }
  try { parts.push(renderOverrides()); } catch { /* no overrides file */ }
  return parts.filter((x) => x.trim()).join("\n\n");
}

// ------------------------------------------------------------------ rules (directives), explain, items tree, engine

/** Standing rules in force (aiw rules / MCP aiw_rules / dashboard): id, plain echo, until. */
export async function rulesView(): Promise<{ id: string; scope: string; target: string; rule: string; value: unknown; text: string; until: string | null }[]> {
  const D = await import("../policy/directives.js");
  return D.activeDirectives().map((d) => ({
    id: d.id, scope: d.scope, target: d.scope === "global" ? "everything" : (getTask(d.scope_id ?? "")?.source_ref ?? d.scope_id ?? ""), rule: d.rule, value: d.value,
    text: D.echoDirective(d), until: d.until_at,
  }));
}

/** Add a rule from this computer (CLI / dashboard / MCP): an owner channel, still checked against the hard rails. */
export async function addRule(o: { rule: string; value: unknown; ref?: string; scope?: string; until?: string }, channel: "cli" | "dashboard" | "mcp"): Promise<{ ok: boolean; message: string }> {
  const D = await import("../policy/directives.js");
  const scope = (o.scope ?? (o.ref ? "item" : "global")) as any;
  if (!(D.SCOPES as readonly string[]).includes(scope)) return { ok: false, message: `Scope must be one of ${D.SCOPES.join(", ")}.` };
  let scopeId: string | null = null;
  if (scope !== "global") {
    const t = o.ref ? getTask(o.ref) : undefined;
    if (!t) return { ok: false, message: o.ref ? `No item ${o.ref}.` : "Name the item: --ref KAN-45." };
    scopeId = t.id;
  }
  const r = D.setDirective({ scope, scopeId, rule: o.rule, value: o.value, until: o.until ?? null }, { channel, owner: true });
  return r.ok ? { ok: true, message: r.echo } : { ok: false, message: r.message };
}

/** Remove a rule by its id (from `aiw rules`). */
export async function removeRule(id: string, channel: "cli" | "dashboard" | "mcp"): Promise<{ ok: boolean; message: string }> {
  const D = await import("../policy/directives.js");
  const r = D.clearDirective(id, { channel, owner: true });
  return r.ok ? { ok: true, message: r.echo } : { ok: false, message: r.message };
}

/** J8 on this computer: why an item is where it is – design document, decisions, your answers, last steps, rules, holds. */
export async function explainItem(ref: string): Promise<{ ok: boolean; text: string }> {
  const t = getTask(ref);
  if (!t) return { ok: false, text: `No item ${ref}.` };
  const { toolExplain } = await import("../conductor/tools.js");
  const r = await toolExplain({ ref: t.id }, { who: "cli", original: "" });
  const lines = [r.reply ?? ""];
  try { const D = await import("../policy/directives.js"); const rules = D.describeInForce(t); if (rules) lines.push(`Rules in force: ${rules}`); } catch { /* no rules */ }
  if (t.data.stuck && ["PAUSED", "FAILED"].includes(t.state)) lines.push(`Stuck: ${t.data.stuck.failed} (tried ${t.data.stuck.tried}).`);
  if (t.data.blockedBy) lines.push(`Waiting for: ${(t.data.blockedBy.connectors ?? []).join(", ")} to reconnect.`);
  if (t.data.takenOver && !t.data.handedBack) lines.push("You took it over – nothing runs until you hand it back.");
  // why it is held (blocked / waiting): the error, the items it waits on, the code drift of a fix
  if (["BLOCKED", "QUEUED", "WAITING_PARTS", "WAITING_CHILDREN", "PAUSED"].includes(t.state) && t.error) lines.push(`Held: ${t.error}`);
  try {
    const deps = db().prepare("SELECT e.dst, x.source_ref, x.state FROM edges e JOIN tasks x ON x.id=e.dst WHERE e.src=? AND e.type IN ('depends_on','stacks_on')").all(t.id) as any[];
    const open = deps.filter((d) => !["DONE", "MERGED", "CANCELLED"].includes(d.state));
    if (open.length) lines.push(`Waits on: ${open.map((d) => `${d.source_ref ?? d.dst} (${d.state.toLowerCase()})`).join(", ")}`);
  } catch { /* no edges table on an old database */ }
  if (t.data.codeDrift?.reason) lines.push(`Code since it was understood: ${t.data.codeDrift.reason}`);
  // the merge order of a ticket with several PRs, or of a scope's children
  try {
    const { mergeOrderOf } = await import("../kernel/items.js");
    const prs = mergeOrderOf((t as any).root_id ?? t.id).map((id) => getTask(id)).flatMap((x) => x?.data.prs?.length ? x.data.prs : x?.data.pr ? [x.data.pr] : [])
      .filter((p: any) => p?.repo && p?.number);
    if (prs.length > 1) lines.push(`Merge order: ${prs.map((p: any) => `${String(p.repo).split("/").pop()} #${p.number}`).join(" → ")}`);
  } catch { /* no merge order */ }
  const scope = scopeLine(t.id);
  if (scope) lines.push(scope);
  // the design document (W5a): its ≤ 10-line summary, and the decisions in force
  try {
    const { planSummary } = await import("../engine/steps/design_doc.js");
    const sum = planSummary(t.data.leadId ?? t.id);
    if (sum && !lines.some((l) => l.includes(sum.split("\n")[0]))) lines.push("", "Design document:", sum);
    const { decisionsBlock } = await import("../knowledge/decisions.js");
    const dec = decisionsBlock(t.id, 10);
    if (dec.trim() && !(r.reply ?? "").includes(dec.split("\n")[0])) lines.push("", dec);
  } catch { /* no document */ }
  try {
    const jobs = db().prepare("SELECT type, state, activity, error FROM jobs WHERE item_id=? ORDER BY created_at DESC LIMIT 5").all(t.id) as any[];
    if (jobs.length) lines.push(`Jobs: ${jobs.map((j) => `${j.type} ${j.state}${j.activity ? ` (${j.activity})` : ""}`).join(" · ")}`);
  } catch { /* v1: no jobs */ }
  return { ok: true, text: lines.filter(Boolean).join("\n") };
}

/** "Batch …, wave 2 – Merge 4 of 4 …" for a child of a scope (W7 / W8); undefined otherwise. */
function scopeLine(itemId: string): string | undefined {
  try { return scopeLineFor(itemId); } catch { return undefined; }
}

export interface TreeLine { id: string; ref: string; level: string; state: string; title: string; depth: number; job?: string }

/** Items as a tree (sprint → epic → ticket → part; PR and review items on their own), active ones unless `all`. */
export function itemsTree(opts: { all?: boolean; root?: string } = {}): TreeLine[] {
  const closed = ["DONE", "CANCELLED", "FAILED", "MERGED", "CLOSED"];
  const rows = db().prepare("SELECT id, source_ref, title, state, level, parent_id, created_at FROM tasks ORDER BY created_at").all() as any[];
  const keep = rows.filter((r) => opts.all || !closed.includes(r.state));
  const byParent = new Map<string, any[]>();
  for (const r of keep) { const k = r.parent_id ?? ""; byParent.set(k, [...(byParent.get(k) ?? []), r]); }
  const ids = new Set(keep.map((r) => r.id));
  let jobsOf: (id: string) => string | undefined = () => undefined;
  try {
    const st = db().prepare("SELECT type, state FROM jobs WHERE item_id=? AND state IN ('queued','running','waiting') AND type<>'ci_watch' ORDER BY created_at DESC LIMIT 1");
    jobsOf = (id) => { const j = st.get(id) as any; return j ? `${j.type} ${j.state}` : undefined; };
  } catch { /* v1 database without jobs */ }
  const out: TreeLine[] = [];
  const walk = (r: any, depth: number, seen: Set<string>) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    out.push({ id: r.id, ref: r.source_ref ?? r.id, level: r.level ?? "ticket", state: r.state, title: r.title ?? "", depth, job: jobsOf(r.id) });
    for (const c of byParent.get(r.id) ?? []) walk(c, depth + 1, seen);
  };
  const root = opts.root ? getTask(opts.root) : undefined;
  if (opts.root && !root) return [];
  const tops = root ? [rows.find((r) => r.id === root.id)] : keep.filter((r) => !r.parent_id || !ids.has(r.parent_id));
  const seen = new Set<string>();
  for (const r of tops) if (r) walk(r, 0, seen);
  return out;
}

/** The tree as plain text lines ("  KAN-45 [ticket] Working – Refund limit · build running"). */
export function itemsTreeText(lines: TreeLine[]): string {
  if (!lines.length) return "No active items.";
  return lines.map((l) => `${"  ".repeat(l.depth)}${l.ref} [${l.level}] ${l.state}${l.title ? ` – ${l.title}` : ""}${l.job ? ` · ${l.job}` : ""}`).join("\n");
}

/** The health loop's last check for a connection (intake/health.ts): up / down / limited / off, or undefined. */
function healthOf(provider: string): string | undefined {
  try {
    const r = db().prepare("SELECT state FROM connector_health WHERE provider=?").get(provider === "teams-personal" ? "teams" : provider) as { state: string } | undefined;
    return r?.state;
  } catch { return undefined; }
}
