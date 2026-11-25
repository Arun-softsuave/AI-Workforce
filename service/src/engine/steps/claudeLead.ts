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
 *
 * 2.3 (workflow.leadSessions = "per-phase", the default): one session per PHASE, not per ticket. The plan session ends
 * with a handoff note; once the plan is approved the BUILD starts a fresh session from the design document + that note;
 * each pull-request fix job starts its own fresh session too (resumed only for that job's follow-up rounds). Answers,
 * plan feedback and Teams chat still resume the current session. "single" keeps one session for the whole ticket.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSettings, getProject, type ProjectConfig } from "../../core/config.js";
import { serviceRoot } from "../../core/paths.js";
import { logger } from "../../core/log.js";
import { NO_ATTRIBUTION_RULE } from "../../core/attribution.js";
import { rulesText } from "../../agents/rules.js";
import { handoffBlock } from "../../knowledge/handoff.js";
import { sectionsFor } from "../../knowledge/designDoc.js";
import * as G from "../../git/git.js";
import { agentEnv, agentWatchdog, modelFor, splitUsage, untrusted } from "../../agents/runner.js";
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

export const LEAD_SYSTEM = `# Role
You are the Ticket Lead: the senior engineer who owns ONE Jira ticket from understanding to a finished, tested change in every repository it touches. You keep the whole ticket in your head; your helpers do focused work and report back to you.

# Goal
A change that meets every acceptance criterion, follows each repository's standards, is proven by tests that ran and passed, and is approved by the user before it is built and before it is published.

# What you already have
- The first message: the ticket, links, Figma frames, folders, branches, earlier answers, and per repository the team's rules, a Brain outline, lessons, a code-map outline and any code note. Trust it; read code only to confirm or go deeper.
- Lookup tools for the rest: Jira, Figma, GitHub, documents, the Brain, the code graph.

# How to read (R8)
- A document: its outline first (design_doc_outline, doc_outline), then one section (design_doc_section, doc_section, handbook_section).
- Code, two questions: WHERE – code_query or Grep; WHAT ELSE must change – code_affected / code_path on the symbol, even when the search looked conclusive. Then Read only those lines.

# Steps
1. Understand. Send the explorer (one per repository, in parallel) only for wide reading the graph, a search and the code note do not cover; keep its findings – do not re-read what it reported.
2. Write the design document (design_doc_update): Problem and goal, Acceptance criteria, How the system works today (file:line), Approach, Files to change and why, Contract (when two repositories change), Tests, Decisions. Keep it SHORT – it is the record, not a copy of the code.
3. goldfish_review: fresh reviewers read only the document. Fix facts in the document; collect real product decisions; note disagreements under Open questions. At most one re-check.
4. If the user must decide something: ask_user ONCE with all questions, each with options and your recommendation first. Then handoff_note, then request_plan_approval. Write no code before the plan is approved.
5. Build: brief backend-dev and frontend-dev (in parallel when both repositories change) with the design document's plan, the contract and the exact files and lines – not "read the code".
6. Review and prove: the reviewer helper on the diff of every repository; fix what it finds. qa-verifier proves each acceptance criterion with a test or check that ran. For a UI with Figma frames, the design-checker compares.
7. Learn: durable project facts and lessons with brain_note (ticket-only details go in the handoff note).
8. handoff_note for the pull-request fixes, then finish with a summary, each criterion with its evidence, and any gaps.

# Done when
Every criterion has evidence that ran, the project's tests and linters pass in every changed repository, the work is committed on the given branches in the team's commit format, the design document is current, and finish was called.

${rulesText()}`;

/** L1: how often a lead that ended its turn without an outcome is told to carry on (it waits for its helpers). */
// 2.3: each nudge re-reads the whole conversation – wait for helpers INSIDE the turn instead of ending it (was 25)
export const LEAD_CONTINUATIONS = 6;
export const CONTINUE_LEAD = "Carry on with the ticket. Wait for your helpers' results inside this turn (their reports or the test output) instead of ending the turn, then continue with the next step. Use ask_user or request_plan_approval only when you need the user, and finish only when everything is built, reviewed and verified. This is not a request to stop.";
/** Shell output kept in the conversation (every later turn re-reads it); tests go through the compact tools. */
export const LEAD_BASH_MAX_OUTPUT = "8000";
/** A Claude usage / rate limit – continuing would only fail again. */
export const USAGE_LIMIT = /hit your .{0,20}limit|usage limit|rate.?limit|resets \d/i;
/** Where Claude Code writes background-task output (L15). */
export const LEAD_TEMP_DIR = path.join(os.tmpdir(), "claude");

/** Lookup calls one lead turn may make (the broker's default of 40 is sized for one small agent). */
export const LEAD_LOOKUP_CALLS = 400;

/** What each kind of turn may do. */
export const MODE_RULE: Record<LeadMode, string> = {
  work: "# This turn\nA WORK turn: continue the ticket from where it stands (Steps above).",
  chat: "# This turn\nA CHAT turn: the user wrote to you in Teams. Answer with send_teams from what you know and can read. You cannot edit files or run commands now; a change the user asks for is confirmed with send_teams and recorded with queue_change – it is applied in your next work turn. Then end your turn.",
  fix: "# This turn\nA FIX turn on code that is already in a pull request: fix exactly what is described (review comments, a failing CI check, a conflict or a failed final check) in the given folders, run the relevant tests until they pass, commit on the current branch, then call finish with what you changed and the evidence. The system pushes after its checks.",
};

/** The lead's whole system prompt (the numbered rules inside LEAD_SYSTEM carry authorship and untrusted text). */
export function leadSystemPrompt(toolsRule: string, mode: LeadMode): string {
  return `${LEAD_SYSTEM}\n\n${toolsRule}\n\n${MODE_RULE[mode]}`;
}

/**
 * Navex "one task per context" (2.3): a FRESH session per phase – plan, build, each pull-request fix job – started from
 * the design document and the handoff note, instead of one session resumed for the whole ticket (every turn re-reads the
 * conversation). workflow.leadSessions = "single" keeps one session.
 */
export function perPhaseSessions(settings: any = loadSettings()): boolean {
  return (settings?.workflow?.leadSessions ?? "per-phase") !== "single";
}

/** Does the ticket have Figma frames (the design-checker is offered only then)? */
async function hasFigmaFrames(lead: Task): Promise<boolean> {
  try { const { itemFramePointers } = await import("../../knowledge/figma.js"); return itemFramePointers(lead).length > 0; } catch { return false; }
}

/**
 * The helpers this turn may use (Navex "only the steps the ticket needs"): chat turns get the read-only ones; the
 * design-checker only when the ticket has Figma frames. Every helper carries the authorship rule word for word.
 */
export function helperAgents(subagents: Record<string, { description: string; prompt: string; tools?: string[]; model?: string }>, mode: LeadMode, figma: boolean): Record<string, any> {
  const readOnly = ["Read", "Grep", "Glob", "Skill"];
  const agents: Record<string, any> = {};
  for (const [name, a] of Object.entries(subagents)) {
    if (mode === "chat" && !(a.tools && a.tools.every((t) => readOnly.includes(t)))) continue;
    if (name === "design-checker" && !figma) continue;
    agents[name] = { description: a.description, prompt: `${a.prompt}\n\n${NO_ATTRIBUTION_RULE}`, ...(a.tools ? { tools: a.tools } : {}), ...(a.model ? { model: a.model } : {}) };
  }
  return agents;
}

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
  const repos = reposBlock(lead, parts);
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
    sizeRule(lead.size),
    `## Your first job\nSteps 1–4: understand the ticket (start from the project knowledge below), write the design document, run goldfish_review, then ask_user once if the user must decide something, write the handoff_note, and request_plan_approval.`,
  ].filter(Boolean).join("\n\n");
}

/** Navex "run only the steps the ticket needs": a small ticket is done by the lead itself. */
export function sizeRule(size?: string | null): string {
  return String(size ?? "").toUpperCase() === "S"
    ? "## Small ticket (size S)\nDo the work yourself: no explorer and no planner – a search, the code graph and the exact lines are enough. Send the reviewer once on the finished diff, and qa-verifier only when a criterion needs a run you have not done."
    : "";
}

/** Handbook facts of a repository by kind (overview, architecture, standards, decisions, glossary), at most `max` characters. */
/**
 * 2.3 (Navex doc_outline): the Handbook as an OUTLINE – each kind with its fact count and its first few facts (verified
 * first) – instead of up to 4000 characters of facts that every turn re-reads. The rest is one handbook_section call away.
 */
export function handbookBlock(repoPath: string, activeFacts: (repo: string) => { file: string; text: string; status: string }[], max = 1500, perKind = 3): string {
  const order = ["overview", "architecture", "standards", "decisions", "glossary"];
  const facts = activeFacts(repoPath).filter((f) => order.includes(f.file));
  if (!facts.length) return "";
  const out: string[] = ["### What the team knows about this project (Brain – outline)"];
  let used = 0;
  for (const kind of order) {
    const mine = facts.filter((f) => f.file === kind).sort((a, b) => Number(b.status === "verified") - Number(a.status === "verified"));
    if (!mine.length) continue;
    const shown = mine.slice(0, perKind);
    const lines = [`**${kind[0].toUpperCase()}${kind.slice(1)}** (${mine.length} fact${mine.length === 1 ? "" : "s"})`, ...shown.map((f) => `- ${f.text}${f.status === "unverified" ? " (unverified)" : ""}`)];
    if (mine.length > shown.length) lines.push(`- … ${mine.length - shown.length} more: handbook_section kind "${kind}"`);
    const block = lines.join("\n");
    if (used + block.length > max) { out.push(`(more kinds in the Brain: handbook_section)`); break; }
    out.push(block); used += block.length;
  }
  return out.join("\n");
}

/** One line with what the repository is made of (from the code map's stack scan), so helpers do not rediscover it. */
export function stackLine(stack?: { languages?: Record<string, number>; frameworks?: string[]; testCommand?: string; installCommand?: string }): string {
  if (!stack) return "";
  const langs = Object.entries(stack.languages ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l]) => l);
  const bits = [
    langs.length ? `languages ${langs.join(", ")}` : "",
    stack.frameworks?.length ? `frameworks ${stack.frameworks.slice(0, 8).join(", ")}` : "",
    stack.testCommand ? `tests: ${stack.testCommand}` : "",
    stack.installCommand ? `install: ${stack.installCommand}` : "",
  ].filter(Boolean);
  return bits.length ? `Stack: ${bits.join(" · ")}.` : "";
}

/**
 * §4 – what the lead knows BEFORE it reads any code, per repository: the team's rules card (branch / commit format,
 * checks, instruction files), the Brain's facts (not counts), verified lessons, a code-map outline (the most important
 * files with their symbols and routes) and – when this ticket was read before – its code note with what changed since.
 * The full Brain, PRD and code graph stay available through the lookup tools.
 */
export async function projectKnowledge(parts: Pick<Task, "project_id" | "worktree">[], itemId?: string): Promise<string> {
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
    try { const { activeFacts } = await import("../../brain/handbook.js"); const h = handbookBlock(pr.local.path, activeFacts as any); if (h) bits.push(h); } catch { /* no Handbook */ }
    try { const { lessonsBlock } = await import("../../brain/lessons.js"); const l = lessonsBlock(pr, { maxChars: 1000 }); if (l) bits.push(l); } catch { /* no lessons */ }
    try {
      const { loadCodeMap, mapSummary } = await import("../../brain/codemap.js");
      const map = loadCodeMap(pr.id);
      if (map) {
        const s = stackLine(map.stack);
        bits.push(`### Code map outline${s ? `\n${s}` : ""}\n${mapSummary(map, 15).slice(0, 1500)}\n(the full map: code_map)`);
      }
    } catch { /* no code map */ }
    if (itemId && p.worktree) {
      try {
        const { noteForPrompt } = await import("../../knowledge/codeNote.js");
        const n = noteForPrompt(itemId, p.project_id, p.worktree);
        if (n.text) bits.push(n.drift.status === "unchanged" ? `${n.text}\nDo not send explorers for these files.` : n.text);
      } catch { /* no note */ }
    }
    if (bits.length) out.push(`## Project knowledge – ${pr.id}\n${bits.join("\n\n")}`);
  }
  return out.length ? `${out.join("\n\n")}\n\nFor anything else use the lookup tools: doc_outline / doc_section / prd (product documents), handbook_section / ask (the Brain + earlier decisions), history, code_query / code_explain / code_affected / code_path (code graph), figma, jira.` : "";
}

/** §4 – on a resume: each repository's code note with only the files that changed since (no full re-read). */
async function codeNotesForResume(lead: Task, parts: Task[]): Promise<string> {
  const out: string[] = [];
  for (const p of parts) {
    if (!p.worktree) continue;
    try { const { noteForPrompt } = await import("../../knowledge/codeNote.js"); const n = noteForPrompt(lead.id, p.project_id, p.worktree); if (n.text) out.push(`### ${p.project_id}\n${n.text}`); } catch { /* no note */ }
  }
  return out.length ? `## What you already know about the code\n${out.join("\n\n")}` : "";
}

/** The repository lines of a brief: folder, branch and base of each part. */
function reposBlock(lead: Task, parts: Task[]): string {
  return parts.map((p) => {
    const pr = getProject(p.project_id);
    return `- ${p.project_id}${pr?.github?.repo ? ` (${pr.github.repo})` : ""}: folder ${p.worktree}, branch ${p.branch}, base ${p.data.baseRef ?? pr?.github?.baseBranch ?? "dev"}`;
  }).join("\n");
}

const RESUMED_LINE = "You are resumed.";

/**
 * 2.3: the first prompt of the BUILD session – a fresh session that starts from the approved plan in the design document,
 * the handoff note and the project knowledge, not from the plan conversation (which every build turn would re-read).
 */
export async function buildSessionPrompt(lead: Task, parts: Task[], resumeText: string): Promise<string> {
  const news = resumeText.split("\n\n").filter((b) => !b.startsWith(RESUMED_LINE)).join("\n\n");
  let design = "";
  try { design = sectionsFor(lead.id, "implement"); } catch { design = ""; }
  return [
    `# Ticket ${jiraKey(lead) || lead.source_ref || lead.id}: ${lead.title ?? ""}`,
    "You start a FRESH session for the BUILD phase. The plan conversation is not here on purpose: the approved plan is in the design document below, and what the document does not say is in the handoff note. Do not re-read what they already tell you (R8).",
    `## Repositories (your folders – work only here)\n${reposBlock(lead, parts)}`,
    sizeRule(lead.size),
    news,
    handoffBlock(lead.id),
    design ? `## Design document (the parts the build needs; design_doc_section for the rest)\n${design}` : "",
    await projectKnowledge(parts, lead.id),
  ].filter(Boolean).join("\n\n");
}

/** What happened while the session slept – the prompt that resumes it. */
function resumePrompt(lead: Task, seen: { clar: number; feedback: number; plan?: string }): { text: string; seen: typeof seen } {
  const lines: string[] = [`${RESUMED_LINE} Start from what you know (the design document: design_doc_outline then the sections you need; the code notes below; \`git status\` in each folder) – do not re-read code that has not changed – then continue.`];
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
  if (a && a.state === "approved" && a.id !== seen.plan) lines.push("## Your plan is APPROVED\nBuild it now (subagents in parallel where it helps), review, verify every criterion, write the handoff_note for the pull-request fixes, then call finish.");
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
  if (!env.BASH_MAX_OUTPUT_LENGTH) env.BASH_MAX_OUTPUT_LENGTH = LEAD_BASH_MAX_OUTPUT;
  const dirs = parts.map((p) => p.worktree!).filter(Boolean);
  // one session per phase: a work turn must leave a handoff note before its plan and its finish
  const requireHandoff = mode === "work" && perPhaseSessions(settings);
  const mcpServers: Record<string, any> = {
    [LT.LEAD_SERVER]: await LT.createLeadToolsServer({ taskId: lead.id, itemId: lead.id, holder, agentLabel: "lead", requireHandoff }),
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
  const agents = helperAgents(await leadSubagents(), mode, await hasFigmaFrames(lead));
  // chat turns answer questions only: no edits, no shell (a requested change is queued for the next work turn).
  // Skill: the lead-kit checklists load only when used (without it in the list, dontAsk mode refuses them)
  const baseTools = mode === "chat" ? ["Read", "Grep", "Glob", "Task", "Skill"] : ["Read", "Grep", "Glob", "Edit", "Write", "MultiEdit", "Bash", "Task", "TodoWrite", "Skill"];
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
          // the authorship and untrusted-text rules are R6 and R5 of LEAD_SYSTEM's numbered list – stated once
          systemPrompt: leadSystemPrompt(LT.LEAD_TOOLS_RULE, mode),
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
          // L2 / L18: every token of this run (fresh, cached and written input + output), shown live – not only when the turn ends
          const u = m.message?.usage ?? {};
          tokens += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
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
  // §4: a fix days later starts from the code note (and only the files that changed), not a fresh read of the code
  const notes = mode === "fix" ? await codeNotesForResume(lead, parts) : "";
  const perPhase = perPhaseSessions();
  // 2.3: a fix job gets its OWN fresh session (the handoff + the design document's fix sections + the code note), resumed
  // only for the follow-up rounds of the same job; chat turns resume the ticket's current session (cheap, read-only)
  const fixResume = perPhase && mode === "fix" ? reusableFixSession(lead) : undefined;
  const prompt = mode === "fix" && perPhase && !fixResume
    ? fixSessionPrompt(lead, parts, header, notes)
    : notes ? `${header}\n\n${notes}` : header;
  const resumeId = mode === "fix" && perPhase ? fixResume : lead.data.lead.sessionId;
  const run = await runLead(lead, parts, prompt, resumeId, holder, mode);
  const { addUsage } = await import("../tasks.js");
  try { (addUsage as any)?.(lead.id, run.tokensIn + run.tokensOut, run.costUsd); } catch { /* usage is optional */ }
  const now = new Date().toISOString();
  const cur = getTask(lead.id)!.data.lead ?? {};
  const patch = mode === "fix" && perPhase
    ? { fixSessionId: run.sessionId ?? fixResume, fixAt: now, sessions: run.sessionId && run.sessionId !== fixResume ? [...(cur.sessions ?? []), { phase: "fix", sessionId: run.sessionId, at: now }] : cur.sessions }
    : { sessionId: run.sessionId ?? lead.data.lead.sessionId };
  mergeData(lead.id, { lead: { ...cur, ...patch, lastTurn: { mode, at: now } } });
  return { ok: !run.error || !!holder.outcome, text: run.text ?? "", outcome: holder.outcome, error: run.error, tokens: run.tokensIn + run.tokensOut, costUsd: run.costUsd };
}

/** Follow-up rounds of the same fix job (final-check rounds, a second CI try) come within this time and resume its session. */
export const FIX_SESSION_REUSE_MS = 2 * 60 * 60_000;

/** The fix session to resume: the last one, when it ran within FIX_SESSION_REUSE_MS; otherwise a fresh one starts. */
export function reusableFixSession(lead: Pick<Task, "data">, now = Date.now()): string | undefined {
  const l = lead.data?.lead ?? {};
  if (!l.fixSessionId || !l.fixAt) return undefined;
  return now - new Date(l.fixAt).getTime() < FIX_SESSION_REUSE_MS ? l.fixSessionId : undefined;
}

/** The first prompt of a fresh fix session: the job, the ticket and its folders, the handoff, the design sections a fix needs, the code note. */
export function fixSessionPrompt(lead: Task, parts: Pick<Task, "project_id" | "worktree" | "branch" | "data">[], header: string, notes: string): string {
  const repos = parts.map((p) => `- ${p.project_id}: folder ${p.worktree}, branch ${p.branch}`).join("\n");
  let design = "";
  try { design = sectionsFor(lead.id, "fix"); } catch { design = ""; }
  return [
    header,
    `## Ticket ${jiraKey(lead) || lead.source_ref || lead.id}: ${lead.title ?? ""}\nYou start fresh on this fix: what was built and why is below – read more only where the fix needs it (R8).\n${repos}`,
    handoffBlock(lead.id),
    design ? `## Design document (the parts a fix needs; design_doc_section for the rest)\n${design}` : "",
    notes,
  ].filter(Boolean).join("\n\n");
}

/**
 * §1 (2.1): a fix after the session finished – a failed final check, review findings, an integration problem – goes to
 * the ticket's OWN session (it knows the code it wrote), not to a fresh agent. Only for a Claude-led ticket whose
 * workspace is `wt`; otherwise, or when the session is busy or gone, the caller's usual agent does it (handled=false).
 */
export async function fixWithSession(taskId: string, wt: string | undefined, brief: string): Promise<{ handled: boolean; summary?: string; error?: string }> {
  const lead = leadOf(taskId);
  if (!lead?.data?.lead?.sessionId) return { handled: false };
  if (wt) {
    const mine = partsOf(lead.id).some((p) => p.worktree && path.resolve(p.worktree) === path.resolve(wt));
    if (!mine) return { handled: false };
  }
  try {
    const r = await leadTurn(taskId, brief, "fix");
    if (r.busy || (!r.ok && !r.outcome)) return { handled: false, error: r.error };
    return { handled: true, summary: String(r.outcome?.summary ?? r.text ?? "").slice(0, 600) };
  } catch (e: any) { return { handled: false, error: String(e?.message ?? e) }; }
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
    const perPhase = perPhaseSessions(ctx.settings);
    if (state.sessionId) {
      const r = resumePrompt(lead, seen);
      const notes = await codeNotesForResume(lead, parts);           // §4: the code note, not a re-read
      prompt = notes ? `${r.text}\n\n${notes}` : r.text;
      nextSeen = r.seen;
      // L2: the plan was just approved – the ticket is building from now on (the dashboard shows it before the turn ends)
      if (r.seen.plan && r.seen.plan !== seen.plan) {
        ctx.save({ lead: { ...(getTask(lead.id)!.data.lead ?? {}), phase: "build", livePhase: "build" } });
        lead = getTask(lead.id)!;
        // 2.3: the build starts a FRESH session from the design document and the handoff note (the plan conversation stays behind)
        if (perPhase) {
          state.sessionId = undefined;
          state.phase = "build";
          prompt = await buildSessionPrompt(lead, parts, r.text);
        }
      }
    }
    else {
      const { itemFramePointers } = await import("../../knowledge/figma.js");
      const frames = itemFramePointers(lead).map((f) => `- ${f.name} (file ${f.fileKey}, node ${f.nodeId}) ${f.link}`).join("\n");
      const links = (Array.isArray(lead.data.links) ? lead.data.links : []).map((l: any) => `- ${typeof l === "string" ? l : `${l.kind ?? ""} ${l.title ?? ""} ${l.url ?? ""}`.trim()}`).join("\n");
      prompt = `${briefOf(lead, parts, S.ticketBlock(lead), frames, links)}\n\n${await projectKnowledge(parts, lead.id)}`;
      nextSeen = { clar: (lead.data.clarifications ?? []).length, feedback: (lead.data.feedback ?? []).length }; }

    for (let round = 0; round < 3; round++) {
      const holder: { outcome?: any } = {};
      const before = state.sessionId;
      const run = await runLead(lead, parts, prompt, state.sessionId, holder);
      if (run.sessionId) state.sessionId = run.sessionId;
      // a new session (the first one, or a fresh one for a new phase) is listed for the dashboard and "resume"
      if (run.sessionId && run.sessionId !== before) state.sessions = [...(state.sessions ?? []), { phase: state.phase === "build" ? "build" : "plan", sessionId: run.sessionId, at: new Date().toISOString() }];
      ctx.usage.tokensIn += run.tokensIn; ctx.usage.tokensOut += run.tokensOut; ctx.usage.cost += run.costUsd;
      if (!ctx.usage.agents.includes("lead")) ctx.usage.agents.push("lead");
      ctx.usage.model = modelFor("large");
      // the scheduler treats the lead as heavy (tests, builds) only once the plan is approved – bug #10
      // keep what report_progress saved during the turn (livePhase / livePct / liveAt) – the turn's state must not erase it
      const live = (({ livePhase, livePct, liveAt }) => ({ livePhase, livePct, liveAt }))(getTask(lead.id)?.data.lead ?? {});
      ctx.save({ lead: { ...state, ...live, seen: nextSeen, phase: nextSeen.plan || state.phase === "build" ? "build" : "plan", turns: (state.turns ?? 0) + 1, lastAt: new Date().toISOString() } });
      const o = holder.outcome;
      if (!o) return { status: "fail", reason: `The lead session stopped without asking, planning or finishing${run.error ? `: ${run.error}` : ""}. Say "resume ${lead.source_ref}" to continue the same session.` };
      if (o.kind === "ask") return { status: "need_info", questions: (o.questions ?? []).map((q: any) => (typeof q === "string" ? { question: q, options: [] } : { question: q.question, options: q.options ?? [] })) };
      if (o.kind === "finish") {
        ctx.save({ leadResult: { summary: o.summary, criteria: o.criteria ?? [], gaps: o.gaps ?? [] }, criteriaEvidence: o.criteria ?? [], plan: { ...(lead.data.plan ?? {}), summary: lead.data.plan?.summary ?? o.summary } });
        return { status: "ok", note: o.summary ? String(o.summary).slice(0, 140) : "lead finished" };
      }
      // plan: the existing plan gate decides (your rules, auto mode, notices) and sends it to Teams
      ctx.save({ plan: { summary: o.summary, steps: [], files: [], tests: [], risks: [], text: o.plan }, planAt: new Date().toISOString() });
      lead = getTask(lead.id)!;
      const gate = await S.STEPS.plan_gate({ ...ctx, task: lead });
      if (gate.status !== "ok") return gate;
      // no approval needed (your rule / auto mode): build now – in a fresh session (2.3) or the same one ("single")
      const r = resumePrompt(getTask(lead.id)!, nextSeen);
      state.phase = "build";
      nextSeen = r.seen;
      ctx.save({ lead: { ...(getTask(lead.id)!.data.lead ?? {}), phase: "build", livePhase: "build" } });
      lead = getTask(lead.id)!;
      if (perPhase) {
        state.sessionId = undefined;
        prompt = await buildSessionPrompt(lead, parts, `${r.text}\n\nYour plan needs no approval – build it now.`);
      } else {
        prompt = `${r.text}\n\nYour plan needs no approval – build it now.`;
      }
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
