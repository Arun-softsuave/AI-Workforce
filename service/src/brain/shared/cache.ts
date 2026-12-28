/**
 * 3.9 Shared Brain (M2): a local mirror of the project's team notes, kept current through the backend's changes feed
 * (/changes?since). Ticket briefs and brain_search read this file – fast, and still there when the server is down.
 */
import fs from "node:fs";
import path from "node:path";
import { notesDir, spaceOf, type BrainBackend } from "./backend.js";
import { searchNotes } from "./vault.js";
import { noteRead } from "./gate.js";
import type { Note } from "./notes.js";

export interface CacheFile { since?: string; syncedAt?: string; notes: Record<string, Note> }

// 3.9.2: one cache per notes space (projects of one group share it)
const file = (projectId: string) => path.join(notesDir(projectId), "cache.json");

export function readCache(projectId: string): CacheFile {
  try { const c = JSON.parse(fs.readFileSync(file(projectId), "utf8")); return { notes: {}, ...c }; } catch { return { notes: {} }; }
}

function writeCache(projectId: string, c: CacheFile): void {
  fs.mkdirSync(path.dirname(file(projectId)), { recursive: true });
  const tmp = `${file(projectId)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c));
  fs.renameSync(tmp, file(projectId));
}

/** Pull what changed since the last sync into the mirror. Returns the counts. */
export async function syncCache(projectId: string, be: BrainBackend): Promise<{ changed: number; removed: number; total: number }> {
  const c = readCache(projectId);
  const r = await be.changes(c.since);
  for (const n of r.notes ?? []) c.notes[n.id] = n;
  for (const g of r.removed ?? []) delete c.notes[g.id];
  c.since = r.now; c.syncedAt = new Date().toISOString();
  writeCache(projectId, c);
  return { changed: (r.notes ?? []).length, removed: (r.removed ?? []).length, total: Object.keys(c.notes).length };
}

/** 3.9.4: forget the sync point so the next sync fetches the whole space (and drops notes the space no longer has). */
export function resetCacheSince(projectId: string): void {
  const c = readCache(projectId);
  writeCache(projectId, { notes: Object.fromEntries(Object.entries(c.notes).filter(([id]) => id.startsWith("pending-"))) });
}

/** Put notes we just saved into the mirror at once (the next sync confirms them). */
export function mergeIntoCache(projectId: string, notes: Note[]): void {
  if (!notes.length) return;
  const c = readCache(projectId);
  for (const n of notes) c.notes[n.id] = n;
  writeCache(projectId, c);
}

/** Remove the placeholders of notes that waited in the outbox (the real ones come through the changes feed). */
export function dropPending(projectId: string): void {
  const c = readCache(projectId);
  const pend = Object.keys(c.notes).filter((id) => id.startsWith("pending-"));
  if (!pend.length) return;
  for (const id of pend) delete c.notes[id];
  writeCache(projectId, c);
}

export function searchCache(projectId: string, q: string, o: { limit?: number; kind?: string; status?: string } = {}): Note[] {
  noteRead("searchCache");                                    // 3.9.4 (B3): readers go through brain/shared/knowledge.ts
  const c = readCache(projectId);
  return searchNotes(new Map(Object.entries(c.notes)), { project: spaceOf(projectId), q, limit: o.limit ?? 10, kind: o.kind, status: o.status });
}

export function cacheNotes(projectId: string): Note[] { return Object.values(readCache(projectId).notes); }
