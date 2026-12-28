/**
 * 3.9 Shared Brain (M9): the git code-knowledge layer. Confirmed Handbook facts, confirmed project rules and the
 * repository facts are exported to <repo>/.claude/aiw/{structure,rules,facts}.md; teammates' files are imported into
 * the local Handbook when a ticket starts. The files are committed ONLY with a ticket's PR branch (never a separate
 * branch or push). Sharing needs a one-time yes per project (brain.gitShare) – asked once, never again; with no (or no
 * answer yet) everything stays local, and .gitignore is changed only after yes.
 */
import fs from "node:fs";
import path from "node:path";
import { v39On, getProject, upsertProject, loadSettings } from "../../core/config.js";
import { getMeta, setMeta } from "../../core/db.js";
import * as G from "../../git/git.js";
import { activeFacts, addFact, type HandbookFile } from "../handbook.js";
import { gateRead } from "./gate.js";
import { norm } from "./notes.js";

export const LAYER_DIR = path.join(".claude", "aiw");
export const LAYER_FILES = ["structure", "rules", "facts"] as const;
type LayerFile = (typeof LAYER_FILES)[number];
const KIND_TO_FILE: Record<string, LayerFile> = { overview: "structure", architecture: "structure", standards: "rules", decisions: "facts", glossary: "facts", lessons: "rules" };
const FILE_TO_KIND: Record<LayerFile, string> = { structure: "architecture", rules: "standards", facts: "decisions" };
const IMPORTED_SOURCE = "shared (.claude/aiw)";

export function gitShareOf(projectId: string): boolean | undefined { return getProject(projectId)?.brain?.gitShare; }
/** 3.9.3 (G5): gitShare not chosen and the project is on a server backend → the git layer stays off (no ask, no export). */
export function gitLayerOffForServer(projectId: string): boolean {
  const b = getProject(projectId)?.brain;
  return v39On("brainGitShareServerOff") && b?.gitShare === undefined && b?.backend === "server";
}

/** Save the one-time answer (and, after yes, make sure .claude/aiw/ is not git-ignored in the project folder). */
export function setGitShare(projectId: string, yes: boolean): boolean {
  const p = getProject(projectId);
  if (!p) return false;
  upsertProject({ ...p, brain: { ...(p.brain ?? { backend: "local", teamsChats: [], slackChannels: [] }), gitShare: yes } });
  if (yes && p.local?.path) ensureNotIgnored(p.local.path);
  return true;
}

/** Ask once (Teams / the inbox) when the answer is not set; never again after that. Returns true when asked now. */
export async function askGitShareOnce(projectId: string): Promise<boolean> {
  if (!v39On("brainGit") || gitShareOf(projectId) !== undefined) return false;
  // 3.9.3 (G5): a project on a team memory server already shares through it – no question, no .claude/aiw export
  // (brain.gitShare = true still turns the git layer on for teams that want both)
  if (gitLayerOffForServer(projectId)) return false;
  const key = `brain.gitShare.asked.${projectId}`;
  if (getMeta(key)) return false;
  setMeta(key, new Date().toISOString());
  try {
    const { notify } = await import("../../notify/router.js");
    await notify({ kind: "needs_info", title: `Share project knowledge for ${projectId} through git?`,
      body: `May AIW keep the confirmed project facts and rules in .claude/aiw/ of the repository (committed only with ticket PRs, and .gitignore changed so the folder is shared)? Teammates' AIW then start with the same knowledge.\nReply "brain share yes ${projectId}" or "brain share no ${projectId}". I will not ask again.`,
      dedupeKey: key });
  } catch { /* best effort */ }
  return true;
}

/** .gitignore lines so .claude/aiw/ is tracked – only when it is ignored now. Returns true when lines were added. */
export function ensureNotIgnored(dir: string): boolean {
  const probe = path.join(LAYER_DIR, "facts.md").replace(/\\/g, "/");
  const ignored = (() => { try { G.git(dir, ["check-ignore", "-q", "--no-index", probe]); return true; } catch { return false; } })();
  if (!ignored) return false;
  const gi = path.join(dir, ".gitignore");
  const cur = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
  if (cur.includes("!.claude/aiw/")) return false;
  fs.writeFileSync(gi, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}# AI Workforce: shared project knowledge\n!.claude/\n.claude/*\n!.claude/aiw/\n`);
  return true;
}

function render(file: LayerFile, lines: string[], projectId: string): string {
  const title = { structure: "Structure", rules: "Rules", facts: "Facts" }[file];
  return [`---`, `aiw: shared-code-knowledge`, `kind: ${file}`, `project: ${JSON.stringify(projectId)}`, `---`, ``, `# ${title}`, ``,
    ...(lines.length ? lines.map((l) => `- ${l.replace(/\s+/g, " ").trim()}`) : ["(nothing confirmed yet)"]), ``].join("\n");
}

/** What would be exported (facts confirmed by the team, confirmed rules, repository facts). */
export async function layerContent(projectId: string): Promise<Record<LayerFile, string[]>> {
  const out: Record<LayerFile, string[]> = { structure: [], rules: [], facts: [] };
  const p = getProject(projectId);
  if (!p?.local?.path) return out;
  try {
    const K = await import("./knowledge.js");
    for (const f of K.facts(p.local.path, projectId)) {
      if (f.status !== "verified") continue;
      const target = KIND_TO_FILE[f.file];
      if (target) out[target].push(f.text);
    }
  } catch { /* no Handbook */ }
  try { const K = await import("./knowledge.js"); for (const r of K.rulesList(projectId)) if (r.state === "confirmed") out.rules.push(r.rule); } catch { /* none */ }
  try { const { repoFactsText } = await import("../repoFacts.js"); const t = repoFactsText(projectId); for (const l of t.split("\n").map((x) => x.replace(/^[-*]\s*/, "").trim()).filter((x) => x && !x.startsWith("#"))) out.facts.push(l); } catch { /* none */ }
  for (const k of LAYER_FILES) out[k] = [...new Map(out[k].map((l) => [norm(l), l])).values()].slice(0, 200);
  return out;
}

/** Write <dir>/.claude/aiw/*.md (dir = the project folder, or a ticket worktree). Only with gitShare = true. */
export function exportGitLayer(projectId: string, dir?: string, content?: Record<LayerFile, string[]>): string[] | undefined {
  if (!v39On("brainGit") || gitShareOf(projectId) !== true) return undefined;
  const target = dir ?? getProject(projectId)?.local?.path;
  if (!target || !fs.existsSync(target)) return undefined;
  const write = (c: Record<LayerFile, string[]>) => {
    const folder = path.join(target, LAYER_DIR);
    fs.mkdirSync(folder, { recursive: true });
    const written: string[] = [];
    for (const f of LAYER_FILES) {
      const file = path.join(folder, `${f}.md`);
      const text = render(f, c[f], projectId);
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) { fs.writeFileSync(file, text); written.push(file); }
    }
    return written;
  };
  if (content) return write(content);
  // async content → written in the background (callers that need it at once pass content)
  void layerContent(projectId).then(write).catch(() => {});
  return [];
}

/** Parse a layer file into its lines. */
export function parseLayer(text: string): string[] {
  return text.replace(/\r/g, "").split("\n").filter((l) => /^- /.test(l)).map((l) => l.slice(2).trim()).filter((l) => l && l !== "(nothing confirmed yet)");
}

/** Import teammates' .claude/aiw/ into the local Handbook (facts not already there, as verified). Returns how many. */
export function importGitLayer(projectId: string, dir?: string): number {
  if (!v39On("brainGit")) return 0;
  const repo = dir ?? getProject(projectId)?.local?.path;
  if (!repo) return 0;
  const folder = path.join(repo, LAYER_DIR);
  if (!fs.existsSync(folder)) return 0;
  const stamp = LAYER_FILES.map((f) => { try { return fs.statSync(path.join(folder, `${f}.md`)).mtimeMs; } catch { return 0; } }).join(",");
  const metaKey = `brain.gitLayer.imported.${projectId}`;
  try { if (getMeta(metaKey) === stamp) return 0; } catch { /* no db */ }
  let added = 0;
  const have = new Set(gateRead(() => activeFacts(repo)).map((f) => norm(f.text)));   // (the git layer importer is a view writer)
  for (const f of LAYER_FILES) {
    let text = "";
    try { text = fs.readFileSync(path.join(folder, `${f}.md`), "utf8"); } catch { continue; }
    for (const line of parseLayer(text)) {
      if (have.has(norm(line))) continue;
      addFact(repo, FILE_TO_KIND[f] as HandbookFile, line, IMPORTED_SOURCE, "verified");
      have.add(norm(line)); added++;
    }
  }
  try { setMeta(metaKey, stamp); } catch { /* no db */ }
  return added;
}

/**
 * At publish time, on the ticket's PR branch: write the layer into the worktree, un-ignore it after yes, and commit just
 * those files with the team's commit format. Returns {from, to} when a commit was made (recorded like the other
 * plugin commits after the approval), else undefined. Never pushes on its own.
 */
export async function commitGitLayer(projectId: string, wt: string, key = ""): Promise<{ from: string; to: string } | undefined> {
  if (!v39On("brainGit") || gitShareOf(projectId) !== true || !fs.existsSync(wt)) return undefined;
  const written = exportGitLayer(projectId, wt, await layerContent(projectId)) ?? [];
  ensureNotIgnored(wt);
  if (!written.length && !G.git(wt, ["status", "--porcelain", "--", LAYER_DIR.replace(/\\/g, "/"), ".gitignore"], { allowFail: true }).trim()) return undefined;
  G.git(wt, ["add", "--", LAYER_DIR.replace(/\\/g, "/"), ".gitignore"], { allowFail: true });
  if (!G.git(wt, ["diff", "--cached", "--name-only"], { allowFail: true }).trim()) return undefined;
  const from = G.headSha(wt);
  const { commitMessageFor } = await import("../conventions.js");
  const msg = commitMessageFor(getProject(projectId)?.conventions, key, "chore", "Share project knowledge for AI Workforce", [path.join(LAYER_DIR, "facts.md")]);
  const identity = G.git(wt, ["config", "user.email"], { allowFail: true }) ? [] : ["-c", `user.name=${(() => { try { return loadSettings().profile.name || "Developer"; } catch { return "Developer"; } })()}`, "-c", "user.email=developer@users.noreply.github.com"];
  G.git(wt, [...identity, "commit", "--quiet", "-m", msg]);
  return { from, to: G.headSha(wt) };
}
