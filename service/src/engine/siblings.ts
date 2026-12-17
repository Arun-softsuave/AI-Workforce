/**
 * 3.7 (G-34) – sibling tickets: open work in the same repository that touches the same area.
 *
 * KAN-145 and KAN-155 were built side by side, each blind to the other: both added migration 0142 on the same parent
 * and four backend files conflicted – found only after both PRs were open. This module is DATA only: who the siblings
 * are (shared changed files, requirement id, or epic), whose migrations collide, and what a real merge of the two
 * branches conflicts on (git merge-tree, nothing written). The lead (Claude, skill aiw-research §3) decides to align
 * or to ask; the PR question shows the conflicts and a merge order.
 */
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { listTasks, partsOf, type Task } from "./tasks.js";
import * as G from "../git/git.js";
import { alembicMigrations, type Migration } from "./migrationHeads.js";
import { idPhrases } from "../brain/index.js";
import { knownPrefixes } from "../conductor/find.js";

const CLOSED = new Set(["DONE", "CANCELLED", "FAILED", "REJECTED", "STALE"]);

export interface Sibling {
  id: string; ref: string; project: string; branch: string | null; worktree: string | null; leadId?: string;
  why: string[]; sharedFiles: string[]; created: string; prOpen: boolean;
}
export interface MigrationCollision { project: string; ours: string; theirs: string; sibling: string; why: string }
export interface MergeConflict { project: string; sibling: string; files: string[] }

const okWt = (p: string | null | undefined): p is string => !!p && fs.existsSync(p);
const refOf = (t: Task) => t.source_ref ?? t.id;
const leadOf = (t: Task) => (t.data?.leadId as string | undefined) ?? t.id;

/** Requirement ids (not Jira keys) a ticket names – "FR 212" style, as the index tokenises them. */
function reqIds(t: Task): string[] {
  const k = t.data?.ticket ?? {};
  const jira = knownPrefixes();
  return idPhrases(`${k.title ?? t.title ?? ""}\n${k.description ?? ""}`).filter((p) => !jira.has(p.split(" ")[0].toUpperCase()));
}

/** The repositories this ticket builds: its parts (a lead), or itself. */
function sidesOf(t: Task): Task[] {
  const ps = partsOf(t.id);
  return ps.length ? ps : [t];
}

/** Open work of OTHER tickets in the same repositories that shares files, a requirement id or the epic. */
export function siblingsOf(t: Task, all: Task[] = listTasks({ limit: 2000 })): Sibling[] {
  const me = leadOf(t);
  const mySides = sidesOf(t);
  const myIds = new Set(reqIds(t));
  const myEpic = t.data?.ticket?.parentKey;
  const out: Sibling[] = [];
  for (const side of mySides) {
    const mine = okWt(side.worktree) && side.data?.baseSha ? G.changedFiles(side.worktree, side.data.baseSha) : [];
    for (const o of all) {
      if (CLOSED.has(o.state) || o.project_id !== side.project_id || o.id === side.id || leadOf(o) === me) continue;
      if (o.kind === "lead" || partsOf(o.id).length) continue;                        // its parts carry the repository
      const lead = o.data?.leadId ? all.find((x) => x.id === o.data.leadId) : o;
      const why: string[] = [];
      const theirs = okWt(o.worktree) && o.data?.baseSha ? G.changedFiles(o.worktree, o.data.baseSha) : [];
      const shared = mine.filter((f) => theirs.includes(f));
      if (shared.length) why.push(`${shared.length} file(s) changed by both`);
      const ids = lead ? reqIds(lead).filter((x) => myIds.has(x)) : [];
      if (ids.length) why.push(`same requirement ${ids.map((x) => x.toUpperCase().replace(" ", "-")).join(", ")}`);
      if (myEpic && lead?.data?.ticket?.parentKey === myEpic) why.push(`same epic ${myEpic}`);
      if (!why.length) continue;
      out.push({ id: o.id, ref: lead ? refOf(lead) : refOf(o), project: o.project_id, branch: o.branch, worktree: o.worktree, leadId: lead?.id,
        why, sharedFiles: shared, created: (lead ?? o).created_at, prOpen: !!(o.data?.pr?.url || o.data?.prUrl) });
    }
  }
  return out;
}

/** Migrations a branch adds (alembic, read from its worktree; other migration tools: none known → nothing claimed). */
function addedMigrations(wt: string, baseSha: string): Migration[] {
  const changed = new Set(G.changedFiles(wt, baseSha).map((f) => f.replace(/\\/g, "/")));
  return alembicMigrations(wt).filter((m) => changed.has(m.file));
}

/** Two open branches whose new migrations would collide on merge: the same revision id, the same parent, or the same number. */
export function migrationCollisions(t: Task, sibs: Sibling[] = siblingsOf(t), all: Task[] = listTasks({ limit: 2000 })): MigrationCollision[] {
  const out: MigrationCollision[] = [];
  const num = (f: string) => /(?:^|\/)(\d{3,})[_-]/.exec(f)?.[1];
  for (const side of sidesOf(t)) {
    if (!okWt(side.worktree) || !side.data?.baseSha) continue;
    const ours = addedMigrations(side.worktree, side.data.baseSha);
    if (!ours.length) continue;
    // every open branch of this repository, sibling or not: a migration clash needs no shared file
    const others = all.filter((o) => !CLOSED.has(o.state) && o.project_id === side.project_id && o.id !== side.id && leadOf(o) !== leadOf(t) && okWt(o.worktree) && o.data?.baseSha);
    for (const o of others) {
      const theirs = addedMigrations(o.worktree!, o.data.baseSha);
      const sref = sibs.find((s) => s.id === o.id)?.ref ?? refOf(o.data?.leadId ? (all.find((x) => x.id === o.data.leadId) ?? o) : o);
      for (const a of ours) for (const b of theirs) {
        const why = a.rev === b.rev ? `same revision id ${a.rev}`
          : a.down.some((d) => b.down.includes(d)) ? `both build on ${a.down.find((d) => b.down.includes(d))} – two heads after merging`
          : num(a.file) && num(a.file) === num(b.file) ? `same migration number ${num(a.file)}` : "";
        if (why) out.push({ project: side.project_id, ours: a.file, theirs: b.file, sibling: sref, why });
      }
    }
  }
  return out;
}

/** A real merge of our branch with each sibling's (git merge-tree – nothing is written): the conflicting files. */
export function mergeConflicts(t: Task, sibs: Sibling[] = siblingsOf(t)): MergeConflict[] {
  const out: MergeConflict[] = [];
  for (const side of sidesOf(t)) {
    if (!okWt(side.worktree)) continue;
    const ours = G.headSha(side.worktree);
    for (const s of sibs.filter((x) => x.project === side.project_id && okWt(x.worktree))) {
      const theirs = G.headSha(s.worktree!);
      if (!ours || !theirs || ours === theirs) continue;
      // exit 1 = conflicts (the file list is on stdout); other failures (old git, unrelated histories) say nothing
      const r = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs], { cwd: side.worktree, encoding: "utf8", windowsHide: true });
      if (r.status !== 1) continue;
      const lines = String(r.stdout ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      // output: the tree id, then (only on conflicts) the conflicted file names
      const files = lines.slice(1).filter((f) => !/^[0-9a-f]{40}$/.test(f));
      if (files.length) out.push({ project: side.project_id, sibling: s.ref, files: [...new Set(files)] });
    }
  }
  return out;
}

export interface SiblingReport { siblings: Sibling[]; migrations: MigrationCollision[]; conflicts: MergeConflict[]; order: string[] }

export function siblingReport(t: Task): SiblingReport {
  const all = listTasks({ limit: 2000 });
  const siblings = siblingsOf(t, all);
  const migrations = migrationCollisions(t, siblings, all);
  const conflicts = mergeConflicts(t, siblings);
  // merge order: an open PR first, then the older ticket – the later one rebases on it
  const refs = [...new Set(siblings.map((s) => s.ref))];
  const order = [...siblings].sort((a, b) => Number(b.prOpen) - Number(a.prOpen) || a.created.localeCompare(b.created)).map((s) => s.ref)
    .filter((r, i, a) => a.indexOf(r) === i);
  return { siblings, migrations, conflicts, order: refs.length ? [...order, refOf(t)] : [] };
}

/** The text for the lead's brief and the PR question; "" when there is nothing to say. */
export function siblingBlock(r: SiblingReport): string {
  if (!r.siblings.length && !r.migrations.length) return "";
  const lines: string[] = [];
  for (const s of r.siblings) lines.push(`- ${s.ref} (${s.project}, branch ${s.branch ?? "?"}${s.prOpen ? ", PR open" : ""}): ${s.why.join("; ")}${s.sharedFiles.length ? ` – ${s.sharedFiles.slice(0, 6).join(", ")}${s.sharedFiles.length > 6 ? ", …" : ""}` : ""}`);
  for (const m of r.migrations) lines.push(`- MIGRATION CLASH in ${m.project} with ${m.sibling}: ${m.ours} vs ${m.theirs} – ${m.why}`);
  for (const c of r.conflicts) lines.push(`- MERGE CONFLICT in ${c.project} with ${c.sibling}: ${c.files.slice(0, 8).join(", ")}${c.files.length > 8 ? ", …" : ""}`);
  if (r.order.length > 1) lines.push(`- Merge order: ${r.order.join(" → ")} (the later one rebases on the earlier)`);
  return `## Sibling tickets (open work in the same area – align with them or ask_user; never reuse a migration revision)\n${lines.join("\n")}`;
}
