/**
 * 3.9 Shared Brain (M2): one interface for where a project's team notes live, with three backends –
 *  - server: HTTP to the team memory server (memory-server/, Bearer key from the OS vault),
 *  - git:    a shared private repository of notes (git CLI: pull before, push after; same save logic as the server),
 *  - local:  a vault on this computer (no sharing; same save logic).
 * Chosen per project in projects.<id>.brain = { backend, url, keyRef, teamsChats[], slackChannels[] }.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { paths } from "../../core/paths.js";
import { getProject, loadSettings, type ProjectBrain } from "../../core/config.js";
import { getSecret, type SecretName } from "../../core/secrets.js";
import { VaultStore } from "./vault.js";
import type { Candidate, Note, SaveResult } from "./notes.js";

const exec = promisify(execFile);

export interface LockResult { ok: boolean; holder?: string; expires?: string }
export interface ChangesResult { now: string; notes: Note[]; removed: { id: string; project?: string; at: string }[] }
export interface UndoResult { reverted?: string; commit?: string; changed?: string[]; removed?: string[]; error?: string; status?: number }

export interface BrainBackend {
  readonly kind: "server" | "git" | "local";
  health(): Promise<{ ok: boolean; notes?: number; error?: string }>;
  search(o: { q?: string; kind?: string; limit?: number; status?: string }): Promise<Note[]>;
  get(id: string): Promise<(Note & { links?: string[]; backlinks?: string[] }) | null>;
  save(candidates: Candidate[]): Promise<SaveResult>;
  markWrong(id: string, by?: string, reason?: string): Promise<{ commit: string | null; note: Note } | null>;
  changes(since?: string): Promise<ChangesResult>;
  lock: { acquire(source: string, holder: string, ttlSec?: number): Promise<LockResult>; release(source: string, holder: string): Promise<LockResult> };
  undo(commit: string): Promise<UndoResult>;
}

/** The project's brain settings (local when nothing is set). */
export function brainOf(projectId: string): ProjectBrain {
  return getProject(projectId)?.brain ?? { backend: "local", teamsChats: [], slackChannels: [] };
}

/** This computer's lock holder name: stable per machine and user. */
export function holderId(): string {
  let name = "";
  try { name = loadSettings().profile.name; } catch { /* no settings */ }
  return `${os.hostname()}:${name || os.userInfo().username}`.slice(0, 120);
}

/** The person saving (said_by default). */
export function whoAmI(): string {
  try { return loadSettings().profile.name || os.userInfo().username; } catch { return os.userInfo().username; }
}

export const sharedDir = (projectId: string) => path.join(paths.home(), "brain-shared", projectId);

// ---------------------------------------------------------------------------- server

export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export class ServerBackend implements BrainBackend {
  readonly kind = "server" as const;
  constructor(private project: string, private url: string, private key: () => string | undefined, private timeoutMs = 10_000,
    private access: () => { id?: string; secret?: string } = () => ({})) {}
  private async call(method: string, p: string, body?: unknown, okStatuses: number[] = []): Promise<any> {
    const key = this.key();
    const cf = this.access();
    const cfHeaders: Record<string, string> = cf.id && cf.secret ? { "CF-Access-Client-Id": cf.id, "CF-Access-Client-Secret": cf.secret } : {};
    if (!key && p !== "/health") throw new HttpError(401, "no memory server key in the OS vault – run: aiw brain shared setup <project>");
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const r = await fetch(this.url.replace(/\/+$/, "") + p, {
        method, signal: ctrl.signal,
        headers: { "content-type": "application/json", ...cfHeaders, ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok && !okStatuses.includes(r.status)) throw new HttpError(r.status, String((j as any)?.error ?? `HTTP ${r.status}`));
      return { status: r.status, ...(j as object) };
    } finally { clearTimeout(t); }
  }
  async health() { try { const r = await this.call("GET", "/health"); return { ok: !!r.ok, notes: r.notes }; } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; } }
  async search(o: { q?: string; kind?: string; limit?: number; status?: string }) {
    const qs = new URLSearchParams({ project: this.project, q: o.q ?? "", ...(o.kind ? { kind: o.kind } : {}), ...(o.status ? { status: o.status } : {}), limit: String(o.limit ?? 20) });
    return (await this.call("GET", `/search?${qs}`)).notes as Note[];
  }
  async get(id: string) { try { return await this.call("GET", `/note/${encodeURIComponent(id)}`); } catch (e: any) { if (e?.status === 404) return null; throw e; } }
  async save(candidates: Candidate[]) {
    const r = await this.call("POST", "/save", { notes: candidates.map((c) => ({ ...c, project: this.project })) });
    return { commit: r.commit ?? null, droppedSecrets: r.droppedSecrets ?? 0, results: r.results ?? [] };
  }
  async markWrong(id: string, by?: string, reason?: string) { try { return await this.call("POST", "/mark-wrong", { id, by, reason }); } catch (e: any) { if (e?.status === 404) return null; throw e; } }
  async changes(since?: string) { return await this.call("GET", `/changes?${new URLSearchParams({ project: this.project, ...(since ? { since } : {}) })}`) as ChangesResult; }
  lock = {
    acquire: async (source: string, holder: string, ttlSec = 1800) => this.call("POST", "/lock/acquire", { project: this.project, source, holder, ttlSec }, [409]) as Promise<LockResult>,
    release: async (source: string, holder: string) => this.call("POST", "/lock/release", { project: this.project, source, holder }, [409]) as Promise<LockResult>,
  };
  async undo(commit: string) { try { return await this.call("POST", `/undo/${encodeURIComponent(commit)}`); } catch (e: any) { return { error: String(e?.message ?? e), status: e?.status }; } }
}

// ---------------------------------------------------------------------------- local + git (shared VaultStore code)

const stores = new Map<string, VaultStore>();
async function storeAt(dir: string, git: boolean): Promise<VaultStore> {
  let s = stores.get(dir);
  if (!s) { s = new VaultStore({ vault: dir, git }); await s.init(); stores.set(dir, s); }
  return s;
}
/** For tests: forget cached vaults. */
export function resetBackends(): void { stores.clear(); fileLocks.clear(); }

const fileLocks = new Map<string, { holder: string; expires: number }>();

export class LocalBackend implements BrainBackend {
  readonly kind: "local" | "git" = "local";
  constructor(protected project: string, protected dir: string = path.join(sharedDir(project), "vault"), protected git = true) {}
  protected store() { return storeAt(this.dir, this.git); }
  protected async before(): Promise<void> { /* local: nothing to pull */ }
  protected async after(): Promise<void> { /* local: nothing to push */ }
  async health() { try { const s = await this.store(); return { ok: true, notes: s.notes.size }; } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; } }
  async search(o: { q?: string; kind?: string; limit?: number; status?: string }) { await this.before().catch(() => {}); return (await this.store()).search({ ...o, project: this.project }); }
  async get(id: string) { await this.before().catch(() => {}); return (await this.store()).get(id); }
  async save(candidates: Candidate[]) {
    await this.before();
    const r = await (await this.store()).save(candidates.map((c) => ({ ...c, project: this.project })), whoAmI());
    if (r.commit) await this.after();
    return r;
  }
  async markWrong(id: string, by?: string, reason?: string) { await this.before(); const r = await (await this.store()).markWrong({ id, by, reason }); if (r) await this.after(); return r; }
  async changes(since?: string) { await this.before().catch(() => {}); return (await this.store()).changes({ project: this.project, since }); }
  lock = {
    acquire: async (source: string, holder: string, ttlSec = 1800): Promise<LockResult> => {
      const k = `${this.dir}|${source}`; const cur = fileLocks.get(k); const now = Date.now();
      if (cur && cur.expires > now && cur.holder !== holder) return { ok: false, holder: cur.holder, expires: new Date(cur.expires).toISOString() };
      const expires = now + ttlSec * 1000; fileLocks.set(k, { holder, expires });
      return { ok: true, holder, expires: new Date(expires).toISOString() };
    },
    release: async (source: string, holder: string): Promise<LockResult> => {
      const k = `${this.dir}|${source}`; const cur = fileLocks.get(k);
      if (cur && cur.holder !== holder && cur.expires > Date.now()) return { ok: false, holder: cur.holder };
      fileLocks.delete(k); return { ok: true };
    },
  };
  async undo(commit: string) { const r = await (await this.store()).undo(commit); if (r.commit) await this.after(); return r; }
}

/** Notes as files in a shared private git repository: pull before every operation, push after every write. */
export class GitBackend extends LocalBackend {
  override readonly kind = "git" as const;
  constructor(project: string, private url: string, dir: string = path.join(sharedDir(project), "repo")) { super(project, dir, true); }
  private async head(): Promise<string | undefined> { try { return String((await this.g("rev-parse", "HEAD")).stdout).trim() || undefined; } catch { return undefined; } }
  /**
   * 3.9.1: take back a lock commit whose push was refused – never `reset --hard HEAD~1` (that dropped whatever HEAD was
   * after the pull --rebase, and threw away local changes). Back to the recorded commit only while HEAD is still our
   * lock commit; when the rebase rewrote it, only when it is the ONE local commit on top of the upstream. `--keep`
   * refuses rather than discard uncommitted work.
   */
  private async undoLockCommit(pre: string | undefined, ours: string | undefined, msg: string): Promise<void> {
    const now = await this.head();
    if (pre && ours && now === ours) { await this.g("reset", "--quiet", "--keep", pre).catch(() => {}); return; }
    try {
      const local = String((await this.g("log", "--format=%H %s", "@{u}..HEAD")).stdout).trim().split(/\r?\n/).filter(Boolean);
      if (local.length === 1 && local[0].slice(41) === msg) await this.g("reset", "--quiet", "--keep", "@{u}");
    } catch { /* no upstream: leave it – the next pull/push settles it */ }
  }
  private g(...args: string[]) { return exec("git", ["-c", "user.name=aiw-brain", "-c", "user.email=aiw-brain@localhost", "-c", "commit.gpgsign=false", "-C", this.dir, ...args], { windowsHide: true, timeout: 60_000 }); }
  private async ensureClone(): Promise<void> {
    if (fs.existsSync(path.join(this.dir, ".git"))) return;
    fs.mkdirSync(path.dirname(this.dir), { recursive: true });
    await exec("git", ["clone", "--quiet", this.url, this.dir], { windowsHide: true, timeout: 120_000 });
    // an empty shared repository has no commit yet: make the first one so pushes have a branch
    try { await this.g("rev-parse", "HEAD"); } catch { await this.g("commit", "-q", "--allow-empty", "-m", "init team brain"); await this.g("push", "-q", "-u", "origin", "HEAD").catch(() => {}); }
  }
  protected override async store() { await this.ensureClone(); return super.store(); }
  protected override async before(): Promise<void> {
    await this.ensureClone();
    await this.g("pull", "--rebase", "--quiet").catch(async () => { await this.g("rebase", "--abort").catch(() => {}); throw new Error("git pull failed"); });
    (await super.store()).rebuild();
  }
  protected override async after(): Promise<void> {
    try { await this.g("push", "--quiet", "origin", "HEAD"); }
    catch {
      await this.g("pull", "--rebase", "--quiet").catch(() => {});
      await this.g("push", "--quiet", "origin", "HEAD");      // still failing → the caller keeps the notes in the outbox
    }
  }
  override lock = {
    acquire: async (source: string, holder: string, ttlSec = 1800): Promise<LockResult> => {
      await this.before();
      const f = path.join(this.dir, ".locks", `${source}.json`);
      try { const cur = JSON.parse(fs.readFileSync(f, "utf8")); if (cur.holder !== holder && Date.parse(cur.expires) > Date.now()) return { ok: false, holder: cur.holder, expires: cur.expires }; } catch { /* free */ }
      const expires = new Date(Date.now() + ttlSec * 1000).toISOString();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ holder, expires }));
      const pre = await this.head();
      const msg = `lock ${source} by ${holder}`;
      await this.g("add", "-A", "--", ".locks"); await this.g("commit", "-q", "-m", msg);
      const ours = await this.head();
      try { await this.after(); } catch { await this.undoLockCommit(pre, ours, msg); return { ok: false, holder: "unknown (push refused)" }; }
      return { ok: true, holder, expires };
    },
    release: async (source: string, holder: string): Promise<LockResult> => {
      await this.before().catch(() => {});
      const f = path.join(this.dir, ".locks", `${source}.json`);
      try { const cur = JSON.parse(fs.readFileSync(f, "utf8")); if (cur.holder !== holder && Date.parse(cur.expires) > Date.now()) return { ok: false, holder: cur.holder }; } catch { return { ok: true }; }
      fs.rmSync(f, { force: true });
      await this.g("add", "-A", "--", ".locks"); await this.g("commit", "-q", "-m", `unlock ${source} by ${holder}`).catch(() => {});
      await this.after().catch(() => {});
      return { ok: true };
    },
  };
}

// ---------------------------------------------------------------------------- choose

let override: ((projectId: string) => BrainBackend) | undefined;
/** For tests: replace the backend factory. */
export function setBackendFactory(f?: (projectId: string) => BrainBackend): void { override = f; }

export function backendFor(projectId: string, b: ProjectBrain = brainOf(projectId)): BrainBackend {
  if (override) return override(projectId);
  if (b.backend === "server" && b.url) return new ServerBackend(projectId, b.url, () => (b.keyRef ? getSecret(b.keyRef as SecretName) : undefined), 10_000,
    () => ({ id: b.cfAccessClientId, secret: b.cfAccessSecretRef ? getSecret(b.cfAccessSecretRef as SecretName) : undefined }));
  if (b.backend === "git" && b.url) return new GitBackend(projectId, b.url);
  return new LocalBackend(projectId);
}

/** The vault entry name for a project's key. */
export const keyRefFor = (projectId: string): SecretName => `brain.${projectId}.key`;
/** The vault entry name for a project's Cloudflare Access service token secret. */
export const cfSecretRefFor = (projectId: string): SecretName => `brain.${projectId}.cfAccessSecret`;
