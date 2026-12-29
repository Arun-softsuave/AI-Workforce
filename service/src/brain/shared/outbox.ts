/**
 * 3.9 Shared Brain (M2): saves that could not reach the backend wait here (one JSON file per project) and are replayed
 * when it is back. Nothing is lost while the server or the network is down; replays are safe because save() dedupes.
 */
import fs from "node:fs";
import path from "node:path";
import { notesDir } from "./backend.js";
import type { Candidate } from "./notes.js";

export interface OutboxEntry { at: string; candidates: Candidate[]; tries: number }
const MAX_ENTRIES = 2000;

// 3.9.2: one outbox per notes space (the server backend sets each candidate's project to the space when sending)
const file = (projectId: string) => path.join(notesDir(projectId), "outbox.json");

export function readOutbox(projectId: string): OutboxEntry[] {
  try { const x = JSON.parse(fs.readFileSync(file(projectId), "utf8")); return Array.isArray(x) ? x : []; } catch { return []; }
}

function write(projectId: string, list: OutboxEntry[]): void {
  fs.mkdirSync(path.dirname(file(projectId)), { recursive: true });
  const tmp = `${file(projectId)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list.slice(-MAX_ENTRIES), null, 1));
  fs.renameSync(tmp, file(projectId));
}

export function queueSave(projectId: string, candidates: Candidate[]): number {
  if (!candidates.length) return readOutbox(projectId).length;
  const list = readOutbox(projectId);
  list.push({ at: new Date().toISOString(), candidates, tries: 0 });
  write(projectId, list);
  return list.length;
}

export function outboxSize(projectId: string): number { return readOutbox(projectId).reduce((n, e) => n + e.candidates.length, 0); }

/** Send the waiting saves in order; stops at the first failure (kept for the next try). Returns how many entries went out. */
export async function replayOutbox(projectId: string, save: (c: Candidate[]) => Promise<unknown>): Promise<{ sent: number; left: number; error?: string; status?: number }> {
  const list = readOutbox(projectId);
  let sent = 0;
  let error: string | undefined;
  let status: number | undefined;
  while (list.length) {
    try { await save(list[0].candidates); list.shift(); sent++; }
    catch (e: any) { list[0].tries++; error = String(e?.message ?? e); status = e?.status; break; }
  }
  write(projectId, list);
  return { sent, left: list.length, error, status };
}
