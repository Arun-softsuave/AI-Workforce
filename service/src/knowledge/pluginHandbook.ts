import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { paths, serviceRoot, ensureDir } from "../core/paths.js";
import { getMeta, setMeta } from "../core/db.js";
import { sha256 } from "../core/util.js";

/**
 * The plugin's own handbook (21 Nov): what AI Workforce is and how it works, built from the plugin folder itself – its
 * docs (README, ARCHITECTURE, QUICKSTART, SITUATIONS – whatever exists), the skills and slash commands, the CLI help,
 * the Teams phrases, and "What's new" per version from the plugin's git history. It is written to
 * <plugin home>/knowledge/plugin-handbook.md and rebuilt only when one of those inputs changed (hash in meta).
 * The Teams Conductor and the chat assistant look things up in it ("how does auto mode work?", "what changed?").
 */

export const DOCS = ["README.md", "ARCHITECTURE.md", "QUICKSTART.md", "SITUATIONS.md"] as const;
const HASH_KEY = "knowledge.handbook.hash";
/** The whole handbook stays under this size (it is read on demand, a few sections at a time). */
const DOCS_BUDGET = 20_000;
const MAX_VERSIONS = 12;

export function knowledgeDir(): string { return path.join(paths.home(), "knowledge"); }
export function pluginHandbookPath(): string { return path.join(knowledgeDir(), "plugin-handbook.md"); }
/** The plugin folder: <plugin root>/service/dist/core → three levels up from the compiled paths module. */
export function pluginRoot(): string { return path.resolve(serviceRoot(), ".."); }

export interface WhatsNew { version: string; items: string[] }
interface Inputs { docs: { name: string; text: string }[]; skills: { name: string; description: string; kind: "skill" | "command" }[]; cli: string; teams: string; log: string[] }

// ------------------------------------------------------------------ inputs

function readIf(file: string): string | undefined {
  try { return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"); } catch { return undefined; }
}

function frontMatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split("\n")) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function skillsOf(root: string): Inputs["skills"] {
  const out: Inputs["skills"] = [];
  const skillsDir = path.join(root, "skills");
  try {
    for (const d of fs.readdirSync(skillsDir).sort()) {
      const text = readIf(path.join(skillsDir, d, "SKILL.md"));
      if (!text) continue;
      const fm = frontMatter(text);
      out.push({ name: fm.name || d, description: fm.description ?? "", kind: "skill" });
    }
  } catch { /* no skills folder */ }
  const cmdDir = path.join(root, "commands");
  try {
    for (const f of fs.readdirSync(cmdDir).filter((x) => x.endsWith(".md")).sort()) {
      const fm = frontMatter(readIf(path.join(cmdDir, f)) ?? "");
      out.push({ name: f.replace(/\.md$/, ""), description: fm.description ?? "", kind: "command" });
    }
  } catch { /* no commands folder */ }
  return out;
}

/** The plugin's commit subjects, newest first – only when the plugin folder is itself the top of a git repository. */
function gitLog(root: string): string[] {
  try {
    const opts = { cwd: root, encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as any, timeout: 5_000 };
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { ...opts, windowsHide: true }).trim();
    if (path.resolve(top).toLowerCase() !== path.resolve(root).toLowerCase()) return [];
    return execFileSync("git", ["log", "--format=%s", "-n", "400"], { ...opts, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch { return []; }
}

async function readInputs(root: string): Promise<Inputs> {
  const docs = DOCS.flatMap((name) => { const text = readIf(path.join(root, name)); return text ? [{ name, text }] : []; });
  const { HELP } = await import("../cli/help.js");
  let teams = "";
  try { teams = (await import("../intake/teamsCommands.js")).TEAMS_HELP; } catch { /* optional */ }
  return { docs, skills: skillsOf(root), cli: HELP, teams, log: gitLog(root) };
}

// ------------------------------------------------------------------ what's new

const VERSION_LINE = /^(?:release\s+)?v?(\d+\.\d+\.\d+)\s*:\s*(.*)$/i;

/**
 * "What's new" from commit subjects (newest first): a subject starting with a version ("1.2.0: …") opens that version;
 * the commits just before it in time belong to it; commits newer than the newest version are "Unreleased".
 * Merge commits are left out.
 */
export function whatsNewFromLog(log: string[]): WhatsNew[] {
  const out: WhatsNew[] = [];
  let pending: string[] = [];
  const firstVersion = log.findIndex((l) => VERSION_LINE.test(l));
  const unreleased = (firstVersion < 0 ? log : log.slice(0, firstVersion)).filter((l) => !/^merge\b/i.test(l));
  if (unreleased.length) out.push({ version: "Unreleased", items: unreleased });
  if (firstVersion < 0) return out;
  // walk from the oldest so the commits before a version tag (in time) are grouped under it
  const older = log.slice(firstVersion).reverse();
  const versions: WhatsNew[] = [];
  for (const l of older) {
    const m = VERSION_LINE.exec(l);
    if (m) { versions.push({ version: m[1], items: [m[2], ...pending.reverse()].filter(Boolean) }); pending = []; }
    else if (!/^merge\b/i.test(l)) pending.push(l);
  }
  return [...out, ...versions.reverse()];
}

// ------------------------------------------------------------------ compacting the docs

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function cutAt(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
  return (stop > max * 0.5 ? cut.slice(0, stop + 1) : cut).trimEnd() + " …";
}

/** A doc as "### heading" sections, each body shortened so the doc fits its budget. Code blocks keep their first lines. */
export function compactDoc(md: string, budget: number): string {
  const text = md.replace(/<!--[\s\S]*?-->/g, "").replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  const sections: { heading: string; body: string }[] = [];
  let cur = { heading: "", body: "" };
  let inFence = false, fenceLines = 0;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { inFence = !inFence; fenceLines = 0; if (inFence) cur.body += "\n"; continue; }
    if (inFence) { if (fenceLines++ < 6) cur.body += `    ${line}\n`; continue; }
    const h = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { sections.push(cur); cur = { heading: h[2], body: "" }; continue; }
    cur.body += line + "\n";
  }
  sections.push(cur);
  const live = sections.filter((s) => s.heading || s.body.trim());
  const per = Math.max(220, Math.floor(budget / Math.max(1, live.length)));
  return live.map((s) => {
    const body = cutAt(s.body.replace(/\n{3,}/g, "\n\n").trim(), per);
    return s.heading ? `### ${oneLine(s.heading)}\n${body}` : body;
  }).filter(Boolean).join("\n\n");
}

// ------------------------------------------------------------------ build

function render(inp: Inputs, version: string): string {
  const parts: string[] = [
    "# AI Workforce – plugin handbook",
    "",
    `Built by the plugin from its own docs, skills, commands and history (version ${version}). Rebuilt when they change.`,
  ];
  const total = inp.docs.reduce((n, d) => n + d.text.length, 0) || 1;
  for (const d of inp.docs) {
    const budget = Math.max(2_500, Math.floor(DOCS_BUDGET * d.text.length / total));
    const title = /^#\s+(.+)$/m.exec(d.text)?.[1]?.trim() ?? d.name;
    parts.push("", `## ${title} (${d.name})`, "", compactDoc(d.text.replace(/^#\s+.+\n/, ""), budget));
  }
  if (inp.skills.length) {
    parts.push("", "## Skills and slash commands", "");
    for (const s of inp.skills) parts.push(`- ${s.kind === "command" ? "/" : ""}${s.name}: ${oneLine(s.description)}`);
  }
  parts.push("", "## CLI commands (aiw)", "", "```", inp.cli.trim(), "```");
  if (inp.teams) parts.push("", "## Teams commands and phrases", "", inp.teams.trim());
  const news = whatsNewFromLog(inp.log).slice(0, MAX_VERSIONS);
  if (news.length) {
    parts.push("", "## What's new", "");
    for (const v of news) {
      parts.push(`### ${v.version}`);
      for (const i of v.items.slice(0, 10)) parts.push(`- ${cutAt(oneLine(i), 400)}`);
      parts.push("");
    }
  }
  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/**
 * Build the plugin handbook when its inputs changed (or the file is missing). Cheap when nothing changed: the inputs are
 * read and hashed, the file is not rewritten. `root` is the plugin folder (tests pass a fake one).
 */
export async function buildPluginHandbook(opts: { root?: string; force?: boolean } = {}): Promise<{ path: string; hash: string; changed: boolean; bytes: number }> {
  const root = opts.root ?? pluginRoot();
  const inp = await readInputs(root);
  const { VERSION } = await import("../core/runtime.js");
  const hash = sha256(JSON.stringify({ inp, VERSION, layout: 1 }));
  const file = pluginHandbookPath();
  if (!opts.force && getMeta(HASH_KEY) === hash && fs.existsSync(file)) return { path: file, hash, changed: false, bytes: fs.statSync(file).size };
  const md = render(inp, VERSION);
  ensureDir(knowledgeDir());
  fs.writeFileSync(file, md);
  setMeta(HASH_KEY, hash);
  return { path: file, hash, changed: true, bytes: Buffer.byteLength(md) };
}

/** The handbook text (built first when it is missing). */
export async function pluginHandbookText(): Promise<string> {
  const file = pluginHandbookPath();
  if (!fs.existsSync(file)) await buildPluginHandbook().catch(() => undefined);
  return readIf(file) ?? "";
}

// ------------------------------------------------------------------ reading it back

export interface HandbookSection { heading: string; parent: string; body: string }

/** The handbook as sections: every "## " and "### " heading starts one; `parent` is the "## " it sits under. */
export function handbookSections(md: string): HandbookSection[] {
  const out: HandbookSection[] = [];
  let parent = "", cur: HandbookSection | undefined, inFence = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const h = inFence ? null : /^(##|###)\s+(.+)$/.exec(line);
    if (h) {
      if (cur) out.push(cur);
      if (h[1] === "##") parent = h[2].trim();
      cur = { heading: h[2].trim(), parent: h[1] === "##" ? "" : parent, body: "" };
      continue;
    }
    if (cur) cur.body += line + "\n";
  }
  if (cur) out.push(cur);
  return out.map((s) => ({ ...s, body: s.body.trim() }));
}

/** "What's new" back from the handbook text (for the knowledge page). */
export function whatsNewFromHandbook(md: string): WhatsNew[] {
  return handbookSections(md).filter((s) => s.parent === "What's new")
    .map((s) => ({ version: s.heading, items: s.body.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()) }));
}

const STOP = new Set("a an and are as at be by can do does for from has have how i in is it its me my of on or the this to was what when where which who why will with you your about there their them any some does did".split(" "));
// a question in other words than the headings use ("what changed" → What's new; "commands" → CLI / Teams commands)
const ALIASES: [RegExp, string[]][] = [
  [/\b(changed?|changes|new|release[sd]?|versions?|latest|updates?)\b/i, ["what's", "new", "unreleased"]],
  [/\b(commands?|cli|options?)\b/i, ["commands", "cli", "skills"]],
  [/\b(say|phrases?|teams|chat)\b/i, ["teams", "phrases"]],
  [/\bauto\b/i, ["auto", "mode"]],
];

function words(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9.'\s-]/g, " ").split(/[\s-]+/).map((w) => w.replace(/^'+|'+$/g, "")).filter((w) => w.length > 1 && !STOP.has(w));
}

/**
 * Look a question up in the plugin handbook: the sections whose heading or text match its words best, at most
 * `maxChars` (default ~6 KB). Keyword search only – no model call.
 */
export function lookupInHandbook(md: string, query: string, maxChars = 6_000): string {
  const sections = handbookSections(md);
  if (!sections.length) return "";
  const q = new Set(words(query));
  for (const [re, extra] of ALIASES) if (re.test(query)) extra.forEach((w) => q.add(w));
  const phrase = words(query).join(" ");
  const scored = sections.map((s, i) => {
    const head = ` ${words(`${s.parent} ${s.heading}`).join(" ")} `;
    const body = ` ${words(s.body).join(" ")} `;
    let score = 0;
    for (const w of q) {
      if (head.includes(` ${w} `)) score += 5;
      const hits = body.split(` ${w} `).length - 1;
      score += Math.min(hits, 6);
    }
    if (phrase.includes(" ") && (head.includes(` ${phrase} `) || body.includes(` ${phrase} `))) score += 8;
    return { s, i, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.i - b.i);
  const out: string[] = [];
  let used = 0;
  for (const { s } of scored) {
    const title = s.parent ? `${s.parent} › ${s.heading}` : s.heading;
    let block = `## ${title}\n${s.body}`;
    if (used + block.length > maxChars) {
      if (out.length) break;
      block = block.slice(0, maxChars - 2) + " …";
    }
    out.push(block);
    used += block.length + 2;
    if (out.length >= 6) break;
  }
  return out.join("\n\n");
}

/** The tool behind "how does the plugin work?" questions (Conductor and chat assistant). */
export async function pluginHelp(query: string, maxChars = 6_000): Promise<string> {
  // 2.6.7: a question about the dashboard gets THIS computer's live address first (26 Nov: "give me the dashboard url"
  // got only handbook text with `http://127.0.0.1:<port>/`)
  const live = /\bdash ?board\b/i.test(query) ? dashboardLinkText() : "";
  const md = await pluginHandbookText();
  if (!md) return live || "The plugin handbook is not built yet.";
  const hit = lookupInHandbook(md, query, maxChars);
  if (live) return live;
  return hit || `Nothing in the plugin handbook matches "${query}". Sections: ${handbookSections(md).filter((s) => !s.parent).map((s) => s.heading).join(", ")}.`;
}

/**
 * 2.6.7: the dashboard's address on this computer right now (the running service's port). Never the sign-in token: a
 * browser that has not opened the dashboard yet signs in once through `aiw dashboard` on this computer.
 */
export function dashboardLinkText(): string {
  let port: number | undefined;
  try { port = Number(JSON.parse(fs.readFileSync(paths.runtime(), "utf8")).port) || undefined; } catch { /* service file missing */ }
  if (!port) return "The dashboard address is not known right now: the service is not running. Start it with `aiw service start`, then run `aiw dashboard` on this computer.";
  return [
    `Your dashboard: http://127.0.0.1:${port}/`,
    "It opens only on this computer (the browser where you opened it before is already signed in).",
    "First time in a browser: run `aiw dashboard` on this computer once – it opens the page and signs that browser in.",
  ].join("\n");
}

/** For the daily upkeep and the service start: rebuild only when the inputs changed. */
export async function refreshPluginHandbook(): Promise<boolean> {
  return (await buildPluginHandbook()).changed;
}

/** Hash of the handbook as last built (an input of the knowledge page). */
export function pluginHandbookHash(): string { return getMeta(HASH_KEY) ?? ""; }
