// 3.9.7: which brain does this person's project belong to? The server decides – a user's computer only sends the
// project's repositories. Nobody is asked anything:
//   1. repositories the caller cannot open on GitHub are left out (none left → refused; nothing is said about them),
//   2. a space that already lists one of them → join it (two spaces → merged into the older one, with push on both),
//   3. none → a new space, when the caller can push; otherwise wait until someone who can push joins.
// A GitHub or server error throws before anything is written: "could not check" never means "does not exist".
import { cpSync } from "node:fs";
import { normRepo, repoSpaceId } from "./github.js";
import { findSpaces, keptApart, loadSpaces, recordMerge, recordSpace, restoreMerged, spaceRepos } from "./spaces.js";

const fail = (status, msg) => Object.assign(new Error(msg), { status });

/**
 * @param {{vault: string, store: any, gh: any, token: string | null, user: string, repos: unknown, log: (m: string) => void, backupDir: string}} o
 * token: the caller's GitHub token; null for an invite key (admin: may do everything).
 */
export async function joinSpace(o) {
  const { vault, store, gh, token, user, log } = o;
  if (!Array.isArray(o.repos) || !o.repos.length || o.repos.length > 50) throw fail(400, "repos must be a list of 1-50 owner/name");
  const asked = [...new Set(o.repos.map(normRepo))];
  if (asked.some((r) => !r)) throw fail(400, "every repo must be owner/name");
  const perm = async (r) => (token ? gh.permission(token, r) : { pull: true, push: true, name: r });

  /** @type {{asked: string, name: string, id?: number, push: boolean}[]} */
  const mine = [];
  for (const a of asked) {
    let p = await perm(a);
    if (!p.pull) continue;
    // a fork belongs to the original repository's brain when the caller may open the original
    if (p.source) { const s = await perm(p.source); if (s.pull) p = s; }
    if (!mine.some((m) => m.name === p.name)) mine.push({ asked: a, name: p.name, id: p.id, push: p.push });
  }
  if (!mine.length) throw fail(403, `${user} cannot open any of these repositories on GitHub`);
  const canWrite = async (space) => { for (const r of spaceRepos(vault, space)) if ((await perm(r)).push) return true; return false; };

  const folders = [...new Set([...store.notes.values()].map((n) => n.project))];
  // the name as sent also counts: the list may still hold a renamed repository's old name
  const found = findSpaces(vault, mine.flatMap((m) => [{ name: m.name, id: m.id }, ...(m.asked === m.name ? [] : [{ name: m.asked, id: m.id }])]), folders);
  const pushable = mine.filter((m) => m.push);
  const idsOf = (list) => Object.fromEntries(list.filter((m) => m.id).map((m) => [m.name, m.id]));

  if (!found.length) {
    if (!pushable.length) throw fail(403, "there is no shared brain for this project yet – it is created when someone with push access to the repository joins");
    const repos = pushable.map((m) => m.name).sort();
    const space = /** @type {string} */ (repoSpaceId(repos[0]));
    // the id is free unless a repository of the same name had it before (its space knows another GitHub id)
    if (loadSpaces(vault).spaces[space]) throw fail(409, `the space name ${space} belongs to another repository – ask the host to rename it`);
    recordSpace(vault, space, repos, user, idsOf(pushable));
    log(`space ${space} created by ${user}: ${repos.join(", ")}`);
    return { space, created: true, merged: [], notAdded: mine.filter((m) => !m.push).map((m) => m.asked) };
  }

  const space = found[0];
  const merged = [];
  for (const from of found.slice(1)) {
    if (keptApart(vault, from, space) || !(await canWrite(from)) || !(await canWrite(space))) continue;
    const dest = `${o.backupDir}/before-merge-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    try { cpSync(vault, dest, { recursive: true }); } catch (e) { log(`merge of ${from} stopped, backup failed: ${e.message}`); throw fail(503, "the brain could not be backed up, so nothing was merged – try again later"); }
    // the name forwards first, so a note saved meanwhile already goes to the joined space; a failed move is put back
    recordMerge(vault, from, space, user);
    let m;
    try { m = await store.migrate(from, space, user); }
    catch (e) { restoreMerged(vault, [from], false); throw e; }
    merged.push(from);
    log(`space ${from} merged into ${space} by ${user}: ${m.moved} note(s), commit ${m.commit || "none"}, backup ${dest}`);
  }
  // the caller's other repositories join the space's list (push on each, and never one that has its own space)
  const have = spaceRepos(vault, space);
  const ids = loadSpaces(vault).spaces[space]?.ids || {};
  const renamed = new Map(mine.filter((m) => m.id && !have.includes(m.name)).map((m) => [have.find((r) => ids[r] === m.id) || (have.includes(m.asked) ? m.asked : ""), m.name]));
  renamed.delete("");
  const kept = have.map((r) => renamed.get(r) || r);
  const add = pushable.filter((m) => !kept.includes(m.name) && !findSpaces(vault, [m], folders).some((s) => s !== space)).map((m) => m.name);
  const repos = [...new Set([...kept, ...add])].sort();
  const newIds = Object.fromEntries(Object.entries({ ...Object.fromEntries(Object.entries(ids).map(([r, id]) => [renamed.get(r) || r, id])), ...idsOf(mine) }).filter(([r]) => repos.includes(r)));
  if (repos.join() !== [...have].sort().join() || JSON.stringify(newIds) !== JSON.stringify(ids) || !loadSpaces(vault).spaces[space]) {
    recordSpace(vault, space, repos, user, newIds);
    if (add.length) log(`space ${space} grew by ${user}: ${add.join(", ")}`);
  }
  return { space, created: false, merged, notAdded: mine.filter((m) => !repos.includes(m.name)).map((m) => m.asked) };
}
