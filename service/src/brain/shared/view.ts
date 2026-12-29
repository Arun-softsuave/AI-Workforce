/**
 * 3.9.6: the read-only brain viewer (/brain, /aiw-brain-view) – pure builders over a space's cached notes: the graph,
 * one note with its links and backlinks, and the search. The notes come in from brain/shared/knowledge.ts (the read
 * gateway); nothing here reads a store, and viewing never counts as "used in a brief".
 */
import { links, HEADER_RE, type Note } from "./notes.js";
import { searchNotes } from "./vault.js";

export interface ViewNode { id: string; kind: string; status: string; title: string; claim: string; said_by: string; said_at: string; source: string; pending: boolean }
export interface ViewGraph { nodes: ViewNode[]; edges: { from: string; to: string }[] }
export interface ViewLink { id: string; title: string; kind: string; status: string }

const isPending = (n: Note) => n.id.startsWith("pending-");
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What a person reads as the note's name: its statement; a document or a hub by its subject ("topic-login" -> "Login"). */
export function titleOf(n: Pick<Note, "kind" | "subject" | "claim" | "id">): string {
  const hub = n.kind === "hub" ? /^(?:topic|person)-(.+)$/.exec(n.subject) : null;
  if (hub) return friendly(hub[1]);
  let t = String((n.kind === "doc" || n.kind === "hub" ? n.subject || n.claim : n.claim || n.subject) || "").trim();
  // a statement followed by a list: its first line is the name (the page shows the rest)
  const first = t.split("\n")[0].trim();
  if (first !== t && first.length >= 20) t = first.replace(/:$/, "");
  return cut(String(t || n.id).replace(/\s+/g, " ").trim(), 160);
}

/** "nue-shop" / "acme_shop" -> "Nue Shop" (a label only; ids stay as they are). */
export function friendly(name: string): string {
  return name.split(/[-_.\s]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || name;
}

/** The note a [[target]] points to: its id, or the space's hub of that name (as graph() on the memory server). */
function resolver(notes: Note[]): (target: string) => Note | undefined {
  const byId = new Map(notes.map((n) => [n.id, n]));
  return (t) => byId.get(t) ?? byId.get(`${notes[0]?.project ?? ""}--${t}`);
}

const nodeOf = (n: Note): ViewNode => ({ id: n.id, kind: n.kind, status: n.status, title: titleOf(n), claim: cut(String(n.claim ?? ""), 300), said_by: n.said_by ?? "", said_at: n.said_at ?? "", source: n.source ?? "", pending: isPending(n) });
const linkOf = (n: Note): ViewLink => ({ id: n.id, title: titleOf(n), kind: n.kind, status: n.status });

export function buildGraph(notes: Note[]): ViewGraph {
  const find = resolver(notes);
  const edges: ViewGraph["edges"] = [];
  const seen = new Set<string>();
  for (const n of notes) for (const t of links(n.body)) {
    const to = find(t)?.id;
    if (!to || to === n.id || seen.has(`${n.id}|${to}`) || seen.has(`${to}|${n.id}`)) continue;
    seen.add(`${n.id}|${to}`);
    edges.push({ from: n.id, to });
  }
  return { nodes: notes.map(nodeOf), edges };
}

/** One note in full: its text, where each [[link]] goes, the notes it links to and the notes that link to it. */
export function buildNote(notes: Note[], id: string) {
  const n = notes.find((x) => x.id === id);
  if (!n) return undefined;
  const find = resolver(notes);
  const targets: Record<string, string> = {};
  const out = new Map<string, ViewLink>();
  for (const t of links(n.body)) { const to = find(t); if (!to) continue; targets[t] = to.id; if (to.id !== n.id) out.set(to.id, linkOf(to)); }
  const back = notes.filter((x) => x.id !== n.id && links(x.body).some((t) => find(t)?.id === n.id)).map(linkOf);
  const named = (ref?: string) => { const x = ref ? find(ref) : undefined; return x ? linkOf(x) : undefined; };
  return {
    ...nodeOf(n), subject: n.subject ?? "", body: String(n.body || n.claim || "").replace(HEADER_RE, ""), source_ref: n.source_ref ?? "",
    updated_at: n.updated_at ?? "", tags: n.tags ?? [], targets, links: [...out.values()], backlinks: back,
    replaces: named(n.replaces), replacedBy: named(n.replaced_by), conflictsWith: (n.conflicts_with ?? []).map(named).filter((x): x is ViewLink => !!x),
    wrongReason: n.wrong_reason ?? "",
  };
}

export function buildSearch(notes: Note[], q: string, o: { kind?: string; status?: string; limit?: number } = {}): ViewNode[] {
  const map = new Map(notes.map((n) => [n.id, n]));
  const statuses = o.status === "all" ? [undefined, "replaced", "wrong"] : [o.status && o.status !== "live" ? o.status : undefined];
  const limit = Math.min(200, o.limit ?? 100);
  return statuses.flatMap((status) => searchNotes(map, { q, kind: o.kind || undefined, status, limit }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit).map(nodeOf);
}
