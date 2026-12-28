// HTTP JSON API over the vault store.
import { createServer as httpServer } from "node:http";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Store } from "./store.js";
import { authenticate } from "./auth.js";
import { LIMITS, safeName } from "./notes.js";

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
 * @param {{vault: string, log?: (m: string) => void}} opts
 */
export async function createMemoryServer(opts) {
  const log = opts.log || ((m) => console.log(`[${new Date().toISOString()}] ${m}`));
  const store = new Store({ vault: opts.vault, log });
  await store.init();
  const locks = new Locks();

  const server = httpServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://x");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const q = Object.fromEntries(url.searchParams);
      if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, notes: store.notes.size });
      const user = authenticate(opts.vault, req.headers.authorization);
      if (!user) return send(res, 401, { error: "missing or invalid API key" });

      if (req.method === "GET" && path === "/search") {
        if (q.project && !safeName(q.project)) return send(res, 400, { error: "bad project" });
        return send(res, 200, { notes: store.search(q) });
      }
      if (req.method === "GET" && path.startsWith("/note/")) {
        const n = store.get(decodeURIComponent(path.slice(6)));
        return n ? send(res, 200, n) : send(res, 404, { error: "not found" });
      }
      if (req.method === "GET" && path === "/changes") {
        if (q.since && Number.isNaN(Date.parse(q.since))) return send(res, 400, { error: "bad since" });
        return send(res, 200, store.changes(q));
      }
      if (req.method !== "POST") return send(res, 404, { error: "not found" });
      const body = await readBody(req);

      if (path === "/save") {
        const list = Array.isArray(body) ? body : Array.isArray(body.notes) ? body.notes : null;
        if (!list) return send(res, 400, { error: "body must be an array of notes or {notes: [...]}" });
        if (list.length > LIMITS.notesPerRequest) return send(res, 413, { error: `at most ${LIMITS.notesPerRequest} notes per request` });
        const r = await store.save(list, user);
        log(`save by ${user}: ${r.results.length} candidate(s), commit ${r.commit || "none"}`);
        return send(res, 200, r);
      }
      if (path === "/mark-wrong") {
        if (!body.id) return send(res, 400, { error: "id required" });
        const r = await store.markWrong({ id: String(body.id), by: body.by || user, reason: body.reason });
        return r ? send(res, 200, r) : send(res, 404, { error: "not found" });
      }
      if (path === "/lock/acquire" || path === "/lock/release") {
        if (!safeName(body.project) || !body.source) return send(res, 400, { error: "project and source required" });
        const holder = String(body.holder || user);
        const r = path.endsWith("acquire") ? locks.acquire(body.project, String(body.source), holder, body.ttlSec) : locks.release(body.project, String(body.source), holder);
        return send(res, r.ok ? 200 : 409, r);
      }
      if (path.startsWith("/undo/")) {
        const r = await store.undo(decodeURIComponent(path.slice(6)));
        if (r.error) return send(res, r.status || 400, { error: r.error });
        log(`undo by ${user}: ${r.reverted}`);
        return send(res, 200, r);
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) log(`error: ${e.message}`);
      if (!res.headersSent) send(res, status, { error: status === 500 ? "internal error" : e.message });
    }
  });
  return { server, store, locks };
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
