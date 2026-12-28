/**
 * 3.8 (D1): the proven project profile – HOW this project's tests, checks and app run on this computer, learned once and
 * kept in the Brain (~/.ai-workforce/projects/<id>/profile.json). Every entry carries the run that proved it (command,
 * exit code, when). Only proven entries are used; a hash of the files that decide the environment (lock files, CI
 * workflows, Docker / compose files) tells when it must be proven again. Written by the Mechanic session (Claude) –
 * code only stores, proves-by-record and serves it. No project names; nothing secret (env key NAMES only).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "../core/paths.js";
import { v38On } from "../core/config.js";
import { fireShare } from "./shared/hook.js";

export type ProfileKey = "install" | "test" | "testTargeted" | "lint" | "format" | "typecheck" | "appStart" | "health" | "junit" | "services" | "envNames" | "login";

export interface ProfileEntry { value: string; ok: boolean; provenAt?: string; provenBy?: { command: string; exit: number; seconds?: number }; note?: string }
export interface Repair { at: string; problem: string; fix: string; ok: boolean }
export interface ProjectProfile { projectId: string; envHash: string; updatedAt: string; entries: Partial<Record<ProfileKey, ProfileEntry>>; repairs: Repair[]; failures: Partial<Record<ProfileKey, number>> }

export const PROFILE_KEYS: ProfileKey[] = ["install", "test", "testTargeted", "lint", "format", "typecheck", "appStart", "health", "junit", "services", "envNames", "login"];
const file = (projectId: string) => path.join(paths.projectDir(projectId), "profile.json");

/** Files that decide how the environment is built – their contents hash says when the profile is stale. */
export const ENV_FILES = /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|poetry\.lock|uv\.lock|Pipfile\.lock|requirements[^/]*\.txt|pyproject\.toml|package\.json|go\.sum|Cargo\.lock|Gemfile\.lock|composer\.lock|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.tool-versions|\.nvmrc|\.python-version)$/i;

export function envHash(repo: string): string {
  const h = crypto.createHash("sha256");
  const add = (rel: string) => { try { h.update(rel); h.update(fs.readFileSync(path.join(repo, rel))); } catch { /* unreadable */ } };
  try { for (const f of fs.readdirSync(repo).sort()) if (ENV_FILES.test(f)) add(f); } catch { /* no repo */ }
  try { const wf = path.join(repo, ".github", "workflows"); for (const f of fs.readdirSync(wf).sort()) if (/\.ya?ml$/.test(f)) add(path.join(".github", "workflows", f)); } catch { /* no CI */ }
  return h.digest("hex").slice(0, 16);
}

export function readProfile(projectId: string): ProjectProfile | undefined {
  try { return JSON.parse(fs.readFileSync(file(projectId), "utf8")) as ProjectProfile; } catch { return undefined; }
}

function save(p: ProjectProfile): ProjectProfile {
  fs.mkdirSync(path.dirname(file(p.projectId)), { recursive: true });
  p.updatedAt = new Date().toISOString();
  fs.writeFileSync(file(p.projectId), JSON.stringify(p, null, 2));
  return p;
}

function blank(projectId: string, hash: string): ProjectProfile { return { projectId, envHash: hash, updatedAt: new Date().toISOString(), entries: {}, repairs: [], failures: {} }; }

/**
 * Record one entry. Only a PROVEN entry (a run with exit 0, or for "services"/"envNames"/"login" a stated check) is
 * marked ok; an unproven value is kept with ok:false so it is never served as working.
 */
export function recordEntry(projectId: string, repo: string, key: ProfileKey, value: string, proof?: { command: string; exit: number; seconds?: number }, note?: string): ProjectProfile {
  const hash = envHash(repo);
  const p = readProfile(projectId) ?? blank(projectId, hash);
  if (p.envHash !== hash) { p.envHash = hash; p.entries = {}; p.failures = {}; }
  const ok = !!proof && proof.exit === 0;
  p.entries[key] = { value, ok, ...(proof ? { provenBy: proof, provenAt: new Date().toISOString() } : {}), ...(note ? { note } : {}) };
  if (ok) p.failures[key] = 0;
  const out = save(p);
  // 3.9.3 (G1): a PROVEN entry is project knowledge for the team
  if (ok) fireShare(async () => (await import("./shared/project.js")).shareProfileEntry(projectId, key, value, ok));
  return out;
}

export function recordRepair(projectId: string, repair: Omit<Repair, "at">): void {
  const p = readProfile(projectId);
  if (!p) return;
  p.repairs = [...p.repairs, { at: new Date().toISOString(), ...repair }].slice(-50);
  save(p);
}

/**
 * The proven value of an entry for use, or undefined (unproven, stale or switched off). A stale profile (the env files
 * changed) serves nothing until it is proven again.
 */
export function provenValue(projectId: string, repo: string | undefined, key: ProfileKey): string | undefined {
  if (!v38On("profile")) return undefined;
  const p = readProfile(projectId);
  const e = p?.entries[key];
  if (!p || !e?.ok) return undefined;
  if (repo && p.envHash !== envHash(repo)) return undefined;
  return e.value;
}

/** A proven command failed when used: counted; the second failure in a row marks it unproven (to be proven again). */
export function reportFailure(projectId: string, key: ProfileKey): boolean {
  const p = readProfile(projectId);
  const e = p?.entries[key];
  if (!p || !e) return false;
  p.failures[key] = (p.failures[key] ?? 0) + 1;
  const stale = p.failures[key]! >= 2;
  if (stale) e.ok = false;
  save(p);
  return stale;
}

/** Does this project need a Mechanic run (no profile, a stale one, or an unproven test command)? */
export function needsProof(projectId: string, repo: string): boolean {
  if (!v38On("profile")) return false;
  const p = readProfile(projectId);
  if (!p || p.envHash !== envHash(repo)) return true;
  return !p.entries.test?.ok;
}

/** One block for prompts and the dashboard Project page. */
export function profileBlock(projectId: string): string {
  const p = readProfile(projectId);
  if (!p) return "";
  const rows = PROFILE_KEYS.filter((k) => p.entries[k]).map((k) => { const e = p.entries[k]!; return `- ${k}: \`${e.value}\` ${e.ok ? `✓ proven ${e.provenAt?.slice(0, 10) ?? ""}` : "✗ not proven"}${e.note ? ` – ${e.note}` : ""}`; });
  const rep = p.repairs.slice(-5).map((r) => `- ${r.at.slice(0, 10)} ${r.problem} → ${r.fix}${r.ok ? "" : " (did not help)"}`);
  return `## How this project runs here (proven profile)\n${rows.join("\n")}${rep.length ? `\nRecent repairs:\n${rep.join("\n")}` : ""}`;
}
