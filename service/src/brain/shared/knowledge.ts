/**
 * 3.9.4 (B1–B6): the ONE read gateway for project knowledge. Every consumer – ticket briefs, helper and checker briefs,
 * the ask ladder, brain_search, the dashboard, the CLI – reads the Handbook, lessons, rules, answers, documents and team
 * notes through here, never through the stores directly (a guard test scans for bypasses; gate.ts counts them at run time).
 *
 * Where the knowledge comes from: the project's brain – its space on the team memory server, mirrored in the local
 * cache; the local Handbook / lessons / rules / docs files are generated views of that cache (brain/shared/project.ts
 * materialize, after every sync). A project with no server uses the local backend through the same code (B5).
 * Freshness (B4): the cache syncs at service start, ticket start, on the brain timer and on demand when brain_search
 * finds nothing; briefs say when the brain last synced (and that it is stale when unreachable for long).
 * Visibility (B6): the note ids that went into a brief are recorded per ticket (aiw explain --context).
 */
import { v39On, v39Num, getProject, loadProjects, type ProjectConfig } from "../../core/config.js";
import { gateRead, setBypassLogger } from "./gate.js";
import { logger } from "../../core/log.js";

// B3: a read that skipped the gateway is logged once per reader (debug) and counted (bypassCounts)
setBypassLogger((m, meta) => { if (v39On("brainBypassGuard")) logger.debug(m, meta); });
import { activeFacts, readHandbook, type Fact, type HandbookDoc } from "../handbook.js";
import { lessonsBlock, listLessons, type Lesson } from "../lessons.js";
import { projectRulesBlock, readRules, type ProjectRule } from "../projectRules.js";
import { findDecision, type Decision } from "../../knowledge/decisions.js";
import { listDocuments } from "../docs.js";
import { teamBlock } from "./brief.js";
import { cacheNotes, readCache, searchCache } from "./cache.js";
import { norm, tokens, type Note } from "./notes.js";
import { isDown, isDenied, brainSearch } from "./index.js";
import { brainOf, spaceOf } from "./backend.js";
import { buildGraph, buildNote, buildSearch, friendly, type ViewGraph, type ViewNode } from "./view.js";

// ---------------------------------------------------------------------------- B6: which brain notes were served

const used = new Map<string, Set<string>>();
function record(projectId: string | undefined, ids: (string | undefined)[]): void {
  if (!projectId) return;
  const s = used.get(projectId) ?? new Set<string>();
  for (const id of ids) if (id && !id.startsWith("pending-")) s.add(id);
  used.set(projectId, s);
}
/** The brain note ids served for a project since the last take (and forget them). */
export function takeUsed(projectId: string): string[] { const s = used.get(projectId); used.delete(projectId); return s ? [...s] : []; }

/** Map served texts back to the brain notes they came from (the local files are views of the cache). */
function idsOf(projectId: string | undefined, texts: string[]): string[] {
  if (!projectId || !texts.length) return [];
  let notes: Note[] = [];
  try { notes = cacheNotes(projectId); } catch { return []; }
  const byClaim = new Map(notes.filter((n) => n.status === "active" || n.status === "open").map((n) => [norm(n.claim), n.id]));
  return texts.map((t) => byClaim.get(norm(t))).filter((x): x is string => !!x);
}

const projectOfRepoPath = async (repo: string) => (await import("./project.js")).projectOfRepo(repo);
const pidOf = (p: ProjectConfig | string) => (typeof p === "string" ? p : p.id);

// ---------------------------------------------------------------------------- readers (the only way in)

/** Handbook facts of a clone (active ones). */
export function facts(repoPath: string, projectId?: string): Fact[] {
  const out = gateRead(() => activeFacts(repoPath));
  if (projectId) record(projectId, idsOf(projectId, out.map((f) => f.text)));
  else void projectOfRepoPath(repoPath).then((pid) => record(pid, idsOf(pid, out.map((f) => f.text)))).catch(() => undefined);
  return out;
}
export function handbook(repoPath: string): HandbookDoc[] { return gateRead(() => readHandbook(repoPath)); }

export function lessonsText(project: ProjectConfig | string, opts: { maxChars?: number; max?: number } = {}): string {
  const t = gateRead(() => lessonsBlock(project, opts));
  if (t) record(pidOf(project), idsOf(pidOf(project), t.split("\n").slice(1).map((l) => l.replace(/^- /, "").replace(/ \((unverified|seen \d+×)\)/g, ""))));
  return t;
}
export function lessonList(project: ProjectConfig | string, opts: { all?: boolean } = {}): Lesson[] { return gateRead(() => listLessons(project, opts)); }

export function rulesText(projectId: string): string {
  const t = gateRead(() => projectRulesBlock(projectId));
  if (t) record(projectId, idsOf(projectId, t.split("\n").slice(1).map((l) => l.replace(/^- /, ""))));
  return t;
}
export function rulesList(projectId: string): ProjectRule[] { return gateRead(() => readRules(projectId)); }

/** The answer already given (here, or by a teammate through the shared brain). */
export function answer(itemId: string | undefined | null, question: string): Decision | undefined {
  return gateRead(() => findDecision(itemId, question));
}

export function documents(projectId: string): { title: string; file: string; private: boolean; added?: string }[] { return gateRead(() => listDocuments(projectId)); }

/** "What the team decided" for a ticket brief. */
export function teamText(projectId: string, ticketText: string, budgetTokens?: number): string {
  const t = gateRead(() => (budgetTokens ? teamBlock(projectId, ticketText, budgetTokens) : teamBlock(projectId, ticketText)));
  if (t) record(projectId, [...t.matchAll(/\[([^\]\s]+)\]$/gm)].map((m) => m[1]));
  return t;
}

/** Team notes from the cache (the reader's brain_search tool). */
export function searchTeamCache(projectId: string, q: string, o: { limit?: number; kind?: string; status?: string } = {}): Note[] {
  const n = gateRead(() => searchCache(projectId, q, o));
  record(projectId, n.map((x) => x.id));
  return n;
}

/** brain_search: the cache; when it has nothing, one quick sync (B4) and the cache again; then the backend. */
export async function searchTeam(projectId: string, q: string, limit = 8): Promise<Note[]> {
  let hit = searchTeamCache(projectId, q, { limit });
  if (hit.length) return hit;
  try {
    const { syncProject } = await import("./index.js");
    await Promise.race([syncProject(projectId), new Promise((r) => setTimeout(r, 5_000))]);
    hit = searchTeamCache(projectId, q, { limit });
    if (hit.length) return hit;
  } catch { /* no brain */ }
  const out = await gateRead(() => brainSearch(projectId, q, limit));
  record(projectId, out.map((x) => x.id));
  return out;
}

/**
 * B1: every kind of project knowledge from the brain cache in one call – facts, rules, lessons, conventions, answers,
 * docs (requirements …) and team notes – ranked by the query's words and held to a character budget.
 */
export function getKnowledge(projectId: string, o: { kinds?: string[]; query?: string; budget?: number } = {}): Note[] {
  let notes: Note[] = [];
  try { notes = cacheNotes(projectId); } catch { return []; }
  const live = notes.filter((n) => (n.status === "active" || n.status === "open") && n.kind !== "hub" && !n.id.startsWith("pending-") && (!o.kinds || o.kinds.includes(n.kind)));
  const q = tokens(o.query ?? "");
  const scored = live.map((n) => ({ n, s: q.length ? q.filter((t) => norm(`${n.subject} ${n.claim}`).includes(t)).length : 1 })).filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || String(b.n.updated_at).localeCompare(String(a.n.updated_at)));
  const out: Note[] = [];
  let size = 0;
  const budget = o.budget ?? 8000;
  for (const { n } of scored) { const len = String(n.claim).length + 40; if (size + len > budget && out.length) break; out.push(n); size += len; }
  record(projectId, out.map((n) => n.id));
  return out;
}

// ---------------------------------------------------------------------------- 3.9.6: the brain viewer (read-only)
// Never calls record(): what a person looks at is not "used in a ticket brief".

export interface ViewSpace { space: string; name: string; projects: string[]; notes: number; syncedAt?: string; state: "online" | "offline" | "denied" | "local" }

/** Every brain of this computer's projects: one entry per space (repositories of one group share theirs). */
export function viewSpaces(): ViewSpace[] {
  const bySpace = new Map<string, ProjectConfig[]>();
  for (const p of loadProjects()) { const s = spaceOf(p.id); bySpace.set(s, [...(bySpace.get(s) ?? []), p]); }
  const out = [...bySpace].map(([space, ps]): ViewSpace => {
    const c = readCache(ps[0].id);
    const server = ps.some((p) => brainOf(p.id).backend === "server");
    const state = isDenied(space) ? "denied" : !server ? "local" : ps.some((p) => isDown(p.id, "server")) ? "offline" : "online";
    // the group's name only when the group really shares this brain (local brains are one per project)
    const label = (server && ps[0].group) || (server && ps[0].github?.repo?.split("/").pop()) || ps[0].id;
    return { space, name: friendly(label), projects: ps.map((p) => p.id), notes: state === "denied" ? 0 : Object.keys(c.notes).length, syncedAt: c.syncedAt, state };
  });
  // two brains with the same label: add the space so they can be told apart
  for (const s of out) if (out.filter((x) => x.name === s.name).length > 1) s.name = `${s.name} (${s.space})`;
  return out;
}

/** A space by its name, one of its project ids or its group. */
export function findSpace(ref: string): ViewSpace | undefined {
  const all = viewSpaces();
  const r = ref.toLowerCase();
  return all.find((s) => s.space.toLowerCase() === r) ?? all.find((s) => s.projects.some((p) => p.toLowerCase() === r))
    ?? all.find((s) => s.name.toLowerCase() === friendly(ref).toLowerCase());
}

/** The notes of one space (undefined: no such space here; none when the access was removed). */
function spaceNotes(space: string): Note[] | undefined {
  const s = viewSpaces().find((x) => x.space === space);
  if (!s) return undefined;
  return s.state === "denied" ? [] : cacheNotes(s.projects[0]);
}
export function viewGraph(space: string): ViewGraph | undefined { const n = spaceNotes(space); return n && buildGraph(n); }
export function viewNote(space: string, id: string): ReturnType<typeof buildNote> { const n = spaceNotes(space); return n && buildNote(n, id); }
export function viewSearch(space: string, q: string, o: { kind?: string; status?: string; limit?: number } = {}): ViewNode[] | undefined { const n = spaceNotes(space); return n && buildSearch(n, q, o); }

// ---------------------------------------------------------------------------- B4: freshness label

/** "Brain synced 10:42 (5 min ago)" – or a stale warning when the brain is unreachable and the cache is old. */
export function freshnessLine(projectId: string, now = Date.now()): string {
  if (!v39On("brainFreshness") || !getProject(projectId)) return "";
  let at: string | undefined;
  try { at = readCache(projectId).syncedAt; } catch { at = undefined; }
  if (!at) return "Brain: not synced yet on this computer – knowledge below is from local files only.";
  const ageMin = Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
  const age = ageMin < 60 ? `${ageMin} min ago` : `${Math.round(ageMin / 60)} h ago`;
  let down: string | undefined;
  try { down = isDown(projectId, "server"); } catch { down = undefined; }
  const staleH = v39Num("brainStaleHours", 6);
  if (down && ageMin >= staleH * 60) return `Brain: STALE – the team brain has been unreachable since ${down.slice(0, 16).replace("T", " ")}; using the cache from ${at.slice(0, 16).replace("T", " ")} (${age}). Work continues on it; newer team decisions may be missing.`;
  return `Brain synced ${at.slice(0, 16).replace("T", " ")} (${age})${down ? " – the team brain is unreachable right now; using the cache" : ""}.`;
}
