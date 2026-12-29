// HTTP JSON API over the vault store.
import { createServer as httpServer } from "node:http";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Store } from "./store.js";
import { authenticate } from "./auth.js";
import { LIMITS, safeName } from "./notes.js";
import { GitHubAuth, githubToken } from "./github.js";
import { spaceRepos, planRegister, recordSpace, loadSpaces, resolveSpace, findSpaces, restoreMerged } from "./spaces.js";
import { joinSpace } from "./join.js";
import { issueViewToken, checkViewToken } from "./viewtoken.js";
import { GRAPH_HTML } from "./graphPage.js";
import { homeHtml, HOME_CSP } from "./homePage.js";

export class Locks {
  constructor() { /** @type {Map<string, {holder: string, expires: number}>} */ this.map = new Map(); }
  acquire(project, source, holder, ttlSec = 600) {
    const k = `${project}|${source}`;
    const cur = this.map.get(k);
    const now = Date.now();
    if (cur && cur.expires > now && cur.holder !== holder) return { ok: false, holder: cur.holder, expires: new Date(cur.expires).toISOString() };
    const expires = now + Math.max(5, Math.min(86400, Number(ttlSec) || 600)) * 1000;
    this.map.set(k, { holder, expires });
    return { ok: true, holder, expires: new Date(expires).toISOString() };
  }
  release(project, source, holder) {
    const k = `${project}|${source}`;
    const cur = this.map.get(k);
    if (!cur) return { ok: true };
    if (cur.holder !== holder && cur.expires > Date.now()) return { ok: false, holder: cur.holder };
    this.map.delete(k);
    return { ok: true };
  }
}

function send(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(s), "cache-control": "no-store" });
  res.end(s);
}

function sendHtml(res, html, csp = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'") {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html), "cache-control": "no-store",
    "content-security-policy": csp, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > LIMITS.requestBytes) { reject(Object.assign(new Error("request too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(Object.assign(new Error("invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

/**
 * Create the server (not yet listening).
 * @param {{vault: string, log?: (m: string) => void, githubApi?: string, githubCacheMs?: number, backupDir?: string}} opts
 * githubApi: the GitHub API base URL (default env GITHUB_API_URL, else https://api.github.com) – tests point it at a fake.
 */
export async function createMemoryServer(opts) {
  const log = opts.log || ((m) => console.log(`[${new Date().toISOString()}] ${m}`));
  const store = new Store({ vault: opts.vault, log });
  await store.init();
  // 3.9.4 (O2): a new space folder gets its own Obsidian vault config; the host's AIW registers it with Obsidian
  // 3.9.7: a merge that was cut off (power, restart) between the forwarding entry and the move is finished now
  for (const [from, m] of Object.entries(loadSpaces(opts.vault).movedTo || {})) {
    const r = await store.migrate(from, m.to, m.by || "aiw-memory-server");
    if (r.moved) log(`finished merging ${from} into ${m.to}: ${r.moved} note(s)`);
  }
  store.onNewSpace = opts.onNewSpace || ((space) => log(`new space ${space}: Obsidian vault config written`));
  // 3.9.3 (G8): hand edits in the vault (Obsidian on the host) – on unless watch: false / --no-watch / AIW_MEMORY_WATCH=0
  // (started when the server listens, stopped when it closes – a store used without a listening server never watches)
  const watchOn = opts.watch ?? process.env.AIW_MEMORY_WATCH !== "0";
  const locks = new Locks();
  const gh = new GitHubAuth({ api: opts.githubApi, cacheMs: opts.githubCacheMs });
  // 3.9.7: joining decides and records in one go – two people joining at the same moment are served one after the other
  let joining = Promise.resolve();
  const oneAtATime = (fn) => { const r = joining.then(fn); joining = r.catch(() => {}); return r; };
  const at = (space) => resolveSpace(opts.vault, space);       // a merged space's old name leads to the new one

  const server = httpServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://x");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const q = Object.fromEntries(url.searchParams);
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, notes: store.notes.size });
      // 3.9.6: the public front page – no project data in it (switch: AIW_MEMORY_HOME=0)
      if (req.method === "GET" && path === "/" && process.env.AIW_MEMORY_HOME !== "0") return sendHtml(res, homeHtml(store.notes.size), HOME_CSP);
      // 3.9.3 (G7): the web graph with a signed view token (read-only, one space, ≤ 12 h) – browsers cannot send GitHub tokens
      const viewPaths = path === "/graph" || path === "/graph.json" || path.startsWith("/note/");
      if (req.method === "GET" && viewPaths && q.vt) {
        const vt = checkViewToken(opts.vault, q.vt);
        if (!vt) return send(res, 401, { error: "view token invalid or expired – run: aiw brain graph" });
        if (path === "/graph") return sendHtml(res, GRAPH_HTML);
        if (path === "/graph.json") {
          vt.space = at(vt.space);
          if (at(q.space || vt.space) !== vt.space) return send(res, 403, { error: "view token is for another space" });
          return send(res, 200, store.graph(vt.space));
        }
        const n = store.get(decodeURIComponent(path.slice(6)));
        if (!n || n.project !== at(vt.space)) return send(res, 404, { error: "not found" });
        return send(res, 200, n);
      }
      // who is calling: a GitHub token (checked against GitHub, never stored) or an invite key (admin / scripts)
      const ghToken = githubToken(req.headers);
      /** @type {{name: string, kind: "key" | "github", token?: string}} */
      let who;
      if (ghToken) who = { name: await gh.login(ghToken), kind: "github", token: ghToken };
      else {
        const key = authenticate(opts.vault, req.headers.authorization);
        if (!key) return send(res, 401, { error: "missing or invalid API key or GitHub token" });
        who = { name: key, kind: "key" };
      }
      const user = who.name;
      /** May the caller read / write this space? Invite keys may do everything; GitHub callers per the space's repos. */
      const can = async (space, need) => {
        if (who.kind === "key") return true;
        if (!safeName(space)) return false;
        for (const r of spaceRepos(opts.vault, space)) {
          const p = await gh.permission(/** @type {string} */ (who.token), r);
          if (need === "read" ? p.pull : p.push) return true;
        }
        return false;
      };
      const deny = (space, need) => send(res, 403, { error: `${user} has no ${need === "read" ? "read (pull)" : "write (push)"} access to a GitHub repository of space ${space}` });

      /** Move notes saved under local project ids (before repo spaces) into the space – once; the folder is gone after. */
      const migrateOld = async (space) => {
        const migrated = {};
        const known = loadSpaces(opts.vault).spaces;
        // 3.9.7: someone who may only read still joins – there is just nothing they can move
        if (!Array.isArray(body.migrateFrom) || !(await can(space, "write"))) return migrated;
        for (const from of body.migrateFrom.slice(0, 20).map(String)) {
          if (!safeName(from) || from === space || from.includes("__") || known[from]) continue;
          const m = await store.migrate(from, space, user);
          if (m.moved) { migrated[from] = m.moved; log(`moved ${m.moved} note(s) from ${from} to ${space} by ${user}`); }
        }
        return migrated;
      };
      /** @type {any} */ let body;

      if (q.project) q.project = at(q.project);
      if (q.space) q.space = at(q.space);
      if (req.method === "GET" && (path === "/search" || path === "/changes")) {
        if (q.project && !safeName(q.project)) return send(res, 400, { error: "bad project" });
        if (who.kind === "github" && !q.project) return send(res, 400, { error: "project (space) required" });
        if (q.project && !(await can(q.project, "read"))) return deny(q.project, "read");
        if (path === "/search") return send(res, 200, { notes: store.search(q) });
        if (q.since && Number.isNaN(Date.parse(q.since))) return send(res, 400, { error: "bad since" });
        return send(res, 200, store.changes(q));
      }
      if (req.method === "GET" && path.startsWith("/note/")) {
        const n = store.get(decodeURIComponent(path.slice(6)));
        if (n && !(await can(n.project, "read"))) return deny(n.project, "read");
        return n ? send(res, 200, n) : send(res, 404, { error: "not found" });
      }
      if (req.method === "GET" && (path === "/graph" || path === "/graph.json")) {
        if (path === "/graph") return sendHtml(res, GRAPH_HTML);
        if (!safeName(q.space)) return send(res, 400, { error: "space required" });
        if (!(await can(q.space, "read"))) return deny(q.space, "read");
        return send(res, 200, store.graph(q.space));
      }
      if (req.method === "GET" && path.startsWith("/spaces/")) {
        if (!safeName(decodeURIComponent(path.slice(8)))) return send(res, 400, { error: "bad space" });
        const space = at(decodeURIComponent(path.slice(8)));
        return send(res, 200, { space, repos: spaceRepos(opts.vault, space), read: await can(space, "read"), write: await can(space, "write") });
      }
      if (req.method !== "POST") return send(res, 404, { error: "not found" });
      body = await readBody(req);

      if (path === "/spaces/join" && process.env.AIW_MEMORY_JOIN !== "0") {
        const r = await oneAtATime(() => joinSpace({ vault: opts.vault, store, gh, token: who.token ?? null, user, repos: body.repos, log, backupDir: opts.backupDir || `${opts.vault}-backups` }));
        const migrated = await migrateOld(r.space);
        return send(res, 200, { ...r, joined: !r.created, repos: spaceRepos(opts.vault, r.space), migrated,
          notes: [...store.notes.values()].filter((n) => n.project === r.space).length, read: await can(r.space, "read"), write: await can(r.space, "write") });
      }

      if (path === "/spaces/register") {
        const space = at(String(body.space || ""));
        if (!safeName(space)) return send(res, 400, { error: "bad space" });
        const refused = await oneAtATime(async () => {
        const plan = planRegister(opts.vault, space, body.repos);
        if (plan.error) return send(res, plan.status, { error: plan.error });
        if (who.kind === "github") {
          if (plan.added.length) {
            for (const r of plan.added) if (!(await gh.permission(/** @type {string} */ (who.token), r)).push) return send(res, 403, { error: `${user} needs push access to ${r} to add it to space ${space}` });
          } else if (!(await can(space, "read"))) return deny(space, "read");
        }
        // 3.9.7: a repository is in one space only – plugins before 3.9.7 name the space themselves and would split a brain
        if (process.env.AIW_MEMORY_JOIN !== "0" && plan.added.length) {
          const ids = [];
          for (const r of plan.added) ids.push({ name: r, id: who.token ? (await gh.permission(who.token, r)).id : undefined });
          const folders = [...new Set([...store.notes.values()].map((n) => n.project))];
          if (findSpaces(opts.vault, ids, folders).some((s) => s !== space)) return send(res, 409, { error: "this repository already has a shared brain under another name – update the AI Workforce plugin to 3.9.7 or later to join it" });
        }
        if (plan.added.length) { recordSpace(opts.vault, space, plan.repos, user); log(`space ${space} ${plan.create ? "created" : "grew"} by ${user}: ${plan.added.join(", ")}`); }
        return null;
        });
        if (refused !== null) return;
        const migrated = await migrateOld(space);
        return send(res, 200, { space, repos: spaceRepos(opts.vault, space), migrated, read: await can(space, "read"), write: await can(space, "write") });
      }
      if (path === "/view-token") {
        const space = at(String(body.space || ""));
        if (!safeName(space)) return send(res, 400, { error: "bad space" });
        if (!(await can(space, "read"))) return deny(space, "read");
        const t = issueViewToken(opts.vault, space, user, body.ttlSec);
        log(`view token for ${space} issued to ${user} (until ${t.expires})`);
        return send(res, 200, { space, ...t, path: `/graph?space=${encodeURIComponent(space)}&vt=${t.token}` });
      }
      if (path === "/save") {
        const list = Array.isArray(body) ? body : Array.isArray(body.notes) ? body.notes : null;
        if (!list) return send(res, 400, { error: "body must be an array of notes or {notes: [...]}" });
        if (list.length > LIMITS.notesPerRequest) return send(res, 413, { error: `at most ${LIMITS.notesPerRequest} notes per request` });
        for (const c of list) if (c && typeof c.project === "string") c.project = at(c.project);
        for (const sp of new Set(list.map((c) => c?.project).filter(safeName))) if (!(await can(sp, "write"))) return deny(sp, "write");
        for (const c of list) if (c && typeof c.project === "string") c.project = at(c.project);   // merged while access was checked
        const r = await store.save(list, user);
        log(`save by ${user}: ${r.results.length} candidate(s), commit ${r.commit || "none"}`);
        return send(res, 200, r);
      }
      if (path === "/mark-wrong") {
        if (!body.id) return send(res, 400, { error: "id required" });
        const n = store.notes.get(String(body.id));
        if (n && !(await can(n.project, "write"))) return deny(n.project, "write");
        const r = await store.markWrong({ id: String(body.id), by: who.kind === "github" ? user : body.by || user, reason: body.reason });
        return r ? send(res, 200, r) : send(res, 404, { error: "not found" });
      }
      if (path === "/lock/acquire" || path === "/lock/release") {
        if (!safeName(body.project) || !body.source) return send(res, 400, { error: "project and source required" });
        body.project = at(body.project);
        if (!(await can(body.project, "write"))) return deny(body.project, "write");
        const holder = String(body.holder || user);
        const r = path.endsWith("acquire") ? locks.acquire(body.project, String(body.source), holder, body.ttlSec) : locks.release(body.project, String(body.source), holder);
        return send(res, r.ok ? 200 : 409, r);
      }
      if (path.startsWith("/undo/")) {
        const commit = decodeURIComponent(path.slice(6));
        if (who.kind === "github") {
          const touched = await store.commitProjects(commit);
          if (!touched.length) return send(res, 403, { error: "only note commits can be undone with a GitHub token" });
          for (const sp of touched) if (!(await can(at(sp), "write"))) return deny(sp, "write");
        }
        const r = await store.undo(commit);
        if (r.error) return send(res, r.status || 400, { error: r.error });
        const back = restoreMerged(opts.vault, [...new Set([...store.notes.values()].map((n) => n.project))]);
        log(`undo by ${user}: ${r.reverted}${back.length ? ` (spaces apart again: ${back.join(", ")})` : ""}`);
        return send(res, 200, r);
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) log(`error: ${e.message}`);
      if (!res.headersSent) send(res, status, { error: status === 500 ? "internal error" : e.message });
    }
  });
  if (watchOn) server.on("listening", () => store.startWatch(opts.watchDebounceMs ?? 1000));
  server.on("close", () => store.stopWatch());
  return { server, store, locks, github: gh };
}

/** Copy the vault to <backupDir>/<YYYY-MM-DD> once per day. Returns a stop function. */
export function scheduleBackups(vault, backupDir, log = console.log) {
  const run = () => {
    const day = new Date().toISOString().slice(0, 10);
    const dest = join(backupDir, day);
    if (existsSync(dest)) return;
    try {
      mkdirSync(backupDir, { recursive: true });
      cpSync(vault, dest, { recursive: true, filter: (src) => !src.endsWith(".keys.json.tmp") });
      log(`backup written: ${dest}`);
    } catch (e) { log(`backup failed: ${e.message}`); }
  };
  run();
  const t = setInterval(run, 3600 * 1000);
  t.unref();
  return () => clearInterval(t);
}
