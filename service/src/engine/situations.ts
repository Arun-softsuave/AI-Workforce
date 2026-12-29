import { truncate, sha256 } from "../core/util.js";
import { audit, db, getMeta, setMeta } from "../core/db.js";
import { getProject, judgmentOn, loadSettings, v310On, type Settings } from "../core/config.js";
import { getTask, mergeData, partsOf, type Task } from "./tasks.js";
import { untrusted } from "../agents/runner.js";

/**
 * 3.1 (B): Claude flags situations the fixed stages don't fit.
 *  B1 – inside the lead session: flag_situation with one move from a fixed list; code checks it and acts.
 *  B2 – outside it: before a step's pause or failure is sent with the code's fixed text, the situation reader reads it
 *       and proposes keep / retry_once / ask_user; code checks the move (never an approval, a push, or a check passed).
 * settings.judgment.situations = false turns both off (today's behaviour).
 */

// ------------------------------------------------------------------ B1: the lead's flag_situation

export const FLAG_MOVES = ["skip_screenshots", "no_tests_possible", "needs_user", "stop_ticket", "note"] as const;
export type FlagMove = typeof FLAG_MOVES[number];

export interface FlagRequest { what: string; why?: string; move: string; options?: string[] }
export type FlagOutcome =
  | { kind: "reply"; reply: string }
  | { kind: "ask"; question: { question: string; options: string[]; mustAsk?: boolean }; reply: string };

const SECRET = /(sk-|ghp_|github_pat_|xox[bp]-|AKIA)[A-Za-z0-9_-]{8,}|password\s*[:=]/i;

/** Lines for the plan message, the report and the PR: what the lead flagged (notes and gaps). */
export function situationLines(data: Record<string, any>): string[] {
  const xs: any[] = Array.isArray(data?.situations) ? data.situations : [];
  return xs.filter((s) => s.move !== "needs_user" && s.move !== "stop_ticket").map((s) => `${s.what}${s.why ? ` – ${s.why}` : ""}`);
}

/** Handle one flag_situation call for a ticket. Unknown moves are refused; risky ones become a question to you. */
export async function handleFlag(taskId: string, req: FlagRequest, isFrontend?: (projectId: string) => boolean): Promise<FlagOutcome> {
  const what = String(req.what ?? "").trim();
  const why = String(req.why ?? "").trim();
  const move = String(req.move ?? "").trim() as FlagMove;
  if (!what) return { kind: "reply", reply: "flag_situation needs what happened. Nothing was recorded." };
  if (!(FLAG_MOVES as readonly string[]).includes(move)) return { kind: "reply", reply: `Unknown move "${req.move}". Use one of: ${FLAG_MOVES.join(", ")}. Nothing was recorded.` };
  if (SECRET.test(`${what} ${why}`)) return { kind: "reply", reply: "Not recorded: the text looks like it contains a secret." };
  const t = getTask(taskId);
  if (!t) return { kind: "reply", reply: "No ticket." };
  const ref = t.source_ref ?? t.id;
  const record = (extra: Record<string, unknown> = {}) => {
    const cur = getTask(t.id)!;
    mergeData(t.id, { situations: [...(Array.isArray(cur.data.situations) ? cur.data.situations : []), { what, why: why || undefined, move, at: new Date().toISOString(), ...extra }].slice(-20) });
    try { audit("claude_lead", "situation.flagged", t.id, { move, what: truncate(what, 160), why: truncate(why, 200), ...extra }); } catch { /* best effort */ }
  };
  const options = (Array.isArray(req.options) ? req.options : []).map((o) => String(o ?? "").trim()).filter(Boolean).slice(0, 4);

  if (move === "note") {
    record();
    try { const { recordActivity } = await import("../live/activity.js"); recordActivity(t.id, "lead", "claude_lead", `Note: ${truncate(what, 140)}`); } catch { /* best effort */ }
    return { kind: "reply", reply: "Noted – shown on the dashboard and in the plan message. Carry on." };
  }
  if (move === "no_tests_possible") {
    // a gap, never a pass: the final check still runs the repository's CI jobs
    record({ gap: true });
    return { kind: "reply", reply: "Recorded as a gap (shown in the plan, the report and the PR). The final checks still run the repository's CI jobs – nothing is marked as passed. Carry on." };
  }
  if (move === "skip_screenshots") {
    const parts = partsOf(t.id);
    const front = parts.filter((p) => { try { const pr = getProject(p.project_id); return !!pr && (isFrontend ? isFrontend(p.project_id) : false); } catch { return false; } });
    if (front.length) {
      // a frontend repository: the screenshots go in the report and the PR – only you can waive them
      record({ asked: true });
      return { kind: "ask", question: { question: `Skip the screenshots for ${ref}? ${what}${why ? ` (${why})` : ""}`, options: ["Take them", "Skip them"], mustAsk: true },
        reply: "The screenshots belong to a frontend repository – the question is recorded for the user. End your turn now; you will be resumed with the answer." };
    }
    for (const x of [t, ...parts]) mergeData(x.id, { screenshotsMode: "skip", screenshotsWaived: { by: "lead", why: what, at: new Date().toISOString() } });
    record();
    return { kind: "reply", reply: `Screenshots skipped for ${ref} (the reason goes in the PR and the report). Carry on.` };
  }
  if (move === "needs_user") {
    record();
    return { kind: "ask", question: { question: `${what}${why ? ` – ${why}` : ""}`, options }, reply: "The question is recorded for the user. End your turn now; you will be resumed with the answer." };
  }
  // stop_ticket: asked, never done alone
  record({ asked: true });
  return { kind: "ask", question: { question: `Stop ${ref}? ${what}${why ? ` (${why})` : ""}`, options: ["Continue", "Stop it"], mustAsk: true },
    reply: "The question is recorded for the user. End your turn now. When you are resumed: if the answer is to stop, change no code and call finish with a summary that starts with \"Stopped:\" and the reason; otherwise carry on." };
}

// ------------------------------------------------------------------ B2: reading a pause or failure

export interface SituationInput {
  item: Pick<Task, "id" | "source_ref" | "state" | "data" | "kind" | "project_id">;
  jobId: string; jobData: Record<string, any>;
  step: string; steps: string[]; idx: number;
  status: "pause" | "fail"; reason: string; waitsFor?: string;
  /** an effector step (checkpointed: prepublish, publish…) – read, never retried */
  noRetry?: boolean;
}
export interface SituationReading { cause: string; move: "keep" | "retry_once" | "ask_user" | "repair"; question?: string; options?: string[]; confidence: string; evidence: string }
export type SituationDecision =
  | { kind: "keep"; reason: string }                                 // today's pause / failure (reason may carry the cause)
  | { kind: "retry"; reason: string; retryAt: string }               // run the same step again once
  | { kind: "ask"; reason: string };                                 // a pause whose message is Claude's question

/** Tests script the reading (the mock model never reads situations – existing tests keep today's texts). */
let testRun: ((prompt: string) => Promise<any>) | undefined;
export function setSituationReaderForTests(fn: ((prompt: string) => Promise<any>) | undefined): void { testRun = fn; }
let repairRun: ((o: { taskId: string; projectId: string; repo: string; problem: string }) => Promise<import("./mechanic.js").MechanicResult>) | undefined;
export function setSituationRepairForTests(fn: typeof repairRun): void { repairRun = fn; }
/** The model call to use: the test script, none with the mock model, else the real one. */
export function situationRunner(s: Settings, real: (prompt: string) => Promise<any>): ((prompt: string) => Promise<any>) | undefined {
  if (testRun) return testRun;
  return s.models?.provider === "mock" ? undefined : real;
}

/** Steps that act outside (approvals, PRs, pushes): never retried by the reader. */
export const NEVER_RETRY = /^(request_approval|publish|publish_parts|push|merge|ticket_report|record_memory|plan_gate)/;
export const RETRY_DELAY_MS = 60_000;

/** Pauses that already wait for something specific (they resume by themselves) or already ask you a question. */
export function readerSkips(i: Pick<SituationInput, "status" | "reason" | "waitsFor">): boolean {
  if (i.status === "fail") return false;
  if (i.waitsFor && i.waitsFor !== "user") return true;
  return /\?\s*$|\?\s*\n|Reply[: ]/.test(i.reason);
}

/** What the reader sees (built from the database – no secrets: reasons, step rows and audit actions only). */
export function situationPrompt(i: SituationInput): string {
  const rows = (() => {
    try {
      return (db().prepare("SELECT name, status, error FROM steps WHERE task_id=? ORDER BY id DESC LIMIT 10").all(i.item.id) as any[])
        .reverse().map((r) => `- ${r.name}: ${r.status}${r.error ? ` – ${truncate(String(r.error).replace(/\s+/g, " "), 160)}` : ""}`).join("\n");
    } catch { return ""; }
  })();
  const events = (() => {
    try {
      return (db().prepare("SELECT ts, action, details FROM audit_log WHERE target=? ORDER BY id DESC LIMIT 12").all(i.item.id) as any[])
        .reverse().map((r) => `- ${String(r.ts).slice(11, 16)} ${r.action}${r.details ? ` ${truncate(String(r.details), 140)}` : ""}`).join("\n");
    } catch { return ""; }
  })();
  const d = i.item.data ?? {};
  const fc = d.finalChecks ? `passed: ${!!d.finalChecks.passed}${d.finalChecks.failed?.length ? `, failed: ${d.finalChecks.failed.map((f: any) => f.job ?? f.name ?? f).slice(0, 5).join(", ")}` : ""}` : "not run yet";
  const approach = (() => { try { return String(d.plan?.summary ?? "").slice(0, 600); } catch { return ""; } })();
  return [
    `## What happened\nStep "${i.step}" (${i.idx + 1} of ${i.steps.length}) ${i.status === "fail" ? "FAILED" : "PAUSED"} on ${i.item.source_ref ?? i.item.id} (${i.item.kind}, ${i.item.project_id}).`,
    `## The pipeline's reason (data)\n${untrusted("step-reason", truncate(i.reason, 3000))}`,
    `## The steps of this flow\n${i.steps.map((s, n) => `${n === i.idx ? "→ " : ""}${s}`).join(", ")}`,
    rows ? `## Last step runs\n${rows}` : "",
    events ? `## Recent events\n${events}` : "",
    `## State\nItem state: ${i.item.state}. Final checks: ${fc}.${d.blocked?.why ? ` Blocked: ${truncate(String(d.blocked.why), 200)}.` : ""}${(i.jobData?.situationRetries ?? {})[i.step] ? " This step was already retried once after a reading." : ""}`,
    approach ? `## The plan in short\n${approach}` : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * Read a pause / failure and decide. Never throws; any problem keeps today's text. `run` is the model call (the step's
 * agent runner) – returns the reading's data or undefined.
 */
export async function decideSituation(i: SituationInput, run: (prompt: string) => Promise<any>, s: Settings = loadSettings()): Promise<SituationDecision> {
  const keep: SituationDecision = { kind: "keep", reason: i.reason };
  if (!judgmentOn("situations", s) || readerSkips(i)) return keep;
  const key = `situation:${i.item.id}:${i.step}:${sha256(i.reason).slice(0, 16)}:${(i.jobData?.situationRetries ?? {})[i.step] ?? 0}`;
  let v: any;
  const cached = getMeta(key);
  if (cached) { try { v = JSON.parse(cached); } catch { v = undefined; } }
  if (!v) {
    try { v = await run(situationPrompt(i)); } catch { return keep; }
    if (!v || typeof v !== "object" || !v.move) return keep;
    try { setMeta(key, JSON.stringify(v)); } catch { /* cache is best effort */ }
    try { audit("service", "situation.read", i.item.id, { step: i.step, status: i.status, move: v.move, confidence: v.confidence, cause: truncate(String(v.cause ?? ""), 300), evidence: truncate(String(v.evidence ?? ""), 300) }); } catch { /* best effort */ }
  }
  const r = v as SituationReading;
  const high = r.confidence === "high" && !!String(r.evidence ?? "").trim();
  const cause = truncate(String(r.cause ?? "").trim(), 400);
  if (!high || !cause) return keep;
  if (r.move === "retry_once") {
    const tried = (i.jobData?.situationRetries ?? {})[i.step] ?? 0;
    if (tried < 1 && !i.noRetry && !NEVER_RETRY.test(i.step)) return { kind: "retry", reason: `Trying ${i.step.replace(/_/g, " ")} once more: ${cause}`, retryAt: new Date(Date.now() + RETRY_DELAY_MS).toISOString() };
  }
  // 3.10: a computer / tool problem is repaired and the step runs again; you hear of it only when a person must act
  if (r.move === "repair" && String(r.question ?? "").trim() && v310On("driver", s) && !i.noRetry && !NEVER_RETRY.test(i.step) && !((i.jobData?.situationRetries ?? {})[i.step])) {
    try {
      const t = getTask(i.item.id), part = partsOf(i.item.id).find((p) => p.worktree);
      const o = { taskId: i.item.id, projectId: part?.project_id ?? i.item.project_id, repo: part?.worktree ?? t?.worktree ?? getProject(i.item.project_id)?.local?.path ?? "", problem: `${i.reason}\n\nTo repair: ${r.question}`.slice(0, 6000) };
      const m = repairRun ? await repairRun(o) : await (await import("./mechanic.js")).runMechanic(o);
      if (m.fixed) return { kind: "retry", reason: `Repaired on this computer (${truncate(m.summary, 200)}) – trying ${i.step.replace(/_/g, " ")} once more`, retryAt: new Date(Date.now() + 1000).toISOString() };
      const n = m.needsUser[0];
      if (n) return { kind: "ask", reason: `${i.reason}\n\nIn plain words: ${cause}\n${truncate(n.question, 400)}${n.options?.length ? `\nReply: ${n.options.join(" / ")}` : ""}` };
    } catch { /* today's handling */ }
  }
  if (r.move === "ask_user" && String(r.question ?? "").trim()) {
    const opts = (Array.isArray(r.options) ? r.options : []).map((o) => String(o ?? "").trim()).filter(Boolean).slice(0, 4);
    // the pipeline's own text stays first (titles and replies key on it); the reading and the question follow
    return { kind: "ask", reason: `${i.reason}\n\nIn plain words: ${cause}\n${truncate(String(r.question).trim(), 400)}${opts.length ? `\nReply: ${opts.join(" / ")}` : ""}` };
  }
  // keep, or a move code refused: today's handling, with the cause in plain words added
  return { kind: "keep", reason: `${i.reason}\n\nIn plain words: ${cause}` };
}
