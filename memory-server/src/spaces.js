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

export function recordSpace(vault, space, repos, by) {
  const d = loadSpaces(vault);
  const cur = d.spaces[space];
  d.spaces[space] = { repos, created: cur?.created || new Date().toISOString(), updated: new Date().toISOString(), by: cur?.by || by };
  saveSpaces(vault, d);
  return d.spaces[space];
}
