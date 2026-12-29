/**
 * 3.9 Shared Brain (M2): the client the rest of AIW uses. Saves go to the project's backend and fall back to the
 * outbox when it is down (one alert per outage, M10); reads come from the local cache. Never blocks a ticket.
 */
import { v39On, loadProjects } from "../../core/config.js";
import { getMeta, setMeta, delMeta } from "../../core/db.js";
import { logger } from "../../core/log.js";
import { backendFor, brainOf, spaceOf, type BrainBackend } from "./backend.js";
import { queueSave, replayOutbox, outboxSize } from "./outbox.js";
import { syncCache, searchCache, mergeIntoCache, cacheNotes, dropPending } from "./cache.js";
import { hasSecret, validateCandidate, type Candidate, type Note, type SaveResult } from "./notes.js";

export * from "./notes.js";
export { backendFor, brainOf } from "./backend.js";

/** Projects that have a shared brain set up (projects.<id>.brain). */
export function brainProjects(): string[] {
  try { return loadProjects().filter((p) => !!p.brain).map((p) => p.id); } catch { return []; }
}

export interface SaveOutcome { saved: boolean; queued: number; result?: SaveResult; droppedSecrets: number; error?: string; off?: boolean }

/**
 * Save candidate notes for a project (automatic – no confirmation). Secrets are dropped here first (and again on the
 * server); invalid candidates are dropped; the rest go to the backend, or to the outbox when it can't be reached.
 */
export async function saveTeamNotes(projectId: string, candidates: Candidate[], be: BrainBackend = backendFor(projectId)): Promise<SaveOutcome> {
  if (!v39On("brainClient")) return { saved: false, queued: 0, droppedSecrets: 0, off: true };
  let droppedSecrets = 0;
  const clean: Candidate[] = [];
  const { withLinks } = await import("./project.js");
  for (const c0 of candidates) {
    const withProject = withLinks({ ...c0, project: projectId });       // 3.9.3 (G6): graph links on every note
    const v = validateCandidate(withProject, "x");
    if (v.error) continue;
    if (hasSecret(v.note!)) { droppedSecrets++; continue; }
    clean.push(withProject);
  }
  if (droppedSecrets) logger.warn("shared brain: dropped notes that looked like they contain a secret", { project: projectId, count: droppedSecrets });
  if (!clean.length) return { saved: false, queued: 0, droppedSecrets };
  try {
    await replayOutbox(projectId, (c) => be.save(c)).then((r) => { if (r.error) throw Object.assign(new Error(r.error), { status: r.status }); });
    const result = await saveBatches(be, clean);
    upAgain(projectId, "server"); upAgain(projectId, READ_ONLY);
    if (result.commit) { try { setMeta(`brain.lastCommit.${projectId}`, result.commit); } catch { /* no db */ } }
    await syncCache(projectId, be).catch(() => {});
    return { saved: true, queued: 0, result, droppedSecrets: droppedSecrets + (result.droppedSecrets ?? 0) };
  } catch (e: any) {
    const queued = queueSave(projectId, clean);
    if (e?.status === 403) await alertDown(projectId, READ_ONLY, String(e?.message ?? e));
    else await alertDown(projectId, "server", String(e?.message ?? e));
    // the notes are still visible to this computer's tickets until the sync
    mergeIntoCache(projectId, clean.map((c, i) => pendingNote(projectId, c, i)));
    return { saved: false, queued, droppedSecrets, error: String(e?.message ?? e) };
  }
}

/** 3.9.3: send in batches (≤ 100 notes and ≤ 1.5 MB each; a whole document goes on its own). */
export async function saveBatches(be: BrainBackend, list: Candidate[]): Promise<SaveResult> {
  const out: SaveResult = { commit: null, droppedSecrets: 0, results: [] };
  let batch: Candidate[] = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const r = await be.save(batch);
    out.results.push(...r.results); out.droppedSecrets += r.droppedSecrets ?? 0; if (r.commit) out.commit = r.commit;
    batch = []; bytes = 0;
  };
  for (const c of list) {
    const size = Buffer.byteLength(JSON.stringify(c));
    if (batch.length && (batch.length >= 100 || bytes + size > 1_500_000)) await flush();
    batch.push(c); bytes += size;
  }
  await flush();
  return out;
}

function pendingNote(projectId: string, c: Candidate, i: number): Note {
  const at = new Date().toISOString();
  return { id: `pending-${Date.now()}-${i}`, project: spaceOf(projectId), kind: c.kind as any, status: "active", source: (c.source ?? "ticket") as any, source_ref: c.source_ref ?? "",
    said_by: c.said_by ?? "", said_at: c.said_at ?? at, subject: c.subject ?? "", claim: c.claim, body: c.body ?? c.claim, seen_in: [], conflicts_with: [], tags: ["pending"], created_at: at, updated_at: at };
}

/** Replay the outbox and refresh the cache. */
export async function syncProject(projectId: string, be: BrainBackend = backendFor(projectId)): Promise<{ ok: boolean; sent: number; left: number; changed: number; total: number; error?: string; readOnly?: boolean }> {
  try {
    const r = await replayOutbox(projectId, (c) => be.save(c));
    // 3.9.7: someone who may only read still gets everybody's notes – their own wait here until they may write
    const readOnly = r.status === 403;
    if (r.error && !readOnly) throw new Error(r.error);
    if (readOnly) await alertDown(projectId, READ_ONLY, String(r.error)); else if (r.sent) upAgain(projectId, READ_ONLY);
    // drop the pending placeholders: the real notes arrive through the changes feed
    if (!r.left) dropPending(projectId);
    // 3.9.6: remember when the server says this person may no longer read the space (the viewer then hides its notes)
    const s = await syncCache(projectId, be).catch((e: any) => { if (e?.status === 403) setDenied(projectId, true); throw e; });
    setDenied(projectId, false);
    upAgain(projectId, "server");
    // 3.9.3 (G2): the local knowledge files become views of the shared brain
    // 3.9.4 (B2): with brainViews the files are regenerated from the WHOLE cache on every sync (not only what changed)
    try { const { materialize } = await import("./project.js"); await materialize(projectId, { all: v39On("brainViews") }); } catch (e: any) { logger.warn("shared brain: local refresh failed", { project: projectId, error: e?.message }); }
    // 3.11: older document versions whose notes could not be retired while the brain was away
    if (!r.left && !readOnly) { try { await (await import("./project.js")).settleDocs(projectId); } catch { /* next sync */ } }
    return { ok: true, sent: r.sent, left: r.left, changed: s.changed, total: s.total, ...(readOnly ? { readOnly } : {}) };
  } catch (e: any) {
    await alertDown(projectId, "server", String(e?.message ?? e));
    return { ok: false, sent: 0, left: outboxSize(projectId), changed: 0, total: cacheNotes(projectId).length, error: String(e?.message ?? e) };
  }
}

/** Search the team notes: the local cache first; the backend when the cache has nothing yet. */
export async function brainSearch(projectId: string, q: string, limit = 8): Promise<Note[]> {
  const hit = searchCache(projectId, q, { limit });
  if (hit.length || !brainOf(projectId).url) return hit;
  try { return await backendFor(projectId).search({ q, limit }); } catch { return []; }
}

// ---------------------------------------------------------------------------- M10: one alert per outage

/** 3.9.7: alertDown's "what" when the server refuses this person's notes (no push access), and when Teams needs a sign-in. */
export const READ_ONLY = "read-only";
const ALERTS: Record<string, { title: (p: string) => string; body: (error: string) => string }> = {
  [READ_ONLY]: { title: (p) => `Shared brain: you can read ${p}'s notes, not add to them`,
    body: () => "Adding notes needs push access to the project's GitHub repository. You still get everyone's notes; yours stay on this computer and are sent if you get access. You get this message once." },
  "teams-sign-in": { title: (p) => `Teams chats: please sign in again (${p})`,
    body: () => "The sign-in for reading your chosen Teams chats has ended. Run /aiw-chats in Claude Code (or: aiw chats login). Reading waits and then continues where it stopped, so no messages are missed. You get this message once." },
};

const downKey = (projectId: string, what: string) => `brain.down.${projectId}.${what}`;

export function isDown(projectId: string, what: string): string | undefined { try { return getMeta(downKey(projectId, what)) ?? undefined; } catch { return undefined; } }

const deniedKey = (space: string) => `brain.denied.${space}`;
/** 3.9.6: did the server refuse reading this space (403) at the last sync? A network failure is not a refusal. */
export function isDenied(space: string): boolean { try { return !!getMeta(deniedKey(space)); } catch { return false; } }
function setDenied(projectId: string, on: boolean): void {
  try { const k = deniedKey(spaceOf(projectId)); if (on) setMeta(k, new Date().toISOString()); else if (getMeta(k)) delMeta(k); } catch { /* no db */ }
}

/** Tell the user once that the server (or a source) is down; the outbox keeps the data. */
export async function alertDown(projectId: string, what: string, error: string): Promise<boolean> {
  if (isDown(projectId, what)) return false;
  try { setMeta(downKey(projectId, what), new Date().toISOString()); } catch { return false; }
  if (!v39On("brainControls")) return false;
  try {
    const { notify } = await import("../../notify/router.js");
    const own = ALERTS[what];
    if (own) await notify({ kind: "connector_problem", title: own.title(projectId), body: own.body(error), dedupeKey: `${projectId}.${what}` });
    else await notify({ kind: "connector_problem", title: `Shared brain: ${what} unreachable (${projectId})`,
      body: `${error.slice(0, 200)}\nNotes are kept on this computer and sent when it is back. You get no more messages about this until it recovers.`, dedupeKey: `${projectId}.${what}` });
  } catch { /* best effort */ }
  return true;
}

export function upAgain(projectId: string, what: string): void { try { if (getMeta(downKey(projectId, what))) delMeta(downKey(projectId, what)); } catch { /* no db */ } }

// ---------------------------------------------------------------------------- M10: numbers for the check-up and dashboard

export function brainStats(projectId: string, sinceMs = 24 * 3600_000): { fresh: number; updated: number; open: number; wrong: number; total: number } {
  const since = Date.now() - sinceMs;
  let fresh = 0, updated = 0, open = 0, wrong = 0;
  const notes = cacheNotes(projectId).filter((n) => !n.id.startsWith("pending-"));
  for (const n of notes) {
    if (n.status === "open") open++;
    if (n.status === "wrong") wrong++;
    const c = Date.parse(n.created_at ?? ""), u = Date.parse(n.updated_at ?? "");
    if (c >= since) fresh++;
    else if (u >= since) updated++;
  }
  return { fresh, updated, open, wrong, total: notes.length };
}
