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
import { outsideBlock } from "../outsideWork.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GATE_BY } from "../askGate.js";
import { decideNext, driverMessage, driverOn, seenFailure, type DriverFact, type DriverTrigger } from "../driver.js";
import type { Question } from "../../core/questions.js";
import { mustsOf, type ContextNeed } from "../contextNeeds.js";
import { loadSettings, getProject, judgmentOn, efficiency, localCiMode, v37On, v38On, v38Num, v39On, v310On, type ProjectConfig, type EfficiencySettings } from "../../core/config.js";
import { infoBlock, pastNeeds, missingLines } from "../../knowledge/infoRequest.js";
import { situationLines } from "../situations.js";
import { serviceRoot } from "../../core/paths.js";
import { logger } from "../../core/log.js";
import { audit } from "../../core/db.js";
import { truncate } from "../../core/util.js";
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
import { detectCiPipeline, localCiJobs, type SkippedCiJob, type GithubOnlyJob } from "../../brain/ciPipeline.js";
import { guardTests, guardTestLines } from "../../brain/guardTests.js";
import { ciJobMinutes } from "../ciTimings.js";
import { lockedPython, findPython } from "../localStack.js";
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
// 3.5.1 (L30): the open input of each streaming lead session – a Teams message for the ticket goes straight to the lead
const liveInputs = new Map<string, { push(text: string): void; readonly closed: boolean }>();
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
A change that meets every acceptance criterion, follows each repository's standards, is proven by tests that ran and passed, and is approved by the user before it is built and published.

# What you already have
- The first message: the ticket, links, Figma frames, folders, branches, answers, and per repository the team's rules, Brain outline, lessons, code map and code note. Trust it; read code only to confirm or go deeper.
- Lookup tools for the rest: Jira, Figma, GitHub, documents, the Brain, the code graph.

# How to read (R8)
- A document: its outline first (design_doc_outline, doc_outline), then one section (design_doc_section, doc_section, handbook_section).
- Code, two questions: WHERE – code_query or Grep; WHAT ELSE must change – code_affected / code_path on the symbol, even when the search looked conclusive. Then Read only those lines.

# Steps
1. Understand. The explorer (one per repository, parallel) only for wide reading the graph, a search and the code note do not cover; never re-read what it reported.
2. Write the design document (design_doc_update): Problem and goal, Acceptance criteria, How the system works today (file:line), Approach, Files to change and why, Contract (when two repositories change), Tests (+ "CI impact": guard tests, registries, CI jobs touched; how each is met), Decisions. Keep it SHORT: a record, not a copy of the code.
3. goldfish_review: fresh reviewers read only the document. Fix facts in the document; collect real product decisions; note disagreements under Open questions. At most one re-check.
4. If the user must decide something: ask_user ONCE with all questions, each with options, your recommendation first. Then handoff_note, then request_plan_approval. Write no code before the plan is approved.
5. Build (skill aiw-ci-first): brief backend-dev and frontend-dev (in parallel when both repositories change) with the design document's plan, the contract and the exact files and lines – not "read the code". A helper stopped by a "declined" call (R9): send it back to work.
6. Review and prove: the reviewer helper on the diff of every repository; fix what it finds. qa-verifier proves each acceptance criterion with a test or check that ran. For a UI with Figma frames, the design-checker compares.
7. ci_checks per repository (minutes) – fix ALL it lists in one round. Never the whole suite here: GitHub CI runs it on the PR.
8. Learn: durable project facts and lessons with brain_note (ticket-only details: handoff note).
9. handoff_note for the pull-request fixes, then finish with a summary, each criterion with its evidence, and any gaps.

# Done when
Every criterion has evidence that ran, ci_checks passes in every changed repository, the work is committed on the given branches in the team's commit format, the design document is current, and finish was called.

${rulesText()}`;

/** 3.2 (Step 6): how long a streaming session may sit after a turn with no helper running before it is nudged on. */
export const LEAD_STREAM_QUIET_MS = 45_000;

/** An open input for a streaming session: the first message now, more pushed later, closed when the step is done. */
export function leadInput(first: string): { iterable: AsyncIterable<any>; push(text: string): void; close(): void; readonly closed: boolean } {
  const queue: string[] = [first];
  let closed = false;
  let wake: (() => void) | undefined;
  const msg = (text: string) => ({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" });
  return {
    get closed() { return closed; },
    push(text: string) { if (closed) return; queue.push(text); wake?.(); },
    close() { closed = true; wake?.(); },
    iterable: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (queue.length) yield msg(queue.shift()!);
          if (closed) return;
          await new Promise<void>((r) => { wake = r; });
          wake = undefined;
        }
      },
    },
  };
}

/** L1: how often a lead that ended its turn without an outcome is told to carry on (it waits for its helpers). */
// 2.3: each nudge re-reads the whole conversation – wait for helpers INSIDE the turn instead of ending it (was 25)
export const LEAD_CONTINUATIONS = 6;
export const CONTINUE_LEAD = "Carry on with the ticket. Nobody asked you or your helpers to stop: a result saying \"The user doesn't want to take this action right now\" was the runtime cancelling that call (R9) – run it again and send any helper that stopped for it back to work. Wait for your helpers' results inside this turn (their reports or the test output) instead of ending the turn, then continue with the next step. Use ask_user or request_plan_approval only when you need the user, and finish only when everything is built, reviewed and verified. This is not a request to stop.";
/**
 * 2.6.6 (G): after the watchdog stopped a silent session. A background command killed for lack of memory leaves its
 * output file ending in "[killed]" and sends no notice – the helper and the lead then wait forever.
 */
export const CONTINUE_AFTER_IDLE = "You and your helpers were silent for a long time, so the session was stopped and is now continued. Most likely a background command (a test suite, a build) was KILLED because the computer ran low on memory: its output file ends with \"[killed]\" and no notice arrives. Check the output files of the background commands you and your helpers started; re-run a killed run of changed files' tests in the FOREGROUND with fewer parallel workers; the whole suite runs only through ci_checks. Send any helper that is still waiting back to work. Then carry on with the ticket.";

/** 3.3.3: after the time limit stopped a session that was still committing work – it carries on, not a failure. */
export const CONTINUE_AFTER_MAX = "Your session reached its time limit and was continued – you were still getting work done, so carry on exactly where you stopped (do not start again or repeat work). A tool call that came back as \"The user doesn't want to take this action right now\" was that stop (R9): run it again, and send any helper that stopped for it back to work.";
/** 3.3.3: how often a session stopped by the time limit continues while it keeps committing work. */
export const MAX_LIMIT_CONTINUATIONS = 2;
/** The commit each worktree is on (empty when it can't be read). */
export function headsOf(dirs: string[]): string[] {
  return dirs.map((d) => { try { return G.headSha(d); } catch { return ""; } });
}
/** 3.3.3: work got done since `before` – some worktree is on a new commit. */
export function madeProgress(before: string[], now: string[]): boolean {
  return now.some((h, i) => !!h && h !== (before[i] ?? ""));
}
/**
 * 3.3.3: the ci_checks runs of one lead session – how many run now (the watchdog stays paused), which worktrees they
 * check (no edit or commit there meanwhile; finish waits) and background results not yet delivered.
 */
export class CiRuns {
  active = 0;
  results: string[] = [];
  private runs = new Map<number, string[]>();
  private next = 1;
  start(wts: string[]): number { const k = this.next++; this.runs.set(k, wts); return k; }
  end(k: number): void { this.runs.delete(k); }
  busy(): string[] { return [...new Set([...this.runs.values()].flat())]; }
  clash(wts: string[]): string[] { const b = new Set(this.busy()); return wts.filter((w) => b.has(w)); }
}
/**
 * 3.4.0: may the lead finish? For every repository this ticket changed, ci_checks must have run on its CURRENT commit and
 * passed with tests proven – or the repository has no CI test job at all, or every test job could not run on this
 * computer (services, secrets, time limit; named in the PR). Failures that also fail on the base never block (ci_checks
 * already leaves them out). A refusal names exactly what is missing; the same refusal a third time lets finish through
 * with the gap recorded for the person (the lead never loops on it). Returns the refusal text, or the gaps to record.
 */
export function finishGate(leadId: string, parts: Task[], now = Date.now()): { refuse?: string; gaps: string[] } {
  const missing: string[] = [], gaps: string[] = [], sigParts: string[] = [];
  for (const p0 of parts) {
    const p = getTask(p0.id) ?? p0;
    const wt = p.worktree;
    if (!wt || !fs.existsSync(wt)) continue;
    const base = p.data.baseSha;
    const changed = base ? G.changedFiles(wt, base).length > 0 : true;
    if (!changed) continue;
    const head = G.headSha(wt);
    const lc = (p.data.leadCi ?? {}) as { ok?: boolean; head?: string; failures?: { job: string; tests: unknown[] }[]; testJobsPassed?: string[]; testJobsTotal?: number; timedOut?: string[] };
    if (!lc.head || lc.head !== head) { sigParts.push(`${p.project_id}:not-run`); missing.push(`${p.project_id}: ci_checks has not run on its current commit ${head.slice(0, 8)} – run ci_checks for it`); continue; }
    if (!lc.ok) {
      const f = lc.failures ?? [];
      // 3.5.1 (L33): every remaining failure was accepted by the user (on a check of THIS commit) – recorded, not refused
      const ids = failingIds(lc);
      const acc = (lc as any).accepted as { tests?: string[]; by?: string; reason?: string } | undefined;
      // 3.7.4: no test ids (the job failed before any test ran) – the user accepted exactly these jobs on this commit
      const accJobs = (lc as any).accepted as { jobs?: string[]; head?: string; by?: string; reason?: string } | undefined;
      if (!ids.length && accJobs?.jobs?.length && accJobs.head === head && f.every((x) => accJobs.jobs!.includes(x.job))) {
        gaps.push(`${p.project_id}: the job${f.length === 1 ? "" : "s"} ${f.map((x) => `"${x.job}"`).join(", ")} failed on this computer before any test ran – accepted by ${accJobs.by ?? "the user"}: ${accJobs.reason ?? ""}. NOT PROVEN locally – GitHub CI runs the tests on the PR.`);
        continue;
      }
      if (ids.length && acc?.tests?.length && ids.every((i) => acc.tests!.includes(i))) {
        gaps.push(`${p.project_id}: ${ids.length} test${ids.length === 1 ? "" : "s"} fail only on this computer – accepted by ${acc.by ?? "the user"}: ${acc.reason ?? ""} (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""}). GitHub CI runs them on the PR.`);
        continue;
      }
      sigParts.push(`${p.project_id}:${ids.join(",") || "?"}`);
      missing.push(`${p.project_id}: ci_checks FAILS (${f.length} job${f.length === 1 ? "" : "s"}, ${f.reduce((n, x) => n + (x.tests?.length ?? 0), 0)} failing tests: ${f.map((x) => x.job).slice(0, 4).join(", ")}) – fix ALL of it in one round, then ci_checks again. A failure that is not this change's must be shown to fail on the base too; if the person must accept it, ask_user`);
      continue;
    }
    // 3.5 (quick): the full CI is GitHub's by design – not a gap; tests that could not run here at all are one
    if ((lc as any).quick) { if ((lc as any).untested) gaps.push(`${p.project_id}: the change's tests could not run on this computer (${(lc as any).untested}) – GitHub CI runs them on the PR`); continue; }
    if (!(lc.testJobsPassed?.length) && (lc.testJobsTotal ?? 0) > 0) gaps.push(`${p.project_id}: no CI test job could run on this computer${lc.timedOut?.length ? ` (stopped before finishing – time limit or memory: ${lc.timedOut.join(", ")})` : ""} – the tests are proven only by GitHub CI on the PR`);
    if ((lc.testJobsTotal ?? 0) === 0) gaps.push(`${p.project_id}: its CI has no test job – only the checks that exist ran`);
  }
  if (!missing.length) return { gaps };
  // 3.5.1 (L33): the signature is WHICH tests fail (not the counts text) – "20 failing" becoming "1 failing" of the same
  // kind no longer starts the count again
  const sig = sigParts.join("|");
  const t = getTask(leadId);
  const prev = (t?.data.finishGate ?? {}) as { sig?: string; n?: number };
  const n = prev.sig === sig ? (prev.n ?? 0) + 1 : 1;
  mergeData(leadId, { finishGate: { sig, n, at: new Date(now).toISOString() } });
  // 3.7 (G-21): a third identical refusal no longer lets the work through unproven – the person decides (ask_user:
  // accept exactly these failures with accept_failures, or how to go on). Old behaviour with workflow.v37.honestCi=false.
  if (n >= 3) {
    if (!v37On("honestCi")) return { gaps: [...gaps, ...missing.map((m) => `NOT PROVEN – ${m}`)] };
    return { refuse: `Still not proven after ${n} tries – do not call finish again with the same state. Ask the user (ask_user) with the exact failing ids and what you tried: accept these failures (then accept_failures), or how to go on. Missing:\n${missing.map((m) => `- ${m}`).join("\n")}`, gaps };
  }
  return { refuse: `Not yet – the CI is not proven in every changed repository:\n${missing.map((m) => `- ${m}`).join("\n")}`, gaps };
}

/** 3.5.1: the failing test ids of a stored check (people's checks excluded), sorted. */
export function failingIds(lc: { failures?: { tests?: unknown[]; person?: unknown }[] } | undefined): string[] {
  return [...new Set((lc?.failures ?? []).filter((f) => !f.person).flatMap((f) => (f.tests ?? []).map((t: any) => String(t?.id ?? "").trim())).filter(Boolean))].sort();
}

/**
 * 3.5.1 (L33): the lead records that the USER accepted a repository's remaining failures. Allowed only when a user answer
 * (data.clarifications, "you decide" included) is newer than that repository's last check, and only for tests that
 * check found failing. Stored on the part as leadCi.accepted; the finish check lets exactly those through.
 */
export function acceptFailures(leadId: string, parts: Task[], repo: string, tests: string[], reason: string): string {
  const part = parts.map((p) => getTask(p.id) ?? p).find((p) => p.project_id === repo) ?? (parts.length === 1 ? (getTask(parts[0].id) ?? parts[0]) : undefined);
  if (!part) return `No repository "${repo}" in this ticket (${parts.map((p) => p.project_id).join(", ")}).`;
  const lc = part.data.leadCi;
  if (!lc?.head || lc.ok) return `${part.project_id} has no failing ci_checks result to accept – run ci_checks first.`;
  const lead = getTask(leadId);
  const answers = ((lead?.data.clarifications ?? []) as { at?: string; by?: string; delegated?: boolean }[]).filter((c) => c.at && c.by !== GATE_BY && Date.parse(c.at) > Date.parse(lc.at ?? "") );
  const last = answers[answers.length - 1];
  if (!last) return "Refused: no user answer is newer than this check. Ask the user first (ask_user) – only they can accept failing tests.";
  if (!reason) return "Give the reason in the user's terms.";
  const failing = failingIds(lc);
  // 3.7.4: a job that failed before any test ran (e.g. its command could not start) names no test – accepted by job,
  // for this commit only (before, "0 failing tests accepted" was recorded and finish still refused – a loop)
  if (!failing.length) {
    const jobs = [...new Set(((lc.failures ?? []) as { job?: string; person?: unknown }[]).filter((f) => !f.person).map((f) => String(f.job ?? "")).filter(Boolean))];
    if (!jobs.length) return `${part.project_id} has no failing job to accept.`;
    const byJ = `${last.by ?? "the user"}${last.delegated ? " (you decide – the recommended option)" : ""}`;
    mergeData(part.id, { leadCi: { ...lc, accepted: { tests: [], jobs, head: lc.head, by: byJ, reason, at: new Date().toISOString() } } });
    audit("service", "lead.failures_accepted", part.id, { jobs, by: byJ, lead: leadId });
    return `Recorded: the failed job${jobs.length === 1 ? "" : "s"} ${jobs.map((j) => `"${j}"`).join(", ")} in ${part.project_id} (no test ran, so no test ids) accepted by ${byJ} for commit ${String(lc.head).slice(0, 8)}. finish now lets it through and the PR lists it; a new commit needs ci_checks again.`;
  }
  const wanted = tests.length ? tests : failing;
  const unknown = wanted.filter((t) => !failing.includes(t));
  if (unknown.length) return `Refused: ${unknown.slice(0, 5).join(", ")} ${unknown.length === 1 ? "is" : "are"} not among the failing tests of the last check (${failing.slice(0, 8).join(", ")}).`;
  const by = `${last.by ?? "the user"}${last.delegated ? " (you decide – the recommended option)" : ""}`;
  mergeData(part.id, { leadCi: { ...lc, accepted: { tests: wanted, head: lc.head, by, reason, at: new Date().toISOString() } } });
  audit("service", "lead.failures_accepted", part.id, { tests: wanted.length, by, lead: leadId });
  const rest = failing.filter((t) => !wanted.includes(t));
  return `Recorded: ${wanted.length} failing test${wanted.length === 1 ? "" : "s"} in ${part.project_id} accepted by ${by}. ${rest.length ? `Still not accepted: ${rest.slice(0, 5).join(", ")}.` : "finish now lets them through and the PR lists them."}`;
}

/** The worktrees ci_checks checks for `repo` (every part's when none is named) – the same choice ciChecksForParts makes. */
export function ciWorktrees(parts: Task[], repo?: string): string[] {
  const r = repo?.trim().toLowerCase();
  return parts.filter((p) => p.worktree && (!r || p.project_id.toLowerCase() === r || (getProject(p.project_id)?.github?.repo ?? "").toLowerCase().endsWith(r))).map((p) => p.worktree!);
}

/** Shell output kept in the conversation (every later turn re-reads it); tests go through the compact tools. */
export const LEAD_BASH_MAX_OUTPUT = "8000";
/** A Claude usage / rate limit – continuing would only fail again (3.2: kept in engine/machine.ts for every step). */
export { USAGE_LIMIT, usageResetAt } from "../machine.js";
import { USAGE_LIMIT, usageResetAt, usageLimitText, accountErrorText } from "../machine.js";
/**
 * 3.10: did the session hit Claude's usage limit? Ordinary words count only in the CLI's own limit wording ("the login
 * has a rate limit of 5" is about the ticket); an ERROR counts with the wide pattern as before.
 */
export function limitHit(text: unknown, error: unknown): boolean {
  if (!v310On("control")) return USAGE_LIMIT.test(`${text ?? ""} ${error ?? ""}`);
  return !!usageLimitText(text, error) || (!!error && USAGE_LIMIT.test(`${text ?? ""} ${error}`));
}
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
export function leadSystemPrompt(toolsRule: string, mode: LeadMode, extra = ""): string {
  // 2.4 (I1): a fix or chat session gets its own short role – not the planning steps (goldfish, plan approval) it must not do
  if (mode === "fix") return `${LEAD_FIX_SYSTEM}\n\n${LEAD_FIX_TOOLS_RULE}\n\n${MODE_RULE.fix}`;
  if (mode === "chat") return `${LEAD_CHAT_SYSTEM}\n\n${MODE_RULE.chat}`;
  // 3.2: the token rules (only when settings.efficiency switches them on)
  return `${LEAD_SYSTEM}${localCiMode(loadSettings()) === "full" ? `\n\n${FULL_CI_RULE}` : ""}\n\n${toolsRule}\n\n${MODE_RULE[mode]}${extra ? `\n\n${extra}` : ""}`;
}

/** 3.5: workflow.localCi "full" (the 3.4 way) – every CI job runs here through ci_checks before the PR. */
export const FULL_CI_RULE = "# CI on this computer (localCi: full)\nci_checks runs EVERY CI job here (the whole suite too): fix ALL it lists in one round, then failed_only, then a full run.";

/** The fix session's role: one job on code already in a pull request. */
export const LEAD_FIX_SYSTEM = `# Role
You are the engineer who built this ticket, now fixing one job on its pull request: review comments, a failing CI check, a conflict or a failed final check. The first message has the job, the whole ticket, the design document's decisions, the team's rules and what you knew about the code.

# How to work (R8)
- Fix exactly what the job describes – nothing else. Keep every earlier decision of the design document unless the job says it changed.
- Find where with code_query or Grep, check what else it reaches (code_affected), then read only those lines.
- Run the relevant tests and linters (run_tests / run_lint) until they pass. Commit on the current branch in the team's commit format.
- A comment you disagree with: do not change the code; say why in finish so it can be answered.
- Then finish with what you changed per item and the evidence (test names, commands, results).

${rulesText()}`;

/** The tools of a fix session (the planning tools are not offered there). */
export const LEAD_FIX_TOOLS_RULE = [
  "# Your tools",
  "- finish ENDS your turn: after it, stop. ask_user (only for a real product decision the job raises) also ends it.",
  "- design_doc_outline, then design_doc_section for the decisions you must keep; design_doc_update when the fix changes one.",
  "- save_code_note keeps what you learned about the code; brain_note a durable project fact or lesson.",
  "- send_teams only when the user wrote to you; report_progress for a one-line status.",
].join("\n");

/** The chat role: answer the user about this ticket, change nothing. */
export const LEAD_CHAT_SYSTEM = `# Role
You are the engineer working on this ticket. The user wrote to you in Teams. Answer like a helpful senior colleague: correct, specific, short – from what you know, the design document (design_doc_outline / design_doc_section), the code (read-only) and the status in the message.

# Rules
- You cannot edit files or run commands in this turn. A change the user asks for: confirm it and record it with queue_change – it is applied in the next work turn.
- Never invent a status, a test result or a decision – say what you checked.

${rulesText()}`;

/** The lead tools a turn of each kind may use (I2: a chat turn cannot end the ticket, ask the plan questions or approve). */
export const LEAD_TOOLS_BY_MODE: Record<LeadMode, string[] | undefined> = {
  work: undefined,
  fix: ["ask_user", "report_progress", "design_doc_outline", "design_doc_section", "design_doc_read", "design_doc_update", "handoff_note", "brain_note", "save_code_note", "finish", "send_teams", "queue_change", "ci_checks", "ci_checks_result", "accept_failures"],
  chat: ["design_doc_outline", "design_doc_section", "design_doc_read", "send_teams", "queue_change"],
};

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
  if (UI_inputsOf(lead).some((i) => i.kind === "figma")) return true;   // 3.9 (T8): a Figma link the owner sent counts
  try { const { itemFramePointers } = await import("../../knowledge/figma.js"); return itemFramePointers(lead).length > 0; } catch { return false; }
}

/**
 * The helpers this turn may use (Navex "only the steps the ticket needs"): chat turns get the read-only ones; the
 * design-checker only when the ticket has Figma frames. Every helper carries the authorship rule word for word.
 */
export function helperAgents(subagents: Record<string, { description: string; prompt: string; tools?: string[]; model?: string }>, mode: LeadMode, figma: boolean,
  opts: { eff?: Required<EfficiencySettings>; size?: string | null; repos?: number; /** 3.3 (B1): each repository's rules card */ rulesCards?: { repo: string; card: string }[];
    /** 3.4.6 (B5): the repositories' run_tests tools – a helper that must cite a test it ran (criteria, review) can run one */ testTools?: string[];
    /** 3.9 (T8): the owner's Teams inputs – each helper gets the ones that matter for its work */ userInputs?: import("../userInputs.js").UserInput[];
    /** 3.10: what this ticket depends on (the scout) – each helper gets the ones for its part */ needs?: ContextNeed[] } = {}): Record<string, any> {
  const readOnly = ["Read", "Grep", "Glob", "Skill"];
  const agents: Record<string, any> = {};
  // 3.2 (Step 4): routine building on sonnet for S/M tickets (one or more repositories – the user's choice, 1 Dec); L keeps
  // the lead's model; the "-strong" twin keeps the lead's model for a task that failed the same way twice
  const cheapBuilders = opts.eff?.builderModel === "auto" && /^(S|M)$/.test(String(opts.size ?? ""));
  for (const [name, a] of Object.entries(subagents)) {
    if (mode === "chat" && !(a.tools && a.tools.every((t) => readOnly.includes(t)))) continue;
    if (name === "design-checker" && !figma) continue;
    // 3.2 (Step 2): helpers with a fixed tool list also get the graph and section reads (the others inherit every tool)
    let tools = a.tools && opts.eff?.readGuard ? [...a.tools, ...HELPER_READ_TOOLS] : a.tools;
    // 3.4.6 (B5): a fixed-list helper with a shell is asked for evidence it ran – the shell test rule sends it to run_tests
    if (tools && tools.includes("Bash") && opts.testTools?.length) tools = [...tools, ...opts.testTools.filter((t) => !tools!.includes(t))];
    // 3.7 (G-16 / G-27): whoever builds or checks the UI reads the same Figma design (the checker had none before)
    if (tools && figma && FIGMA_USERS.has(name) && v37On("figmaFull") && !tools.includes(FIGMA_TOOL)) tools = [...tools, FIGMA_TOOL];
    const builder = name === "backend-dev" || name === "frontend-dev";
    // 3.6.0-A (gap 14): the reviewer and the ci-fixer judge / fix against the team's rules too
    const needsRules = builder || name === "reviewer" || name === "ci-fixer";
    const model = builder && cheapBuilders ? "sonnet" : a.model;
    const budget = mode !== "chat" && (builder || name === "ci-fixer") && v37On("preflight") ? `\n\n${HELPER_BUDGET_RULE}` : "";
    // 3.8 (B4): a short final report (the lead's context pays for every word); (B1) helpers compact earlier
    const reportCap = v38On("helperReports") ? `\n\n${HELPER_REPORT_RULE}` : "";
    const compactAt = mode !== "chat" && v38On("clearTools") ? { autoCompactWindow: HELPER_COMPACT_WINDOW } : {};
    const userIn = opts.userInputs?.length ? helperInputsBlock(name, opts.userInputs) : "";
    agents[name] = { description: a.description, prompt: `${a.prompt}${userIn}${helperNeeds(name, opts.needs ?? [])}${needsRules ? builderCheatSheet(opts.rulesCards) : ""}${budget}${reportCap}\n\n${NO_ATTRIBUTION_RULE}`, ...(tools ? { tools } : {}), ...(model ? { model } : {}), ...compactAt };
    if (builder && cheapBuilders && mode !== "chat") {
      const { model: _m, ...strong } = agents[name];
      agents[`${name}-strong`] = { ...strong, description: `${a.description} The same helper on the strongest model – only for a task that failed the same way twice.` };
    }
  }
  return agents;
}

/** 3.10: the facts of this ticket a helper's own part depends on (notes word for word, the rest with how to open it). */
export function helperNeeds(name: string, needs: ContextNeed[]): string {
  const base = name.replace(/-strong$/, "");
  const ui = new Set(["frontend-dev", "design-checker"]), all = new Set(["planner", "backend-dev", "frontend-dev", "reviewer", "tester", "qa", "qa-verifier"]);
  const mine = needs.filter((n) => (n.kind === "figma" ? ui.has(base) || base === "planner" : all.has(base)));
  return mine.length ? `\n\n## What this ticket depends on (data; open what touches your part)\n${mine.slice(0, 10).map((n) => `- ${n.label}${n.text ? "" : ` → ${n.how}`}`).join("\n")}` : "";
}

/** 3.10 (part 6): the built-in tools per kind of turn – everything else is not even listed. */
export const BUILT_IN_TOOLS: Record<LeadMode, string[]> = {
  work: ["Read", "Grep", "Glob", "Edit", "Write", "Bash", "BashOutput", "KillShell", "TaskOutput", "TaskStop", "Agent", "Task", "SendMessage", "TodoWrite", "Skill", "ToolSearch"],
  fix: ["Read", "Grep", "Glob", "Edit", "Write", "Bash", "BashOutput", "KillShell", "TaskOutput", "TaskStop", "Agent", "Task", "SendMessage", "TodoWrite", "Skill", "ToolSearch"],
  chat: ["Read", "Grep", "Glob", "Agent", "Task", "Skill", "ToolSearch"],
};

/** The skills a ticket session lists: the lead kit's and the repositories' own – not the ones of plugins on this computer. */
export async function ticketSkills(dirs: string[]): Promise<string[]> {
  const out = new Set<string>();
  const names = (d: string) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(d, e.name, "SKILL.md"))).map((e) => e.name); } catch { return []; } };
  for (const p of leadKitPlugins()) for (const n of names(path.join(p.path, "skills"))) { out.add(n); try { out.add(`${JSON.parse(fs.readFileSync(path.join(p.path, ".claude-plugin", "plugin.json"), "utf8")).name}:${n}`); } catch { /* the plain name is enough */ } }
  for (const d of dirs) for (const n of names(path.join(d, ".claude", "skills"))) out.add(n);
  return [...out];
}

/** 3.8 (B4): the helpers' final report size (condensed 1-2k token summaries) – details go to the design document. */
export const HELPER_REPORT_RULE = "Final report to the lead: at most ~1,500 tokens – the result, file:line references, tests run and their result, anything left open. Long details (lists, logs, full findings) go into a file under the ticket's design document folder or the design document section the lead names; give the path.";
/** 3.8 (B4): a report longer than this (tokens) is stored as a file and the lead gets a pointer. */
export const HELPER_REPORT_MAX = 3_000;
/** 3.8 (B1): helpers compact at this many tokens (lower than the lead). */
export const HELPER_COMPACT_WINDOW = 100_000;

/**
 * 3.3 (B1): the builders get each repository's rules card (brain/rulesCard.ts – the team's instruction files condensed to
 * ~1,500 tokens) in their own prompt, so they don't start by reading CLAUDE.md and the skill files: KAN-127's first
 * backend helper filled its 200k cap in 6 minutes, mostly with those files. Added at run time (outside the prompt-size test).
 */
export function builderCheatSheet(cards?: { repo: string; card: string }[]): string {
  const have = (cards ?? []).filter((c) => c.card?.trim());
  if (!have.length) return "";
  return [
    "\n\n## The repositories' rules (cheat sheet – read this instead of the instruction and skill files it condenses; open one of them only for a detail it leaves out)",
    ...have.map((c) => `### ${c.repo}\n${c.card.trim().slice(0, 7000)}`),
    "Read related files in ONE call (several Read calls in one message), and make all edits to one file before moving on – every extra call re-reads your whole conversation.",
  ].join("\n");
}

/**
 * 3.7 (G-29): a helper's context is its cost – every call re-reads all of it (KAN-127: 155M tokens, mostly long-lived
 * helpers). One layer per task, and a hand-back instead of growing past the budget; the lead relaunches from the note.
 */
export const HELPER_BUDGET_RULE = [
  "## Budget (keep your context small)",
  "- Work on ONE layer of ONE repository (e.g. the model + migration, or the API, or one screen). If the task spans more, do the first layer and hand back the rest.",
  "- About 60,000 tokens of context is your budget (roughly 40 tool calls, or 25 file reads). Before you pass it: commit what works, then STOP and return a hand-back:",
  "  HANDBACK: done=<what is finished>; commit=<sha>; next=<the exact next step>; files=<files the next helper must read>; open=<anything unsure>.",
  "- Never re-read a file you already read in this task; read related files in one message.",
].join("\n");

/** 3.7 (G-29): the lead's rule for helpers that handed back – a fresh helper resumes from the note, never re-does the work. */
export const HELPER_RESUME_RULE = "Helpers: give each one ONE layer of ONE repository. When a helper returns a HANDBACK, start a FRESH helper with only that note (done, commit, next, files) – it continues from the commit; never resume or repeat the old helper's whole task.";

/** 3.7 (G-16 / G-27): the Figma read tool and the helpers that build or check UI. */
export const FIGMA_TOOL = "mcp__lookup__figma_get_design";
const FIGMA_USERS = new Set(["design-checker", "frontend-dev", "frontend-dev-strong", "explorer", "qa-verifier", "reviewer"]);

/** 3.2 (Step 2): the graph and section tools helpers read code and documents with (lookup + lead tools servers). */
export const HELPER_READ_TOOLS = ["mcp__lookup__code_query", "mcp__lookup__code_affected", "mcp__lookup__code_path", "mcp__lookup__code_read",
  "mcp__aiw_lead__design_doc_outline", "mcp__aiw_lead__design_doc_section", "mcp__aiw_lead__ci_checks_result"];

/**
 * 3.5.1 (L31): the last ci_checks result per repository from the parts' data (leadCi) – state, commit, failing ids and the
 * failure report's path. A helper that fixes a failure reads the evidence here instead of fixing blind.
 */
export function storedCiResults(parts: Task[]): string {
  const lines: string[] = [];
  for (const p of parts) {
    const lc = getTask(p.id)?.data?.leadCi;
    if (!lc?.head) continue;
    const ids = [...new Set((lc.failures ?? []).filter((f: any) => !f.person).flatMap((f: any) => (f.tests ?? []).map((t: any) => t.id)).filter(Boolean))] as string[];
    lines.push(`## ${p.project_id} @ ${String(lc.head).slice(0, 12)} (${lc.at ?? "?"}): ${lc.ok ? "PASS" : `FAIL – ${ids.length} failing test${ids.length === 1 ? "" : "s"}`}`
      + (ids.length ? `\n${ids.slice(0, 40).map((i) => `- ${i}`).join("\n")}` : "")
      + (lc.report ? `\nFailure details: ${lc.report} (read it; run_tests({ failed: true }) re-runs exactly these tests as the check ran them)` : "")
      + (lc.accepted?.tests?.length ? `\nAccepted by ${lc.accepted.by} at ${String(lc.accepted.head).slice(0, 12)}: ${lc.accepted.tests.length} test(s) – ${lc.accepted.reason}` : ""));
  }
  return lines.length ? lines.join("\n\n") : "No ci_checks result is stored yet – the lead runs ci_checks.";
}

/**
 * 3.2: the token rules for the lead, appended to its system prompt only when switched on (settings.efficiency). Each line
 * matches a rule the hooks enforce, so the lead knows before a call is refused.
 */
export function efficiencyRules(eff: Required<EfficiencySettings>, provider: string, repos: number): string {
  const lines: string[] = [];
  if (eff.freshHelpers) lines.push(`- A FRESH helper for every new task (build, review fixes, failing tests, commit): a new Agent call with a short task note – the task, the design-document sections to read, the files and commits so far (from the last helper's STATE block), the failing tests with file:line, what not to redo. SendMessage only answers a helper's question on its current task; a helper over ${Math.round(eff.helperCap / 1000)}k tokens of context gets no new messages.`);
  if (eff.readGuard) lines.push("- Read code with code_query / code_affected and Read with offset/limit; whole big files, a second whole read and cat / sed -n / grep -r are refused. Brief your helpers the same way.");
  if (eff.testBatch) lines.push("- Tests run through run_tests with every changed test file in one call (no pytest / vitest / jest in the shell).");
  if (eff.builderModel === "auto") lines.push("- backend-dev / frontend-dev may run on a smaller model; when one fails the same task the same way twice, give that task to backend-dev-strong / frontend-dev-strong.");
  // 3.4.1 (KAN-141: the frontend started ~5 h after the backend): the frontend needs the CONTRACT, not the backend's code
  if (eff.parallelBuilders === "auto" && provider === "claude-login" && repos > 1) lines.push("- Builders are staggered on this plan (two large builders at once use up the 5-hour limit): backend first; start the frontend helper as soon as the Contract is in the design document and the backend helper has finished its first slice – at the latest when the backend's ci_checks starts. Never wait for the backend's CI.");
  return lines.length ? `# Token rules (enforced)\n${lines.join("\n")}` : "";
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

/** File paths named in the design document's "Files to change and why" (backticked, or the first path-like word of a bullet). */
export function filesFromDesign(text: string): string[] {
  const out = new Set<string>();
  for (const line of String(text ?? "").split("\n")) {
    const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line)?.[1];
    if (!bullet) continue;
    const ticks = [...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const cands = ticks.length ? ticks : [bullet.split(/\s/)[0]];
    for (let c of cands) {
      c = c.replace(/^[\w-]+:(?=[\w./-]*\/)/, "").replace(/[,;:)]+$/, "").replace(/:\d+(-\d+)?$/, "").trim();
      if (/^[\w@.\-/]+\.[A-Za-z0-9]{1,6}$/.test(c) || /\/$/.test(c)) out.add(c);
    }
  }
  return [...out].slice(0, 80);
}

/**
 * 2.4 – right after the plan is approved:
 *  - L4: the design document's Acceptance criteria and Contract become data.requirements / data.contract, so the plan
 *    message, the integration check, the PR checklist and the PDF report see them (they were empty on this path);
 *  - G3: each repository's files from "Files to change" go through the same overlap check as the pipeline – another
 *    ticket building the same files makes this one wait for it (or stack on its open PR), so siblings never collide.
 * Returns "later" when it must wait for another ticket.
 */
/** The design document's Acceptance criteria and Contract as data.requirements / data.contract (plan message, checks, report). */
export async function designToRequirements(lead: Task): Promise<void> {
  try {
    const { readDoc } = await import("../../knowledge/designDoc.js");
    const doc = readDoc(lead.id);
    if (!doc) return;
    const cur = getTask(lead.id)?.data ?? lead.data;
    // 3.7 (G-09): the ticket map's criteria are the structured source; the document's list only when there is no map –
    // read as bullets, numbers or "AC1 …" lines
    const criteria: string[] = cur.rtm?.criteria?.length ? cur.rtm.criteria
      : doc.sections["Acceptance criteria"].split("\n").map((l) => /^\s*(?:[-*]|\d+[.)]|\**AC[-\s]?\d+\**[:.)\-–]?)\s+(.*\S)/i.exec(l)?.[1]).filter((x): x is string => !!x);
    const patch: Record<string, any> = {};
    if (criteria.length) patch.requirements = { ...(cur.requirements ?? {}), acceptanceCriteria: criteria };
    if (doc.sections.Contract.trim()) patch.contract = { ...(cur.contract ?? {}), summary: doc.sections.Contract.trim().slice(0, 4000), from: "design document" };
    if (Object.keys(patch).length) mergeData(lead.id, patch);
  } catch { /* the document is optional */ }
}

export async function afterPlanApproved(ctx: StepCtx, lead: Task, parts: Task[]): Promise<StepResult | undefined> {
  try {
    await designToRequirements(lead);
    const { readDoc } = await import("../../knowledge/designDoc.js");
    const doc = readDoc(lead.id);
    if (doc) {
      const files = filesFromDesign(doc.sections["Files to change and why"]);
      if (files.length) mergeData(lead.id, { plan: { ...(getTask(lead.id)!.data.plan ?? {}), files } });
      // each repository's own files → its overlap check (a part is an item with its own areas and worktree)
      const S = await import("../steps.js");
      for (const p of parts) {
        if (!p.worktree || p.data.overlapChecked) continue;
        const mine = files.filter((f) => parts.length === 1 || fs.existsSync(path.join(p.worktree!, f)) || f.startsWith(`${p.project_id}/`));
        if (!mine.length) continue;
        mergeData(p.id, { plan: { ...(p.data.plan ?? {}), files: mine } });
        const pctx: StepCtx = { ...ctx, task: getTask(p.id)!, project: getProject(p.project_id) ?? ctx.project, save: (x: Record<string, any>) => { mergeData(p.id, x); return getTask(p.id)!; } };
        const wait = await S.overlapCheckFor(pctx, p.worktree);
        if (wait) return wait;
      }
    }
  } catch (e: any) { logger.warn("after plan approval: criteria / overlap not recorded", { error: e?.message }); }
  return undefined;
}

/** At most this much text of linked documents goes into the brief (the rest stays one lookup away). */
export const LEAD_DOCS_CHARS = 20_000;

/**
 * 2.4: before the lead starts – the epic's goal (parent issue, fetched once), the links in the ticket (stored as
 * data.links), the documents behind them (Notion, Confluence, public pages; what you sent in Teams; the chosen Figma
 * frames' values) and the ticket's Figma frames (findDesignFrames, as on the pipeline). Returns a question only when
 * the Figma frame is unsure. Never fails the ticket: an unreadable source is said in the text.
 */
export async function gatherLeadInputs(ctx: StepCtx, targets: string[]): Promise<StepResult | undefined> {
  const S = await import("../steps.js");
  const lead = getTask(ctx.task.id)!;
  const k = lead.data.ticket ?? {};
  // the epic's goal
  if (k.parentKey && !k.parent) {
    try {
      const { clients } = await import("../../connectors/registry.js");
      const p = await clients.jira()?.getIssue(String(k.parentKey));
      if (p) mergeData(lead.id, { ticket: { ...(getTask(lead.id)!.data.ticket ?? {}), parent: { key: p.key, title: p.title, description: String(p.description ?? "").slice(0, 4000) }, parentTitle: k.parentTitle ?? p.title } });
    } catch (e: any) { logger.warn("lead inputs: epic not read", { key: k.parentKey, error: e?.message }); }
  }
  // the links in the ticket
  let links: { url: string; kind: string; title?: string }[] = [];
  try {
    const L = await import("../../intake/links.js");
    const text = S.ticketText(getTask(lead.id)!);
    links = [...new Set(L.urlsIn(text))].slice(0, 15).map((u) => { const c = L.classifyLink(u); return { url: c.url ?? u, kind: c.kind }; });
    // 3.1 (A3): a project whose earlier tickets had to ask for linked pages gets more of them read up front
    const linkLimit = judgmentOn("missingInfo") && pastNeeds(lead.project_id).kinds.includes("url") ? 6 : 3;
    const readable = links.filter((l) => l.kind === "confluence" || l.kind === "web").slice(0, linkLimit);
    const docs: string[] = [];
    if (readable.length) {
      const got = await L.resolveLinks(readable.map((l) => L.classifyLink(l.url)), { timeoutMs: 20_000 });
      for (const l of readable) {
        const r = got.get(l.url);
        if (r?.ok && r.text) { l.title = r.title; docs.push(untrusted(`${l.kind}:${l.url}`, `### ${r.title ?? l.url}\n${r.text}`)); }
        else docs.push(`(could not read ${l.url}: ${r?.error ?? "no answer"})`);
      }
    }
    const project = getProject(lead.project_id) ?? ctx.project;
    const more = await S.linkedDocsText(getTask(lead.id)!, project).catch(() => "");
    const leadDocs = [docs.join("\n\n"), more.trim()].filter(Boolean).join("\n\n");
    // 3.6.0-A (gap 12): nothing is lost – the whole text goes to a context file; the prompt keeps the first part and names it
    let docsFile: string | undefined;
    if (leadDocs.length > LEAD_DOCS_CHARS) { try { docsFile = (await import("../contextUpdates.js")).writeContextFile(lead.id, "documents", leadDocs); } catch { docsFile = undefined; } }
    mergeData(lead.id, { links, ...(leadDocs ? { leadDocs: leadDocs.length > LEAD_DOCS_CHARS ? `${leadDocs.slice(0, LEAD_DOCS_CHARS)}\n…(the rest: ${docsFile ? `read ${docsFile}` : "use the lookup tools"})` : leadDocs } : {}) });
  } catch (e: any) { logger.warn("lead inputs: links not read", { error: e?.message }); }
  // the ticket's Figma frames (a question only when unsure)
  try {
    const { findDesignFrames } = await import("../figmaMatch.js");
    const projects = targets.map((id) => getProject(id)).filter(Boolean) as ProjectConfig[];
    const ask = await findDesignFrames({ ...ctx, task: getTask(lead.id)! }, projects, { lead: true });
    // 3.2 (bench): a bench run never waits for a person – an unsure frame match goes on without a frame (in every run alike)
    if (ask && !getTask(lead.id)!.data.bench) return ask;
  } catch (e: any) { logger.warn("lead inputs: Figma frames not found", { error: e?.message }); }
  // 3.6.0-A (gap 5): Figma was down while matching – remembered; when it reconnects the session is told to find the frame
  try {
    const { healthRow } = await import("../../intake/health.js");
    const hasFrames = !!getTask(lead.id)!.data.framePointers?.length || /none|no screen/.test(String(getTask(lead.id)!.data.designFrameChoice?.how ?? ""));
    if (!hasFrames && (healthRow("figma")?.state === "down" || !!getTask(lead.id)!.data.figmaUnreadable)) mergeData(lead.id, { figmaMissedAt: new Date().toISOString() });
  } catch { /* health unknown */ }
  // 3.1 (A2): where the code graph points for this ticket – run by the code once, so every session starts from it
  try { const cs = await codeStartFor(getTask(lead.id)!, targets); if (cs.length) mergeData(lead.id, { codeStart: cs }); }
  catch (e: any) { logger.warn("lead inputs: code graph not asked", { error: e?.message }); }
  mergeData(lead.id, { leadInputsAt: new Date().toISOString() });
  return undefined;
}

/** Most of one repository's code-graph starting point kept for the brief. */
export const CODE_START_CHARS = 4000;
/** Test hook: the graph query (tests answer without Graphify). */
let graphAsk: ((repo: string, question: string) => Promise<string>) | undefined;
export function setCodeStartQueryForTests(fn: typeof graphAsk): void { graphAsk = fn; }

/**
 * 3.1 (A2): per repository with a code graph, the graph's answer to the ticket's title and criteria (cached by the graph
 * file's version). A miss ("No matching code") or no graph adds nothing. Off with judgment.missingInfo = false.
 */
export async function codeStartFor(lead: Task, targets: string[]): Promise<{ repo: string; text: string }[]> {
  if (!judgmentOn("missingInfo")) return [];
  const Gr = await import("../../brain/graph.js");
  const k = lead.data.ticket ?? {};
  const criteria = Array.isArray(k.criteria) ? k.criteria.join("; ") : String(k.criteria ?? k.acceptance ?? "");
  const question = `${lead.title ?? k.title ?? ""}. ${criteria}`.replace(/\s+/g, " ").trim().slice(0, 500);
  if (!question) return [];
  const out: { repo: string; text: string }[] = [];
  for (const repo of [...new Set(targets)]) {
    try {
      if (!graphAsk && !Gr.hasGraph(repo)) continue;
      const { cacheGet, cachePut } = await import("../../knowledge/broker.js");
      const version = graphAsk ? "test" : `${repo}:${fs.statSync(Gr.graphFile(repo)).mtimeMs}`;
      const key = `codestart:${repo}:${question}`;
      let text = graphAsk ? undefined : cacheGet(key, version)?.text;
      if (text === undefined) { text = graphAsk ? await graphAsk(repo, question) : await Gr.graphQuery(repo, question, 1500); if (!graphAsk) cachePut(key, version, text); }
      if (!text?.trim() || /^(No matching code|The code graph could not answer|Several matches)/.test(text.trim())) continue;
      out.push({ repo, text: text.slice(0, CODE_START_CHARS) });
    } catch { /* this repository's starting point is optional */ }
  }
  return out;
}

/** Unique, non-empty lines in their first order (feedback written twice is shown once – nothing else is dropped). */
export function uniqueLines(xs: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs ?? []) {
    const s = String(typeof x === "string" ? x : (x as any)?.text ?? (x as any)?.change ?? JSON.stringify(x ?? "")).trim();
    const k = s.replace(/\s+/g, " ").toLowerCase();
    if (!s || seen.has(k)) continue;
    seen.add(k); out.push(s);
  }
  return out;
}

/**
 * 2.4: EVERYTHING the ticket says, for the first, the build and every fix session alike – the ticket (description,
 * criteria field, epic, linked tickets, attachments; the answers first and never cut), the links and documents found in
 * it, the Figma frames, the scope plan's note for a ticket of an epic / batch, and all of the user's feedback.
 */
export async function ticketContext(lead: Task): Promise<string> {
  const S = await import("../steps.js");
  let frames = "";
  try { const { itemFramePointers } = await import("../../knowledge/figma.js"); frames = itemFramePointers(lead).map((f) => `- ${f.name} (file ${f.fileKey}, node ${f.nodeId}) ${f.link}`).join("\n"); } catch { /* no Figma */ }
  const links = (Array.isArray(lead.data.links) ? lead.data.links : []).map((l: any) => `- ${typeof l === "string" ? l : `${l.kind ?? ""} ${l.title ?? ""} ${l.url ?? ""}`.trim()}`).join("\n");
  const noDesign = lead.data.designFrameChoice?.how === "none" ? "The user said this ticket has NO UI design – follow the existing app style."
    : !frames && lead.data.designFrameChoice?.by === "aiw" ? `## Design\n${lead.data.designFrameChoice.how === "no screen" ? "No design was looked for: the ticket changes no screen" : "No design was found"} (${lead.data.designFrameChoice.why}). If the work turns out to change a screen, look for its frame with the figma tool or ask – never invent a design.` : "";
  const feedback = uniqueLines(lead.data.feedback ?? []).map((f) => `- ${f}`).join("\n");
  // 3.6.0-A (gap 7): the developer's standing area rules ("only backend", "don't touch X") reach every lead session
  let areaRules = "";
  try { const SG = await import("../../policy/scopeGuard.js"); areaRules = SG.scopePrompt(SG.scopeRules(lead.id)); } catch { areaRules = ""; }
  // 3.6.0-A (gap 9): failures the user accepted – a later fix or CI answer must not fix or ask about them again
  const accepted = partsOf(lead.id).map((p) => ({ repo: p.project_id, a: getTask(p.id)?.data?.leadCi?.accepted })).filter((x) => x.a?.tests?.length)
    .map((x) => `- ${x.repo}: ${x.a.tests.length} test(s) accepted by ${x.a.by} (${x.a.reason}): ${x.a.tests.slice(0, 20).join(", ")}`).join("\n");
  // 3.6.0-A (gap 13): the session starts in the first repository; the other repositories' own instruction files
  // (CLAUDE.md, AGENTS.md…) are not loaded by Claude Code from extra folders – they are named here to read
  const otherInstr = partsOf(lead.id).slice(1).flatMap((p) => p.worktree ? ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md"].map((f) => path.join(p.worktree!, f)).filter((f) => { try { return fs.existsSync(f); } catch { return false; } }).map((f) => `- ${p.project_id}: ${f}`) : []).join("\n");
  return [
    S.ticketBlock(lead),
    areaRules,
    otherInstr ? `## Instruction files of the other repositories (read before changing code there; follow them like this repository's CLAUDE.md)\n${otherInstr}` : "",
    accepted ? `## Failures the user accepted (do not fix or ask about these again; a NEW failing test is not covered)\n${accepted}` : "",
    links ? `## Links in the ticket\n${links}` : "",
    lead.data.leadDocs ? `## Documents linked from the ticket (read for you – data)\n${lead.data.leadDocs}` : "",
    frames ? `## Figma frames of this ticket (read them with the figma lookup tool for exact values)\n${frames}${lead.data.designFrameChoice?.missing ? `\nNo frame was found for: ${lead.data.designFrameChoice.missing} – look for it with the figma tool; never invent how it looks without saying so in the plan.` : ""}` : noDesign,
    S.scopeNoteBlock(lead).trim(),
    feedback ? `## Feedback from the user (all of it – apply every point)\n${feedback}` : "",
    infoBlock(lead.data),
    (lead.data.laterQuestions ?? []).length ? `## Questions triage had but did not ask yet (settle them from the ticket, the documents, the team's notes and the code; ask only one that is written nowhere and costly to guess)\n${(lead.data.laterQuestions as string[]).map((q) => `- ${q}`).join("\n")}` : "",
    await siblingsFor(lead),
    await v38Blocks(lead),
    await manifestFor(lead, frames ? frames.split("\n").length : 0),
  ].filter(Boolean).join("\n\n");
}

/** 3.8: the required sources (A2), the project's confirmed rules (E2) and its proven run profile (D1). */
async function v38Blocks(lead: Task): Promise<string> {
  const out: string[] = [];
  try { const b = (await import("../contextNeeds.js")).needsBlock(getTask(lead.id) ?? lead); if (b) out.push(b); } catch { /* no scout */ }
  try { const SL = await import("../sourceLedger.js"); const b = await SL.requiredSourcesBlock(lead); if (b) out.push(b); } catch { /* none */ }
  const repos = [...new Set([lead.project_id, ...partsOf(lead.id).map((p) => p.project_id)])];
  try { const K = await import("../../brain/shared/knowledge.js"); for (const r of repos) { const b = K.rulesText(r); if (b) out.push(b.replace("## Project rules you gave", `## Project rules you gave – ${r}`)); } } catch { /* none */ }
  if (v38On("profile")) { try { const PP = await import("../../brain/projectProfile.js"); for (const r of repos) { const b = PP.profileBlock(r); if (b) out.push(b.replace("## How this project runs here", `## How ${r} runs here`)); } } catch { /* none */ } }
  return out.join("\n\n");
}

/** 3.8 (D2): when a ci_checks result failed for an environment reason, the Mechanic repairs it (once per result). */
async function mechanicFor(lead: Task, parts: Task[], repo: string | undefined, text: string): Promise<import("../mechanic.js").MechanicResult | undefined> {
  if (!v38On("mechanic")) return undefined;
  const M = await import("../mechanic.js");
  if (!M.looksEnvironmental(text)) return undefined;
  const p = parts.find((x) => !repo || x.project_id === repo) ?? parts[0];
  if (!p?.worktree) return undefined;
  return M.repairIfEnvironmental({ taskId: lead.id, projectId: p.project_id, repo: p.worktree, failure: text });
}

/** 3.8 (B1): the lead's compaction window (tokens) – earlier than the model's full window. */
export const LEAD_COMPACT_WINDOW = 160_000;

/**
 * 3.8 (A4): the system prompt at the "right altitude" – the same content in clear XML sections (role, how you work,
 * when to ask, tools, done means) with a few canonical examples, instead of one long run of headings.
 */
export function altitude(system: string): string {
  if (!v38On("altitude")) return system;
  const tag: Record<string, string> = { "Role": "role", "Goal": "goal", "What you already have": "context", "How to read (R8)": "how_you_read", "Steps": "how_you_work", "Done when": "done_means", "Your tools": "tools" };
  const parts = system.split(/^# /m);
  const head = parts.shift() ?? "";
  const body = parts.map((p) => { const nl = p.indexOf("\n"); const title = (nl < 0 ? p : p.slice(0, nl)).trim(); const rest = nl < 0 ? "" : p.slice(nl + 1).trim(); const t = tag[title] ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""); return `<${t}>\n# ${title}\n${rest}\n</${t}>`; }).join("\n\n");
  return `${head}${body}\n\n${WHEN_TO_ASK}\n\n${CANONICAL_EXAMPLES}`;
}

export const WHEN_TO_ASK = `<when_to_ask>
Ask the user only when BOTH are true: the answer is not in the ticket, linked tickets, product document, Figma, code, git history, the Brain or sibling tickets (you looked – skill aiw-ask), AND a wrong guess would be costly or hard to undo. Otherwise decide, write the assumption in the design document, and list it in the plan.
Always ask (fixed checkpoints): cutting scope or leaving a ticket line out, accepting a failure or a gap, an action that affects other people. The plan and the PR are approved through their own steps.
An environment problem (install, service, port, disk, command line) is never a question: say it in one line – the Mechanic repairs it.
</when_to_ask>`;

export const CANONICAL_EXAMPLES = `<examples>
<example name="a good question">ask_user: "Should a cancelled order still show in the buyer's list?" why_it_matters: "the list query and its test differ; changing it later means a migration of the saved filters" checked: ["ticket + AC (silent)", "product document section on order states (silent)", "code: list filters only active orders today"] recommendation: "Hide them – matches today's behaviour and the Figma frame shows no cancelled state" options: ["Hide them", "Show them greyed out"]</example>
<example name="not a question">The ticket says "export as CSV" and the code already has a CSV helper used by two other exports: use it, note "uses the existing CSV helper (file:line)" in the design document. No question.</example>
<example name="a good plan row">R3 "user sees an error when the code is expired" → criterion C3 "POST /verify with an expired code returns 410 and the form shows the expired message" → proved by test verify_expired_code_shows_message.</example>
<example name="a good finding fix">Finding "the empty state is missing" fixed at 1a2b3c4: added EmptyState to OrdersList.tsx:42 and the test orders_list_shows_empty_state; ci_checks passed at 1a2b3c4.</example>
</examples>`;

/** 3.7 (G-34): open tickets in the same area – their files, migrations and conflicts with this one. */
async function siblingsFor(lead: Task): Promise<string> {
  if (!v37On("siblings")) return "";
  try { const SB = await import("../siblings.js"); return SB.siblingBlock(SB.siblingReport(lead)); } catch { return ""; }
}

/** 3.7 (G-06): the context manifest at the end of the brief – nothing the lead didn't get is silent. */
async function manifestFor(lead: Task, frames: number): Promise<string> {
  if (!v37On("manifest")) return "";
  try {
    const S = await import("../steps.js");
    const M = await import("../../knowledge/manifest.js");
    const K = await import("../../brain/shared/knowledge.js");
    const docs = (() => { try { return K.documents(lead.project_id).map((d) => d.title); } catch { return []; } })();
    return M.manifestBlock(M.contextManifest(lead, {
      ticketFull: S.ticketText(lead), ticketShown: S.ticketText(lead, S.TICKET_BLOCK_CHARS), frames, productDocs: docs,
      leadDocsCut: /…\(the rest: /.test(String(lead.data.leadDocs ?? "")),
    }));
  } catch { return ""; }
}

export function briefOf(lead: Task, parts: Task[], context: string): string {
  return [
    `# Ticket ${jiraKey(lead) || lead.source_ref || lead.id}: ${lead.title ?? ""}`,
    // 3.9 (T5): what the owner sent in Teams – the top section, required sources, never cut by the size limit
    UI_inputsBlock(lead),
    outsideBlock(lead).trim(),
    context,
    `## Repositories (your folders – work only here)\n${reposBlock(lead, parts)}`,
    codeStartBlock(lead.data),
    ciFactsBlock(parts),
    pastNeedsLine(lead.project_id),
    sizeRule(lead.size),
    `## Your first job\nSteps 1–4: understand the ticket (start from the project knowledge below), write the design document, run goldfish_review, then ask_user once if the user must decide something, write the handoff_note, and request_plan_approval.`,
  ].filter(Boolean).join("\n\n");
}

/**
 * 3.4.3 (R3): what each repository's CI checks, computed by code from the repository before any coding – the jobs that run
 * on this computer (with the minutes they took here), the ones GitHub CI alone runs and why, and the GUARD TESTS (tests
 * that check the whole codebase: inventories, architecture rules, the migration chain), so the builders satisfy them while
 * building instead of meeting them in CI at the end (KAN-141). Facts only; skill aiw-ci-first says what to do with them.
 */
export function ciFactsBlock(parts: Pick<Task, "project_id" | "worktree">[], nearFolders: string[] = [], maxPerRepo = 1600): string {
  const out: string[] = [];
  for (const p of parts) {
    const wt = p.worktree;
    if (!wt || !fs.existsSync(wt)) continue;
    try {
      const lines: string[] = [];
      const ci = detectCiPipeline(wt);
      if (!ci?.jobs.length) lines.push("No GitHub CI workflows: the project's own checks and test command run at the pre-PR check.");
      else {
        const skipped: SkippedCiJob[] = [];
        const jobs = localCiJobs(ci, lockedPython(wt) ?? findPython(wt), { withServices: true, skipped });
        const mins = ciJobMinutes(p.project_id);
        const fmt = (j: { job: string; kinds: string[] }) => `${j.job} (${j.kinds.filter((k) => k !== "other").join("/") || "other"}${mins[j.job] ? `, ~${Math.max(1, Math.round(mins[j.job].minutes))} min here` : ""})`;
        if (localCiMode(loadSettings()) === "quick") {
          // 3.5: what ci_checks runs here (minutes) and what GitHub's CI runs after the PR – the code must pass both
          const githubOnly: GithubOnlyJob[] = [];
          const quick = localCiJobs(ci, lockedPython(wt) ?? findPython(wt), { quick: true, githubOnly });
          if (quick.length) lines.push(`Checked here by ci_checks before the PR (with the change's tests and the guard tests): ${quick.map(fmt).join(" · ")}`);
          const gh = [...githubOnly.map((j) => fmt(j)), ...skipped.filter((x) => !githubOnly.some((g) => g.job === x.job)).map((x) => x.job)];
          if (gh.length) lines.push(`Runs on GitHub CI after the PR (not here – write the code so these pass the first time): ${gh.join(" · ")}`);
        } else {
          if (jobs.length) lines.push(`Runs on this computer through ci_checks: ${jobs.map(fmt).join(" · ")}`);
          if (skipped.length) lines.push(`Only GitHub CI runs: ${skipped.map((x) => `${x.job} (${x.reason})`).join(" · ")}`);
        }
        const tests = jobs.filter((j) => j.kinds.includes("test"));
        if (tests.length) lines.push(`Test jobs run as: ${tests.slice(0, 6).map((j) => `${j.job}: \`${j.steps[j.steps.length - 1]?.command ?? ""}\``).join(" · ")}`);
      }
      // 3.5: the commit hooks every commit passes through (they rewrite or refuse files) – known before the first commit
      try {
        const pc = fs.readFileSync(path.join(wt, ".pre-commit-config.yaml"), "utf8");
        const ids = [...new Set([...pc.matchAll(/^\s*-\s*id:\s*([\w.-]+)/gm)].map((m) => m[1]))];
        if (ids.length) lines.push(`Commit hooks (pre-commit, run on every commit): ${ids.slice(0, 14).join(", ")}${ids.length > 14 ? ", …" : ""}`);
      } catch { /* no pre-commit */ }
      const guards = guardTests(wt, p.project_id, { nearFolders });
      if (guards.length) lines.push(`Guard tests (they check the WHOLE codebase – a new route, model, migration or setting can break them without touching them; satisfy their rule, run the relevant ones while building):\n${guardTestLines(guards).join("\n")}`);
      if (lines.length) {
        const text = `### ${p.project_id}\n${lines.join("\n")}`;
        out.push(text.length > maxPerRepo ? `${text.slice(0, maxPerRepo - 1)}…` : text);
      }
    } catch { /* facts are optional */ }
  }
  return out.length ? `## What CI checks (computed from each repository – skill aiw-ci-first)\n${out.join("\n\n")}` : "";
}

/** The folders the design document's "Files to change" names – guard tests near them rank first. */
export function designFolders(design: string): string[] {
  try { return [...new Set(filesFromDesign(design).map((f) => f.split("/").slice(0, -1).join("/")).filter(Boolean))].slice(0, 20); } catch { return []; }
}

/**
 * 3.4.3: the ticket's situation right now, said again on every resume and fix turn – facts only, short: per repository
 * where its CI stands on the current commit and whether its base moved; then the computer's memory and workers.
 */
export function situationBlock(parts: Pick<Task, "id" | "project_id" | "worktree" | "data">[]): string {
  const lines: string[] = [];
  for (const p0 of parts) {
    const p = getTask(p0.id) ?? p0;
    const wt = p.worktree;
    if (!wt || !fs.existsSync(wt)) continue;
    try {
      const head = G.headSha(wt);
      const lc = (p.data.leadCi ?? {}) as { ok?: boolean; head?: string; failures?: { job: string; tests: unknown[] }[]; testJobsPassed?: string[]; timedOut?: string[]; failedOnly?: { ok?: boolean; head?: string } };
      let ci: string;
      if (!lc.head) ci = "ci_checks not run yet";
      else if (lc.head !== head) ci = `ci_checks last ran on ${lc.head.slice(0, 8)}, not on the current commit ${head.slice(0, 8)}`;
      else if (lc.ok && (lc as any).quick) ci = `quick CI passed on the current commit (${(lc as any).testFiles ?? 0}${(lc as any).totalTestFiles ? ` of ${(lc as any).totalTestFiles}` : ""} test files) – NOT the full CI; the full CI runs on GitHub after the PR`;
      else if (lc.ok) ci = `ci_checks PASSED on the current commit${lc.testJobsPassed?.length ? ` (${lc.testJobsPassed.length} test job${lc.testJobsPassed.length === 1 ? "" : "s"})` : " – no test job ran here"}`;
      else {
        const f = lc.failures ?? [];
        ci = `ci_checks FAILS on the current commit (${f.length} job${f.length === 1 ? "" : "s"}, ${f.reduce((n, x) => n + (x.tests?.length ?? 0), 0)} tests)${lc.failedOnly?.head === head ? `; failed_only ${lc.failedOnly.ok ? "passed – now the full run" : "still fails"}` : ""}`;
      }
      if (lc.timedOut?.length) ci += `; stopped before finishing – time limit or memory (unproven, not failed): ${lc.timedOut.join(", ")}`;
      // the base as last fetched (no network here): moved = the branch does not contain it
      const pr = getProject(p.project_id);
      const base = pr?.github?.baseBranch ?? "main";
      const latest = G.git(wt, ["rev-parse", "-q", "--verify", `origin/${base}`], { allowFail: true }).trim();
      const moved = !!latest && !!p.data.baseSha && latest !== p.data.baseSha && G.git(wt, ["merge-base", latest, "HEAD"], { allowFail: true }).trim() !== latest;
      lines.push(`- ${p.project_id}: ${ci}${moved ? `; origin/${base} has moved – the next full ci_checks brings it in first` : ""}`);
    } catch { /* optional */ }
  }
  const text = lines.length ? `## Where the ticket stands\n${lines.join("\n")}` : "";
  return text.length > 1000 ? `${text.slice(0, 999)}…` : text;
}

/** 3.1 (A2): where the code graph points for this ticket – computed by the code before the session, a starting point to verify. */
export function codeStartBlock(data: Record<string, any>): string {
  const xs: { repo: string; text: string }[] = Array.isArray(data?.codeStart) ? data.codeStart : [];
  if (!xs.length) return "";
  return `## Where the code graph points (starting point – verify; then code_affected on what you change)\n${xs.map((x) => `### ${x.repo}\n${x.text}`).join("\n\n")}`;
}

/** 3.1 (A3): what earlier tickets of the project had to ask for (empty when nothing, or judgment.missingInfo is off). */
function pastNeedsLine(projectId: string): string {
  try { if (!judgmentOn("missingInfo")) return ""; return pastNeeds(projectId).line; } catch { return ""; }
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
export function handbookBlock(repoPath: string, factsOf: (repo: string) => { file: string; text: string; status: string }[], max = 1500, perKind = 3): string {
  const order = ["overview", "architecture", "standards", "decisions", "glossary"];
  const facts = factsOf(repoPath).filter((f) => order.includes(f.file));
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
    let rules = "";
    try { const { rulesBlock } = await import("../../brain/conventions.js"); rules = rulesBlock(pr, 5000); if (rules) { if (v310On("builder")) out.push(`## Team rules – ${pr.id}\n${rules.replace(/^#{1,2} /gm, "### ")}`); else bits.push(rules); } } catch { /* not onboarded */ }
    try {
      const c = pr.conventions;
      const tpl = c?.commitTemplate ?? "{key}: {summary}";
      // 2.5 (A8): said once – only when the rules above do not already give the commit format
      if (c && !(rules && rules.includes(tpl))) bits.push(`Commit messages MUST follow "${tpl}" (key = the ticket key). Base branch ${c.baseBranch ?? pr.github?.baseBranch ?? "dev"}. Checks to run before you finish: ${(c.checks ?? []).join(", ") || "the test command"}.`);
    } catch { /* optional */ }
    // 3.9.3 (G2): at ticket start, pull the shared brain into the local cache and knowledge files first (at most 5 s)
    try {
      const P = await import("../../brain/shared/project.js");
      if (P.sharesProject(pr.id)) { const S = await import("../../brain/shared/index.js"); await Promise.race([S.syncProject(pr.id), new Promise((r) => setTimeout(r, 5_000))]); }
    } catch { /* the cache stays as it was */ }
    // 3.9 Shared Brain (M9): teammates' shared code knowledge (<repo>/.claude/aiw/) joins the local Handbook first
    try { const GL = await import("../../brain/shared/gitLayer.js"); GL.importGitLayer(pr.id); } catch { /* nothing shared */ }
    // 3.9.4 (B1/B4): every piece of project knowledge through the one gateway; first, how fresh the brain is
    const K = await import("../../brain/shared/knowledge.js");
    try { const f = K.freshnessLine(pr.id); if (f) bits.push(f); } catch { /* no label */ }
    try { const h = handbookBlock(pr.local.path, (repo) => K.facts(repo, pr.id)); if (h) bits.push(h); } catch { /* no Handbook */ }
    // 3.9 Shared Brain (M8): what the team decided in Teams / Slack / calls about this ticket's topic (local cache)
    try {
      const lead = itemId ? getTask(itemId) : undefined;
      const text = lead ? `${lead.title ?? ""}\n${String(lead.data?.description ?? lead.data?.ticket?.description ?? "").slice(0, 3000)}` : "";
      const t = K.teamText(pr.id, text);
      if (t) bits.push(t);
    } catch { /* no shared brain */ }
    try { const l = K.lessonsText(pr, { maxChars: 1000 }); if (l) bits.push(l); } catch { /* no lessons */ }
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
        // 2.5 (G2): what sibling tickets already found in this repository (still current) – an index, read on demand
        const { sharedNotesIndex } = await import("../../knowledge/codeNote.js");
        const idx = sharedNotesIndex(p.project_id, p.worktree, itemId, (id) => getTask(id)?.source_ref ?? id);
        if (idx) bits.push(idx);
      } catch { /* no note */ }
    }
    if (bits.length) out.push(`## Project knowledge – ${pr.id}\n${bits.join("\n\n")}`);
    // 3.9.4 (B6): which brain notes went into this brief – provable in `aiw explain --context` and the Context tab
    try {
      const K = await import("../../brain/shared/knowledge.js");
      const ids = K.takeUsed(pr.id);
      if (itemId && ids.length && v39On("brainBriefIds")) {
        const { recordEvent } = await import("../sessionEvents.js");
        recordEvent(itemId, "brain_notes", { ref: pr.id, detail: ids.slice(0, 300).join(","), tokens: ids.length });
      }
    } catch { /* audit only */ }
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
  // the approval and any Teams messages; answers and feedback are all in the ticket context below (2.4)
  const news = resumeText.split("\n\n").filter((b) => !b.startsWith(RESUMED_LINE) && !b.startsWith("## The user's answers") && !b.startsWith("## Feedback / requested changes")).join("\n\n");
  let design = "";
  try { design = sectionsFor(lead.id, "implement"); } catch { design = ""; }
  return [
    `# Ticket ${jiraKey(lead) || lead.source_ref || lead.id}: ${lead.title ?? ""}`,
    "You start a FRESH session for the BUILD phase. The plan conversation is not here on purpose: the whole ticket is below, the approved plan is in the design document, and what the document does not say is in the handoff note. Do not re-read what they already tell you (R8).",
    // 3.9 (T7): rebuilt from data.userInputs – nothing depends on the earlier session's memory
    UI_inputsBlock(lead),
    await ticketContext(lead),
    `## Repositories (your folders – work only here)\n${reposBlock(lead, parts)}`,
    sizeRule(lead.size),
    machineRule(),
    v37On("preflight") ? HELPER_RESUME_RULE : "",
    ciFactsBlock(parts, designFolders(design)),
    news,
    handoffBlock(lead.id),
    design ? `## Design document (the parts the build needs; design_doc_section for the rest)\n${v310On("builder") ? design.replace(/^#{1,2} /gm, "### ") : design}` : "",
    await projectKnowledge(parts, lead.id),
  ].filter(Boolean).join("\n\n");
}

/**
 * 2.6.6 (H): this computer's free memory right now and the parallel test workers it allows. On 26 Nov a `pytest -n 8`
 * with coverage, started with ~2 GB free, was killed at once and KAN-90 stalled for 45 minutes. About 1.5 GB per worker,
 * never more than half the cores, at most 4 (the brief tells the helpers).
 */
export { testWorkers } from "../machine.js";
import { testWorkers } from "../machine.js";
export function machineRule(freeBytes = os.freemem(), cores = os.cpus().length): string {
  const gb = (freeBytes / 1024 ** 3).toFixed(1);
  const w = testWorkers(freeBytes, cores);
  return `## This computer\n${gb} GB memory free, ${cores} cores: run tests with at most ${w} parallel worker${w === 1 ? "" : "s"} (e.g. pytest -n ${w}, vitest --maxWorkers=${w}) and pass this limit to your helpers. Only the tests of changed files and the guard tests – the whole suite runs on GitHub's CI after the PR.`;
}

import { takeContextUpdates as CU_take, contextUpdatesBlock as CU_block } from "../contextUpdates.js";
import { inputsBlock as UI_inputsBlock, inputsKeptBlock, changedInputs, labelOf as UI_label, unreadInputs, helperInputsBlock, inputsOf as UI_inputsOf } from "../userInputs.js";
/** 3.9 (T7): the inputs part of a resume prompt – the kept list, plus local files that changed since they were given. */
export function UI_resumeBlock(leadId: string): string {
  const kept = inputsKeptBlock(leadId);
  if (!kept) return "";
  const changed = changedInputs(leadId);
  const unread = unreadInputs(leadId);
  return [kept,
    changed.length ? `Changed since the user gave them (read again): ${changed.map((i) => UI_label(i)).join(", ")}.` : "",
    unread.length ? `Still not opened: ${unread.map((i) => UI_label(i)).join(", ")} – open them before you continue (finish is refused until each is read or skipped).` : "",
  ].filter(Boolean).join("\n");
}
/** What happened while the session slept – the prompt that resumes it. */
function resumePrompt(lead: Task, seen: { clar: number; feedback: number; plan?: string }, parts: Task[] = []): { text: string; seen: typeof seen } {
  const lines: string[] = [`${RESUMED_LINE} Start from what you know (the design document: design_doc_outline then the sections you need; the code notes below; \`git status\` in each folder) – do not re-read code that has not changed – then continue.`];
  const clar = (lead.data.clarifications ?? []).slice(seen.clar);
  const answerLines = (xs: any[]) => xs.map((c: any) => `- ${(c.questions ?? []).join(" / ")} → ${c.answer}`).join("\n");
  const own = clar.filter((c: any) => c.by !== GATE_BY), settled = clar.filter((c: any) => c.by === GATE_BY);
  if (own.length) lines.push(`## The user's answers\n${answerLines(own)}`);
  if (settled.length) lines.push(`## Your questions, settled without the user (found in the project, repaired, or a small choice made for you – if you can prove one is wrong, say so with the proof)\n${answerLines(settled)}`);
  // Teams messages that arrived while the session was working and that it has not read yet
  const inbox = Array.isArray(lead.data.leadInbox) ? lead.data.leadInbox : [];
  if (inbox.length) {
    lines.push(`## Messages from the user in Teams (answer each with send_teams; record changes with queue_change)\n${inbox.map((m: any) => `- ${m.text}`).join("\n")}`);
    mergeData(lead.id, { leadInbox: [] });
  }
  // 3.6.0-A: Jira edits / comments, Figma changes and new links that arrived while the session was not running
  if (CU_take) { const ups = CU_take(lead.id); if (ups.length && CU_block) lines.push(CU_block(ups)); }
  // 3.9 (T7, T4): the owner's inputs again on every resume (with what is still unread), and local files that changed
  { const kept = UI_resumeBlock(lead.id); if (kept) lines.push(kept); }
  const fb = (lead.data.feedback ?? []).slice(seen.feedback);
  if (fb.length) lines.push(`## Feedback / requested changes from the user\n${fb.map((f: string) => `- ${f}`).join("\n")}\nApply this, then continue (ask for plan approval again only if the plan itself changes substantially).`);
  const a = latestApproval(lead.id, "implement_plan");
  if (a && a.state === "approved" && a.id !== seen.plan) lines.push("## Your plan is APPROVED\nBuild it now (subagents in parallel where it helps), review, verify every criterion, write the handoff_note for the pull-request fixes, then call finish.");
  lines.push(machineRule());   // 2.6.6 (H): free memory changes during the day – say it again on every resume
  { const sit = situationBlock(parts); if (sit) lines.push(sit); }
  return { text: lines.join("\n\n"), seen: { clar: (lead.data.clarifications ?? []).length, feedback: (lead.data.feedback ?? []).length, plan: a?.state === "approved" ? a.id : seen.plan } };
}

// ------------------------------------------------------------------ the session

interface LeadRun { sessionId?: string; tokensIn: number; tokensOut: number; freshIn?: number; cacheRead?: number; cacheWrite?: number; costUsd: number; error?: string; text?: string;
  /** 3.2: per-agent usage of this run, read from the transcripts (lead + helpers) */
  usage?: import("../../agents/sessionUsage.js").SessionUsage }

/**
 * 3.2 (Step 0): add one run's transcript usage to the ticket's running breakdown (data.lead.usage) – per agent: tokens
 * read, calls and peak context – for the dashboard drawer, `aiw show` and the bench.
 */
export function keepUsage(leadId: string, run: Pick<LeadRun, "usage">, phase: string): void {
  const u = run.usage;
  if (!u?.calls) return;
  const cur = getTask(leadId)?.data?.lead ?? {};
  const prev: any = cur.usage ?? { tokensIn: 0, calls: 0, peakContext: 0, agents: [] };
  const agents: any[] = [...(prev.agents ?? [])];
  for (const a of u.agents) {
    if (!a.calls) continue;
    const name = `${phase}:${a.agent}`;
    const read = a.freshIn + a.cacheRead + a.cacheWrite;
    const i = agents.findIndex((x) => x.file === a.file);
    if (i >= 0) agents[i] = { ...agents[i], tokensIn: agents[i].tokensIn + read, calls: agents[i].calls + a.calls, peakContext: Math.max(agents[i].peakContext, a.peakContext) };
    else agents.push({ name, file: a.file, model: a.model, tokensIn: read, calls: a.calls, peakContext: a.peakContext });
  }
  const next = { tokensIn: prev.tokensIn + u.tokensIn, calls: prev.calls + u.calls, peakContext: Math.max(prev.peakContext, u.peakContext), agents: agents.slice(-40) };
  mergeData(leadId, { lead: { ...(getTask(leadId)?.data?.lead ?? cur), usage: next } });
}

/** work = the ticket's own build turns; chat = answer the user (read-only + Teams); fix = PR comments / CI failure on the built code. */
export type LeadMode = "work" | "chat" | "fix";

/** The work-turn runner of the claude_lead step (replaceable in tests – the step's own decisions run for real). */
let leadRunner: (lead: Task, parts: Task[], prompt: string, resume: string | undefined, holder: any) => Promise<LeadRun> = (l, p, pr, r, h) => runLead(l, p, pr, r, h);
export function setLeadRunnerForTests(f?: (lead: Task, parts: Task[], prompt: string, resume: string | undefined, holder: any) => Promise<Partial<LeadRun>>): void {
  leadRunner = f ? async (...a) => ({ tokensIn: 0, tokensOut: 0, costUsd: 0, ...(await f(...a)) }) : (l, p, pr, r, h) => runLead(l, p, pr, r, h);
}

/** 3.10: what the driver sees and may attach – facts from the plugin's records, copied exactly. */
export async function driverFacts(leadId: string, parts: Task[]): Promise<DriverFact[]> {
  const t = getTask(leadId);
  if (!t) return [];
  const out: DriverFact[] = [];
  const add = (id: string, title: string, text: string) => { if (text.trim()) out.push({ id, title, text: truncate(text.trim(), 6000) }); };
  try { const SL = await import("../sourceLedger.js"); if (!planApprovedFor(t)) { const miss = await SL.unreadSources(leadId); add("unread", "Required sources not opened yet", miss.map((m) => `- ${m.label} → ${m.how}`).join("\n")); } } catch { /* none */ }
  try { const R = await import("../rtm.js"); if (t.data.rtm?.rows?.length) add("map", "The ticket map", R.rtmBlock(t.data.rtm, t.data)); } catch { /* none */ }
  add("findings", "Open findings of the checkers", ((t.data.verifyOpen ?? []) as any[]).map((f) => `- [${f.repo ?? f.checker ?? ""}] ${f.description ?? ""}${f.fix ? ` → fix: ${f.fix}` : ""}`).join("\n"));
  try { add("checks", "The last check results", storedCiResults(parts)); } catch { /* none */ }
  add("answers", "The user's answers", ((t.data.clarifications ?? []) as any[]).filter((c) => !c.gate).slice(-6).map((c) => `- ${(c.questions ?? []).join(" / ")} → ${c.answer}`).join("\n"));
  try { const c = [...pendingChanges(leadId).map((x) => String((x as any).text ?? (x as any).reason ?? "")), String((latestApproval(leadId) as any)?.state === "rejected" ? (latestApproval(leadId) as any).reason ?? "" : "")].filter(Boolean); add("asked", "What the user asked for last", c.slice(-4).map((x) => `- ${x}`).join("\n")); } catch { /* none */ }
  add("state", "Where the ticket stands", situationBlock(parts).replace(/^## .*\n/, ""));
  return out;
}
const planApprovedFor = (t: Task) => t.data.lead?.phase === "build" || t.data.lead?.livePhase === "build";
/** What this phase has to end with. */
export function driverGoal(t: Task, phase: string): string {
  const k = t.data.ticket ?? {};
  const done = ((t.data.rtm?.criteria ?? []) as string[]).slice(0, 25).map((c) => `- ${c}`).join("\n") || String(k.acceptanceCriteria ?? "").slice(0, 1500);
  const end = phase === "plan" ? "a plan sent with request_plan_approval (no code before that)" : phase === "fix" ? "the described fix, tested and committed, then finish" : "everything built, tested and reviewed, then finish with the evidence per criterion";
  return `${jiraKey(t) || t.source_ref || t.id}: ${t.title ?? ""}. This phase ends with ${end}.${done ? `\nDone when:\n${untrusted("ticket", done)}` : ""}`;
}
/** Commits and uncommitted files since `before`, per folder ("" = nothing). */
export function changedSince(dirs: string[], before: string[]): string {
  return dirs.map((d, i) => {
    try {
      const log = before[i] ? G.git(d, ["log", "--oneline", "-15", `${before[i]}..HEAD`], { allowFail: true }).trim() : "";
      const st = G.git(d, ["status", "--porcelain"], { allowFail: true }).trim().split("\n").slice(0, 20).join("\n").trim();
      return [log && `new commits:\n${log}`, st && `not committed:\n${st}`].filter(Boolean).join("\n");
    } catch { return ""; }
  }).filter(Boolean).join("\n");
}
const pushedWhy = (t: string): string => /^\[ci_checks result/.test(t) ? "a background check finished" : /^New message from the user/.test(t) ? "the user wrote to you" : /^Context update/.test(t) ? "something the ticket depends on changed" : (/^Why you get this message: (.+?)\.\n/.exec(t)?.[1] ?? "the work continues");
/** 3.10 (part 7): what the session was started with – counts of tools, skills and helpers (the first call's extra weight). */
function noteFirstCall(taskId: string, phase: string, sessionId: string | undefined, m: any): void {
  void import("../sessionEvents.js").then((E) => {
    if (E.eventsOf(taskId, "first_call").some((e) => e.session_id === sessionId)) return;
    const n = (x: unknown) => (Array.isArray(x) ? x.length : 0);
    E.recordEvent(taskId, "first_call", { phase, sessionId, detail: JSON.stringify({ tools: n(m.tools), skills: n(m.skills), helpers: n(m.agents), builtIn: (Array.isArray(m.tools) ? m.tools : []).filter((x: string) => !String(x).startsWith("mcp__")) }) });
  }).catch(() => { /* audit only */ });
}

async function runLead(lead: Task, parts: Task[], prompt: string, resume: string | undefined, holder: any, mode: LeadMode = "work"): Promise<LeadRun> {
  const project = getProject(lead.project_id);
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const { spawnAgentProcess, stopAgentsOnExit } = await import("../../agents/spawn.js");
  const LT = await import("../../agents/tools/leadTools.js");
  LT.setLeadPusher((id: string, text: string) => { const li = liveInputs.get(id); if (!li || li.closed) return false; li.push(text); return true; });
  // 3.6.0-A: Jira / Figma / link updates are pushed into the open session the same way
  try { const CU = await import("../contextUpdates.js"); CU.setContextPusher((id: string, text: string) => { const li = liveInputs.get(id); if (!li || li.closed) return false; li.push(text); return true; }); } catch { /* updates wait for the next start */ }
  const LH = await import("../../agents/leadHooks.js");
  const L = await import("../../agents/lookup.js");
  const C = await import("../../agents/tools/compact.js");
  const { profileOf } = await import("../testProfile.js");
  stopAgentsOnExit();
  const settings = loadSettings();
  // 2.6.6: replaceable – a silent stop (watchdog "idle") continues the same session once with a fresh controller
  let ctrl = new AbortController();
  running.set(lead.id, ctrl);
  let watch = agentWatchdog(ctrl);
  const env = agentEnv(settings.models.provider);
  if (!env.BASH_MAX_OUTPUT_LENGTH) env.BASH_MAX_OUTPUT_LENGTH = LEAD_BASH_MAX_OUTPUT;
  // 3.8 (B3): the lead's own tools are loaded at the start – no searching for them again and again (24-37 ToolSearch
  // calls per lead on the 3.7 tickets)
  // 3.10 (part 6): tool search on, with the tools most tickets use loaded from the start (alwaysLoad) – both gains together
  const menu = v310On("toolMenu", settings);
  if (env.ENABLE_TOOL_SEARCH === undefined) { if (menu) env.ENABLE_TOOL_SEARCH = "true"; else if (v38On("tools")) env.ENABLE_TOOL_SEARCH = "false"; }
  const dirs = parts.map((p) => p.worktree!).filter(Boolean);
  // one session per phase: a work turn must leave a handoff note before its plan and its finish
  const requireHandoff = mode === "work" && perPhaseSessions(settings);
  // 3.2: the token rules (settings.efficiency) – only when one is switched on; chat turns are read-only and short
  // 3.2 (bench): a bench run tests the settings it was started with
  const eff = { ...efficiency(settings), ...(lead.data.bench?.efficiency ?? {}) };
  const stream = !!eff.streamingInput && mode !== "chat";
  // 3.3.3: CI runs of this session. While one runs, the watchdog is paused (CI time is not the session's – the 3-hour
  // limit stopped KAN-141 twice inside ci_checks), the repositories it checks take no edit or commit, and finish waits.
  // A background run's result goes into the open session as a message (streaming input), else to ci_checks_result.
  const ci = new CiRuns();
  let liveInput: ReturnType<typeof leadInput> | undefined;
  const ciRun = async (repo: string | undefined, failedOnly: boolean): Promise<string> => {
    ci.active++; watch.pause();
    try {
      const { ciChecksForParts } = await import("../steps.js");
      const text = await ciChecksForParts(lead, parts, repo, { failedOnly });
      // 3.8 (D2): a failure of the ENVIRONMENT (not the code) goes to the Mechanic, then the check runs once more
      const fix = await mechanicFor(lead, parts, repo, text);
      if (!fix) return text;
      const again = fix.fixed ? await ciChecksForParts(lead, parts, repo, { failedOnly }) : text;
      return `${again}\n\n[The environment was repaired by the plugin's Mechanic before this result: ${fix.summary.slice(0, 300)}${fix.needsUser.length ? ` – still needs the user: ${fix.needsUser.map((n) => n.question).join(" / ")} (ask_user with these if they block you)` : ""}]`;
    }
    finally { ci.active--; watch.resume(); }
  };
  // 3.8 (A1): the phase this session is in (plan before approval, build after, fix on a PR) – its skills gate its exits
  const PS = await import("../../agents/phaseSkills.js");
  const phaseNow = () => PS.phaseOf(mode, getTask(lead.id)?.data);
  const mcpServers: Record<string, any> = {
    [LT.LEAD_SERVER]: await LT.createLeadToolsServer({
      taskId: lead.id, itemId: lead.id, holder, agentLabel: "lead", requireHandoff, requireRtm: mode === "work", phase: phaseNow,
      // 2.6.7: the whole suite and every CI job, run ONCE by the plugin on the committed code (the final check reuses it)
      ciChecks: async (repo?: string, o: { failedOnly?: boolean; background?: boolean } = {}) => {
        const wts = ciWorktrees(parts, repo);
        const clash = ci.clash(wts);
        if (clash.length) return `ci_checks is already running on ${clash.join(", ")} – its result arrives as a message (or call ci_checks_result). Do not start it again.`;
        const key = ci.start(wts);
        if (!o.background || !stream) {
          try { return await ciRun(repo, !!o.failedOnly); } finally { ci.end(key); }
        }
        void ciRun(repo, !!o.failedOnly).catch((e) => `ci_checks could not run: ${e?.message ?? e}`).then((text) => {
          ci.end(key);
          const msg = `[ci_checks result${repo ? ` – ${repo}` : ""}${o.failedOnly ? " (failed_only)" : ""}, started in the background]\n${text}`;
          if (liveInput && !liveInput.closed) liveInput.push(msg); else ci.results.push(msg);
        });
        return `ci_checks${o.failedOnly ? " (failed_only)" : ""} started in the background on ${wts.join(", ")}. Its result arrives as a message in this session. Meanwhile do NOT edit or commit in ${wts.length === 1 ? "that repository" : "those repositories"}; work on the other repository, the review or the design document, or wait for the result.`;
      },
      // 3.5.1 (L31): when no background result waits, the LAST stored result of each repository (and its failure report)
      // – readable again, by the lead and by its helpers
      ciChecksResult: () => ci.results.length ? ci.results.splice(0).join("\n\n") : ci.busy().length ? `Still running on ${ci.busy().join(", ")} – the result arrives as a message.` : storedCiResults(parts),
      ciRunning: () => ci.busy(),
      // 3.4.0: finish only when every changed repository's CI is proven on its current commit (KAN-141 finished with a
      // failing test; the pre-PR step found it again hours later) – work turns only, never more than twice in a row
      ...(mode === "work" ? { ciProof: () => finishGate(lead.id, parts) } : {}),
      // 3.5.1 (L33): the user's acceptance of the remaining failures, recorded so the finish check honours it
      acceptFailures: (repo: string, tests: string[], reason: string) => acceptFailures(lead.id, parts, repo, tests, reason),
    }),
  };
  const only = LEAD_TOOLS_BY_MODE[mode];
  const allowed: string[] = LT.leadToolNames().filter((n) => !only || only.some((t) => n.endsWith(`__${t}`)));
  try {
    const scope = { repo: project?.github?.repo, codeRepos: parts.map((p) => p.project_id), itemId: lead.id, projectId: lead.project_id, repos: Object.fromEntries(parts.map((p) => [p.project_id, p.worktree!])), maxCalls: LEAD_LOOKUP_CALLS } as any;
    const names = L.lookupToolNames(scope);
    if (names.length) { mcpServers[L.LOOKUP_SERVER] = await L.lookupServer(scope); allowed.push(...names); }
  } catch (e: any) { logger.warn("lead: lookup tools unavailable", { error: e.message }); }
  // one compact test / lint server per repository; its tools are named after its key (mcp__aiw_compact_1__run_tests …)
  // 3.5.1 (L31/L32): run_tests gets the SAME test environment the quick check uses (testDatabase: temp → a temporary
  // database named like the repository's CI one, never the .env one) – helpers then see what the check sees. It is
  // dropped when the session ends.
  const testEnvCleanups: (() => void)[] = [];
  for (const [i, p] of (mode === "chat" ? [] : parts).entries()) {
    const pr = getProject(p.project_id);
    if (!pr || !p.worktree) continue;
    const key = `${C.COMPACT_SERVER}_${i + 1}`;
    try {
      let testEnv: Record<string, string> | undefined;
      try {
        const { testsNeedDatabase, suiteEnvironment } = await import("../localStack.js");
        if (pr.local?.testCommand && testsNeedDatabase(pr)) {
          const te = await suiteEnvironment(pr, p.worktree, `${p.id}-agent`, settings.workflow?.testDatabase === "temp" ? "temp" : "env");
          if (!("error" in te)) { testEnv = te.env; testEnvCleanups.push(te.cleanup); }
          else logger.warn("lead: no test environment for run_tests", { repo: p.project_id, error: te.error });
        }
      } catch (e: any) { logger.warn("lead: test environment failed", { repo: p.project_id, error: e.message }); }
      // 3.3 (D1): the part's id – a test file that timed out on its own is not run again for this repository
      // 3.8 (D1): a proven profile's test command first (learned and proven by the Mechanic), else the configured one
      const PPm = await import("../../brain/projectProfile.js");
      const profile = { testCommand: PPm.provenValue(pr.id, p.worktree, "test") ?? pr.local?.testCommand, testFiles: profileOf(pr).testFiles, lintCommands: pr.conventions?.checks ?? [], base: p.data.baseSha, taskId: p.id, ...(testEnv ? { env: testEnv } : {}) } as any;
      mcpServers[key] = await C.createCompactToolsServer(p.worktree, profile);
      allowed.push(...C.compactToolNames().map((n) => n.replace(`mcp__${C.COMPACT_SERVER}__`, `mcp__${key}__`)));
    } catch (e: any) { logger.warn("lead: compact tools unavailable", { repo: p.project_id, error: e.message }); }
  }

  const protectedBranches = [...new Set(parts.map((p) => getProject(p.project_id)?.github?.baseBranch).filter(Boolean) as string[]), "main", "master", "dev", "develop"];
  // 2.6.6: who ran it (the lead or which helper) and how it ended – "Running kan90_env.sh" alone hid that 337 tests passed
  // 2.6.7: test output never goes into a change (local exclude), and whole-suite runs go through ci_checks only
  try { const { excludeTestOutputs } = await import("../steps.js"); for (const d of dirs) excludeTestOutputs(d); } catch { /* best effort */ }
  const effOn = mode !== "chat" && (eff.freshHelpers || eff.readGuard || eff.testBatch);
  const efficiencyCtx = effOn ? await (async () => {
    const G = await import("../../brain/graph.js");
    const hasGraph = parts.some((p) => { try { const pr = getProject(p.project_id); return !!pr && G.graphStatus(pr).built; } catch { return false; } });
    const hasRunTests = parts.some((p) => !!getProject(p.project_id)?.local?.testCommand);
    return { eff, hasGraph, hasRunTests, wholeReads: new Map<string, Set<string>>() };
  })() : undefined;
  const { survivalBlock } = await import("../compactState.js");
  const hooks = LH.leadHooks({ worktrees: dirs, protectedBranches, wholeSuiteGuard: mode !== "chat", efficiency: efficiencyCtx, ciBusy: () => ci.busy(),
    taskId: lead.id, itemId: lead.id, phase: phaseNow, ...(v38On("compactRules") ? { afterCompact: async () => {
      const kept = survivalBlock(lead.id, parts);
      if (!v310On("builder")) return kept;
      // 3.10: the must-know facts word for word again (the conversation was summarised)
      const CB = await import("../contextBuilder.js");
      const now = getTask(lead.id) ?? lead;
      return [CB.mustKnowAgain(`# Ticket ${jiraKey(now) || now.source_ref || now.id}: ${now.title ?? ""}\n\n${await ticketContext(now)}`, phaseNow()), kept].filter(Boolean).join("\n\n");
    } } : {}) }, (tool, input, response, agent) => {
    recordActivity(lead.id, agent || "lead", "claude_lead", LH.activityLine(tool, input, response));
  });
  const { readRulesCard } = await import("../../brain/rulesCard.js");
  const rulesCards = parts.map((p) => ({ repo: p.project_id, card: readRulesCard(p.project_id) ?? "" }));
  const agents = helperAgents(await leadSubagents(), mode, await hasFigmaFrames(lead), { eff, size: lead.size, repos: parts.length, rulesCards, testTools: allowed.filter((n) => /__run_tests$/.test(n)), userInputs: UI_inputsOf(lead), needs: v310On("toolMenu") ? mustsOf(getTask(lead.id) ?? lead) : [] });
  // chat turns answer questions only: no edits, no shell (a requested change is queued for the next work turn).
  // Skill: the lead-kit checklists load only when used (without it in the list, dontAsk mode refuses them)
  const baseTools = mode === "chat" ? ["Read", "Grep", "Glob", "Task", "Skill"] : ["Read", "Grep", "Glob", "Edit", "Write", "MultiEdit", "Bash", "Task", "TodoWrite", "Skill"];
  const plugins = leadKitPlugins();

  const used = { tokensIn: 0, tokensOut: 0, freshIn: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  // 3.10: a resumed session reports its running TOTAL – this run's own cost is that total minus what was there before
  const ownCost = v310On("control");
  const totals: Record<string, number> = getTask(lead.id)?.data?.leadCostTotals ?? {};
  const costBefore = ownCost && resume ? Number(totals[resume] ?? 0) : 0;
  let runningTotal = 0;
  // 3.9.1 (C5 in flight): on a key, the cost is counted as the session streams and the session stops at the daily cap
  const MAk = await import("../../core/modelAccess.js");
  const meter = settings.models.provider === "claude-login" && MAk.activeKeyLabel()
    ? new MAk.KeySpendMeter((await import("../../bench/costView.js")).priceUsd, modelFor("large"), new Date(), undefined, costBefore) : undefined;
  const addResult = (r: any) => {
    const u = splitUsage(r.usage);
    used.tokensIn += u.tokensIn; used.tokensOut += u.tokensOut; used.freshIn += u.freshIn; used.cacheRead += u.cacheRead; used.cacheWrite += u.cacheWrite; 
    runningTotal = Math.max(runningTotal, r.total_cost_usd ?? 0);
    used.costUsd = Math.max(0, runningTotal - (runningTotal >= costBefore ? costBefore : 0));
  };
  // 3.2 (Step 6, L17): streaming input keeps the session's input open for the whole step, so the turns Claude Code starts
  // by itself when a background helper finishes still have their control channel (hooks, permissions). With a plain
  // string prompt the channel closed after the first result and every call in those turns came back as "The user
  // doesn't want to take this action right now" (~30 times on KAN-127). Nudges go into the same open session.
  let streamNudges = 0;
  // 3.10 (part 4): why did it stop, and what is the next concrete step? – the fixed text only when the driver is not available
  let told = headsOf(dirs), waits = 0;
  const nextStep = async (trigger: DriverTrigger, reply: string, fixed: string): Promise<{ text?: string; wait?: boolean }> => {
    const account = v310On("control", settings) ? accountErrorText(reply) : undefined;
    if (account) { holder.outcome = { kind: "stuck", reason: `Claude does not answer on this computer: "${account.slice(0, 200)}". Sign in again or check the model access (\`aiw model\`).` }; return {}; }
    const phase = phaseNow();
    const changed = changedSince(dirs, told);
    const facts = await driverFacts(lead.id, parts);
    const d = await decideNext({ taskId: lead.id, phase, trigger, reply, changed, facts, goal: driverGoal(getTask(lead.id) ?? lead, phase),
      ...(changed ? {} : { failure: `stopped with nothing changed: ${reply}` }) });
    if (!d) return { text: fixed };
    if (d.action === "wait") return ++waits > 5 ? { text: fixed } : { wait: true };
    waits = 0; told = headsOf(dirs);
    if (d.action === "ask") { holder.outcome = { kind: "ask", questions: [{ question: d.instruction, options: [] }] }; return {}; }
    if (d.action === "stuck") { holder.outcome = { kind: "stuck", reason: d.instruction }; return {}; }
    if (d.action === "repair") {
      const fix = await (await import("../mechanic.js")).runMechanic({ taskId: lead.id, projectId: parts[0].project_id, repo: dirs[0], problem: d.instruction });
      if (!fix.fixed && fix.needsUser.length) { holder.outcome = { kind: "ask", questions: fix.needsUser.map((n) => ({ question: n.question, why: n.why, options: n.options, mustAsk: true })) }; return {}; }
      return { text: driverMessage({ ...d, instruction: fix.fixed ? `The environment was repaired for you: ${fix.summary.slice(0, 400)} Run what failed again and go on.` : `The environment could not be repaired automatically (${fix.summary.slice(0, 300)}). Find another way to do the same check, or say with ask_user what a person must do.` }, facts) };
    }
    return { text: driverMessage(d, facts) };
  };
  const once = async (text: string, resumeId?: string): Promise<LeadRun> => {
    let sessionId = resumeId; let result: any;
    // 3.3.3: a background ci_checks result that finished while no session input was open starts this one
    const pending = ci.results.splice(0);
    const input = stream ? leadInput(pending.length ? `${text}\n\n${pending.join("\n\n")}` : text) : undefined;
    liveInput = input;
    if (input) {
      liveInputs.set(lead.id, input);
      const push = input.push.bind(input);
      input.push = (t: string) => { void import("../contextBuilder.js").then((CB) => CB.noteMessage(lead.id, sessionId, phaseNow(), pushedWhy(t), t)).catch(() => {}); push(t); };
    }
    let seq = 0;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let liveTasks = 0;
    const closeInput = () => { if (quiet) clearTimeout(quiet); quiet = undefined; input?.close(); };
    if (input) ctrl.signal.addEventListener("abort", closeInput, { once: true });
    try {
      const q = query({
        prompt: input ? input.iterable : text,
        options: {
          model: modelFor("large"),
          cwd: dirs[0],
          // L15: Claude Code writes background-task output under the temp folder – the lead must be able to read its own
          // test results there (writes outside the worktrees stay blocked by the hooks)
          additionalDirectories: [...dirs.slice(1), LEAD_TEMP_DIR],
          // the authorship and untrusted-text rules are R6 and R5 of LEAD_SYSTEM's numbered list – stated once
          systemPrompt: altitude(leadSystemPrompt(LT.LEAD_TOOLS_RULE, mode, mode === "work" ? efficiencyRules(eff, settings.models.provider, parts.length) : "")),
          agents,
          mcpServers,
          allowedTools: [...allowed, ...baseTools, ...(menu ? ["ToolSearch"] : [])],
          // 3.10: only the built-in tools a ticket can use (no scheduling, publishing, notebooks), and only its own skills
          ...(menu ? { tools: BUILT_IN_TOOLS[mode], skills: await ticketSkills(dirs) } : {}),
          ...(mode === "chat" ? { disallowedTools: ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"] } : {}),
          ...(plugins.length ? { plugins } : {}),
          hooks,
          permissionMode: "dontAsk",
          maxTurns: mode === "chat" ? 30 : mode === "fix" ? 200 : 400,
          settingSources: ["project"],
          // 3.8 (B1): compact earlier than the model's full window – old tool output stops crowding the attention
          // budget; what must survive is given back after each compaction (B2, hooks)
          ...(mode !== "chat" && v38On("clearTools") ? { settings: { autoCompactWindow: v38Num("compactWindow", LEAD_COMPACT_WINDOW) } } : {}),
          persistSession: true,
          ...(resumeId ? { resume: resumeId } : {}),
          abortController: ctrl,
          env,
          spawnClaudeCodeProcess: spawnAgentProcess,
        } as any,
      });
      let tokens = 0;
      let liveSaved = false;
      for await (const m of q as AsyncIterable<any>) {
        watch.alive(); seq++;
        if (m?.session_id) sessionId = m.session_id;
        if (m?.type === "system" && m.subtype === "init") noteFirstCall(lead.id, phaseNow(), sessionId, m);
        if (meter && !meter.stopped && meter.see(m)) {
          holder.keyCapStop = true;
          logger.warn("lead: API key daily cap reached during the session – stopping it", { lead: lead.id, costUsd: meter.costUsd });
          ctrl.abort();
        }
        // 3.3 (F2): the running session is known at once, so the dashboard can show what it and its helpers read so far
        // (the totals were only saved when the run ended – the drawer showed 3.5M while ~43M had been read)
        if (sessionId && !liveSaved && mode !== "chat") { liveSaved = true; try { (await import("../contextBuilder.js")).bindMessages(lead.id, sessionId); mergeData(lead.id, { leadLive: { sessionId, cwd: dirs[0], at: new Date().toISOString() } }); } catch { /* display only */ } }
        if (m?.type === "assistant") {
          // L2 / L18: every token of this run (fresh, cached and written input + output), shown live – not only when the turn ends
          const u = m.message?.usage ?? {};
          tokens += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
          const { lines } = activityFromSdkMessage(m, { root: dirs[0] });
          if (lines.length) recordActivity(lead.id, "lead", "claude_lead", lines[lines.length - 1], null, tokens);
        }
        if (input) {
          if (quiet) { clearTimeout(quiet); quiet = undefined; }
          if (m?.type === "system" && m.subtype === "background_tasks_changed") liveTasks = Array.isArray(m.tasks) ? m.tasks.length : 0;
        }
        if (m?.type === "result") {
          result = m;
          if (input) {
            addResult(m);
            // the step can act now (ask / plan / finish), or more turns would only fail the same way: end the session's input
            if (holder.outcome || limitHit(m.result, m.is_error ? m.result : undefined) || (m.subtype !== "success")) closeInput();
            // helpers still run in the background: their notifications start the next turn by themselves – just wait
            // 3.3.3: …and a background ci_checks: its result arrives as the next message
            else if (liveTasks > 0 || ci.busy().length) { /* wait */ }
            else {
              const nudge = async () => {
                quiet = undefined;
                if (holder.outcome || streamNudges >= LEAD_CONTINUATIONS) return closeInput();
                const at = seq;
                const n = await nextStep("stopped", String(m.result ?? ""), CONTINUE_LEAD).catch(() => ({ text: CONTINUE_LEAD } as { text?: string; wait?: boolean }));
                if (seq !== at || input.closed) return;                    // it went on by itself meanwhile
                if (n.wait) { quiet = setTimeout(() => void nudge(), LEAD_STREAM_QUIET_MS * 2); return; }
                if (!n.text) return closeInput();
                streamNudges++;
                input.push(n.text);
              };
              quiet = setTimeout(() => void nudge(), LEAD_STREAM_QUIET_MS);
            }
          }
        }
      }
    } catch (e: any) {
      return { sessionId, ...used, error: watch.reason ? `lead stopped: ${watch.reason}` : String(e?.message ?? e) };
    } finally {
      closeInput();
      if (liveInput === input) liveInput = undefined;
      if (input && liveInputs.get(lead.id) === input) liveInputs.delete(lead.id);
    }
    if (result && !input) addResult(result);
    const bad = !result || result.subtype !== "success" || result.is_error;
    return { sessionId, ...used, text: result?.result, error: bad ? String(result?.subtype ?? "no result") : undefined };
  };
  // 3.2 (Step 0): the real usage of this run – the lead AND its helpers – from the transcripts (result.usage covers the
  // lead's own turns only: KAN-127 recorded 8.49M while ~155M were read). Read before, subtract after.
  const SU = await import("../../agents/sessionUsage.js");
  const { priceUsd } = await import("../../bench/costView.js");
  const usageBefore = resume ? SU.sessionUsage(resume, dirs[0]) : undefined;
  const fromTranscripts = (run: LeadRun): LeadRun => {
    if (!run.sessionId) return run;
    try {
      const d = SU.usageDelta(run.sessionId === resume ? usageBefore : undefined, SU.sessionUsage(run.sessionId, dirs[0]));
      if (!d.calls) return run;
      const cost = d.agents.reduce((s, a) => s + (priceUsd(a.model || modelFor("large"), { input_tokens: a.freshIn, cache_read_input_tokens: a.cacheRead, cache_creation_input_tokens: a.cacheWrite, output_tokens: a.out }) ?? 0), 0);
      return { ...run, tokensIn: d.tokensIn, tokensOut: d.out, freshIn: d.freshIn, cacheRead: d.cacheRead, cacheWrite: d.cacheWrite,
        // 3.10: the price of the calls made in THIS run (lead and helpers); the session's reported total only when a price is unknown
        costUsd: ownCost && cost > 0 && d.agents.every((a) => priceUsd(a.model || modelFor("large"), { input_tokens: 1 }) != null) ? cost : Math.max(run.costUsd, cost), usage: d };
    } catch { return run; }
  };
  try {
    const { leadPrompt } = await import("../briefBudget.js");
    let run = await once(mode === "chat" ? prompt : leadPrompt(lead.id, phaseNow(), prompt, { first: !resume, sessionId: resume }), resume);
    // no outcome yet and the session can continue (ran out of turns / ended early): nudge it on, at most twice
    // L1: a lead that sent helpers off ends its turn to wait for them – keep it going (up to LEAD_CONTINUATIONS) while it
    // works; a usage limit or an error ends the run (the step reports it, "resume" continues the same session)
    let idleRetries = 0;
    let maxRetries = 0;
    let heads = headsOf(dirs);
    const fresh = () => {
      watch.stop();
      ctrl = new AbortController();
      running.set(lead.id, ctrl);
      watch = agentWatchdog(ctrl);
      // a ci_checks still running (it outlives a stopped session) keeps the new watchdog paused until it ends
      for (let i = 0; i < ci.active; i++) watch.pause();
    };
    for (let more = 0; mode !== "chat" && more < LEAD_CONTINUATIONS && !holder.outcome && !holder.keyCapStop && run.sessionId && !limitHit(run.text, run.error); more++) {
      // streaming input: the nudges already went into the open session – only a silent stop is continued here
      if (stream && !ctrl.signal.aborted) break;
      if (ctrl.signal.aborted) {
        // 3.3.3 (8 Dec, KAN-141): the time limit reached by a session that is still getting work done (new commits since it
        // started) is not a failure – the same session continues (at most twice); one with no new commit stops for the user
        if (watch.reason === "max") {
          const now = headsOf(dirs);
          if (!madeProgress(heads, now) || maxRetries >= MAX_LIMIT_CONTINUATIONS) break;
          maxRetries++;
          heads = now;
          fresh();
          logger.warn("lead reached its time limit while still committing work – continuing the same session", { lead: lead.id, round: maxRetries });
          { const n = await nextStep("max", run.text ?? "", CONTINUE_AFTER_MAX); if (!n.text && !n.wait) break; run = await once(n.text ?? CONTINUE_AFTER_MAX, run.sessionId); }
          continue;
        }
        // 2.6.6 (G): stopped for SILENCE (not by you: pause / cancel set no watchdog reason) – usually a helper waiting for
        // a background test run that was killed for lack of memory (26 Nov, KAN-90). Continue the same session once.
        if (watch.reason !== "idle" || idleRetries >= 1) break;
        idleRetries++;
        fresh();
        logger.warn("lead was silent – continuing the same session once", { lead: lead.id });
        { const n = await nextStep("idle", run.text ?? "", CONTINUE_AFTER_IDLE); if (!n.text && !n.wait) break; run = await once(n.text ?? CONTINUE_AFTER_IDLE, run.sessionId); }
        continue;
      }
      const n = await nextStep("stopped", run.text ?? "", CONTINUE_LEAD);
      if (!n.text && !n.wait) break;
      run = await once(n.text ?? CONTINUE_LEAD, run.sessionId);
    }
    if (meter) run = { ...run, costUsd: Math.max(run.costUsd, meter.costUsd) };
    if (ownCost && run.sessionId && runningTotal) try { mergeData(lead.id, { leadCostTotals: { ...(getTask(lead.id)?.data?.leadCostTotals ?? {}), [run.sessionId]: runningTotal } }); } catch { /* cost display only */ }
    return fromTranscripts(run);
  } finally {
    watch.stop();
    running.delete(lead.id);
    for (const c of testEnvCleanups) { try { c(); } catch { /* best effort */ } }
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
export async function leadTurn(ref: string, message: string, mode: Exclude<LeadMode, "work">, opts: { answerAsText?: boolean } = {}): Promise<LeadTurnResult> {
  const lead = leadOf(ref);
  if (!lead) return { ok: false, text: "", error: "no lead session for this ticket", tokens: 0, costUsd: 0 };
  if (running.has(lead.id)) return { ok: false, busy: true, text: "", error: "the lead session is working right now", tokens: 0, costUsd: 0 };
  const parts = partsOf(lead.id).filter((p) => p.worktree && fs.existsSync(p.worktree) && p.state !== "CANCELLED");
  if (!parts.length) return { ok: false, text: "", error: "the ticket's workspaces are gone (merged or cleaned)", tokens: 0, costUsd: 0 };
  const holder: { outcome?: any } = {};
  const replyRule = opts.answerAsText
    ? "Answer as plain text in your reply (it is passed on for you) – do not call send_teams."
    : "Answer with send_teams. If it asks for a change, confirm and record it with queue_change.";
  // 2.4 (T4): a chat turn knows where the ticket stands now – its PRs, the last fixes – not only what its session saw
  const header = mode === "chat"
    ? `## Message from the user in Teams\n${untrusted("teams:user", message)}\n\n${chatStatus(lead, parts)}\n\n${replyRule}`
    : `## Work on your pull request\n${v310On("builder") ? message.replace(/^#{1,2} /gm, "### ") : message}`;
  // §4: a fix days later starts from the code note (and only the files that changed), not a fresh read of the code
  const notes = mode === "fix" ? await codeNotesForResume(lead, parts) : "";
  const perPhase = perPhaseSessions();
  // 2.3: a fix job gets its OWN fresh session (the handoff + the design document's fix sections + the code note), resumed
  // only for the follow-up rounds of the same job; chat turns resume the ticket's current session (cheap, read-only)
  const fixResume = perPhase && mode === "fix" ? reusableFixSession(lead) : undefined;
  const prompt = mode === "fix" && perPhase && !fixResume
    ? await fixSessionPrompt(lead, parts, header, notes)
    : notes ? `${header}\n\n${notes}` : header;
  const resumeId = mode === "fix" && perPhase ? fixResume : lead.data.lead.sessionId;
  const run = await runLead(lead, parts, prompt, resumeId, holder, mode);
  // 2.4 (F3): a steps row with the fresh / cache split, so the cost view and the daily budget see these turns too
  const { recordUsage } = await import("../tasks.js");
  recordUsage(`lead:${mode}`, { ...run, model: modelFor("large") }, { taskId: lead.id, agent: "lead" });
  keepUsage(lead.id, run, mode);
  const now = new Date().toISOString();
  const cur = getTask(lead.id)!.data.lead ?? {};
  const fixSummary = mode === "fix" ? String(holder.outcome?.summary ?? run.text ?? "").replace(/\s+/g, " ").slice(0, 300) : "";
  const patch = mode === "fix" && perPhase
    ? { fixSessionId: run.sessionId ?? fixResume, fixAt: now, fixJobs: run.sessionId && run.sessionId !== fixResume ? 1 : (cur.fixJobs ?? 0) + 1, sessions: run.sessionId && run.sessionId !== fixResume ? [...(cur.sessions ?? []), { phase: "fix", sessionId: run.sessionId, at: now }] : cur.sessions }
    : { sessionId: run.sessionId ?? lead.data.lead.sessionId };
  const lastFixes = fixSummary ? [...(cur.lastFixes ?? []), { at: now, summary: fixSummary }].slice(-5) : cur.lastFixes;
  mergeData(lead.id, { lead: { ...cur, ...patch, ...(lastFixes ? { lastFixes } : {}), lastTurn: { mode, at: now } } });
  return { ok: !run.error || !!holder.outcome, text: run.text ?? "", outcome: holder.outcome, error: run.error, tokens: run.tokensIn + run.tokensOut, costUsd: run.costUsd };
}

/** Where the ticket stands now, for a chat turn: state, each repository's PR, the last fixes on them. */
export function chatStatus(lead: Task, parts: Pick<Task, "project_id" | "state" | "data">[]): string {
  const prs = parts.map((p) => {
    const pr = p.data?.pr ?? (p.data?.prs ?? [])[0];
    const checks = p.data?.finalChecks ? ` · final checks ${p.data.finalChecks.ok === false ? "failed" : "passed"}` : "";
    return `- ${p.project_id}: ${p.state}${pr?.url ? ` · PR ${pr.url}` : pr?.num || pr?.number ? ` · PR #${pr.num ?? pr.number}` : ""}${checks}`;
  }).join("\n");
  const fixes = (lead.data?.lead?.lastFixes ?? []).map((f: any) => `- ${String(f.at).slice(0, 16).replace("T", " ")}: ${f.summary}`).join("\n");
  return [`## Where the ticket stands now (${lead.state})`, prs, fixes ? `Last fixes on the pull requests:\n${fixes}` : ""].filter(Boolean).join("\n");
}

/** Follow-up rounds of the same fix job (final-check rounds, a second CI try) come within this time and resume its session. */
export const FIX_SESSION_REUSE_MS = 2 * 60 * 60_000;

/** The fix session to resume: the last one, when it ran within FIX_SESSION_REUSE_MS; otherwise a fresh one starts. */
export function reusableFixSession(lead: Pick<Task, "data">, now = Date.now()): string | undefined {
  const l = lead.data?.lead ?? {};
  if (!l.fixSessionId || !l.fixAt) return undefined;
  // 3.8 (F1): PR care – one standing session per open pull request: every CI failure, review comment or conflict resumes
  // the same session (it already knows the change), however much time passed. It compacts early (B1) and keeps its
  // state across compactions (B2), so it does not grow without bound. A new session starts after PR_CARE_MAX_JOBS jobs.
  if (v38On("prCare") && !l.fixSessionClosed && (l.fixJobs ?? 0) < PR_CARE_MAX_JOBS) return l.fixSessionId;
  return now - new Date(l.fixAt).getTime() < FIX_SESSION_REUSE_MS ? l.fixSessionId : undefined;
}
/** 3.8 (F1): after this many PR jobs in one standing session, the next job starts fresh (from the handoff note). */
export const PR_CARE_MAX_JOBS = 12;

/**
 * The first prompt of a fresh fix session: the job, the whole ticket (2.4), its folders, the handoff, the design sections
 * a fix needs, the team's rules and the code note.
 */
export async function fixSessionPrompt(lead: Task, parts: Pick<Task, "id" | "project_id" | "worktree" | "branch" | "data">[], header: string, notes: string): Promise<string> {
  const repos = parts.map((p) => `- ${p.project_id}: folder ${p.worktree}, branch ${p.branch}`).join("\n");
  let design = "";
  try { design = sectionsFor(lead.id, "fix"); } catch { design = ""; }
  let rules = "";
  try {
    const { rulesBlock } = await import("../../brain/conventions.js");
    rules = parts.map((p) => { const pr = getProject(p.project_id); return pr ? rulesBlock(pr, 3000) : ""; }).filter(Boolean).join("\n\n");
  } catch { rules = ""; }
  return [
    header,
    `## Ticket ${jiraKey(lead) || lead.source_ref || lead.id}: ${lead.title ?? ""}\nYou start fresh on this fix: what was asked, built and decided is below – read more only where the fix needs it (R8).\n${repos}`,
    await ticketContext(lead),
    handoffBlock(lead.id),
    design ? `## Design document (the parts a fix needs; design_doc_section for the rest)\n${v310On("builder") ? design.replace(/^#{1,2} /gm, "### ") : design}` : "",
    rules ? `## The team's rules\n${rules}` : "",
    // 3.6.0-A (gap 11): the same CI facts, machine limits and project knowledge the build session had
    (() => { try { return ciFactsBlock(parts as Task[], designFolders(design)); } catch { return ""; } })(),
    machineRule(),
    situationBlock(parts as Task[]),
    await projectKnowledge(parts as Task[], lead.id).catch(() => ""),
    notes,
  ].filter(Boolean).join("\n\n");
}

/**
 * §1 (2.1): a fix after the session finished – a failed final check, review findings, an integration problem – goes to
 * the ticket's OWN session (it knows the code it wrote), not to a fresh agent. Only for a Claude-led ticket whose
 * workspace is `wt`; otherwise, or when the session is busy or gone, the caller's usual agent does it (handled=false).
 */
export async function fixWithSession(taskId: string, wt: string | undefined, brief: string): Promise<{ handled: boolean; summary?: string; error?: string; text?: string;
  /** 3.10: only a person can settle this fix – the caller asks (through the question gate) */ asked?: Question[]; /** nothing left to try */ stuck?: string }> {
  const lead = leadOf(taskId);
  if (!lead?.data?.lead?.sessionId) return { handled: false };
  if (wt) {
    const mine = partsOf(lead.id).some((p) => p.worktree && path.resolve(p.worktree) === path.resolve(wt));
    if (!mine) return { handled: false };
  }
  // 3.10: the same failure again is not sent round unchanged – the driver says what to do differently, repairs or asks
  let text = brief;
  if (driverOn()) {
    const times = seenFailure(lead.id, brief);
    if (times > 1) {
      const parts = partsOf(lead.id).filter((p) => p.worktree);
      const facts = await driverFacts(lead.id, parts);
      const d = await decideNext({ taskId: lead.id, phase: "fix", trigger: "failure", times, failure: brief, reply: String((lead.data.lead?.lastFixes ?? []).slice(-1)[0]?.summary ?? ""), changed: "", facts, goal: driverGoal(lead, "fix") }).catch(() => undefined);
      if (d?.action === "ask") return { handled: true, asked: [{ question: d.instruction, options: [] }] };
      if (d?.action === "stuck") return { handled: false, stuck: d.instruction, error: d.instruction };
      if (d?.action === "repair") {
        const fix = await (await import("../mechanic.js")).runMechanic({ taskId: lead.id, projectId: parts[0]?.project_id ?? lead.project_id, repo: wt ?? parts[0]?.worktree ?? "", problem: d.instruction });
        if (!fix.fixed && fix.needsUser.length) return { handled: true, asked: fix.needsUser.map((n) => ({ question: n.question, why: n.why, options: n.options, mustAsk: true })) };
        text = `${brief}\n\n## The environment\n${fix.fixed ? "Repaired for you" : "Could not be repaired automatically"}: ${fix.summary.slice(0, 400)}`;
      } else if (d) text = `${brief}\n\n${driverMessage(d, facts)}`;
    }
  }
  try {
    const r = await leadTurn(taskId, text, "fix");
    if (r.outcome?.kind === "ask") return { handled: true, asked: (r.outcome.questions ?? []).map((q: any) => (typeof q === "string" ? { question: q, options: [] } : { ...q, options: q.options ?? [] })) };
    if (r.outcome?.kind === "stuck") return { handled: false, stuck: String(r.outcome.reason), error: String(r.outcome.reason) };
    if (r.busy || (!r.ok && !r.outcome)) return { handled: false, error: r.error, text: r.text };
    return { handled: true, summary: String(r.outcome?.summary ?? r.text ?? "").slice(0, 600) };
  } catch (e: any) { return { handled: false, error: String(e?.message ?? e) }; }
}

// ------------------------------------------------------------------ steps

/** 3.10: a source the plan needs is on a service that is down – look again every 10 minutes, then say so and pause. */
export const SOURCE_WAIT_MS = 10 * 60_000, SOURCE_WAITS = 12;
export function waitForSources(ctx: StepCtx, reason: string | undefined): StepResult | undefined {
  const n = Number(getTask(ctx.task.id)?.data.sourceWaits ?? 0);
  if (!reason) { if (n) ctx.save({ sourceWaits: 0 }); return undefined; }
  if (n >= SOURCE_WAITS) { ctx.save({ sourceWaits: 0 }); return { status: "pause", reason: `I waited two hours: ${reason}. Reconnect it, then reply \`resume ${ctx.task.source_ref ?? ctx.task.id}\`.` }; }
  ctx.save({ sourceWaits: n + 1 });
  return { status: "later", reason: `${reason} – I look again in 10 minutes`, retryAt: new Date(Date.now() + SOURCE_WAIT_MS).toISOString() };
}

export const CLAUDE_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  /** 3.2 (Step 7): the end of a bench run – record tokens and quality in `benchmarks`, remove its worktrees and branches. */
  async bench_collect(ctx) {
    const R = await import("../../bench/replay.js");
    const row = R.collectBench(getTask(ctx.task.id)!);
    return { status: "ok", note: `bench ${row.runId}: ${Math.round((row.tokensRead ?? 0) / 1e6 * 10) / 10}M tokens read, criteria ${row.criteriaProven}/${row.criteriaTotal}, final checks ${row.finalGreen ? "green" : "not green"}` };
  },

  /** One part per repository of the group, each with its own worktree + branch (existing prepare_workspace). */
  async claude_setup(ctx) {
    const S = await import("../steps.js");
    const { groupMembers } = await import("../routing.js");
    let lead = getTask(ctx.task.id)!;
    // 2.4 (G5): a ticket of an epic / batch builds in the repository the scope plan chose (the lead may still add one)
    const scopeRepo = lead.data.scopeNote?.repo && getProject(lead.data.scopeNote.repo) ? [String(lead.data.scopeNote.repo)] : undefined;
    const targets: string[] = lead.data.targets?.length ? lead.data.targets : scopeRepo ?? groupMembers(ctx.project).map((m: ProjectConfig) => m.id);
    // 3.6.0-A (gap 7): a repository outside the developer's "only …" rule gets no part at all
    {
      const SG = await import("../../policy/scopeGuard.js");
      const rules = SG.scopeRules(lead.id);
      const out = targets.filter((id) => SG.repoExcluded({ id }, rules, groupMembers(ctx.project)));
      if (out.length && out.length < targets.length) {
        for (let i = targets.length - 1; i >= 0; i--) if (out.includes(targets[i])) targets.splice(i, 1);
        ctx.save({ scopeSkipped: out.map((id) => ({ repo: id, why: `you said only ${rules.only}` })) });
      }
    }
    if (!lead.data.targets?.length) ctx.save({ targets });
    // 3.7 (G-30): room on disk for this ticket next to the running ones, and git present – before any workspace is made
    if (v37On("preflight", ctx.settings) && !partsOf(lead.id).length) {
      const { preflight } = await import("../preflight.js");
      const pf = preflight(targets);
      ctx.save({ preflight: { at: new Date().toISOString(), freeBytes: pf.freeBytes, needBytes: pf.needBytes, running: pf.running, problems: pf.problems } });
      if (!pf.ok) return { status: "pause", reason: `Can't start this ticket on this computer yet: ${pf.problems.join("; ")}. Then reply \`resume ${lead.source_ref ?? lead.id}\`.` };
    }
    // 3.8 (D1): each repository's proven profile – learned and proven once by the Mechanic (again only when its lock /
    // CI / Docker files change). Only what a person must do (a key, an admin install, a sign-in) becomes a question.
    if (v38On("mechanic", ctx.settings) && !lead.data.bench && !lead.data.mechanicAt) {
      const PP = await import("../../brain/projectProfile.js");
      const M = await import("../mechanic.js");
      const asks: { question: string; options: string[] }[] = [];
      for (const repo of targets) {
        const pr = getProject(repo);
        const dir = pr?.local?.path;
        if (!pr || !dir || !fs.existsSync(dir) || !PP.needsProof(repo, dir)) continue;
        recordActivity(lead.id, "mechanic", "claude_setup", `Learning how ${repo} runs on this computer`);
        const r = await M.runMechanic({ taskId: lead.id, projectId: repo, repo: dir });
        for (const n of r.needsUser) asks.push({ question: `${repo}: ${n.question}${n.why ? `\nWhy: ${n.why}` : ""}`, options: n.options });
      }
      ctx.save({ mechanicAt: new Date().toISOString() });
      if (asks.length) return { status: "need_info", context: "Getting this computer ready to run the tests", questions: asks.slice(0, 4) };
    }
    // 2.4 (L2, L3, L6): what the pipeline gathered before planning – the ticket's Figma frames, the documents it links
    // and its epic's goal – gathered ONCE here, so the lead and every later session start with it
    if (!lead.data.leadInputsAt) {
      const ask = await gatherLeadInputs(ctx, targets);
      if (ask) return ask;
      lead = getTask(lead.id)!;
    }
    const existing = partsOf(lead.id);
    const key = jiraKey(lead) || lead.source_ref || lead.id;
    void import("../contextUpdates.js").then((CU) => CU.moveJiraFor(getTask(lead.id) ?? lead, "moveOnStart")).catch(() => {});
    for (const repo of targets) {
      if (existing.some((p) => p.project_id === repo)) continue;
      if (!getProject(repo)) return { status: "fail", reason: `Repository ${repo} is no longer configured` };
      const part = createTask({
        projectId: repo, source: lead.source, sourceId: `${lead.source_id ?? lead.id}#${repo}`, sourceRef: lead.data.bench ? `${lead.source_ref}@${repo}` : `${key}@${repo}`, title: lead.title ?? undefined,
        kind: "part", role: lead.role ?? undefined, priority: lead.priority, state: "TRIAGED",
        data: { leadId: lead.id, ticket: lead.data.ticket, triage: lead.data.triage, targets, group: lead.data.group, plan: { summary: lead.title, steps: [], files: [], tests: [], risks: [] },
          // 3.6.0-A (gap 8): the criteria and the user's answers travel with the part (PR text, screenshots, report)
          requirements: lead.data.requirements, leadClarifications: lead.data.clarifications ?? [], agreedRequirements: lead.data.agreedRequirements, request: lead.data.request,
          ...(lead.data.bench ? { bench: lead.data.bench } : {}) },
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
    // 3.8 (C2): answers to questions marked project-wide are kept for every later ticket of the project
    try { (await import("../askLadder.js")).rememberProjectAnswers(lead.id); } catch { /* best effort */ }
    // 3.10: what does this ticket depend on? – before the first message (again when the ticket text changed while planning)
    if (!state.phase || state.phase === "plan") {
      await (await import("../contextNeeds.js")).scout(ctx, lead.id);
      lead = getTask(lead.id)!;
      const down = await (await import("../sourceLedger.js")).sourcesDown(lead).catch(() => []);
      const w = waitForSources(ctx, down.length ? `${[...new Set(down.map((d) => d.provider))].join(" and ")} cannot be reached; the plan needs ${down.map((d) => d.label).join(", ")}` : undefined);
      if (w) return w;
    }
    if (state.sessionId) {
      const r = resumePrompt(lead, seen, parts);
      const notes = await codeNotesForResume(lead, parts);           // §4: the code note, not a re-read
      prompt = notes ? `${r.text}\n\n${notes}` : r.text;
      nextSeen = r.seen;
      // L2: the plan was just approved – the ticket is building from now on (the dashboard shows it before the turn ends)
      if (r.seen.plan && r.seen.plan !== seen.plan) {
        // 2.4 (L4, G3): the approved plan's criteria and contract for the rest of the plugin; its files for the overlap check
        const wait = await afterPlanApproved(ctx, lead, parts);
        if (wait) return wait;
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
      prompt = `${briefOf(lead, parts, await ticketContext(lead))}\n\n${await projectKnowledge(parts, lead.id)}`;
      try { (await import("../contextUpdates.js")).takeContextUpdates(lead.id); } catch { /* the brief already has the current ticket */ }
      nextSeen = { clar: (lead.data.clarifications ?? []).length, feedback: (lead.data.feedback ?? []).length }; }

    // 3.2 (bench): a bench run answers its own questions (recorded answers first, else the recommended option) – a few more rounds
    const maxRounds = lead.data.bench ? 6 : 3;
    for (let round = 0; round < maxRounds; round++) {
      const holder: { outcome?: any; keyCapStop?: boolean } = {};
      const before = state.sessionId;
      const MA = await import("../../core/modelAccess.js");
      // 3.9.1 (C5): before each new turn on a key – the cap reached meanwhile sends it back to the login (pause)
      const keyUntil = MA.activeKeyUntil();
      if (keyUntil && MA.endKeyForCap()) return { status: "later", reason: `API key daily cap reached – I carry on by myself at ${keyUntil.slice(11, 16)} UTC when the Claude login resets (same session)`, retryAt: keyUntil };
      const onKey = !!keyUntil;
      const run = await leadRunner(lead, parts, prompt, state.sessionId, holder);
      if (onKey) await MA.noteKeySpend(run.costUsd).catch(() => {});
      if (run.sessionId) state.sessionId = run.sessionId;
      // a new session (the first one, or a fresh one for a new phase) is listed for the dashboard and "resume"
      if (run.sessionId && run.sessionId !== before) state.sessions = [...(state.sessions ?? []), { phase: state.phase === "build" ? "build" : "plan", sessionId: run.sessionId, at: new Date().toISOString() }];
      ctx.usage.tokensIn += run.tokensIn; ctx.usage.tokensOut += run.tokensOut; ctx.usage.cost += run.costUsd;
      // 2.4 (F2): keep the fresh / cache split – cache reads cost a tenth and must not count as fresh input
      ctx.usage.freshIn = (ctx.usage.freshIn ?? 0) + (run.freshIn ?? 0);
      ctx.usage.cacheRead = (ctx.usage.cacheRead ?? 0) + (run.cacheRead ?? 0);
      ctx.usage.cacheWrite = (ctx.usage.cacheWrite ?? 0) + (run.cacheWrite ?? 0);
      if (!ctx.usage.agents.includes("lead")) ctx.usage.agents.push("lead");
      ctx.usage.model = modelFor("large");
      // the scheduler treats the lead as heavy (tests, builds) only once the plan is approved – bug #10
      // keep what report_progress saved during the turn (livePhase / livePct / liveAt) – the turn's state must not erase it
      const live = (({ livePhase, livePct, liveAt }) => ({ livePhase, livePct, liveAt }))(getTask(lead.id)?.data.lead ?? {});
      keepUsage(lead.id, run, state.phase === "build" ? "build" : "plan");
      const keptUsage = getTask(lead.id)?.data.lead?.usage;
      ctx.save({ lead: { ...state, ...live, ...(keptUsage ? { usage: keptUsage } : {}), seen: nextSeen, phase: nextSeen.plan || state.phase === "build" ? "build" : "plan", turns: (state.turns ?? 0) + 1, lastAt: new Date().toISOString() } });
      const o = holder.outcome;
      // 3.9.1 (C5 in flight): the session was stopped at the key's daily cap – wait for the login's reset (same session)
      if (!o && holder.keyCapStop) {
        if (keyUntil) MA.endKeyForCap();
        const retryAt = keyUntil ?? usageResetAt("");
        return { status: "later", reason: `API key daily cap reached – I carry on by myself at ${retryAt.slice(11, 16)} UTC when the Claude login resets (same session, nothing is lost)`, retryAt };
      }
      // 2.4 (G4): a usage limit is waited out – the same session resumes by itself at the reset time
      if (!o && limitHit(run.text, run.error)) {
        const retryAt = usageResetAt(`${run.text ?? ""} ${run.error ?? ""}`);
        // 3.9 (C2): with workflow.v39.limitFallback "api-key" the same session goes on with a labelled key until the reset.
        // 3.9.1: only the CLI's own usage-limit wording switches to a (paid) key – "rate limit" text (a test, an API's
        // 429) never does (the same strict check the kernel path uses)
        if (usageLimitText(run.text, run.error) && (await MA.switchToKey(retryAt)).ok) { round--; continue; }
        return { status: "later", reason: `Claude usage limit reached – I carry on by myself at ${retryAt.slice(11, 16)} UTC (same session, nothing is lost)`, retryAt };
      }
      // 3.10: nothing left to try, or it kept stopping – a pause that says what is in the way, not a crash
      if (o?.kind === "stuck") return { status: "pause", reason: `${String(o.reason)} Reply with what to do, or \`resume ${lead.source_ref ?? lead.id}\` to let me try again.` };
      if (!o && driverOn() && !run.error) return { status: "pause", reason: `I stopped ${LEAD_CONTINUATIONS} times without getting further. The last thing I said: ${truncate(String(run.text ?? "").replace(/\s+/g, " "), 300)} Reply \`resume ${lead.source_ref ?? lead.id}\` to continue the same session.` };
      if (!o) return { status: "fail", reason: `The lead session stopped without asking, planning or finishing${run.error ? `: ${run.error}` : ""}. Say "resume ${lead.source_ref}" to continue the same session.` };
      const asked = o.kind === "ask" ? (o.questions ?? []).map((q: any) => (typeof q === "string" ? { question: q, options: [] } : { ...q, options: q.options ?? [] })) : [];
      if (o.kind === "ask" && lead.data.bench) {
        const { benchAnswers } = await import("../../bench/replay.js");
        const answers = benchAnswers(asked, lead.data.bench.answers ?? []);
        mergeData(lead.id, { clarifications: [...(getTask(lead.id)!.data.clarifications ?? []), ...answers.map((a) => ({ questions: [a.question], answer: a.answer, reply: a.answer, by: "bench", at: new Date().toISOString() }))],
          bench: { ...getTask(lead.id)!.data.bench, asked: (getTask(lead.id)!.data.bench?.asked ?? 0) + asked.length } });
        lead = getTask(lead.id)!;
        const r = resumePrompt(lead, nextSeen, parts);
        prompt = r.text; nextSeen = r.seen;
        continue;
      }
      if (o.kind === "ask") return { status: "need_info", questions: asked };
      if (o.kind === "wait") return waitForSources(ctx, String(o.reason))!;
      if (o.kind === "finish") {
        // 3.1: what could not be fetched and what was flagged as a gap go to the PR text and the report with the session's gaps
        const fresh = getTask(lead.id)!.data;
        const extraGaps = [...missingLines(fresh).map((m) => `Built without: ${m}`), ...situationLines({ situations: (fresh.situations ?? []).filter((x: any) => x.gap) })];
        const gaps = [...(o.gaps ?? []), ...extraGaps.filter((g) => !(o.gaps ?? []).includes(g))];
        ctx.save({ leadResult: { summary: o.summary, criteria: o.criteria ?? [], gaps }, criteriaEvidence: o.criteria ?? [], plan: { ...(lead.data.plan ?? {}), summary: lead.data.plan?.summary ?? o.summary } });
        return { status: "ok", note: o.summary ? String(o.summary).slice(0, 140) : "lead finished" };
      }
      // plan: the existing plan gate decides (your rules, auto mode, notices) and sends it to Teams
      ctx.save({ plan: { summary: o.summary, steps: [], files: filesFromDesign((await import("../../knowledge/designDoc.js")).readDoc(lead.id)?.sections["Files to change and why"] ?? ""), tests: [], risks: [], text: o.plan }, planAt: new Date().toISOString() });
      await designToRequirements(getTask(lead.id)!);   // the plan message shows "Done when" (2.4)
      lead = getTask(lead.id)!;
      const gate = await S.STEPS.plan_gate({ ...ctx, task: lead });
      if (gate.status !== "ok") return gate;
      // no approval needed (your rule / auto mode): build now – in a fresh session (2.3) or the same one ("single")
      { const wait = await afterPlanApproved(ctx, getTask(lead.id)!, parts); if (wait) return wait; }
      const r = resumePrompt(getTask(lead.id)!, nextSeen, parts);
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
    return { status: "fail", reason: lead.data.bench ? "The bench run kept asking or re-planning without finishing" : "The lead kept re-planning without finishing" };
  },

  /** Hand the built repositories back to the pipeline's checks: prepublish (rebase, scans, lint, full tests) + PR text. */
  async claude_handback(ctx) {
    const S = await import("../steps.js");
    const lead = getTask(ctx.task.id)!;
    const sent: string[] = lead.data.handback?.sent ?? [];
    const fresh = !lead.data.handback || lead.data.handback.leadTurn !== lead.data.lead?.turns;
    if (fresh) {
      const ids: string[] = [];
      let kept = 0;
      for (const p of partsOf(lead.id).filter((x) => x.state === "PART_READY" && x.worktree)) {
        const dirty = G.git(p.worktree!, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;
        const changed = G.changedFiles(p.worktree!, p.data.baseSha ?? "HEAD").length > 0 || dirty;
        if (!changed) { transition(p.id, "DONE", "no changes in this repository"); continue; }
        // 2.5 (B4): this turn did not touch this repository – its final checks and PR text still hold (same commit, clean)
        const fc = p.data.finalChecks;
        if (fc?.passed && fc.head && !dirty && G.headSha(p.worktree!) === fc.head && p.data.report?.body) { kept++; continue; }
        updateTask(p.id, { playbook: CLAUDE_PART_FINISH, step_index: 0, run_no: p.run_no + 1 });
        transition(p.id, "QUEUED", "lead finished – final checks");
        // the part's workspace job still waits at part_ready: close it, so the kernel starts a fresh job on the
        // final-checks recipe (21 Nov, KAN-79: the parts sat QUEUED behind their old waiting job)
        try { (await import("../../kernel/runner.js")).stopItemJobs(p.id, "replaced by the final checks"); } catch { /* engine v1: no jobs */ }
        ids.push(p.id);
      }
      ctx.save({ handback: { leadTurn: lead.data.lead?.turns, sent: ids } });
      if (!ids.length && !kept) return { status: "fail", reason: "The lead finished but no repository has changes" };
    }
    void sent;
    return S.superviseParts(ctx);
  },
};

/** A rejected plan / PR on a dev-claude ticket: back to the lead (same session) with your feedback. */
export function claudeRejectStep(): number {
  return Math.max(0, stepIndex(getPlaybook(CLAUDE_PLAYBOOK), "claude_lead"));
}
