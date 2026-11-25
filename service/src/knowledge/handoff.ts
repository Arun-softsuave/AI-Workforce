import fs from "node:fs";
import path from "node:path";
import { aiwHome, ensureDir } from "../core/paths.js";

/**
 * The ticket's handoff note (Navex "one task per context"): at the end of a phase the lead writes ONLY what the next
 * phase cannot derive from the design document, the code and git – decisions not written down yet, what was tried and
 * rejected (with why), constraints it will hit, where the work stopped. The next phase starts a FRESH session from the
 * design document + this note, instead of resuming one ever-growing conversation that every turn re-reads.
 *
 * Lives at <AIW_HOME>/items/<itemId>/handoff.md beside the design document, newest entry first, kept short.
 * Short-term only: project facts go to the Brain (brain_note), never here; the note is removed when the ticket is done.
 */
export const HANDOFF_MAX_CHARS = 1500;
/** The whole file stays small: older entries are dropped first. */
export const HANDOFF_FILE_MAX_CHARS = 4000;

export type HandoffPhase = "plan" | "build" | "fix";
export interface HandoffEntry { phase: HandoffPhase; at: string; text: string }

function safeItemId(itemId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,120}$/.test(itemId) || itemId.includes("..")) throw new Error(`Invalid item id: ${itemId}`);
  return itemId;
}

export function handoffPath(itemId: string): string {
  return path.join(aiwHome(), "items", safeItemId(itemId), "handoff.md");
}

const HEAD = /^### (plan|build|fix) · (\S+)$/;

function parse(text: string): HandoffEntry[] {
  const out: HandoffEntry[] = [];
  let cur: HandoffEntry | undefined;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = HEAD.exec(line);
    if (m) { if (cur) out.push(cur); cur = { phase: m[1] as HandoffPhase, at: m[2], text: "" }; continue; }
    if (cur) cur.text += (cur.text ? "\n" : "") + line;
  }
  if (cur) out.push(cur);
  return out.map((e) => ({ ...e, text: e.text.trim() })).filter((e) => e.text);
}

function render(entries: HandoffEntry[]): string {
  return ["# Handoff", "", ...entries.map((e) => `### ${e.phase} · ${e.at}\n${e.text}\n`)].join("\n");
}

export function readHandoff(itemId: string): HandoffEntry[] {
  const file = handoffPath(itemId);
  if (!fs.existsSync(file)) return [];
  try { return parse(fs.readFileSync(file, "utf8")); } catch { return []; }
}

/** The newest note of one phase (or of any phase). */
export function latestHandoff(itemId: string, phase?: HandoffPhase): HandoffEntry | undefined {
  return readHandoff(itemId).find((e) => !phase || e.phase === phase);
}

/**
 * Add one entry (newest first). The text is cut to HANDOFF_MAX_CHARS; an older entry of the same phase is replaced;
 * the oldest entries are dropped once the file would pass HANDOFF_FILE_MAX_CHARS.
 */
export function writeHandoff(itemId: string, phase: HandoffPhase, text: string, at = new Date().toISOString()): HandoffEntry {
  let body = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!body) throw new Error("The handoff note is empty");
  if (body.length > HANDOFF_MAX_CHARS) body = `${body.slice(0, HANDOFF_MAX_CHARS - 1).trimEnd()}…`;
  const entry: HandoffEntry = { phase, at, text: body };
  let entries = [entry, ...readHandoff(itemId).filter((e) => e.phase !== phase)];
  while (entries.length > 1 && render(entries).length > HANDOFF_FILE_MAX_CHARS) entries = entries.slice(0, -1);
  const file = handoffPath(itemId);
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, render(entries), "utf8");
  fs.renameSync(tmp, file);
  return entry;
}

/** The note as a prompt block for the next phase ("" when there is none). */
export function handoffBlock(itemId: string): string {
  const entries = readHandoff(itemId);
  if (!entries.length) return "";
  return `## Handoff from the earlier phase (what the design document and the code do not say)\n${entries.map((e) => `### ${e.phase} · ${e.at.slice(0, 16).replace("T", " ")}\n${e.text}`).join("\n\n")}`;
}

/** Remove the note (the ticket is done – nothing short-term is worth keeping). */
export function clearHandoff(itemId: string): boolean {
  try {
    const file = handoffPath(itemId);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch { return false; }
}
