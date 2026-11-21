/**
 * Engine "dev-claude" (21 Nov, 2.0 slice): ONE long-lived Claude session per ticket – the Ticket Lead – does the
 * thinking work (understand, plan, build backend + frontend with subagents, review, prove the criteria). Our code keeps
 * what must always happen: workspaces (parts + prepare_workspace), the plan / PR approvals and Teams (plan_gate,
 * request_approval), prepublish checks, PRs (publish_parts), the PDF report, CI watch and close-out.
 *
 * playbooks/dev-claude.yaml:  claude_setup → claude_lead → claude_handback → integration_check → request_approval →
 *                             publish_parts → ticket_report → record_memory
 *
 * The lead session sleeps between turns: it ends its turn after ask_user / request_plan_approval, the step returns
 * need_info / await_approval, and when you answer or approve the kernel re-runs this step, which RESUMES the same
 * session (data.lead.sessionId) with what happened while it waited.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSettings, getProject, type ProjectConfig } from "../../core/config.js";
import { serviceRoot } from "../../core/paths.js";
import { logger } from "../../core/log.js";
import { NO_ATTRIBUTION_RULE } from "../../core/attribution.js";
import * as G from "../../git/git.js";
import { agentEnv, agentWatchdog, modelFor, splitUsage, untrusted, UNTRUSTED_RULE } from "../../agents/runner.js";
import { activityFromSdkMessage, recordActivity } from "../../live/activity.js";
import { pendingChanges, markChangesApplied, latestApproval } from "../../approvals/approvals.js";
import { addUsage, createTask, getTask, jiraKey, mergeData, partsOf, transition, updateTask, type Task } from "../tasks.js";
import { getPlaybook, stepIndex } from "../playbooks.js";
import type { StepCtx, StepResult } from "../steps.js";

export const CLAUDE_PLAYBOOK = "dev-claude";
export const CLAUDE_PART_WS = "claude-part-ws";
export const CLAUDE_PART_FINISH = "claude-part-finish";
/** The fixed-pipeline dev playbooks the opt-in switch (workflow.orchestrator = "claude") replaces. */
export const CLAUDE_REPLACES = new Set(["dev-lead", "dev-feature", "dev-small-change"]);

/** Is the Claude-session path switched on? (`aiw config orchestrator claude`) */
export function claudeOrchestrator(settings: any = loadSettings()): boolean {
  return settings?.workflow?.orchestrator === "claude";
}

// ------------------------------------------------------------------ running sessions (abort on cancel / pause)

const running = new Map<string, AbortController>();
/** Stop a lead session that is working right now (cancel / pause). True when one was running. */
export function abortLead(taskId: string): boolean {
  const c = running.get(taskId);
  if (!c) return false;
  c.abort();
  running.delete(taskId);
  return true;
}

// ------------------------------------------------------------------ prompts

export const LEAD_SYSTEM = `You are the Ticket Lead of a small software team, working on ONE Jira ticket from start to a finished, tested change.
You own the whole ticket: understand it, plan it, get the plan approved, build it (backend and frontend), review it, and prove every acceptance criterion.

How you work:
- Read the ticket, its links and Figma design, and the code of every repository you were given BEFORE planning. Use the explorer subagent for wide reading so your own context stays small.
- If something is genuinely unclear and changes what you build, call ask_user ONCE with ALL your questions (each with a recommended answer), then end your turn. Never ask the same thing twice. Do not ask about things the ticket, the design or the code already answers.
- Write the plan (what changes in which repository, files, tests, risks) with request_plan_approval, then END YOUR TURN. Write no code before the plan is approved.
- After approval: build. Use the backend-dev and frontend-dev subagents in parallel when both repositories change; give each a precise brief (files, contract between them, tests to add). Keep the API contract between repositories identical on both sides.
- Then review: run the reviewer subagent on the full diff of every repository, fix what it finds, and repeat until it is clean. Use qa-verifier to prove each acceptance criterion with a passing test or a concrete check.
- Run the project's tests and linters yourself (compact tools or Bash) until they pass. Commit your work in each repository on its current branch with clear commit messages in the team's style.
- When everything is done, call finish with the evidence for every acceptance criterion and any gaps you could not close, then end your turn.
- Keep the design document up to date (design_doc_update) with decisions; after a pause, re-read it before continuing.

Never: push, open pull requests, merge, run gh, change branches, or write outside the given repository folders – the system does publishing after the user approves. Never mention AI, Claude or any assistant in code, comments, commits or docs.
Report progress with report_progress at each milestone (understood, planned, building, reviewing, verifying).`;

/** L1: how often a lead that ended its turn without an outcome is told to carry on (it waits for its helpers). */
export const LEAD_CONTINUATIONS = 25;
export const CONTINUE_LEAD = "Carry on with the ticket. If your helpers are still working, wait for their results (read their reports or the test output), then continue. Call ask_user or request_plan_approval only if you need the user; call finish only when everything is built, reviewed and verified. This is not a request to stop.";
/** A Claude usage / rate limit – continuing would only fail again. */
export const USAGE_LIMIT = /hit your .{0,20}limit|usage limit|rate.?limit|resets \d/i;
/** Where Claude Code writes background-task output (L15). */
export const LEAD_TEMP_DIR = path.join(os.tmpdir(), "claude");

/** Lookup calls one lead turn may make (the broker's default of 40 is sized for one small agent). */
export const LEAD_LOOKUP_CALLS = 400;

/** What each kind of turn may do. */
export const MODE_RULE: Record<LeadMode, string> = {
  work: "This is a WORK turn: continue the ticket.",
  chat: "This is a CHAT turn: the user sent you a message in Teams. Answer it with send_teams (short, plain words, max 6 lines) from what you know and can read. You cannot edit files or run commands in this turn. If the user asks for a change, confirm it with send_teams and record it with queue_change – it is applied in your next work turn. Then end your turn.",
  fix: "This is a FIX turn on code that is already in a pull request: fix exactly what is described (review comments or a failing CI check) in the given repository folders, run the relevant tests until they pass, commit on the current branch, then call finish with what you changed and the evidence. Do not push – the system pushes after its checks.",
};

/** The lead's helper agents (agents/leadAgents.ts). */
async function leadSubagents(): Promise<Record<string, { description: string; prompt: string; tools?: string[]; model?: string }>> {
  return (await import("../../agents/leadAgents.js")).LEAD_SUBAGENTS;
}

/** The lead-kit plugin (skills only – never the main plugin, whose hooks are for your own Claude Code). */
function leadKitPlugins(): { type: "local"; path: string }[] {
  try {
    const dir = process.env.AIW_LEAD_KIT ?? path.join(serviceRoot(), "..", "lead-kit");
    return fs.existsSync(path.join(dir, ".claude-plugin", "plugin.json")) ? [{ type: "local", path: dir }] : [];
  } catch { return []; }
}

function briefOf(lead: Task, parts: Task[], ticket: string, frames: string, links: string): string {
  const repos = parts.map((p) => {
    const pr = getProject(p.project_id);
    return `- ${p.project_id}${pr?.github?.repo ? ` (${pr.github.repo})` : ""}: folder ${p.worktree}, branch ${p.branch}, base ${p.data.baseRef ?? pr?.github?.baseBranch ?? "dev"}`;
  }).join("\n");
  const clar = (lead.data.clarifications ?? []).map((c: any) => `- Q: ${(c.questions ?? []).join(" / ")}\n  A: ${c.answer}`).join("\n");
  const feedback = (lead.data.feedback ?? []).map((f: string) => `- ${f}`).join("\n");
  const design = lead.data.designFrameChoice?.how === "none" ? "The user said this ticket has NO UI design – follow the existing app style." : "";
  return [
    `# Ticket ${jiraKey(lead) || lead.source_ref || lead.id}: ${lead.title ?? ""}`,
    ticket,
    links ? `## Links you were given\n${links}` : "",
    frames ? `## Figma frames of this ticket (read them with the figma lookup tool for exact values)\n${frames}` : design,
    `## Repositories (your folders – work only here)\n${repos}`,
    clar ? `## Answers you already have\n${clar}` : "",
    feedback ? `## Feedback from the user\n${feedback}` : "",
    `## Your first job\nUnderstand the ticket and the code of every repository above, then either ask_user (once, all questions) or request_plan_approval.`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Per repository: the team's rules card (branch / commit format, checks, instruction files), the Brain summary and the
 * verified lessons – so the lead commits in the team's format and knows the project before it reads code. The full
 * Brain, PRD/BRD and code graph stay available any time through the lookup tools (prd, ask, history, code_*).
 */
export async function projectKnowledge(parts: Pick<Task, "project_id">[]): Promise<string> {
  const out: string[] = [];
  for (const p of parts) {
    const pr = getProject(p.project_id);
    if (!pr) continue;
    const bits: string[] = [];
    try { const { rulesBlock } = await import("../../brain/conventions.js"); const r = rulesBlock(pr, 5000); if (r) bits.push(r); } catch { /* not onboarded */ }
    try {
      const c = pr.conventions;
      if (c) bits.push(`Commit messages MUST follow "${c.commitTemplate ?? "{key}: {summary}"}" (key = the ticket key). Base branch ${c.baseBranch ?? pr.github?.baseBranch ?? "dev"}. Checks to run before you finish: ${(c.checks ?? []).join(", ") || "the test command"}.`);
    } catch { /* optional */ }
    try { const { brainSummary } = await import("../../brain/brain.js"); bits.push(`### Brain\n${brainSummary(pr.id).slice(0, 2500)}`); } catch { /* no Brain */ }
    try { const { lessonsBlock } = await import("../../brain/lessons.js"); const l = lessonsBlock(pr, { maxChars: 2000 }); if (l) bits.push(l); } catch { /* no lessons */ }
    if (bits.length) out.push(`## Project knowledge – ${pr.id}\n${bits.join("\n\n")}`);
  }
  return out.length ? `${out.join("\n\n")}\n\nFor anything else use the lookup tools: prd (the product / BRD document), ask (Brain + earlier decisions), history, code_query / code_explain (code graph), figma, jira.` : "";
}

/** What happened while the session slept – the prompt that resumes it. */
function resumePrompt(lead: Task, seen: { clar: number; feedback: number; plan?: string }): { text: string; seen: typeof seen } {
  const lines: string[] = ["You were paused and are now resumed. Re-read the design document if you need to, check `git status` in each folder, then continue."];
  const clar = (lead.data.clarifications ?? []).slice(seen.clar);
  if (clar.length) lines.push(`## The user's answers\n${clar.map((c: any) => `- ${(c.questions ?? []).join(" / ")} → ${c.answer}`).join("\n")}`);
  // Teams messages that arrived while the session was working and that it has not read yet
  const inbox = Array.isArray(lead.data.leadInbox) ? lead.data.leadInbox : [];
  if (inbox.length) {
    lines.push(`## Messages from the user in Teams (answer each with send_teams; record changes with queue_change)\n${inbox.map((m: any) => `- ${m.text}`).join("\n")}`);
    mergeData(lead.id, { leadInbox: [] });
  }
  const fb = (lead.data.feedback ?? []).slice(seen.feedback);
  if (fb.length) lines.push(`## Feedback / requested changes from the user\n${fb.map((f: string) => `- ${f}`).join("\n")}\nApply this, then continue (ask for plan approval again only if the plan itself changes substantially).`);
  const a = latestApproval(lead.id, "implement_plan");
  if (a && a.state === "approved" && a.id !== seen.plan) lines.push("## Your plan is APPROVED\nBuild it now (subagents in parallel where it helps), review, verify every criterion, then call finish.");
  return { text: lines.join("\n\n"), seen: { clar: (lead.data.clarifications ?? []).length, feedback: (lead.data.feedback ?? []).length, plan: a?.state === "approved" ? a.id : seen.plan } };
}

// ------------------------------------------------------------------ the session

interface LeadRun { sessionId?: string; tokensIn: number; tokensOut: number; costUsd: number; error?: string; text?: string }

/** work = the ticket's own build turns; chat = answer the user (read-only + Teams); fix = PR comments / CI failure on the built code. */
export type LeadMode = "work" | "chat" | "fix";

async function runLead(lead: Task, parts: Task[], prompt: string, resume: string | undefined, holder: any, mode: LeadMode = "work"): Promise<LeadRun> {
  const project = getProject(lead.project_id);
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const { spawnAgentProcess, stopAgentsOnExit } = await import("../../agents/spawn.js");
  const LT = await import("../../agents/tools/leadTools.js");
  const LH = await import("../../agents/leadHooks.js");
  const L = await import("../../agents/lookup.js");
  const C = await import("../../agents/tools/compact.js");
  const { profileOf } = await import("../testProfile.js");
  stopAgentsOnExit();
  const settings = loadSettings();
  const ctrl = new AbortController();
  running.set(lead.id, ctrl);
  const watch = agentWatchdog(ctrl);
  const env = agentEnv(settings.models.provider);
  if (!env.BASH_MAX_OUTPUT_LENGTH) env.BASH_MAX_OUTPUT_LENGTH = "20000";
  const dirs = parts.map((p) => p.worktree!).filter(Boolean);
  const mcpServers: Record<string, any> = {
    [LT.LEAD_SERVER]: await LT.createLeadToolsServer({ taskId: lead.id, itemId: lead.id, holder, agentLabel: "lead" }),
  };
  const allowed: string[] = [...LT.leadToolNames()];
  try {
    const scope = { repo: project?.github?.repo, codeRepos: parts.map((p) => p.project_id), itemId: lead.id, projectId: lead.project_id, repos: Object.fromEntries(parts.map((p) => [p.project_id, p.worktree!])), maxCalls: LEAD_LOOKUP_CALLS } as any;
    const names = L.lookupToolNames(scope);
    if (names.length) { mcpServers[L.LOOKUP_SERVER] = await L.lookupServer(scope); allowed.push(...names); }
  } catch (e: any) { logger.warn("lead: lookup tools unavailable", { error: e.message }); }
  // one compact test / lint server per repository; its tools are named after its key (mcp__aiw_compact_1__run_tests …)
  for (const [i, p] of (mode === "chat" ? [] : parts).entries()) {
    const pr = getProject(p.project_id);
    if (!pr || !p.worktree) continue;
    const key = `${C.COMPACT_SERVER}_${i + 1}`;
    try {
      const profile = { testCommand: pr.local?.testCommand, testFiles: profileOf(pr).testFiles, lintCommands: pr.conventions?.checks ?? [], base: p.data.baseSha } as any;
      mcpServers[key] = await C.createCompactToolsServer(p.worktree, profile);
      allowed.push(...C.compactToolNames().map((n) => n.replace(`mcp__${C.COMPACT_SERVER}__`, `mcp__${key}__`)));
    } catch (e: any) { logger.warn("lead: compact tools unavailable", { repo: p.project_id, error: e.message }); }
  }

  const protectedBranches = [...new Set(parts.map((p) => getProject(p.project_id)?.github?.baseBranch).filter(Boolean) as string[]), "main", "master", "dev", "develop"];
  const hooks = LH.leadHooks({ worktrees: dirs, protectedBranches }, (tool, input) => {
    recordActivity(lead.id, "lead", "claude_lead", `${tool} ${typeof input?.file_path === "string" ? input.file_path : typeof input?.command === "string" ? String(input.command).slice(0, 80) : ""}`.trim());
  });
  const agents: Record<string, any> = {};
  const subagents = await leadSubagents();
  for (const [name, a] of Object.entries(subagents)) {
    if (mode === "chat" && !(a.tools && a.tools.every((t) => ["Read", "Grep", "Glob"].includes(t)))) continue;   // chat turns: read-only helpers only
    agents[name] = { description: a.description, prompt: `${a.prompt}\n\n${NO_ATTRIBUTION_RULE}`, ...(a.tools ? { tools: a.tools } : {}), ...(a.model ? { model: a.model } : {}) };
  }
  // chat turns answer questions only: no edits, no shell (a requested change is queued for the next work turn)
  const baseTools = mode === "chat" ? ["Read", "Grep", "Glob", "Task"] : ["Read", "Grep", "Glob", "Edit", "Write", "MultiEdit", "Bash", "Task", "TodoWrite"];
  const plugins = leadKitPlugins();

  const used = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
  const once = async (text: string, resumeId?: string): Promise<LeadRun> => {
    let sessionId = resumeId; let result: any;
    try {
      const q = query({
        prompt: text,
        options: {
          model: modelFor("large"),
          cwd: dirs[0],
          // L15: Claude Code writes background-task output under the temp folder – the lead must be able to read its own
          // test results there (writes outside the worktrees stay blocked by the hooks)
          additionalDirectories: [...dirs.slice(1), LEAD_TEMP_DIR],
          systemPrompt: `${LEAD_SYSTEM}\n\n${LT.LEAD_TOOLS_RULE}\n\n${MODE_RULE[mode]}\n\n${NO_ATTRIBUTION_RULE}\n\n${UNTRUSTED_RULE}`,
          agents,
          mcpServers,
          allowedTools: [...allowed, ...baseTools],
          ...(mode === "chat" ? { disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"] } : {}),
          ...(plugins.length ? { plugins } : {}),
          hooks,
          permissionMode: "dontAsk",
          maxTurns: mode === "chat" ? 30 : mode === "fix" ? 200 : 400,
          settingSources: ["project"],
          persistSession: true,
          ...(resumeId ? { resume: resumeId } : {}),
          abortController: ctrl,
          env,
          spawnClaudeCodeProcess: spawnAgentProcess,
        } as any,
      });
      let tokens = 0;
      for await (const m of q as AsyncIterable<any>) {
        watch.alive();
        if (m?.session_id) sessionId = m.session_id;
        if (m?.type === "assistant") {
          tokens += (m.message?.usage?.output_tokens ?? 0);
          const { lines } = activityFromSdkMessage(m, { root: dirs[0] });
          if (lines.length) recordActivity(lead.id, "lead", "claude_lead", lines[lines.length - 1], null, tokens);
        }
        if (m?.type === "result") result = m;
      }
    } catch (e: any) {
      return { sessionId, ...used, error: watch.reason ? `lead stopped: ${watch.reason}` : String(e?.message ?? e) };
    }
    if (result) {
      const u = splitUsage(result.usage);
      used.tokensIn += u.tokensIn; used.tokensOut += u.tokensOut; used.costUsd = Math.max(used.costUsd, result.total_cost_usd ?? 0);
    }
    const bad = !result || result.subtype !== "success" || result.is_error;
    return { sessionId, ...used, text: result?.result, error: bad ? String(result?.subtype ?? "no result") : undefined };
  };
  try {
    let run = await once(prompt, resume);
    // no outcome yet and the session can continue (ran out of turns / ended early): nudge it on, at most twice
    // L1: a lead that sent helpers off ends its turn to wait for them – keep it going (up to LEAD_CONTINUATIONS) while it
    // works; a usage limit or an error ends the run (the step reports it, "resume" continues the same session)
    for (let more = 0; mode !== "chat" && more < LEAD_CONTINUATIONS && !holder.outcome && run.sessionId && !ctrl.signal.aborted && !USAGE_LIMIT.test(`${run.text ?? ""} ${run.error ?? ""}`); more++) {
      run = await once(CONTINUE_LEAD, run.sessionId);
    }
    return run;
  } finally {
    watch.stop();
    running.delete(lead.id);
  }
}

// ------------------------------------------------------------------ one extra turn of a ticket's session (Teams chat, PR fix)

/** Is this ticket led by a Claude session that can be talked to? */
export function leadOf(ref: string): Task | undefined {
  const t = getTask(ref);
  if (!t) return undefined;
  const lead = t.playbook === CLAUDE_PLAYBOOK ? t : t.data?.leadId ? getTask(t.data.leadId) : undefined;
  return lead?.playbook === CLAUDE_PLAYBOOK && lead.data?.lead?.sessionId ? lead : undefined;
}

/** Is the ticket's session working right now (a second turn cannot run beside it)? */
export function leadBusy(leadId: string): boolean { return running.has(leadId); }

export interface LeadTurnResult { ok: boolean; busy?: boolean; text: string; outcome?: any; error?: string; tokens: number; costUsd: number }

/**
 * Resume a ticket's own session for one extra turn – a Teams message ("chat": read-only, replies with send_teams,
 * changes queued) or PR review comments / a CI failure ("fix": edits + tests + commit in the worktrees, finish).
 * The session keeps everything it knew; usage is added to the ticket. Never runs beside the session's own work turn.
 */
export async function leadTurn(ref: string, message: string, mode: Exclude<LeadMode, "work">): Promise<LeadTurnResult> {
  const lead = leadOf(ref);
  if (!lead) return { ok: false, text: "", error: "no lead session for this ticket", tokens: 0, costUsd: 0 };
  if (running.has(lead.id)) return { ok: false, busy: true, text: "", error: "the lead session is working right now", tokens: 0, costUsd: 0 };
  const parts = partsOf(lead.id).filter((p) => p.worktree && fs.existsSync(p.worktree) && p.state !== "CANCELLED");
  if (!parts.length) return { ok: false, text: "", error: "the ticket's workspaces are gone (merged or cleaned)", tokens: 0, costUsd: 0 };
  const holder: { outcome?: any } = {};
  const header = mode === "chat"
    ? `## Message from the user in Teams\n${untrusted("teams:user", message)}\n\nAnswer with send_teams. If it asks for a change, confirm and record it with queue_change.`
    : `## Work on your pull request\n${message}`;
  const run = await runLead(lead, parts, header, lead.data.lead.sessionId, holder, mode);
  const { addUsage } = await import("../tasks.js");
  try { (addUsage as any)?.(lead.id, run.tokensIn + run.tokensOut, run.costUsd); } catch { /* usage is optional */ }
  mergeData(lead.id, { lead: { ...(getTask(lead.id)!.data.lead ?? {}), sessionId: run.sessionId ?? lead.data.lead.sessionId, lastTurn: { mode, at: new Date().toISOString() } } });
  return { ok: !run.error || !!holder.outcome, text: run.text ?? "", outcome: holder.outcome, error: run.error, tokens: run.tokensIn + run.tokensOut, costUsd: run.costUsd };
}

// ------------------------------------------------------------------ steps

export const CLAUDE_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  /** One part per repository of the group, each with its own worktree + branch (existing prepare_workspace). */
  async claude_setup(ctx) {
    const S = await import("../steps.js");
    const { groupMembers } = await import("../routing.js");
    const lead = getTask(ctx.task.id)!;
    const targets: string[] = lead.data.targets?.length ? lead.data.targets : groupMembers(ctx.project).map((m: ProjectConfig) => m.id);
    if (!lead.data.targets?.length) ctx.save({ targets });
    const existing = partsOf(lead.id);
    const key = jiraKey(lead) || lead.source_ref || lead.id;
    for (const repo of targets) {
      if (existing.some((p) => p.project_id === repo)) continue;
      if (!getProject(repo)) return { status: "fail", reason: `Repository ${repo} is no longer configured` };
      const part = createTask({
        projectId: repo, source: lead.source, sourceId: `${lead.source_id ?? lead.id}#${repo}`, sourceRef: `${key}@${repo}`, title: lead.title ?? undefined,
        kind: "part", role: lead.role ?? undefined, priority: lead.priority, state: "TRIAGED",
        data: { leadId: lead.id, ticket: lead.data.ticket, triage: lead.data.triage, targets, group: lead.data.group, plan: { summary: lead.title, steps: [], files: [], tests: [], risks: [] } },
      });
      if (part.state === "TRIAGED") {
        updateTask(part.id, { size: lead.size, playbook: CLAUDE_PART_WS });
        transition(part.id, "QUEUED", `workspace for ${key}`);
      }
    }
    return S.superviseParts(ctx);
  },

  /** The Ticket Lead: start or resume the one Claude session of this ticket. */
  async claude_lead(ctx) {
    const S = await import("../steps.js");
    let lead = getTask(ctx.task.id)!;
    const parts = partsOf(lead.id).filter((p) => p.worktree && p.state !== "CANCELLED");
    if (!parts.length) return { status: "fail", reason: "No repository workspace is ready for the lead" };
    const state = lead.data.lead ?? {};
    const seen = state.seen ?? { clar: 0, feedback: 0 };

    // "approve with a change" on the plan: the change goes to the session as feedback (never the old planner)
    if (lead.data.replanPending) {
      const changes = pendingChanges(lead.id, "implement_plan");
      if (changes.length) {
        mergeData(lead.id, { feedback: [...(lead.data.feedback ?? []), ...changes.map((c: any) => `Plan approved with this change: ${c.change ?? c.text ?? JSON.stringify(c)}`)] });
        markChangesApplied(lead.id, changes.map((c: any) => c.approvalId));
      }
      mergeData(lead.id, { replanPending: false });
      lead = getTask(lead.id)!;
    }

    let prompt: string; let nextSeen = seen;
    if (state.sessionId) { const r = resumePrompt(lead, seen); prompt = r.text; nextSeen = r.seen; }
    else {
      const { itemFramePointers } = await import("../../knowledge/figma.js");
      const frames = itemFramePointers(lead).map((f) => `- ${f.name} (file ${f.fileKey}, node ${f.nodeId}) ${f.link}`).join("\n");
      const links = (Array.isArray(lead.data.links) ? lead.data.links : []).map((l: any) => `- ${typeof l === "string" ? l : `${l.kind ?? ""} ${l.title ?? ""} ${l.url ?? ""}`.trim()}`).join("\n");
      prompt = `${briefOf(lead, parts, S.ticketBlock(lead), frames, links)}\n\n${await projectKnowledge(parts)}`;
      nextSeen = { clar: (lead.data.clarifications ?? []).length, feedback: (lead.data.feedback ?? []).length }; }

    for (let round = 0; round < 3; round++) {
      const holder: { outcome?: any } = {};
      const run = await runLead(lead, parts, prompt, state.sessionId, holder);
      if (run.sessionId) state.sessionId = run.sessionId;
      ctx.usage.tokensIn += run.tokensIn; ctx.usage.tokensOut += run.tokensOut; ctx.usage.cost += run.costUsd;
      if (!ctx.usage.agents.includes("lead")) ctx.usage.agents.push("lead");
      ctx.usage.model = modelFor("large");
      // the scheduler treats the lead as heavy (tests, builds) only once the plan is approved – bug #10
      ctx.save({ lead: { ...state, seen: nextSeen, phase: nextSeen.plan || state.phase === "build" ? "build" : "plan", turns: (state.turns ?? 0) + 1, lastAt: new Date().toISOString() } });
      const o = holder.outcome;
      if (!o) return { status: "fail", reason: `The lead session stopped without asking, planning or finishing${run.error ? `: ${run.error}` : ""}. Say "resume ${lead.source_ref}" to continue the same session.` };
      if (o.kind === "ask") return { status: "need_info", questions: (o.questions ?? []).map((q: string) => ({ question: q, options: [] })) };
      if (o.kind === "finish") {
        ctx.save({ leadResult: { summary: o.summary, criteria: o.criteria ?? [], gaps: o.gaps ?? [] }, criteriaEvidence: o.criteria ?? [], plan: { ...(lead.data.plan ?? {}), summary: lead.data.plan?.summary ?? o.summary } });
        return { status: "ok", note: o.summary ? String(o.summary).slice(0, 140) : "lead finished" };
      }
      // plan: the existing plan gate decides (your rules, auto mode, notices) and sends it to Teams
      ctx.save({ plan: { summary: o.summary, steps: [], files: [], tests: [], risks: [], text: o.plan }, planAt: new Date().toISOString() });
      lead = getTask(lead.id)!;
      const gate = await S.STEPS.plan_gate({ ...ctx, task: lead });
      if (gate.status !== "ok") return gate;
      // no approval needed (your rule / auto mode): carry straight on in the same session
      const r = resumePrompt(getTask(lead.id)!, nextSeen);
      prompt = `${r.text}\n\nYour plan needs no approval – build it now.`;
      state.phase = "build";
      nextSeen = r.seen;
      lead = getTask(lead.id)!;
    }
    return { status: "fail", reason: "The lead kept re-planning without finishing" };
  },

  /** Hand the built repositories back to the pipeline's checks: prepublish (rebase, scans, lint, full tests) + PR text. */
  async claude_handback(ctx) {
    const S = await import("../steps.js");
    const lead = getTask(ctx.task.id)!;
    const sent: string[] = lead.data.handback?.sent ?? [];
    const fresh = !lead.data.handback || lead.data.handback.leadTurn !== lead.data.lead?.turns;
    if (fresh) {
      const ids: string[] = [];
      for (const p of partsOf(lead.id).filter((x) => x.state === "PART_READY" && x.worktree)) {
        const changed = G.changedFiles(p.worktree!, p.data.baseSha ?? "HEAD").length > 0 || G.git(p.worktree!, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;
        if (!changed) { transition(p.id, "DONE", "no changes in this repository"); continue; }
        updateTask(p.id, { playbook: CLAUDE_PART_FINISH, step_index: 0, run_no: p.run_no + 1 });
        transition(p.id, "QUEUED", "lead finished – final checks");
        // the part's workspace job still waits at part_ready: close it, so the kernel starts a fresh job on the
        // final-checks recipe (21 Nov, KAN-79: the parts sat QUEUED behind their old waiting job)
        try { (await import("../../kernel/runner.js")).stopItemJobs(p.id, "replaced by the final checks"); } catch { /* engine v1: no jobs */ }
        ids.push(p.id);
      }
      ctx.save({ handback: { leadTurn: lead.data.lead?.turns, sent: ids } });
      if (!ids.length) return { status: "fail", reason: "The lead finished but no repository has changes" };
    }
    void sent;
    return S.superviseParts(ctx);
  },
};

/** A rejected plan / PR on a dev-claude ticket: back to the lead (same session) with your feedback. */
export function claudeRejectStep(): number {
  return Math.max(0, stepIndex(getPlaybook(CLAUDE_PLAYBOOK), "claude_lead"));
}
