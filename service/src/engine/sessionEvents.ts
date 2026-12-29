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
  | "brain_notes"
  // 3.10: a question the gate judged; a message to the session with its blocks and why; what the driver chose; a needed source
  | "ask_gate" | "message" | "driver" | "scout" | "first_call"
  // 3.10.1: which design was chosen and why
  | "design";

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

/** 3.10 (part 7): in order, everything Claude was told, asked for and decided for – with the reason. */
export interface TimelineRow { at: string; kind: "message" | "driver" | "question" | "scout" | "design" | "first_call"; title: string; detail: string[]; tokens?: number; file?: string }
export function contextTimeline(taskId: string): TimelineRow[] {
  const out: TimelineRow[] = [];
  for (const e of eventsOf(taskId)) {
    let d: any; try { d = JSON.parse(e.detail ?? "{}"); } catch { continue; }
    if (e.kind === "message") {
      const b = (Array.isArray(d.blocks) ? d.blocks : []) as { heading: string; kind: string; as: string; tokens: number }[];
      const name = (h: string) => h.replace(/^#+\s*/, "").slice(0, 90);
      const of = (f: (x: typeof b[number]) => boolean) => b.filter(f).map((x) => `${name(x.heading)} (~${x.tokens})`).join(", ");
      out.push({ at: e.at, kind: "message", title: `Told Claude (${e.phase ?? ""}): ${d.why ?? ""}`, tokens: e.tokens ?? undefined, file: e.ref ?? undefined, detail: [
        d.text ? String(d.text).slice(0, 600) : "",
        of((x) => x.kind === "must") && `Must know, word for word: ${of((x) => x.kind === "must")}`, of((x) => x.kind === "state" || x.kind === "instructions") && `State: ${of((x) => x.kind === "state" || x.kind === "instructions")}`,
        of((x) => x.as === "link") && `As a link only: ${of((x) => x.as === "link")}`, of((x) => x.kind === "event") && `New: ${of((x) => x.kind === "event")}`,
        d.unchanged?.length ? `Not repeated (Claude already has it): ${d.unchanged.map(name).join(", ")}` : ""].filter(Boolean) as string[] });
    } else if (e.kind === "driver") out.push({ at: e.at, kind: "driver", title: `Next step chosen: ${String(e.ref ?? "").replace(/_/g, " ")}${d.times > 1 ? ` (same failure ${d.times}×)` : ""}`, detail: [d.instruction, d.reason && `Why: ${d.reason}`].filter(Boolean) });
    else if (e.kind === "ask_gate") out.push({ at: e.at, kind: "question", title: ({ answered: "Question answered without you", repair: "Question avoided: repaired", decide: "Small choice made for you", ask: "Question sent to you" } as Record<string, string>)[e.ref ?? ""] ?? "Question", detail: [d.question, d.answer && `→ ${d.answer}`, d.source && `Source: ${d.source}`, d.reason && `Why: ${d.reason}`].filter(Boolean) });
    else if (e.kind === "design") out.push({ at: e.at, kind: "design", title: `Design: ${e.ref ?? ""}`, detail: [d.why, ...(d.frames ?? [])].filter(Boolean) });
    else if (e.kind === "scout" && Array.isArray(d)) out.push({ at: e.at, kind: "scout", title: e.ref === "added" ? "Claude found another source it needs" : "What this ticket depends on", detail: d.length ? d.map((n: any) => `${n.level}: ${n.id} – ${n.why}`) : [e.ref === "failed" ? "could not be worked out – the ticket's own links are required" : "nothing beyond the ticket's own links"] });
    else if (e.kind === "first_call") out.push({ at: e.at, kind: "first_call", title: `Session started (${e.phase ?? ""})`, detail: [`${d.tools} tools, ${d.skills} skills, ${d.helpers} helpers listed`] });
  }
  return out;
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
