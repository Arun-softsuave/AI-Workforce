/**
 * 3.9.2 Shared Brain: zero-touch sharing. Every project joins its repository's notes space on the team memory server,
 * signed in with the user's existing GitHub connection – no prompts, no keys to hand out.
 *
 * Identity
 *  - repo id: the project clone's `origin` remote (else projects.<id>.github.repo), normalised to "owner/name" lowercase
 *    (https, ssh and scp-style URLs, with or without ".git", credentials stripped).
 *  - space id: "owner__name" of the product's ANCHOR repository. Projects of one AIW group (projects.<id>.group) share
 *    one space: when a sibling already has a space, that one is used (so it never changes once chosen); otherwise the
 *    anchor is the alphabetically smallest repo id of the group. The server records the space's repo list
 *    (/spaces/register); a GitHub user reads a space with pull on any of its repos and writes with push on any of them.
 *
 * When: service start, a project being added, and every brain timer tick for projects not connected yet. A project
 * set up by hand (`aiw brain shared setup`, brain.manual) or on the git backend is left alone. No GitHub connection, no
 * remote, no server URL or a refused register → the project stays as it is (local) and the reason is shown in status.
 *
 * Migration: notes the server kept under the old local project id are moved into the space (server side, once); this
 * computer's cache and outbox under brain-shared/<project id> are merged into brain-shared/<space>.
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { v39On, brainUrl, getProject, loadProjects, upsertProject, type ProjectBrain, type ProjectConfig } from "../../core/config.js";
import { getMeta, setMeta } from "../../core/db.js";
import { paths } from "../../core/paths.js";
import { logger } from "../../core/log.js";
import { getSecret, type SecretName } from "../../core/secrets.js";
import { ServerBackend, githubToken, resetBackends } from "./backend.js";

const exec = promisify(execFile);

/** "owner/name" (lowercase) from a git remote URL or "owner/name", or undefined. */
export function repoIdFromRemote(remote: string | undefined): string | undefined {
  let s = String(remote ?? "").trim();
  if (!s) return undefined;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/i, (m) => m.replace(/[^/]*@$/, ""));    // drop user:token@ of https/ssh URLs
  let p: string;
  const scp = /^[^/@:\s]+@[^/:\s]+:(.+)$/.exec(s);                                       // git@host:owner/name.git
  if (scp) p = scp[1];
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) { try { p = new URL(s).pathname; } catch { return undefined; } }
  else p = s;
  const parts = p.replace(/\/+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  const [owner, name] = parts.slice(-2);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(name) || name === "." || name === "..") return undefined;
  return `${owner}/${name}`.toLowerCase();
}

/** The space (folder) id of one repository: "owner__name". */
export const repoSpaceId = (repo: string): string => repo.toLowerCase().replace("/", "__");

/** The repo id of a project: its clone's origin remote, else the configured github.repo. */
export async function projectRepoId(p: ProjectConfig): Promise<string | undefined> {
  const dir = p.local?.path;
  if (dir && fs.existsSync(dir)) {
    try {
      const { stdout } = await exec("git", ["-C", dir, "remote", "get-url", "origin"], { windowsHide: true, timeout: 15_000 });
      const id = repoIdFromRemote(String(stdout));
      if (id) return id;
    } catch { /* no remote: fall back to the configured repo */ }
  }
  return repoIdFromRemote(p.github?.repo);
}

/** The projects that share a space with this one (the same group; just itself when it has none). */
export function groupOf(p: ProjectConfig, all: ProjectConfig[] = loadProjects()): ProjectConfig[] {
  return p.group ? all.filter((x) => x.group === p.group) : [p];
}

/** The space of a group: a sibling's existing space, else the alphabetically smallest repo id's. */
export function groupSpaceId(repoIds: string[], existing: (string | undefined)[] = []): string | undefined {
  const have = existing.filter((x): x is string => !!x).sort()[0];
  if (have) return have;
  const sorted = [...new Set(repoIds.filter(Boolean))].sort();
  return sorted.length ? repoSpaceId(sorted[0]) : undefined;
}

export interface AutoStatus { ok: boolean; at: string; reason: string; space?: string; url?: string }
const metaKey = (pid: string) => `brain.auto.${pid}`;
export function autoStatus(pid: string): AutoStatus | undefined { try { const v = getMeta(metaKey(pid)); return v ? JSON.parse(v) : undefined; } catch { return undefined; } }
function setAuto(pid: string, s: Omit<AutoStatus, "at">): AutoStatus {
  const v = { ...s, at: new Date().toISOString() };
  try { setMeta(metaKey(pid), JSON.stringify(v)); } catch { /* no db */ }
  return v;
}

/** Already on its GitHub-signed-in space? */
export const isAutoConnected = (b?: ProjectBrain) => !!b && b.backend === "server" && b.auth === "github" && !!b.space && !!b.url;

/** Move this computer's cache and outbox kept under the project id into the space's folder (once). */
export function migrateLocalFiles(projectId: string, space: string): { notes: number; outbox: number } {
  if (projectId === space) return { notes: 0, outbox: 0 };
  const root = path.join(paths.home(), "brain-shared");
  const from = path.join(root, projectId), to = path.join(root, space);
  let notes = 0, outbox = 0;
  const readJson = (f: string, d: any) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
  const writeJson = (f: string, v: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, JSON.stringify(v)); fs.renameSync(`${f}.tmp`, f); };
  const oldCache = path.join(from, "cache.json");
  if (fs.existsSync(oldCache)) {
    const o = readJson(oldCache, { notes: {} });
    const n = readJson(path.join(to, "cache.json"), { notes: {} });
    for (const [id, note] of Object.entries<any>(o.notes ?? {})) { if (!n.notes[id]) { n.notes[id] = { ...note, project: space }; notes++; } }
    delete n.since;                                           // the next sync fetches the whole space once
    writeJson(path.join(to, "cache.json"), n);
    fs.renameSync(oldCache, `${oldCache}.migrated`);
  }
  const oldOut = path.join(from, "outbox.json");
  if (fs.existsSync(oldOut)) {
    const o = readJson(oldOut, []);
    const n = readJson(path.join(to, "outbox.json"), []);
    const list = [...(Array.isArray(n) ? n : []), ...(Array.isArray(o) ? o : [])];
    outbox = Array.isArray(o) ? o.length : 0;
    writeJson(path.join(to, "outbox.json"), list);
    fs.renameSync(oldOut, `${oldOut}.migrated`);
  }
  return { notes, outbox };
}

/** Connect one project (no prompts). Returns what happened; never throws on a refusal (tests inject the token with setGithubTokenProvider). */
export async function autoConnect(projectId: string, o: { force?: boolean } = {}): Promise<AutoStatus> {
  if (!v39On("brainAutoConnect")) return { ok: false, at: new Date().toISOString(), reason: "switched off (workflow.v39.brainAutoConnect)" };
  const p = getProject(projectId);
  if (!p) return { ok: false, at: new Date().toISOString(), reason: "no such project" };
  const b = p.brain;
  if (b?.manual) return setAuto(projectId, { ok: false, reason: "set up by hand (aiw brain shared setup) – left as it is" });
  if (b?.backend === "git") return setAuto(projectId, { ok: false, reason: "uses the git backend – left as it is" });
  if (isAutoConnected(b) && !o.force) return autoStatus(projectId) ?? setAuto(projectId, { ok: true, reason: "connected", space: b!.space, url: b!.url });
  // a server URL set on the project (e.g. a local server on this computer) wins over the plugin-wide default
  const url = (b?.backend === "server" && b.url ? b.url : brainUrl())?.replace(/\/+$/, "");
  if (!url) return setAuto(projectId, { ok: false, reason: "no team memory server URL (workflow.v39.brainUrl) – notes stay on this computer" });
  const token = await githubToken().catch(() => undefined);
  if (!token) return setAuto(projectId, { ok: false, reason: "no GitHub connection (connect GitHub: aiw connect github, or sign in with gh) – notes stay on this computer" });
  const all = loadProjects();
  const group = groupOf(p, all);
  const ids = await Promise.all(group.map(async (x) => ({ id: x.id, repo: await projectRepoId(x) })));
  const mine = ids.find((x) => x.id === projectId)?.repo;
  if (!mine) return setAuto(projectId, { ok: false, reason: "no GitHub remote on the project's clone (origin) and no github.repo – notes stay on this computer" });
  const repos = [...new Set(ids.map((x) => x.repo).filter((x): x is string => !!x))].sort();
  const space = groupSpaceId(repos, group.filter((x) => isAutoConnected(x.brain)).map((x) => x.brain!.space))!;
  const be = new ServerBackend(space, url, () => `gh:${token}`, 15_000,
    () => ({ id: b?.cfAccessClientId, secret: b?.cfAccessSecretRef ? getSecret(b.cfAccessSecretRef as SecretName) : undefined }));
  let r;
  try {
    // the whole group's repos first (needs push on each new one); else just this project's repo (enough when the space
    // exists already or this repo is its anchor) – siblings' repos are then added when their own projects connect
    try { r = await be.registerSpace(repos, [projectId]); }
    catch (e: any) { if (repos.length > 1 && (e?.status === 403 || e?.status === 400)) r = await be.registerSpace([mine], [projectId]); else throw e; }
  } catch (e: any) {
    return setAuto(projectId, { ok: false, reason: `server refused or unreachable: ${String(e?.message ?? e).slice(0, 200)} – notes stay on this computer`, space, url });
  }
  const moved = migrateLocalFiles(projectId, space);
  const fresh = getProject(projectId)!;
  const prev = fresh.brain ?? { backend: "local" as const, teamsChats: [], slackChannels: [] };
  upsertProject({ ...fresh, brain: { ...prev, backend: "server", url, auth: "github", space, teamsChats: prev.teamsChats ?? [], slackChannels: prev.slackChannels ?? [] } });
  resetBackends();
  const migrated = Object.values(r.migrated ?? {}).reduce((a, n) => a + n, 0);
  logger.info("shared brain: auto-connected", { project: projectId, space, url, migratedOnServer: migrated, cacheNotes: moved.notes, outbox: moved.outbox });
  return setAuto(projectId, { ok: true, reason: `connected with GitHub sign-in${r.write ? "" : " (read only – no push access)"}${migrated ? `, ${migrated} note(s) moved into the space` : ""}`, space, url });
}

/** Connect every project that is not connected yet (service start, timer). Sequential: group siblings reuse the first one's space. */
export async function autoConnectAll(o: { force?: boolean } = {}): Promise<Record<string, AutoStatus>> {
  const out: Record<string, AutoStatus> = {};
  if (!v39On("brainAutoConnect")) return out;
  let projects: ProjectConfig[] = [];
  try { projects = loadProjects(); } catch { return out; }
  for (const p of projects) {
    if (!o.force && isAutoConnected(p.brain)) continue;
    out[p.id] = await autoConnect(p.id, o).catch((e: any) => ({ ok: false, at: new Date().toISOString(), reason: String(e?.message ?? e) }));
  }
  return out;
}

/** Fire-and-forget form for the places a project is added. */
export function autoConnectSoon(projectId: string): void {
  void autoConnect(projectId).catch((e: any) => logger.warn("shared brain auto-connect failed", { project: projectId, error: e?.message }));
}
