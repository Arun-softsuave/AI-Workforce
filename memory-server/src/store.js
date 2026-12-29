// Vault store: markdown files on disk, in-memory keyword + link index, git commit per write, serialized writes.
import { promises as fsp, existsSync, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { parse, serialize, tokens, links, makeId, norm, safeName, validateCandidate, hasSecret, isHubTarget, withHeader, LIMITS, KINDS } from "./notes.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
// 3.9.3 (G6): Obsidian graph colour groups by kind (folder), written once when missing; replaced / wrong notes hidden
const GRAPH_COLORS = { decision: 0x4e79a7, requirement: 0xf28e2b, rule: 0xe15759, lesson: 0x76b7b2, fact: 0x59a14f, convention: 0xedc948,
  doc: 0xb07aa1, answer: 0xff9da7, open: 0x9c755f, owner: 0xbab0ac, date: 0x86bcb6, hub: 0x8cd17d };
export function obsidianGraphConfig() {
  return {
    "collapse-filter": false, search: "-[status:replaced] -[status:wrong] -path:.obsidian", showTags: false, showAttachments: false, hideUnresolved: false, showOrphans: true,
    colorGroups: Object.entries(GRAPH_COLORS).map(([k, rgb]) => ({ query: `path:${k}/`, color: { a: 1, rgb } })),
    showArrow: true, nodeSizeMultiplier: 1.2, lineSizeMultiplier: 1,
  };
}

/** 3.9.4 (O2): read-friendly Obsidian defaults for a space vault. */
export const OBSIDIAN_APP = { defaultViewMode: "preview", readableLineLength: true, propertiesInDocument: "hidden", alwaysUpdateLinks: false, showUnsupportedFiles: false };

/**
 * 3.9.4 (O2): each space folder is its own Obsidian vault (one graph per project) – write its .obsidian config when
 * missing (graph colours by kind, replaced / wrong hidden; read-friendly app settings). Never overwrites a user's change.
 */
export function ensureSpaceObsidian(dir) {
  const od = join(dir, ".obsidian");
  try {
    mkdirSync(od, { recursive: true });
    if (!existsSync(join(od, "graph.json"))) writeFileSync(join(od, "graph.json"), JSON.stringify(obsidianGraphConfig(), null, 2));
    if (!existsSync(join(od, "app.json"))) writeFileSync(join(od, "app.json"), JSON.stringify(OBSIDIAN_APP, null, 2));
    return true;
  } catch { return false; }
}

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
    /** @type {Map<string, string>} path → sha of what the server itself last wrote (the watcher ignores those) */
    this.written = new Map();
    this.watcher = null;
  }

  async init() {
    await fsp.mkdir(this.vault, { recursive: true });
    const gi = join(this.vault, ".gitignore");
    if (!existsSync(gi)) await fsp.writeFile(gi, ".keys.json\n.keys.json.tmp\n");
    // 3.9.2: the space → repositories list is server state, not note history (an undo must never revert it)
    const giText = readFileSync(gi, "utf8");
    if (!/^\.spaces\.json$/m.test(giText)) await fsp.writeFile(gi, giText.replace(/\n?$/, "\n") + ".spaces.json\n.spaces.json.tmp\n");
    // 3.9.3: the graph view-token secret is server state; Obsidian's own layout files are noise (its graph config is kept)
    const gi2 = readFileSync(gi, "utf8");
    if (!/^\.viewkey$/m.test(gi2)) await fsp.writeFile(gi, gi2.replace(/\n?$/, "\n") + ".viewkey\n.obsidian/workspace*\n**/.obsidian/workspace*\n");
    const og = join(this.vault, ".obsidian", "graph.json");
    if (!existsSync(og)) { await fsp.mkdir(join(this.vault, ".obsidian"), { recursive: true }); await fsp.writeFile(og, JSON.stringify(obsidianGraphConfig(), null, 2)); }
    if (!existsSync(join(this.vault, ".git"))) {
      await this.git("init", "-q");
      await this.git("add", "-A");
      await this.git("commit", "-q", "--allow-empty", "-m", "init vault");
    }
    this.rebuild();
    for (const space of safeDirs(this.vault)) ensureSpaceObsidian(join(this.vault, space));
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

  // a hub's file is named after its link target (subject) so Obsidian resolves [[topic-x]] to it; its id is space-unique
  pathOf(n) { return join(this.vault, n.project, n.kind, `${n.kind === "hub" && safeName(n.subject) ? n.subject : n.id}.md`); }

  /** 3.9.3 (G6): hub notes for the topic / person / doc / ticket links of these notes that have none yet. */
  hubsFor(notes, now) {
    const out = [];
    const seen = new Set();
    const byId = new Map(notes.map((n) => [n.id, n]));
    for (const n of notes) {
      if (n.kind === "hub") continue;
      for (const t of links(n.body)) {
        if (!isHubTarget(t)) continue;
        const id = `${n.project}--${t}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const what = t.startsWith("topic-") ? "Topic" : t.startsWith("person-") ? "Person" : t.startsWith("doc-") ? "Document" : "Ticket";
        // 3.9.4 (O4): the hub lists its notes (live ones, newest first) so Obsidian's hub page and backlinks are useful
        const members = new Map();
        for (const mid of this.backlinks.get(t) || []) { const m = byId.get(mid) || this.notes.get(mid); if (m && m.kind !== "hub") members.set(mid, m); }
        for (const m of notes) if (m.kind !== "hub" && links(m.body).includes(t)) members.set(m.id, m);
        const live = [...members.values()].filter((m) => m.project === n.project && (m.status === "active" || m.status === "open"))
          .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || ""))).slice(0, 200);
        const list = live.map((m) => `- [[${m.id}]] ${String(m.claim || "").replace(/\s+/g, " ").slice(0, 90)}`).join("\n");
        const body = `> **Hub** · ${what.toLowerCase()} · ${live.length} note(s)\n\n${what} hub: every note that links [[${t}]] belongs to this cluster.\n\n## Notes\n${list || "(none yet)"}`;
        const old = this.notes.get(id);
        if (old && old.body === body) continue;
        out.push({ ...(old || { id, project: n.project, kind: "hub", status: "active", source: "aiw", source_ref: "", said_by: "aiw-memory-server", said_at: now,
          subject: t, claim: `${what} ${t.replace(/^(topic|person|doc)-/, "")}`, seen_in: [], conflicts_with: [], tags: ["hub"], created_at: now }), body, updated_at: now });
      }
    }
    return out;
  }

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
    // 3.9.4: while a write is in flight its notes carry an updated_at from its start but are indexed only after the git
    // commit – "now" must not pass that start, or a client syncing meanwhile would skip those notes for good
    // 3.11: always 1 ms back – the next queued write can start in this very millisecond, and its notes were skipped for good
    const now = new Date((this.writeStarted || Date.now()) - 1);
    return { now: now.toISOString(), notes, removed };
  }

  /** Run fn inside the single write queue (marks when the running write started, for changes()). */
  enqueue(fn0) {
    const fn = async () => { this.writeStarted = Date.now(); try { return await fn0(); } finally { this.writeStarted = 0; } };
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /**
   * Write the notes and commit. 3.9.3: only the files written here (and `extra` paths, e.g. folders a move emptied or
   * .removed.json) are staged – never `add -A`, so a stray or secret file someone dropped into the vault is not committed.
   */
  async writeAndCommit(changed, message, extra = []) {
    const staged = [];
    for (const n of changed) {
      const fresh = !existsSync(join(this.vault, n.project));
      await fsp.mkdir(join(this.vault, n.project, n.kind), { recursive: true });
      if (fresh) { ensureSpaceObsidian(join(this.vault, n.project)); this.onNewSpace?.(n.project, join(this.vault, n.project)); }
      const p = this.pathOf(n);
      const text = serialize(n);
      this.written.set(p, sha(text));
      await fsp.writeFile(p, text);
      staged.push(p);
    }
    if (!changed.length && !extra.length) return null;
    const rel = [...staged, ...extra].map((p) => p.startsWith(this.vault) ? p.slice(this.vault.length + 1) : p).map((p) => p.replace(/\\/g, "/"));
    await this.git("add", "-A", "--", ...rel);
    const { stdout: st } = await this.git("diff", "--cached", "--name-only");
    if (!st.trim()) { for (const n of changed) this.indexNote(n); return null; }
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
          .filter((n) => n.project === cand.project && LIVE.has(n.status) && n.kind !== "hub");
        const same = live.find((n) => norm(n.claim) === claim && (!subj || norm(n.subject) === subj));
        if (same) {
          const ref = cand.source_ref || `${cand.source}:${cand.said_by}:${cand.said_at}`;
          if (!same.seen_in.includes(ref) && ref !== same.source_ref) { same.seen_in = [...same.seen_in, ref]; touch(same); }
          // 3.9.3: a repeat may add tags (e.g. "verified" once a fact or lesson is proven)
          const newTags = (cand.tags || []).filter((t) => !(same.tags || []).includes(t));
          if (newTags.length) { same.tags = [...(same.tags || []), ...newTags].slice(0, 20); touch(same); }
          results.push({ action: "skipped", id: same.id });
          continue;
        }
        const note = { ...cand, id: makeId(cand), status: cand.kind === "open" ? "open" : "active", seen_in: [], conflicts_with: [], created_at: now };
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
      const counts = results.reduce((a, r) => ((a[r.action] = (a[r.action] || 0) + 1), a), {});
      const hubs = this.hubsFor([...changed.values()], now);
      if (hubs.length) counts.hub = hubs.length;
      const commit = await this.writeAndCommit([...changed.values(), ...hubs],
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

  /** 3.9.3 (G7): one space as a graph – every note (all statuses; the page filters) and its resolved [[links]]. */
  graph(space) {
    const nodes = [];
    const edges = [];
    const bySubjectHub = (t) => `${space}--${t}`;
    for (const n of this.notes.values()) {
      if (n.project !== space) continue;
      nodes.push({ id: n.id, kind: n.kind, status: n.status, subject: n.subject, claim: String(n.claim || "").slice(0, 400), body: String(n.body || "").slice(0, 4000),
        said_by: n.said_by, said_at: n.said_at, source: n.source, source_ref: n.source_ref, updated_at: n.updated_at });
      for (const t of links(n.body)) {
        const target = this.notes.get(t)?.project === space ? t : this.notes.has(bySubjectHub(t)) ? bySubjectHub(t) : null;
        if (target && target !== n.id) edges.push({ from: n.id, to: target });
      }
    }
    return { space, nodes, edges };
  }

  /**
   * 3.9.3 (G8): watch the vault for notes edited or added by hand (Obsidian on the host). A valid note .md under
   * <space>/<kind>/ is re-indexed, committed and shows in /changes; invalid files and files with a secret are logged and
   * ignored (never staged). Files the server wrote itself are recognised by their hash. Deletions are only logged.
   */
  startWatch(debounceMs = 1000) {
    if (this.watcher) return;
    const pending = new Set();
    let timer = null;
    try {
      this.watcher = watch(this.vault, { recursive: true }, (_ev, file) => {
        if (!file || !String(file).endsWith(".md")) return;
        pending.add(String(file));
        clearTimeout(timer);
        timer = setTimeout(() => { const list = [...pending]; pending.clear(); for (const f of list) this.handEdit(f).catch((e) => this.log(`watch: ${f}: ${e.message}`)); }, debounceMs);
      });
      this.watcher.on("error", (e) => this.log(`watch error: ${e.message}`));
      this.watcher.unref?.();               // never keeps the process alive on its own
    } catch (e) { this.log(`watch unavailable: ${e.message}`); }
  }

  stopWatch() { try { this.watcher?.close(); } catch { /* closed */ } this.watcher = null; }

  handEdit(rel) {
    return this.enqueue(async () => {
      const parts = rel.split(/[\\/]/);
      if (parts.length !== 3 || parts.some((p) => p.startsWith("."))) return { ignored: "not a note path" };
      const [space, kind, file] = parts;
      const abs = join(this.vault, space, kind, file);
      if (!safeName(space) || !KINDS.includes(kind) || kind === "hub") return { ignored: "not a note folder" };
      if (!existsSync(abs)) { this.log(`watch: ${rel} was removed by hand (not propagated)`); return { ignored: "removed" }; }
      const text = readFileSync(abs, "utf8");
      if (this.written.get(abs) === sha(text)) return { ignored: "own write" };
      const n = parse(text);
      const id = file.slice(0, -3);
      if (!n || !safeName(id)) { this.log(`watch: ${rel} ignored – no valid frontmatter`); return { ignored: "invalid" }; }
      if (n.kind && n.kind !== kind) { this.log(`watch: ${rel} ignored – kind "${n.kind}" does not match its folder`); return { ignored: "invalid" }; }
      const v = validateCandidate({ ...n, project: space, kind, source: n.source || "obsidian" }, n.said_by || "obsidian");
      if (v.error) { this.log(`watch: ${rel} ignored – ${v.error}`); return { ignored: "invalid" }; }
      if (hasSecret(v.note)) { this.log(`watch: ${rel} ignored – looks like it contains a secret (not committed)`); return { ignored: "secret" }; }
      const old = this.notes.get(id);
      const now = new Date().toISOString();
      const note = { ...v.note, id, status: ["active", "replaced", "wrong", "open"].includes(n.status) ? n.status : old?.status || "active",
        replaces: n.replaces || old?.replaces, replaced_by: n.replaced_by || old?.replaced_by, seen_in: n.seen_in || [], conflicts_with: n.conflicts_with || [],
        created_at: old?.created_at || n.created_at || now, updated_at: now };
      if (old && serialize({ ...old, updated_at: "" }) === serialize({ ...note, updated_at: "" })) { this.written.set(abs, sha(text)); return { ignored: "unchanged" }; }
      const commit = await this.writeAndCommit([note, ...this.hubsFor([note], now)], `hand edit ${space}/${kind}/${id}`);
      this.log(`watch: re-indexed hand edit ${rel} (commit ${commit || "none"})`);
      return { id, commit };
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
      // (3.9.4: the two Obsidian config files this server wrote for the old folder – nothing else, never recursive)
      for (const f of ["graph.json", "app.json"]) await fsp.rm(join(this.vault, from, ".obsidian", f), { force: true }).catch(() => {});
      await fsp.rmdir(join(this.vault, from, ".obsidian")).catch(() => {});
      ensureSpaceObsidian(join(this.vault, to));
      await fsp.rmdir(join(this.vault, from)).catch(() => {});
      const extra = [from, ...(this.removed.length ? [".removed.json"] : [])];
      const commit = await this.writeAndCommit(moving, `move ${moving.length} note(s) from ${from} to ${to} by ${by}`, extra);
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
      if (changed.length || gone.length) await this.writeAndCommit(changed, `sync after undo of ${commit}`, gone.length ? [".removed.json"] : []);
      return { reverted: commit, commit: stdout.trim(), changed: changed.map((n) => n.id), removed: gone };
    });
  }
}

function safeDirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => safeName(d) && !d.startsWith(".") && statSync(join(dir, d)).isDirectory());
}

