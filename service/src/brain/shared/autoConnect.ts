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
 * 3.9.7: the SERVER decides which space a project belongs to (POST /spaces/join): the plugin sends the repositories of the
 * project's group and gets back the space that already lists one of them, or a new one when there is none and the person
 * can push. An unreachable server or GitHub creates nothing. Connected projects are asked again at service start and
 * once a day, so a project that ended up in the wrong (or a merged) space is moved.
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
import { ServerBackend, LocalBackend, githubToken, resetBackends, sharedDir, type JoinResult } from "./backend.js";
import { stripMeta } from "./project.js";
import type { Candidate } from "./notes.js";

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

/** The space the server says this project belongs to now: move the settings, the waiting notes and the cache there. */
function useSpace(projectId: string, space: string, url: string): void {
  const p = getProject(projectId);
  if (!p) return;
  const old = p.brain?.backend === "server" ? p.brain.space : undefined;
  if (old && old !== space) migrateLocalFiles(old, space);
  migrateLocalFiles(projectId, space);
  const prev = p.brain ?? { backend: "local" as const, teamsChats: [], slackChannels: [] };
  upsertProject({ ...p, brain: { ...prev, backend: "server", url, auth: "github", space, teamsChats: prev.teamsChats ?? [], slackChannels: prev.slackChannels ?? [] } });
}

const uploadedKey = (pid: string) => `brain.localVaultSent.${pid}`;
/** Notes made before this project had a team brain (the local vault): send them once; the server drops what it already has. */
export async function sendLocalVault(projectId: string): Promise<number> {
  const dir = path.join(sharedDir(projectId), "vault");
  if (!fs.existsSync(dir) || getMeta(uploadedKey(projectId))) return 0;
  const { notes } = await new LocalBackend(projectId).changes();
  const cands: Candidate[] = notes.filter((n) => n.kind !== "hub" && (n.status === "active" || n.status === "open"))
    .map((n) => ({ project: projectId, kind: n.kind, claim: n.claim, subject: n.subject, body: stripMeta(n.body ?? n.claim), source: n.source, source_ref: n.source_ref, said_by: n.said_by, said_at: n.said_at, tags: n.tags }));
  if (cands.length) {
    const { saveTeamNotes } = await import("./index.js");
    await saveTeamNotes(projectId, cands);            // offline or read-only: they wait in the outbox
  }
  setMeta(uploadedKey(projectId), new Date().toISOString());
  return cands.length;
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
    // 3.9.7: only notes that still wait to be sent – everything else comes from the server, so nothing foreign stays behind
    const onlyWaiting = v39On("brainJoin");
    for (const [id, note] of Object.entries<any>(o.notes ?? {})) { if (!n.notes[id] && (!onlyWaiting || id.startsWith("pending-"))) { n.notes[id] = { ...note, project: space }; notes++; } }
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
  if (v39On("brainJoin")) {
    const be = new ServerBackend("", url, () => `gh:${token}`, 30_000,
      () => ({ id: b?.cfAccessClientId, secret: b?.cfAccessSecretRef ? getSecret(b.cfAccessSecretRef as SecretName) : undefined }));
    let r: JoinResult;
    // this project's repository first: its siblings only help to find (or complete) the project's one brain
    try { r = await be.joinSpace([mine, ...repos.filter((x) => x !== mine)], [projectId]); }
    catch (e: any) {
      // connected already: a failed check changes nothing
      if (isAutoConnected(b)) return autoStatus(projectId) ?? { ok: true, at: new Date().toISOString(), reason: "connected", space: b!.space, url };
      const why = String(e?.message ?? e).slice(0, 200);
      return setAuto(projectId, { ok: false, url, reason: e?.status === 403 ? `${why} – notes stay on this computer until then`
        : e?.status === 404 ? "the brain server is older than this plugin (it needs 3.9.7) – notes stay on this computer until it is updated"
        : `the brain server could not decide which brain this project has (${why}) – nothing was created; tried again automatically, notes stay on this computer until then` });
    }
    const changed = !isAutoConnected(b) || b!.space !== r.space;
    if (changed) useSpace(projectId, r.space, url);
    // group siblings that were in another space (two brains were just merged) follow
    for (const x of ids) {
      const s = x.id === projectId ? undefined : getProject(x.id)?.brain;
      if (s && !s.manual && isAutoConnected(s) && s.space !== r.space && x.repo && r.repos.includes(x.repo)) useSpace(x.id, r.space, url);
    }
    resetBackends();
    if (changed) logger.info("shared brain: auto-connected", { project: projectId, space: r.space, url, created: r.created, merged: r.merged.length, notes: r.notes });
    const sent = await sendLocalVault(projectId).catch((e: any) => { logger.warn("shared brain: earlier local notes not sent yet", { project: projectId, error: e?.message }); return 0; });
    if (!changed && autoStatus(projectId)?.ok) return autoStatus(projectId)!;
    return setAuto(projectId, { ok: true, space: r.space, url, reason: `${r.created ? "no brain existed for this project, so a new one was created" : `joined the project's existing brain (${r.notes} notes)`}, signed in with GitHub${r.write ? "" : " – read only, adding notes needs push access"}${r.merged.length ? `; ${r.merged.length} separate brain(s) of the same project merged into it` : ""}${sent ? `; ${sent} earlier note(s) from this computer sent` : ""}` });
  }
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

const CHECKED = "brain.joinCheckedAt";
/** Is it a day since the connected projects were last checked with the server? */
export function recheckDue(): boolean { try { return Date.now() - Date.parse(getMeta(CHECKED) ?? "1970-01-01") > 24 * 3600_000; } catch { return false; } }

/** Connect every project that is not connected yet (service start, timer); recheck: ask again for the connected ones too. Sequential: group siblings reuse the first one's space. */
export async function autoConnectAll(o: { force?: boolean; recheck?: boolean } = {}): Promise<Record<string, AutoStatus>> {
  const out: Record<string, AutoStatus> = {};
  if (!v39On("brainAutoConnect")) return out;
  let projects: ProjectConfig[] = [];
  try { projects = loadProjects(); } catch { return out; }
  const again = !!o.recheck && v39On("brainJoin");
  if (again) { try { setMeta(CHECKED, new Date().toISOString()); } catch { /* no db */ } }
  for (const p of projects) {
    const connected = isAutoConnected(p.brain);
    if (!o.force && connected && !again) continue;
    out[p.id] = await autoConnect(p.id, { force: o.force || (connected && again) }).catch((e: any) => ({ ok: false, at: new Date().toISOString(), reason: String(e?.message ?? e) }));
  }
  return out;
}

/** Fire-and-forget form for the places a project is added. */
export function autoConnectSoon(projectId: string): void {
  void autoConnect(projectId).catch((e: any) => logger.warn("shared brain auto-connect failed", { project: projectId, error: e?.message }));
}
