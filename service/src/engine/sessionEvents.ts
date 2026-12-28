import fs from "node:fs";
import path from "node:path";
import { db } from "../core/db.js";
import { paths } from "../core/paths.js";
import { nowIso } from "../core/util.js";
import { v38On } from "../core/config.js";

/** 3.8 (A3): what one Claude session was given and did – the context audit of a ticket. */
export type SessionEventKind = "brief_sent" | "skill_loaded" | "source_read" | "source_skip" | "tool_cleared" | "compacted"
  | "helper_report" | "fix_reported" | "finding_reopened" | "judge" | "mechanic" | "question_reused"
  // 3.9.4 (B6): the brain note ids that went into a brief (ref = project, detail = comma-separated ids)
  | "brain_notes";

export interface SessionEvent { id: number; task_id: string; session_id: string | null; phase: string | null; kind: SessionEventKind;
  ref: string | null; detail: string | null; tokens: number | null; at: string }

export function recordEvent(taskId: string, kind: SessionEventKind, e: { ref?: string; detail?: string; phase?: string; sessionId?: string; tokens?: number } = {}): void {
  try {
    db().prepare("INSERT INTO session_events (task_id, session_id, phase, kind, ref, detail, tokens, at) VALUES (?,?,?,?,?,?,?,?)")
      .run(taskId, e.sessionId ?? null, e.phase ?? null, kind, e.ref ?? null, e.detail ?? null, e.tokens ?? null, nowIso());
  } catch { /* an audit row never stops the work */ }
}

export function eventsOf(taskId: string, kind?: SessionEventKind): SessionEvent[] {
  return (kind
    ? db().prepare("SELECT * FROM session_events WHERE task_id=? AND kind=? ORDER BY id").all(taskId, kind)
    : db().prepare("SELECT * FROM session_events WHERE task_id=? ORDER BY id").all(taskId)) as unknown as SessionEvent[];
}

/** Skills loaded by a task's sessions (optionally since a phase began). */
export function skillsLoaded(taskId: string): Set<string> {
  return new Set(eventsOf(taskId, "skill_loaded").map((e) => normSkill(e.ref ?? "")));
}
export function normSkill(name: string): string {
  return name.replace(/^.*:/, "").trim().toLowerCase();
}

/** Rough token estimate (4 chars a token) – used for budgets and the audit, not billing. */
export function estTokens(text: string): number { return Math.ceil((text ?? "").length / 4); }

/** 3.8 (A3): every prompt sent to a lead session is kept as a file, so you can read exactly what Claude was told. */
export function savePrompt(taskId: string, phase: string, text: string, sessionId?: string): string | undefined {
  if (!v38On("contextAudit")) return undefined;
  try {
    const dir = path.join(paths.home(), "items", taskId, "context", "prompts");
    fs.mkdirSync(dir, { recursive: true });
    const n = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length + 1;
    const file = path.join(dir, `${String(n).padStart(2, "0")}-${phase.replace(/[^a-z0-9-]/gi, "_")}.md`);
    fs.writeFileSync(file, text);
    recordEvent(taskId, "brief_sent", { ref: path.basename(file), phase, sessionId, tokens: estTokens(text) });
    return file;
  } catch { return undefined; }
}

/** The audit as one object: for the dashboard Context tab and `aiw explain --context`. */
export function contextAudit(taskId: string): { prompts: { file: string; phase: string | null; tokens: number | null; at: string }[];
  skills: { skill: string; phase: string | null; at: string }[]; sourcesRead: string[]; sourcesSkipped: { ref: string; why: string }[];
  cleared: number; compactions: number; helperReports: { ref: string; tokens: number | null }[]; reopened: number;
  brainNotes: { project: string; ids: string[]; at: string }[] } {
  const ev = eventsOf(taskId);
  return {
    prompts: ev.filter((e) => e.kind === "brief_sent").map((e) => ({ file: e.ref ?? "", phase: e.phase, tokens: e.tokens, at: e.at })),
    skills: ev.filter((e) => e.kind === "skill_loaded").map((e) => ({ skill: e.ref ?? "", phase: e.phase, at: e.at })),
    sourcesRead: [...new Set(ev.filter((e) => e.kind === "source_read").map((e) => e.ref ?? ""))],
    sourcesSkipped: ev.filter((e) => e.kind === "source_skip").map((e) => ({ ref: e.ref ?? "", why: e.detail ?? "" })),
    cleared: ev.filter((e) => e.kind === "tool_cleared").length,
    compactions: ev.filter((e) => e.kind === "compacted").length,
    helperReports: ev.filter((e) => e.kind === "helper_report").map((e) => ({ ref: e.ref ?? "", tokens: e.tokens })),
    reopened: ev.filter((e) => e.kind === "finding_reopened").length,
    brainNotes: ev.filter((e) => e.kind === "brain_notes").map((e) => ({ project: e.ref ?? "", ids: String(e.detail ?? "").split(",").filter(Boolean), at: e.at })),
  };
}
