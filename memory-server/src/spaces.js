// Spaces: which GitHub repositories a notes space belongs to, in <vault>/.spaces.json (git-ignored, never reverted by undo).
//
// Space id: the repo-style folder id of one of its repositories ("owner__name", lowercase). A product made of several
// repositories (an AIW project group) shares ONE space whose id is the first registered (alphabetically smallest at
// that time) repository's id; later repositories are added to its list. A space that was never registered but has a
// repo-style id implicitly belongs to that one repository.
//
// Access for GitHub callers: READ a space = pull on ANY of its repositories; WRITE (save, mark-wrong, undo, lock) =
// push on ANY of its repositories. Registering: a new space needs push on every listed repository (and its id must be
// one of theirs); an existing space only grows, and each ADDED repository needs push by the caller.
//
// 3.9.7 joining: the SERVER decides which space a set of repositories belongs to (join.js). A repository is in at most
// one space, recognised by name or by GitHub's permanent id (`ids`), so a renamed repository keeps its space. Spaces
// that were merged leave a forwarding entry in `movedTo`; `apart` lists pairs whose merge was undone (never re-merged).
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { normRepo, repoSpaceId, spaceRepo } from "./github.js";

const file = (vault) => join(vault, ".spaces.json");

export function loadSpaces(vault) {
  try { const d = JSON.parse(readFileSync(file(vault), "utf8")); return d && typeof d.spaces === "object" ? d : { spaces: {} }; }
  catch { return { spaces: {} }; }
}

export function saveSpaces(vault, data) {
  const f = file(vault);
  writeFileSync(f + ".tmp", JSON.stringify(data, null, 2));
  renameSync(f + ".tmp", f);
}

/** The repositories of a space ([] when unknown and not repo-style). */
export function spaceRepos(vault, space) {
  const s = loadSpaces(vault).spaces[space];
  if (s && Array.isArray(s.repos)) return s.repos;
  const r = spaceRepo(space);
  return r ? [r] : [];
}

/** Check a register request; returns {repos (normalised), added, create} or {error, status}. */
export function planRegister(vault, space, repos) {
  if (!Array.isArray(repos) || !repos.length || repos.length > 50) return { error: "repos must be a list of 1-50 owner/name", status: 400 };
  const norm = [...new Set(repos.map(normRepo))];
  if (norm.some((r) => !r)) return { error: "every repo must be owner/name", status: 400 };
  norm.sort();
  const cur = loadSpaces(vault).spaces[space];
  if (!cur) {
    if (!norm.map(repoSpaceId).includes(space)) return { error: "a new space id must be the owner__name id of one of its repos", status: 400 };
    return { repos: norm, added: norm, create: true };
  }
  const have = new Set(cur.repos);
  return { repos: [...new Set([...cur.repos, ...norm])].sort(), added: norm.filter((r) => !have.has(r)), create: false };
}

export function recordSpace(vault, space, repos, by, ids = {}) {
  const d = loadSpaces(vault);
  const cur = d.spaces[space];
  const allIds = Object.fromEntries(Object.entries({ ...cur?.ids, ...ids }).filter(([r, id]) => id && repos.includes(r)));
  d.spaces[space] = { ...cur, repos, ...(Object.keys(allIds).length ? { ids: allIds } : {}), created: cur?.created || new Date().toISOString(), updated: new Date().toISOString(), by: cur?.by || by };
  saveSpaces(vault, d);
  return d.spaces[space];
}

/** The space a name stands for now: itself, or the space it was merged into. */
export function resolveSpace(vault, space) {
  const moved = loadSpaces(vault).movedTo;
  let s = space;
  for (let i = 0; i < 10 && moved && Object.hasOwn(moved, s); i++) s = moved[s].to;
  return s;
}

/**
 * The spaces that already list one of these repositories, oldest first.
 * @param {string} vault
 * @param {{name: string, id?: number}[]} repos
 * @param {string[]} [folders] spaces that have notes: a repo-style one that was never registered belongs to its repository
 */
export function findSpaces(vault, repos, folders = []) {
  const d = loadSpaces(vault);
  const all = { ...d.spaces };
  for (const f of folders) if (!all[f] && !d.movedTo?.[f] && spaceRepo(f)) all[f] = { repos: [spaceRepo(f)] };
  const hit = (s) => repos.some((r) => s.repos.some((n) => {
    const known = s.ids?.[n];
    return known && r.id ? known === r.id : n === r.name;       // the id wins: a name can be reused by another repository
  }));
  return Object.entries(all).filter(([, s]) => Array.isArray(s.repos) && hit(s))
    .sort(([a, x], [b, y]) => String(x.created || "").localeCompare(String(y.created || "")) || a.localeCompare(b)).map(([id]) => id);
}

const pairKey = (a, b) => [a, b].sort().join("|");
/** Was the merge of these two spaces undone? */
export function keptApart(vault, a, b) { return (loadSpaces(vault).apart || []).includes(pairKey(a, b)); }

/** Record that a space was merged into another one: its repositories move over and its name forwards. */
export function recordMerge(vault, from, to, by) {
  const d = loadSpaces(vault);
  const a = d.spaces[from] || { repos: [spaceRepo(from)].filter(Boolean) };
  const b = d.spaces[to] || { repos: [spaceRepo(to)].filter(Boolean), by };
  const now = new Date().toISOString();
  d.spaces[to] = { ...b, repos: [...new Set([...b.repos, ...a.repos])].sort(), ids: { ...a.ids, ...b.ids }, created: b.created || now, updated: now };
  delete d.spaces[from];
  d.movedTo = { ...d.movedTo, [from]: { to, at: now, by, space: a, had: b.repos } };
  saveSpaces(vault, d);
}

/** After an undo: a merged space that has notes again is its own space again (and stays apart from the other one). */
export function restoreMerged(vault, folders, apart = true) {
  const d = loadSpaces(vault);
  const back = Object.keys(d.movedTo || {}).filter((f) => folders.includes(f));
  for (const from of back) {
    const m = d.movedTo[from];
    d.spaces[from] = m.space;
    const t = d.spaces[m.to];
    if (t) t.repos = t.repos.filter((r) => m.had.includes(r) || !m.space.repos.includes(r));
    delete d.movedTo[from];
    if (apart) d.apart = [...new Set([...(d.apart || []), pairKey(from, m.to)])];
  }
  if (back.length) saveSpaces(vault, d);
  return back;
}
