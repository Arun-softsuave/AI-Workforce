// Vault store: markdown files on disk, in-memory keyword + link index, git commit per write, serialized writes.
import { promises as fsp, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse, serialize, tokens, links, makeId, norm, safeName, validateCandidate, hasSecret, LIMITS, KINDS } from "./notes.js";

const exec = promisify(execFile);
const DAY_MS = 24 * 3600 * 1000;
const LIVE = new Set(["active", "open"]);

export class Store {
  /** @param {{vault: string, log?: (msg: string) => void}} opts */
  constructor(opts) {
    this.vault = opts.vault;
    this.log = opts.log || (() => {});
    /** @type {Map<string, any>} */ this.notes = new Map();
    /** @type {Map<string, Set<string>>} */ this.words = new Map();
    /** @type {Map<string, Set<string>>} */ this.backlinks = new Map();
    this.removed = [];
    this.queue = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(this.vault, { recursive: true });
    const gi = join(this.vault, ".gitignore");
    if (!existsSync(gi)) await fsp.writeFile(gi, ".keys.json\n.keys.json.tmp\n");
    // 3.9.2: the space → repositories list is server state, not note history (an undo must never revert it)
    const giText = readFileSync(gi, "utf8");
    if (!/^\.spaces\.json$/m.test(giText)) await fsp.writeFile(gi, giText.replace(/\n?$/, "\n") + ".spaces.json\n.spaces.json.tmp\n");
    if (!existsSync(join(this.vault, ".git"))) {
      await this.git("init", "-q");
      await this.git("add", "-A");
      await this.git("commit", "-q", "--allow-empty", "-m", "init vault");
    }
    this.rebuild();
  }

  git(...args) {
    return exec("git", ["-c", "user.name=aiw-memory-server", "-c", "user.email=memory-server@localhost", "-c", "core.autocrlf=false",
      "-c", "commit.gpgsign=false", "-C", this.vault, ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  }

  /** Rebuild the whole index from disk. */
  rebuild() {
    this.notes.clear(); this.words.clear(); this.backlinks.clear();
    const rf = join(this.vault, ".removed.json");
    this.removed = existsSync(rf) ? JSON.parse(readFileSync(rf, "utf8")) : [];
    for (const project of safeDirs(this.vault)) {
      for (const kind of safeDirs(join(this.vault, project))) {
        if (!KINDS.includes(kind)) continue;
        const dir = join(this.vault, project, kind);
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".md")) continue;
          const n = parse(readFileSync(join(dir, f), "utf8"));
          if (n && n.id) this.indexNote(n);
        }
      }
    }
  }

  indexNote(n) {
    const old = this.notes.get(n.id);
    if (old) this.unindex(old);
    this.notes.set(n.id, n);
    for (const t of new Set(tokens([n.subject, n.claim, n.body, ...(n.tags || [])].join(" ")))) {
      if (!this.words.has(t)) this.words.set(t, new Set());
      this.words.get(t).add(n.id);
    }
    for (const l of links(n.body)) {
      if (!this.backlinks.has(l)) this.backlinks.set(l, new Set());
      this.backlinks.get(l).add(n.id);
    }
  }

  unindex(n) {
    for (const t of tokens([n.subject, n.claim, n.body, ...(n.tags || [])].join(" "))) this.words.get(t)?.delete(n.id);
    for (const l of links(n.body)) this.backlinks.get(l)?.delete(n.id);
  }

  pathOf(n) { return join(this.vault, n.project, n.kind, `${n.id}.md`); }

  get(id) {
    const n = this.notes.get(id);
    if (!n) return null;
    return { ...n, links: links(n.body), backlinks: [...(this.backlinks.get(id) || [])] };
  }

  search({ project, q, kind, limit = 20, status }) {
    const qt = tokens(q || "");
    const lim = Math.max(1, Math.min(200, Number(limit) || 20));
    const scores = new Map();
    if (qt.length) {
      for (const t of qt) {
        for (const [w, ids] of this.words) {
          if (w !== t && !(t.length >= 3 && w.startsWith(t))) continue;
          for (const id of ids) scores.set(id, (scores.get(id) || 0) + (w === t ? 2 : 1));
        }
      }
    } else for (const id of this.notes.keys()) scores.set(id, 0);
    const out = [];
    for (const [id, score] of scores) {
      const n = this.notes.get(id);
      if (!n || (project && n.project !== project) || (kind && n.kind !== kind)) continue;
      if (status ? n.status !== status : !LIVE.has(n.status)) continue;
      const subj = norm(n.subject);
      const bonus = qt.filter((t) => subj.includes(t)).length;
      out.push({ score: score + bonus + (n.status === "active" ? 0.5 : 0), note: n });
    }
    out.sort((a, b) => b.score - a.score || String(b.note.updated_at).localeCompare(String(a.note.updated_at)));
    return out.slice(0, lim).map((r) => ({ ...r.note, score: r.score }));
  }

  changes({ project, since }) {
    const s = since ? Date.parse(since) : 0;
    const notes = [...this.notes.values()].filter((n) => (!project || n.project === project) && Date.parse(n.updated_at || 0) > s);
    notes.sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
    const removed = this.removed.filter((r) => (!project || r.project === project) && Date.parse(r.at) > s);
    return { now: new Date().toISOString(), notes, removed };
  }

  /** Run fn inside the single write queue. */
  enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  async writeAndCommit(changed, message) {
    for (const n of changed) {
      await fsp.mkdir(join(this.vault, n.project, n.kind), { recursive: true });
      await fsp.writeFile(this.pathOf(n), serialize(n));
    }
    if (!changed.length) return null;
    await this.git("add", "-A");
    await this.git("commit", "-q", "-m", message);
    const { stdout } = await this.git("rev-parse", "HEAD");
    for (const n of changed) this.indexNote(n);
    return stdout.trim();
  }

  /**
   * Apply the save logic to candidate notes.
   * @param {any[]} candidates @param {string} user
   */
  save(candidates, user) {
    return this.enqueue(async () => {
      const results = [];
      let droppedSecrets = 0;
      /** @type {Map<string, any>} */ const changed = new Map();
      const now = new Date().toISOString();
      const touch = (n) => { n.updated_at = now; changed.set(n.id, n); };
      for (const c of candidates.slice(0, LIMITS.notesPerRequest)) {
        const v = validateCandidate(c, user);
        if (v.error) { results.push({ action: "rejected", reason: v.error }); continue; }
        const cand = v.note;
        if (hasSecret(cand)) { droppedSecrets++; results.push({ action: "dropped", reason: "secret" }); continue; }
        const subj = norm(cand.subject);
        const claim = norm(cand.claim);
        const ids = new Set([...this.notes.keys(), ...changed.keys()]);
        const live = [...ids].map((id) => changed.get(id) || structuredClone(this.notes.get(id)))
          .filter((n) => n.project === cand.project && LIVE.has(n.status));
        const same = live.find((n) => norm(n.claim) === claim && (!subj || norm(n.subject) === subj));
        if (same) {
          const ref = cand.source_ref || `${cand.source}:${cand.said_by}:${cand.said_at}`;
          if (!same.seen_in.includes(ref) && ref !== same.source_ref) { same.seen_in = [...same.seen_in, ref]; touch(same); }
          results.push({ action: "skipped", id: same.id });
          continue;
        }
        const note = { ...cand, id: makeId(cand), status: cand.kind === "open" ? "open" : "active", seen_in: [], conflicts_with: [], created_at: now };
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
      const counts = results.reduce((a, r) => ((a[r.action] = (a[r.action] || 0) + 1), a), {});
      const commit = await this.writeAndCommit([...changed.values()],
        `save by ${user}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing"}`);
      return { commit, results, droppedSecrets };
    });
  }

  markWrong({ id, by, reason }) {
    return this.enqueue(async () => {
      const n = this.notes.get(id);
      if (!n) return null;
      const upd = { ...n, status: "wrong", wrong_by: String(by || ""), wrong_reason: String(reason || "").slice(0, 500), updated_at: new Date().toISOString() };
      const commit = await this.writeAndCommit([upd], `mark wrong ${id} by ${upd.wrong_by}`);
      return { commit, note: upd };
    });
  }

  /** The project folders a commit touched (for checking who may undo it). */
  async commitProjects(commit) {
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) return [];
    try {
      const { stdout } = await this.git("show", "--name-only", "--format=", commit);
      return [...new Set(stdout.split(/\r?\n/).map((l) => l.split("/")[0]).filter((p) => p && safeName(p) && !p.startsWith(".")))];
    } catch { return []; }
  }

  /**
   * 3.9.2: move a project's notes to another project / space folder (a local project id becoming a repo space).
   * Every note keeps its id; its `project` field is rewritten. One commit. Returns how many notes moved.
   */
  migrate(from, to, by) {
    return this.enqueue(async () => {
      if (!safeName(from) || !safeName(to) || from === to) return { moved: 0 };
      const moving = [...this.notes.values()].filter((n) => n.project === from);
      if (!moving.length) return { moved: 0 };
      for (const n of moving) {
        await fsp.rm(this.pathOf(n), { force: true });
        n.project = to; n.updated_at = new Date().toISOString();
      }
      for (const r of this.removed) if (r.project === from) r.project = to;
      if (this.removed.length) await fsp.writeFile(join(this.vault, ".removed.json"), JSON.stringify(this.removed, null, 1));
      // remove only the now-empty folders (never a recursive delete)
      for (const k of KINDS) await fsp.rmdir(join(this.vault, from, k)).catch(() => {});
      await fsp.rmdir(join(this.vault, from)).catch(() => {});
      const commit = await this.writeAndCommit(moving, `move ${moving.length} note(s) from ${from} to ${to} by ${by}`);
      return { moved: moving.length, commit };
    });
  }

  undo(commit) {
    return this.enqueue(async () => {
      if (!/^[0-9a-f]{7,40}$/i.test(commit)) return { error: "bad commit id", status: 400 };
      try { await this.git("cat-file", "-e", `${commit}^{commit}`); } catch { return { error: "unknown commit", status: 404 }; }
      const before = new Map([...this.notes].map(([id, n]) => [id, serialize(n)]));
      try { await this.git("revert", "--no-edit", commit); } catch (e) {
        await this.git("revert", "--abort").catch(() => {});
        return { error: "revert failed (conflicts with later changes)", status: 409 };
      }
      const { stdout } = await this.git("rev-parse", "HEAD");
      this.rebuild();
      const now = new Date().toISOString();
      const changed = [];
      for (const [id, n] of this.notes) if (before.get(id) !== serialize(n)) { n.updated_at = now; changed.push(n); }
      const gone = [...before.keys()].filter((id) => !this.notes.has(id));
      for (const id of gone) {
        const p = parse(before.get(id));
        this.removed.push({ id, project: p?.project, at: now });
      }
      if (gone.length) await fsp.writeFile(join(this.vault, ".removed.json"), JSON.stringify(this.removed, null, 1));
      const sync = changed.length || gone.length ? await this.writeAndCommit(changed.length ? changed : [], `sync after undo of ${commit}`) : null;
      if (!sync && gone.length) { await this.git("add", "-A"); await this.git("commit", "-q", "-m", `sync after undo of ${commit}`); }
      return { reverted: commit, commit: stdout.trim(), changed: changed.map((n) => n.id), removed: gone };
    });
  }
}

function safeDirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => safeName(d) && !d.startsWith(".") && statSync(join(dir, d)).isDirectory());
}

