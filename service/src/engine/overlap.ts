import { handledOutside } from "./outside.js";
import { db, audit } from "../core/db.js";
import { safeJson } from "../core/util.js";
import { loadProjects } from "../core/config.js";
import { addEdge } from "../kernel/items.js";
import { areasOverlap } from "../kernel/scheduler.js";

/**
 * L2 / B8 for tickets started on their own (no "batch" words needed): when building starts, the ticket's planned files
 * become its areas. If another ticket in the same repository is changing overlapping areas right now, this one waits
 * for it; if that one already has an open PR, this one is stacked on its branch (its PR targets that branch and is
 * re-targeted to the base when the first one merges – the close-out does that).
 */

/** "src/payments/refund.ts" → "src/payments/**"; a file in the repository root stays itself. Plan entries may be "[repo] path". */
export function areasFromFiles(files: unknown[]): string[] {
  const out = new Set<string>();
  for (const f0 of files ?? []) {
    const f = String(f0 ?? "").replace(/^\[[^\]]+\]\s*/, "").replace(/\\/g, "/").replace(/^\.\//, "").split(/[\s:(]/)[0].trim();
    if (!f || /^(n\/a|none|-)$/i.test(f)) continue;
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    out.add(dir ? `${dir}/**` : f);
  }
  return [...out].slice(0, 40);
}

/** Item states in which a ticket is still changing its files (or its PR is open). */
const ACTIVE = ["RUNNING", "QUEUED", "AWAITING_APPROVAL", "PUBLISHING", "WAITING_PARTS", "PART_READY", "ASKING_LEAD", "NEEDS_INFO", "PAUSED", "STALE", "PR_OPEN"];

export interface OverlapHit { id: string; ref: string; state: string; branch?: string; prOpen: boolean }

/**
 * The ticket in the same repository whose areas overlap these, that started building first (it already has areas).
 * The same lead's parts, its own lead and children of the same batch / epic (planned together) are not counted.
 */
export function overlappingItem(task: { id: string; project_id: string; data: Record<string, any> }, areas: string[]): OverlapHit | undefined {
  if (!areas.length) return undefined;
  const family = new Set([task.id, task.data.leadId, ...(task.data.parts ?? [])].filter(Boolean));
  const rows = db().prepare(`SELECT id, source_ref, state, areas, branch, parent_id, data FROM tasks WHERE project_id=? AND id<>? AND state IN (${ACTIVE.map(() => "?").join(",")})
    AND areas IS NOT NULL AND areas <> '[]' ORDER BY updated_at`).all(task.project_id, task.id, ...ACTIVE) as any[];
  const parent = (db().prepare("SELECT parent_id FROM tasks WHERE id=?").get(task.id) as any)?.parent_id;
  for (const r of rows) {
    const d = safeJson<Record<string, any>>(r.data, {});
    if (handledOutside({ data: d })) continue;                          // finished or reviewed elsewhere: nothing here changes those files
    if (family.has(r.id) || (d.leadId && family.has(d.leadId))) continue;
    if (parent && r.parent_id === parent) continue;                     // a scope's own children: the scope plan orders them
    if (d.pr && (d.pr.merged || d.pr.state === "closed")) continue;
    const theirs = safeJson<string[]>(r.areas, []);
    if (!areasOverlap(areas, theirs)) continue;
    return { id: r.id, ref: r.source_ref ?? r.id, state: r.state, branch: r.branch ?? d.branchName ?? undefined, prOpen: r.state === "PR_OPEN" || !!d.pr?.number };
  }
  return undefined;
}

/** Record this ticket's areas (so later tickets see it). */
export function setAreas(itemId: string, areas: string[]): void {
  db().prepare("UPDATE tasks SET areas=? WHERE id=?").run(JSON.stringify(areas), itemId);
}

/** Stack this ticket on the other one's branch: an edge for the close-out, and the branch the PR will target. */
export function stackOn(itemId: string, other: OverlapHit): void {
  try { addEdge(itemId, other.id, "stacks_on"); } catch { /* already there */ }
  try { addEdge(itemId, other.id, "same_area"); } catch { /* already there */ }
  audit("service", "overlap.stacked", itemId, { on: other.ref, branch: other.branch });
}

// ------------------------------------------------------------------ 1.3 F1: related tickets in the paired repositories

/** A ticket in another repository of the same product whose API contract this one must match, and why. */
export interface RelatedHit {
  id: string; ref: string; key: string; projectId: string; state: string; /** "me" = this plugin builds it; else a teammate */ owner: string;
  branch?: string; worktree?: string; baseSha?: string; pr?: { number: number; url?: string };
  why: string[];
}

const STOP = new Set(["with", "from", "that", "this", "when", "into", "page", "show", "add", "update", "change", "should", "have", "make", "user", "users", "able", "allow", "the", "and", "for", "new", "can", "fix", "list", "view", "data", "field", "fields", "screen", "button", "api", "endpoint", "backend", "frontend", "ticket", "story", "task", "support"]);
const keyOfRow = (r: { source_ref?: string | null }, d: Record<string, any>) => String(d.ticket?.key ?? r.source_ref ?? "").split("@")[0].toUpperCase();
/** Spec ids written in the ticket text (FR-012, REQ-7, [US-3]) – not this tracker's own keys. */
export function specIds(text: string, trackerPrefixes: string[] = []): string[] {
  const own = new Set(trackerPrefixes.map((p) => p.toUpperCase()));
  return [...new Set([...String(text ?? "").matchAll(/\b([A-Z]{1,6})-(\d{1,5})\b/g)].filter((m) => !own.has(m[1])).map((m) => `${m[1]}-${m[2]}`))];
}
/** Distinctive words of a title (≥ 4 letters, not filler). */
export function titleTerms(text: string): Set<string> {
  return new Set(String(text ?? "").toLowerCase().split(/[^a-z0-9]+/).map((w) => w.replace(/s$/, "")).filter((w) => w.length >= 4 && !STOP.has(w)));
}

/**
 * Tickets in OTHER repositories of the same product (the projects share a `group`, like backendOf pairs them) that are
 * still active or have an open PR, and share one of: the epic / parent or a scope's shared contract, a Jira issue link,
 * a spec id in the ticket text (FR-xxx), or three distinctive title words. A lead looks only in the repositories it
 * does not build itself. Optional `routes`: a function that says whether the two tickets' code touches the same route
 * (the cross-contract step passes the static scan) – used only for candidates that have no other reason.
 */
export function relatedAcross(task: { id: string; project_id: string; source_ref?: string | null; title?: string | null; data: Record<string, any> }, opts: { routes?: (other: RelatedHit) => string | undefined } = {}): RelatedHit[] {
  let projects: { id: string; group?: string; jira?: { keys?: string[] } }[] = [];
  try { projects = loadProjects() as any[]; } catch { projects = []; }
  const me = projects.find((p) => p.id === task.project_id);
  if (!me?.group) return [];
  const mine = new Set<string>([task.project_id, ...((task.data.targets ?? []) as string[])]);
  const others = projects.filter((p) => p.group === me.group && !mine.has(p.id)).map((p) => p.id);
  if (!others.length) return [];
  const prefixes = [...new Set(projects.flatMap((p) => p.jira?.keys ?? []))];
  const family = new Set([task.id, task.data.leadId, ...(task.data.parts ?? [])].filter(Boolean));
  const myKey = String(task.data.ticket?.key ?? task.source_ref ?? "").split("@")[0].toUpperCase();
  const myText = `${task.title ?? ""}\n${task.data.ticket?.title ?? ""}\n${task.data.ticket?.description ?? ""}`;
  const mySpecs = new Set(specIds(myText, [...prefixes, myKey.split("-")[0]]));
  const myTerms = titleTerms(task.data.ticket?.title ?? task.title ?? "");
  const myLinks = new Set(((task.data.ticket?.links ?? []) as string[]).map((x) => x.toUpperCase()));
  const myParent = task.data.ticket?.parentKey ? String(task.data.ticket.parentKey).toUpperCase() : undefined;
  const contracts: any[] = Array.isArray(task.data.scopeNote?.contracts) ? task.data.scopeNote.contracts : [];
  const rows = db().prepare(`SELECT id, source_ref, title, state, branch, worktree, project_id, owner, data FROM tasks WHERE project_id IN (${others.map(() => "?").join(",")}) AND id<>?
    AND state IN (${ACTIVE.map(() => "?").join(",")}) AND kind NOT IN ('pr_fix','review','qa') ORDER BY updated_at DESC LIMIT 200`).all(...others, task.id, ...ACTIVE) as any[];
  const out: RelatedHit[] = [];
  for (const r of rows) {
    const d = safeJson<Record<string, any>>(r.data, {});
    if (handledOutside({ data: d })) continue;                          // finished or reviewed elsewhere: nothing here changes those files
    if (family.has(r.id) || (d.leadId && family.has(d.leadId))) continue;
    const key = keyOfRow(r, d);
    if (!key || key === myKey) continue;                                 // the same ticket's own parts
    if (d.pr && (d.pr.merged || d.pr.state === "closed")) continue;
    const why: string[] = [];
    const parent = d.ticket?.parentKey ? String(d.ticket.parentKey).toUpperCase() : undefined;
    if (myParent && parent === myParent) why.push(`same epic ${myParent}`);
    if (myParent === key || parent === myKey) why.push("parent and child");
    const c = contracts.find((x) => [x.producer, ...(x.consumers ?? [])].map((k: string) => String(k).toUpperCase()).includes(key));
    if (c) why.push(`shared contract "${c.name}"`);
    if (myLinks.has(key) || ((d.ticket?.links ?? []) as string[]).map((x) => x.toUpperCase()).includes(myKey)) why.push("linked in Jira");
    const theirSpecs = specIds(`${r.title ?? ""}\n${d.ticket?.title ?? ""}\n${d.ticket?.description ?? ""}`, [...prefixes, key.split("-")[0]]);
    const shared = theirSpecs.filter((s) => mySpecs.has(s));
    if (shared.length) why.push(`both name ${shared.slice(0, 3).join(", ")}`);
    const terms = [...titleTerms(d.ticket?.title ?? r.title ?? "")].filter((t) => myTerms.has(t));
    if (terms.length >= 3) why.push(`same words in the titles (${terms.slice(0, 4).join(", ")})`);
    const hit: RelatedHit = { id: r.id, ref: r.source_ref ?? r.id, key, projectId: r.project_id, state: r.state, owner: r.owner ?? "me", branch: r.branch ?? d.branchName ?? undefined,
      worktree: r.worktree ?? undefined, baseSha: d.baseSha ?? undefined, pr: d.pr?.number ? { number: Number(d.pr.number), url: d.pr.url } : undefined, why };
    if (!why.length && opts.routes) { const w = opts.routes(hit); if (w) why.push(w); }
    if (why.length) out.push(hit);
  }
  return out.slice(0, 6);
}

/** Remember the pairing (an edge both ways is not needed: edgesOf reads both directions). */
export function linkRelated(itemId: string, other: RelatedHit): void {
  try { addEdge(itemId, other.id, "contract_with"); } catch { /* already there / item gone */ }
}
