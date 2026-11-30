/**
 * 3.0 – repository facts decided by Claude ONCE per repository and saved, instead of guessed from names and words:
 *  - what each CI job really is (lint / test / eval …), whether a person must decide its result, whether it needs a
 *    service – replaces the word rules of brain/ciPipeline.ts kindsOf / fixable when the facts match the workflows;
 *  - how the repository stores money (exact / float / mixed) – replaces "a Decimal anywhere → every float is major".
 * Decided at onboarding (brain/brain.ts) and again when the workflow files change. Saved next to the test profile
 * (paths.projectDir(id)/repo-facts.json). Applied only while the saved workflow hash matches the folder's workflows, so a
 * branch that changes its CI falls back to the old rules. The model never sees secrets (it reads files read-only); any
 * failure keeps the old rules. settings.judgment.repoFacts = false turns it off.
 */
import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { loadProjects, judgmentOn, type ProjectConfig } from "../core/config.js";
import { logger } from "../core/log.js";
import { sha256, truncate } from "../core/util.js";
import { audit } from "../core/db.js";
import type { CiJob, CiKind, CiFixable, CiPipeline } from "./ciPipeline.js";

export const REPO_FACTS_VERSION = 1;
export interface CiJobFact { kinds: CiKind[]; fixable: CiFixable; needsService: boolean; why: string }
export interface MoneyFact { storage: "exact" | "float" | "mixed" | "none"; evidence: string }
export interface RepoFacts { version: number; workflowHash: string; ciJobs: Record<string, CiJobFact>; money?: MoneyFact; at: string }

const KINDS: CiKind[] = ["lint", "format", "types", "test", "security", "build", "baseline", "eval", "deploy", "other"];
const factsFile = (projectId: string) => path.join(paths.projectDir(projectId), "repo-facts.json");

/** A short hash of a folder's GitHub workflow files (name + content) – "" when it has none. */
export function workflowHash(repo: string): string {
  const dir = path.join(repo, ".github", "workflows");
  if (!fs.existsSync(dir)) return "";
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort();
  if (!files.length) return "";
  return sha256(files.map((f) => `${f}\n${fs.readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n")}`).join("\n---\n")).slice(0, 24);
}

export function readRepoFacts(projectId: string): RepoFacts | undefined {
  try {
    const f = factsFile(projectId);
    if (!fs.existsSync(f)) return undefined;
    const r = JSON.parse(fs.readFileSync(f, "utf8")) as RepoFacts;
    return r?.version === REPO_FACTS_VERSION ? r : undefined;
  } catch { return undefined; }
}

/** The saved facts whose workflows match this folder's (any project – a worktree has the project's workflows). */
export function factsForFolder(repo: string): RepoFacts | undefined {
  if (!judgmentOn("repoFacts")) return undefined;
  const h = workflowHash(repo);
  if (!h) return undefined;
  for (const p of loadProjects()) {
    const f = readRepoFacts(p.id);
    if (f && f.workflowHash === h) return f;
  }
  return undefined;
}

/** A parsed pipeline with each job's kinds / fixable taken from the saved facts (matched by job id or check name). */
export function applyCiFacts(ci: CiPipeline | undefined, facts: RepoFacts | undefined): CiPipeline | undefined {
  if (!ci || !facts) return ci;
  const jobs: CiJob[] = ci.jobs.map((j) => {
    const f = facts.ciJobs[j.name] ?? facts.ciJobs[j.job];
    if (!f) return j;
    const kinds = (f.kinds ?? []).filter((k) => KINDS.includes(k));
    return { ...j, kinds: kinds.length ? kinds : j.kinds, fixable: ["auto", "careful", "human"].includes(f.fixable) ? f.fixable : j.fixable };
  });
  return { ...ci, jobs };
}

/** How this project stores money, as decided (undefined = not decided – the old grep decides). */
export function moneyFactFor(projectIdOrFolder: string): MoneyFact | undefined {
  if (!judgmentOn("repoFacts")) return undefined;
  const byId = readRepoFacts(projectIdOrFolder);
  if (byId?.money) return byId.money;
  const project = loadProjects().find((p) => p.local?.path && path.resolve(p.local.path) === path.resolve(projectIdOrFolder));
  if (project) return readRepoFacts(project.id)?.money;
  const byFolder = factsForFolder(projectIdOrFolder);
  return byFolder?.money;
}

export const REPO_FACTS_SCHEMA = {
  type: "object",
  properties: {
    ciJobs: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          kinds: { type: "array", items: { type: "string", enum: KINDS } },
          fixable: { type: "string", enum: ["auto", "careful", "human"] },
          needsService: { type: "boolean" },
          why: { type: "string" },
        },
        required: ["name", "kinds", "fixable", "needsService", "why"],
        additionalProperties: false,
      },
    },
    money: {
      type: "object",
      properties: { storage: { type: "string", enum: ["exact", "float", "mixed", "none"] }, evidence: { type: "string" } },
      required: ["storage", "evidence"],
      additionalProperties: false,
    },
  },
  required: ["ciJobs", "money"],
  additionalProperties: false,
};

/**
 * Decide the facts for one repository (once; again when its workflows changed). `run` is the model call (tests give a
 * scripted one). Never throws; returns the saved facts or undefined (the old rules stay).
 */
export async function ensureRepoFacts(project: ProjectConfig, run: (prompt: string) => Promise<{ data?: any; ok?: boolean }>, opts: { force?: boolean } = {}): Promise<RepoFacts | undefined> {
  if (!judgmentOn("repoFacts")) return undefined;
  const repo = project.local?.path;
  if (!repo || !fs.existsSync(repo)) return undefined;
  const hash = workflowHash(repo);
  const prev = readRepoFacts(project.id);
  if (!opts.force && prev && prev.workflowHash === hash) return prev;
  try {
    const { detectCiPipeline } = await import("./ciPipeline.js");
    const ci = detectCiPipeline(repo, { raw: true });
    const jobs = (ci?.jobs ?? []).map((j) => ({ name: j.name, job: j.job, workflow: j.workflow, commands: j.commands.slice(0, 12), services: j.services, secrets: j.secrets, guess: { kinds: j.kinds, fixable: j.fixable } }));
    const r = await run([
      `## Repository ${project.id} (${repo})`,
      `## Its CI jobs, with what the built-in word rules guess (data)\n${truncate(JSON.stringify(jobs, null, 1), 12_000)}`,
      "For EVERY job above decide from the workflow files and the code what it really is:",
      "- kinds: lint | format | types | test | security | build | baseline (recorded expected output a person must accept) | eval (model / prompt quality scores a person must judge) | deploy | other.",
      "- fixable: auto (formatting, lint, types – safe to fix and push), careful (tests, build, security – fix with care), human (a person decides: evals, recorded baselines, deploys, paid / private services).",
      "- needsService: true when it needs a running service (database, cache, virus scanner, cloud) to pass.",
      "- why: one short sentence with the evidence (file and what it runs).",
      "money: how this repository stores money amounts in its models / schemas / database: exact (Decimal / numeric / integer cents), float, mixed, or none (no money). evidence: file:line.",
      "Read files only. Do not run anything. Never copy secret values.",
    ].join("\n\n"));
    const d = r?.data;
    if (!d || !Array.isArray(d.ciJobs)) return prev;
    const ciJobs: Record<string, CiJobFact> = {};
    for (const j of d.ciJobs) if (j?.name) ciJobs[String(j.name)] = { kinds: Array.isArray(j.kinds) ? j.kinds : [], fixable: j.fixable, needsService: !!j.needsService, why: truncate(String(j.why ?? ""), 300) };
    const money = d.money && ["exact", "float", "mixed", "none"].includes(d.money.storage) ? { storage: d.money.storage, evidence: truncate(String(d.money.evidence ?? ""), 200) } as MoneyFact : undefined;
    const facts: RepoFacts = { version: REPO_FACTS_VERSION, workflowHash: hash, ciJobs, ...(money ? { money } : {}), at: new Date().toISOString() };
    ensureDir(paths.projectDir(project.id));
    fs.writeFileSync(factsFile(project.id), JSON.stringify(facts, null, 2));
    audit("service", "repo.facts", project.id, { jobs: Object.keys(ciJobs).length, money: money?.storage });
    return facts;
  } catch (e: any) {
    logger.warn("repo facts not decided – the built-in rules stay", { project: project.id, error: e?.message });
    return prev;
  }
}

/** One line per fact, for `aiw brain summary` and the knowledge page (so you can see and correct them). */
export function repoFactsText(projectId: string): string {
  const f = readRepoFacts(projectId);
  if (!f) return "";
  const jobs = Object.entries(f.ciJobs).map(([n, j]) => `- CI "${n}": ${j.kinds.join("/")} · ${j.fixable}${j.needsService ? " · needs a service" : ""} – ${j.why}`);
  return [`Repository facts (decided ${f.at.slice(0, 10)}):`, ...jobs, f.money ? `- Money: ${f.money.storage}${f.money.evidence ? ` (${f.money.evidence})` : ""}` : ""].filter(Boolean).join("\n");
}
