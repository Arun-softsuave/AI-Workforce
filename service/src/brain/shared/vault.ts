/**
 * 3.9 Shared Brain (M2/M3): a vault of notes on disk – a port of memory-server/src/store.js with the SAME save logic
 * (same claim → skip + seen_in; same subject, different people < 1 day → both open; same subject otherwise → replace with
 * links both ways; else create), search scoring, changes feed, mark-wrong and undo. Used by the local backend (no
 * sharing) and the git backend (the vault is a clone of a shared private repository).
 */
import { promises as fsp, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse, serialize, tokens, links, makeId, norm, safeName, validateCandidate, hasSecret, withHeader, LIMITS, KINDS, type Note, type SaveResult } from "./notes.js";

const exec = promisify(execFile);
const DAY_MS = 24 * 3600 * 1000;
const LIVE = new Set(["active", "open"]);

export class Locks {
  map = new Map<string, { holder: string; expires: number }>();
  acquire(project: string, source: string, holder: string, ttlSec = 600): { ok: boolean; holder: string; expires: string } {
    const k = `${project}|${source}`;
    const cur = this.map.get(k);
    const now = Date.now();
    if (cur && cur.expires > now && cur.holder !== holder) return { ok: false, holder: cur.holder, expires: new Date(cur.expires).toISOString() };
    const expires = now + Math.max(5, Math.min(86400, Number(ttlSec) || 600)) * 1000;
    this.map.set(k, { holder, expires });
    return { ok: true, holder, expires: new Date(expires).toISOString() };
  }
  release(project: string, source: string, holder: string): { ok: boolean; holder?: string } {
    const k = `${project}|${source}`;
    const cur = this.map.get(k);
    if (!cur) return { ok: true };
    if (cur.holder !== holder && cur.expires > Date.now()) return { ok: false, holder: cur.holder };
    this.map.delete(k);
    return { ok: true };
  }
}

export interface VaultOpts { vault: string; git?: boolean; log?: (m: string) => void }

export class VaultStore {
  vault: string; useGit: boolean; log: (m: string) => void;
  notes = new Map<string, Note>();
  words = new Map<string, Set<string>>();
  backlinks = new Map<string, Set<string>>();
  removed: { id: string; project?: string; at: string }[] = [];
  queue: Promise<unknown> = Promise.resolve();
  /** When the running write started (0: none). */ writeStarted = 0;

  constructor(o: VaultOpts) { this.vault = o.vault; this.useGit = o.git !== false; this.log = o.log ?? (() => {}); }

  async init(): Promise<void> {
    await fsp.mkdir(this.vault, { recursive: true });
    if (this.useGit && !existsSync(join(this.vault, ".git"))) {
      await this.git("init", "-q");
      await this.git("commit", "-q", "--allow-empty", "-m", "init vault");
    }
    this.rebuild();
  }

  git(...args: string[]): Promise<{ stdout: string; stderr: string }> {
    return exec("git", ["-c", "user.name=aiw-brain", "-c", "user.email=aiw-brain@localhost", "-c", "core.autocrlf=false",
      "-c", "commit.gpgsign=false", "-C", this.vault, ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }) as any;
  }

  rebuild(): void {
    this.notes.clear(); this.words.clear(); this.backlinks.clear();
    const rf = join(this.vault, ".removed.json");
    try { this.removed = existsSync(rf) ? JSON.parse(readFileSync(rf, "utf8")) : []; } catch { this.removed = []; }
    for (const project of safeDirs(this.vault)) {
      for (const kind of safeDirs(join(this.vault, project))) {
        if (!(KINDS as readonly string[]).includes(kind)) continue;
        const dir = join(this.vault, project, kind);
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".md")) continue;
          const n = parse(readFileSync(join(dir, f), "utf8"));
          if (n && n.id) this.indexNote(n);
        }
      }
    }
  }

  indexNote(n: Note): void {
    const old = this.notes.get(n.id);
    if (old) this.unindex(old);
    this.notes.set(n.id, n);
    for (const t of new Set(tokens([n.subject, n.claim, n.body, ...(n.tags || [])].join(" ")))) {
      if (!this.words.has(t)) this.words.set(t, new Set());
      this.words.get(t)!.add(n.id);
    }
    for (const l of links(n.body)) {
      if (!this.backlinks.has(l)) this.backlinks.set(l, new Set());
      this.backlinks.get(l)!.add(n.id);
    }
  }

  unindex(n: Note): void {
    for (const t of tokens([n.subject, n.claim, n.body, ...(n.tags || [])].join(" "))) this.words.get(t)?.delete(n.id);
    for (const l of links(n.body)) this.backlinks.get(l)?.delete(n.id);
  }

  pathOf(n: Note): string { return join(this.vault, n.project, n.kind, `${n.id}.md`); }

  get(id: string): (Note & { links: string[]; backlinks: string[] }) | null {
    const n = this.notes.get(id);
    if (!n) return null;
    return { ...n, links: links(n.body), backlinks: [...(this.backlinks.get(id) || [])] };
  }

  search(o: { project?: string; q?: string; kind?: string; limit?: number; status?: string }): Note[] {
    return searchNotes(this.notes, o, this.words);
  }

  changes(o: { project?: string; since?: string }): { now: string; notes: Note[]; removed: { id: string; project?: string; at: string }[] } {
    const s = o.since ? Date.parse(o.since) : 0;
    const notes = [...this.notes.values()].filter((n) => (!o.project || n.project === o.project) && Date.parse(n.updated_at || "0") > s);
    notes.sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
    const removed = this.removed.filter((r) => (!o.project || r.project === o.project) && Date.parse(r.at) > s);
    // 3.11 (as the server): "now" stays before the running write and 1 ms back – notes are stamped at a write's start but
    // listed only after its commit, so a sync in between moved past them and they were never fetched
    return { now: new Date((this.writeStarted || Date.now()) - 1).toISOString(), notes, removed };
  }

  enqueue<T>(fn0: () => Promise<T>): Promise<T> {
    const fn = async () => { this.writeStarted = Date.now(); try { return await fn0(); } finally { this.writeStarted = 0; } };
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  async writeAndCommit(changed: Note[], message: string): Promise<string | null> {
    for (const n of changed) {
      await fsp.mkdir(join(this.vault, n.project, n.kind), { recursive: true });
      await fsp.writeFile(this.pathOf(n), serialize(n));
    }
    if (!changed.length) return null;
    for (const n of changed) this.indexNote(n);
    if (!this.useGit) return null;
    await this.git("add", "-A");
    await this.git("commit", "-q", "-m", message);
    const { stdout } = await this.git("rev-parse", "HEAD");
    return stdout.trim();
  }

  /** The M3 save logic – line for line the server's Store.save. */
  save(candidates: any[], user: string): Promise<SaveResult> {
    return this.enqueue(async () => {
      const results: SaveResult["results"] = [];
      let droppedSecrets = 0;
      const changed = new Map<string, Note>();
      const now = new Date().toISOString();
      const touch = (n: Note) => { n.updated_at = now; changed.set(n.id, n); };
      for (const c of candidates.slice(0, LIMITS.notesPerRequest)) {
        const v = validateCandidate(c, user);
        if (v.error !== undefined) { results.push({ action: "rejected", reason: v.error }); continue; }
        const cand = v.note!;
        if (hasSecret(cand)) { droppedSecrets++; results.push({ action: "dropped", reason: "secret" }); continue; }
        const subj = norm(cand.subject);
        const claim = norm(cand.claim);
        const ids = new Set([...this.notes.keys(), ...changed.keys()]);
        const live = [...ids].map((id) => changed.get(id) || structuredClone(this.notes.get(id)!))
          .filter((n) => n.project === cand.project && LIVE.has(n.status) && n.kind !== "hub");
        const same = live.find((n) => norm(n.claim) === claim && (!subj || norm(n.subject) === subj));
        if (same) {
          const ref = cand.source_ref || `${cand.source}:${cand.said_by}:${cand.said_at}`;
          if (!same.seen_in.includes(ref) && ref !== same.source_ref) { same.seen_in = [...same.seen_in, ref]; touch(same); }
          // 3.9.3 (as the server): a repeat may add tags
          const newTags = (cand.tags || []).filter((t: string) => !(same.tags || []).includes(t));
          if (newTags.length) { same.tags = [...(same.tags || []), ...newTags].slice(0, 20); touch(same); }
          results.push({ action: "skipped", id: same.id });
          continue;
        }
        const note = { ...(cand as any), id: makeId(cand as any), status: cand.kind === "open" ? "open" : "active", seen_in: [], conflicts_with: [], created_at: now } as Note;
        note.body = withHeader(note);
        const prev = subj ? live.filter((n) => norm(n.subject) === subj).sort((a, b) => String(b.said_at).localeCompare(String(a.said_at))) : [];
        if (prev.length) {
          const old = prev[0];
          const close = Math.abs(Date.parse(note.said_at) - Date.parse(old.said_at)) < DAY_MS;
          if (close && old.said_by && note.said_by && norm(old.said_by) !== norm(note.said_by)) {
            note.status = "open"; old.status = "open";
            note.conflicts_with = [old.id]; old.conflicts_with = [...new Set([...old.conflicts_with, note.id])];
            note.body += `\n\nConflicts with [[${old.id}]] (not agreed).`;
            touch(old); touch(note);
            results.push({ action: "open", id: note.id, conflicts_with: old.id });
            continue;
          }
          for (const o of prev) {
            o.status = "replaced"; o.replaced_by = note.id;
            o.body = o.body.replace(/\n\nReplaced by \[\[[^\]]+\]\]\.$/, "") + `\n\nReplaced by [[${note.id}]].`;
            touch(o);
          }
          note.replaces = old.id;
          note.body += `\n\nReplaces [[${old.id}]].`;
          touch(note);
          results.push({ action: "replaced", id: note.id, replaces: old.id });
          continue;
        }
        touch(note);
        results.push({ action: "created", id: note.id });
      }
      if (droppedSecrets) this.log(`save: dropped ${droppedSecrets} note(s) that looked like they contain a secret`);
      const counts = results.reduce((a, r) => ((a[r.action] = (a[r.action] || 0) + 1), a), {} as Record<string, number>);
      const commit = await this.writeAndCommit([...changed.values()],
        `save by ${user}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing"}`);
      return { commit, results, droppedSecrets };
    });
  }

  markWrong(o: { id: string; by?: string; reason?: string }): Promise<{ commit: string | null; note: Note } | null> {
    return this.enqueue(async () => {
      const n = this.notes.get(o.id);
      if (!n) return null;
      const upd: Note = { ...n, status: "wrong", wrong_by: String(o.by || ""), wrong_reason: String(o.reason || "").slice(0, 500), updated_at: new Date().toISOString() };
      const commit = await this.writeAndCommit([upd], `mark wrong ${o.id} by ${upd.wrong_by}`);
      return { commit, note: upd };
    });
  }

  /** git revert of one commit (git vaults only); the same contract as the server's /undo. */
  undo(commit: string): Promise<{ error?: string; status?: number; reverted?: string; commit?: string; changed?: string[]; removed?: string[] }> {
    return this.enqueue(async () => {
      if (!this.useGit) return { error: "this backend keeps no history", status: 400 };
      if (!/^[0-9a-f]{7,40}$/i.test(commit)) return { error: "bad commit id", status: 400 };
      try { await this.git("cat-file", "-e", `${commit}^{commit}`); } catch { return { error: "unknown commit", status: 404 }; }
      const before = new Map([...this.notes].map(([id, n]) => [id, serialize(n)]));
      try { await this.git("revert", "--no-edit", commit); } catch {
        await this.git("revert", "--abort").catch(() => {});
        return { error: "revert failed (conflicts with later changes)", status: 409 };
      }
      const { stdout } = await this.git("rev-parse", "HEAD");
      this.rebuild();
      const now = new Date().toISOString();
      const changed: Note[] = [];
      for (const [id, n] of this.notes) if (before.get(id) !== serialize(n)) { n.updated_at = now; changed.push(n); }
      const gone = [...before.keys()].filter((id) => !this.notes.has(id));
      for (const id of gone) this.removed.push({ id, project: parse(before.get(id)!)?.project, at: now });
      if (gone.length) await fsp.writeFile(join(this.vault, ".removed.json"), JSON.stringify(this.removed, null, 1));
      const sync = changed.length ? await this.writeAndCommit(changed, `sync after undo of ${commit}`) : null;
      if (!sync && gone.length) { await this.git("add", "-A"); await this.git("commit", "-q", "-m", `sync after undo of ${commit}`); }
      return { reverted: commit, commit: stdout.trim(), changed: changed.map((n) => n.id), removed: gone };
    });
  }
}

/** The server's search scoring (exact token 2, prefix 1, subject bonus, active +0.5), over any map of notes. */
export function searchNotes(notes: Map<string, Note>, o: { project?: string; q?: string; kind?: string; limit?: number; status?: string }, words?: Map<string, Set<string>>): Note[] {
  const qt = tokens(o.q || "");
  const lim = Math.max(1, Math.min(200, Number(o.limit) || 20));
  const scores = new Map<string, number>();
  if (qt.length) {
    const idx = words ?? buildWords(notes);
    for (const t of qt) {
      for (const [w, ids] of idx) {
        if (w !== t && !(t.length >= 3 && w.startsWith(t))) continue;
        for (const id of ids) scores.set(id, (scores.get(id) || 0) + (w === t ? 2 : 1));
      }
    }
  } else for (const id of notes.keys()) scores.set(id, 0);
  const out: { score: number; note: Note }[] = [];
  for (const [id, score] of scores) {
    const n = notes.get(id);
    if (!n || (o.project && n.project !== o.project) || (o.kind && n.kind !== o.kind)) continue;
    if (o.status ? n.status !== o.status : !LIVE.has(n.status)) continue;
    const subj = norm(n.subject);
    const bonus = qt.filter((t) => subj.includes(t)).length;
    out.push({ score: score + bonus + (n.status === "active" ? 0.5 : 0), note: n });
  }
  out.sort((a, b) => b.score - a.score || String(b.note.updated_at).localeCompare(String(a.note.updated_at)));
  return out.slice(0, lim).map((r) => ({ ...r.note, score: r.score }));
}

function buildWords(notes: Map<string, Note>): Map<string, Set<string>> {
  const w = new Map<string, Set<string>>();
  for (const n of notes.values()) for (const t of new Set(tokens([n.subject, n.claim, n.body, ...(n.tags || [])].join(" ")))) {
    if (!w.has(t)) w.set(t, new Set());
    w.get(t)!.add(n.id);
  }
  return w;
}

function safeDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => safeName(d) && !d.startsWith(".") && statSync(join(dir, d)).isDirectory());
}
