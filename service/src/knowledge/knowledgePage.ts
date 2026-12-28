import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { db, getMeta, setMeta } from "../core/db.js";
import { sha256 } from "../core/util.js";
import { loadSettings, loadProjects, type ProjectConfig } from "../core/config.js";
import { VERSION, readRuntime } from "../core/runtime.js";
import { listTasks, partsOf, type Task } from "../engine/tasks.js";
import { quoteSafe } from "../engine/cloudKeys.js";
import { type Fact } from "../brain/handbook.js";
import * as Knowledge from "../brain/shared/knowledge.js";
import { readRulesCard, rulesCardPath } from "../brain/rulesCard.js";
import { summary as designSummary, docPath } from "./designDoc.js";
import { pluginHandbookText, pluginHandbookHash, buildPluginHandbook, lookupInHandbook, whatsNewFromHandbook, type WhatsNew } from "./pluginHandbook.js";
import { META, pagePath } from "./pageState.js";

/**
 * The knowledge page (21 Nov): one HTML page – how AI Workforce works, what's new, the projects and their Brain, recent
 * tickets and health – built locally from the plugin's own data and published by an interactive Claude Code session as a
 * private claude.ai artifact (see pageState.ts). The user agreed that SUMMARIES may leave the computer: never code,
 * diffs, file contents, .env values, tokens or e-mail addresses. Every value goes through the secret redaction and is
 * HTML-escaped. The output is deterministic: the hash covers the page without its build time, so nothing changes when
 * nothing changed.
 */

const MAX_TICKETS = 30;
const MAX_LESSONS = 5;

// ------------------------------------------------------------------ safe text

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
/** Secrets hidden (keys, tokens, passwords, cloud credentials), e-mail addresses hidden, one line, at most `max` chars. */
export function safe(text: unknown, max = 200): string {
  const s = quoteSafe(String(text ?? "").replace(EMAIL, "[email hidden]"), 100_000);
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
}
export function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
/** Markdown marks off, for short plain sentences taken from the handbook. */
const plain = (s: string) => s.replace(/```[\s\S]*?```/g, " ").replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim();

// ------------------------------------------------------------------ the data

export interface ProjectView {
  id: string; repo: string; roles: string[]; group: string; paired: string[]; baseBranch: string; figma: string;
  rules: string[]; facts: { verified: number; unverified: number; other: number }; lessons: { count: number; last: string[] };
}
export interface TicketView { key: string; title: string; state: string; prs: string[]; updated: string; design: string; project: string; /** 1.3 F5: the self-review verdict, summary only */ review?: string }
export interface PageData {
  version: string; mode: "auto" | "normal"; whatsNew: WhatsNew[]; explain: { title: string; text: string }[];
  projects: ProjectView[]; tickets: TicketView[]; connections: { name: string; status: string }[];
}

/** A Handbook fact recorded as a lesson (by its source, its file or its wording) – lessons appear without code changes here. */
export function isLesson(f: Fact): boolean {
  return /\blessons?\b/i.test(f.source ?? "") || /^lessons?$/i.test(String(f.file)) || /^lesson\b/i.test(f.text ?? "");
}

function rulesLines(projectId: string): string[] {
  const card = readRulesCard(projectId);
  if (!card) return [];
  return card.split("\n").filter((l) => l.startsWith("- ")).slice(0, 4).map((l) => safe(l.slice(2).replace(/`/g, ""), 160));
}

function projectView(p: ProjectConfig, all: ProjectConfig[]): ProjectView {
  let facts: Fact[] = [];
  try { if (p.local?.path && fs.existsSync(p.local.path)) facts = Knowledge.facts(p.local.path, p.id); } catch { /* no Handbook */ }
  const lessons = facts.filter(isLesson);
  const last = lessons.map((f, i) => ({ f, i })).sort((a, b) => (b.f.since ?? "").localeCompare(a.f.since ?? "") || b.i - a.i).slice(0, MAX_LESSONS).map((x) => safe(x.f.text, 200));
  const paired = [...new Set([...(p.group ? all.filter((x) => x.group === p.group && x.id !== p.id).map((x) => x.id) : []), ...(p.related ?? [])])].sort();
  const figmaFiles = p.figma?.fileKeys?.length ?? 0;
  return {
    id: safe(p.id, 80), repo: safe(p.github?.repo ?? "–", 120), roles: (p.roles ?? []).map((r) => safe(r, 40)), group: safe(p.group ?? "", 60), paired: paired.map((x) => safe(x, 80)),
    baseBranch: safe(p.conventions?.baseBranch ?? p.github?.baseBranch ?? "–", 80),
    figma: figmaFiles ? `${figmaFiles} Figma file${figmaFiles === 1 ? "" : "s"} set` : "No Figma file set",
    rules: rulesLines(p.id),
    facts: { verified: facts.filter((f) => f.status === "verified").length, unverified: facts.filter((f) => f.status === "unverified").length, other: facts.filter((f) => f.status !== "verified" && f.status !== "unverified").length },
    lessons: { count: lessons.length, last },
  };
}

function prsOf(t: Task): string[] {
  const all = [t, ...(() => { try { return partsOf(t.id); } catch { return []; } })()];
  const urls = all.flatMap((x) => [x.data?.pr?.url, ...((x.data?.prs ?? []) as any[]).map((p) => p?.url)]).filter((u): u is string => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/.test(u));
  return [...new Set(urls)].slice(0, 6);
}

function designLine(t: Task): string {
  try {
    const s = designSummary(t.id);
    const goal = s.split("\n").find((l) => /^(Goal|Approach):/.test(l));
    return goal ? safe(goal, 200) : "";
  } catch { return ""; }
}

/** Top-level work items (no per-repository parts), newest first. */
function recentTasks(): Task[] {
  return listTasks({ limit: 5_000 }).filter((t) => t.kind !== "part")
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id)).slice(0, MAX_TICKETS);
}

/** 1.3 F5: "Self-review: blocked – 2 blockers, 1 major, 4 not tested" – the summary only, never the report's details. */
function reviewLine(t: Task): string {
  const r = t.data?.selfReview;
  if (!r?.verdict) return "";
  return safe(`Self-review: ${r.verdict === "ready" ? "ready" : r.summary ?? String(r.verdict).replace("_", " ")}`, 160);
}

function ticketView(t: Task): TicketView {
  const review = reviewLine(t);
  return {
    key: safe(t.source_ref ?? t.id, 80), title: safe(t.title ?? "", 160), state: t.state, prs: prsOf(t).map((u) => safe(u, 200)),
    updated: t.updated_at.slice(0, 16).replace("T", " ") + " UTC", design: designLine(t), project: safe(t.project_id, 80),
    ...(review ? { review } : {}),
  };
}

const EXPLAIN: { title: string; query: string; must: RegExp; fallback: string }[] = [
  { title: "Auto mode", query: "auto mode", must: /\bauto mode\b/i, fallback: "With auto mode on, the plugin decides plans, PRs, conflicts and fixes itself. It still asks for credentials, already-built tickets, budget and destructive changes; Start stays manual and it never merges." },
  { title: "Pauses that resume themselves", query: "paused resume by itself waiting", must: /\bresumes? (by )?(itself|themselves|on (its|their) own)\b/i, fallback: "Work that waits for something – a connection, the local setup, a parent ticket, a time to retry – is paused and picked up again by itself when that is done." },
  { title: "Cloud keys", query: "cloud keys", must: /\bcloud keys?\b/i, fallback: "Cloud keys a test needs are checked before anyone is asked, and kept on this computer only." },
  { title: "The dashboard", query: "dashboard", must: /\bdashboard\b/i, fallback: "The live dashboard runs on this computer: `aiw dashboard` opens it – what each agent does, what needs you, background jobs and cost." },
];

function explainSections(md: string): PageData["explain"] {
  return EXPLAIN.map((e) => {
    const hit = md ? lookupInHandbook(md, e.query, 4_000) : "";
    // the first plain-prose paragraph of the best matching sections that is about this topic (no tables, diagrams or
    // code); none → the fixed short text, so the page never shows a stray fragment
    // the user-facing docs first (README, QUICKSTART, SITUATIONS), the architecture notes last
    const rank = (sec: string) => { const i = ["(README.md)", "(QUICKSTART.md)", "(SITUATIONS.md)"].findIndex((d) => sec.split("\n")[0].includes(d)); return i < 0 ? 9 : i; };
    const para = hit.split(/\n(?=## )/).map((sec, i) => ({ sec, i })).sort((a, b) => rank(a.sec) - rank(b.sec) || a.i - b.i)
      .flatMap(({ sec }) => sec.split("\n").slice(1).join("\n").split(/\n\s*\n/))
      // 21 Nov: list items and command lines read as fragments on a card ("- aiw qa env …") – prose paragraphs only
      .filter((p) => !/^\s*(\||    |```|[-*+]\s|\d+\.\s|`?aiw\s)/.test(p) && !/[┌│└├─►◄]/.test(p) && !/\b[\w/.-]+\.(ts|js|py|json)\b/.test(p))
      .map(plain).find((p) => p.length > 60 && p.length < 700 && e.must.test(p));
    return { title: e.title, text: safe(para ?? e.fallback, 420) };
  });
}

export async function gatherData(): Promise<PageData> {
  await buildPluginHandbook().catch(() => undefined);
  const md = await pluginHandbookText();
  const s = loadSettings();
  const projects = loadProjects();
  let conns: { name: string; status: string }[] = [];
  try { conns = (db().prepare("SELECT provider, status FROM connections ORDER BY provider").all() as any[]).map((r) => ({ name: safe(r.provider, 40), status: safe(r.status, 40) })); } catch { /* none */ }
  return {
    version: readRuntime()?.version ?? VERSION,
    mode: s.workflow.mode === "auto" ? "auto" : "normal",
    whatsNew: whatsNewFromHandbook(md).slice(0, 8).map((v) => ({ version: safe(v.version, 40), items: v.items.slice(0, 10).map((i) => safe(i, 300)) })),
    explain: explainSections(md),
    projects: projects.map((p) => projectView(p, projects)).sort((a, b) => a.id.localeCompare(b.id)),
    tickets: recentTasks().map(ticketView),
    connections: conns,
  };
}

// ------------------------------------------------------------------ the page

const FLOW = `flowchart TD
  A["Jira ticket"] --> B["Existing-work check"]
  B --> C["Understand and plan"]
  C --> D{"Plan approval"}
  D -- "you approve, or auto mode decides" --> E["Build and tests"]
  E --> F["Early CI run"]
  F --> G["Reviews"]
  G --> H["Design check (Figma)"]
  H --> H1["Contracts across repositories and related tickets"]
  H1 --> H2["Live check with both branches, screen widths"]
  H2 --> H3["Criteria evidence and admitted gaps"]
  H3 --> H4["Self-review report"]
  H4 --> I["Final checks"]
  I --> J["Screenshots"]
  J --> K{"PR approval"}
  K --> L["Pull request"]
  L --> M["CI watch and fix"]
  M --> N["Merge (by your team)"]`;
const FLOW_STEPS = ["Ticket", "Existing-work check", "Understand and plan", "Plan approval (auto mode decides)", "Build and tests", "Early CI run", "Reviews", "Design check (Figma)", "Contracts across repositories and related tickets", "Live check with both branches, screen widths", "Criteria evidence and admitted gaps", "Self-review report", "Final checks", "Screenshots", "PR approval", "Pull request", "CI watch and fix", "Merge"];

function pill(state: string): string {
  const s = state.toUpperCase();
  const tone = s === "PR_OPEN" ? "pr" : s === "DONE" ? "ok" : /FAILED/.test(s) ? "bad" : s === "CANCELLED" ? "mute"
    : /PAUSED|BLOCKED|STALE|AWAITING|NEEDS_INFO|REJECTED/.test(s) ? "warn" : "run";
  const label = s.toLowerCase().replace(/_/g, " ").replace(/^pr /, "PR ");
  return `<span class="pill ${tone}">${esc(label)}</span>`;
}

const PALETTE_LIGHT = `--bg:#f5f6f8;--surface:#ffffff;--surface-2:#eef0f4;--fg:#1a1e26;--muted:#5a6372;--line:#dfe3ea;--accent:#2f56c8;--accent-soft:#e5ebfa;--ok:#1d7448;--ok-soft:#e1f2e8;--warn:#875700;--warn-soft:#faefd6;--bad:#b02a1d;--bad-soft:#fae6e3;--mute-soft:#eceef2`;
const PALETTE_DARK = `--bg:#11141a;--surface:#191d25;--surface-2:#20252f;--fg:#e5e8ee;--muted:#9aa3b1;--line:#2b313c;--accent:#86a2f2;--accent-soft:#1e2943;--ok:#62c492;--ok-soft:#16301f;--warn:#e2b45e;--warn-soft:#382b11;--bad:#f08b80;--bad-soft:#3b1c19;--mute-soft:#262b35`;

const CSS = `@import url("https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap");
:root{${PALETTE_LIGHT};color-scheme:light}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){${PALETTE_DARK};color-scheme:dark}}
:root[data-theme="dark"]{${PALETTE_DARK};color-scheme:dark}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
@media (prefers-reduced-motion: no-preference){html{scroll-behavior:smooth}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 "Instrument Sans",system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
.wrap{max-width:1040px;margin:0 auto;padding-left:max(16px, env(safe-area-inset-left, 0px));padding-right:max(16px, env(safe-area-inset-right, 0px));padding-block:28px 56px}
header.top{border-bottom:1px solid var(--line);padding-bottom:18px;margin-bottom:8px}
h1{font-size:1.65rem;line-height:1.2;margin:0 0 6px;letter-spacing:-0.01em}
h2{font-size:1.2rem;margin:36px 0 12px;padding-top:6px}
h3{font-size:1rem;margin:0 0 6px}
p{margin:0 0 10px}
.lede{color:var(--muted);max-width:68ch}
.built{color:var(--muted);font-size:.85rem;margin:6px 0 0}
nav.toc{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:12px}
a{color:var(--accent);text-underline-offset:2px;overflow-wrap:anywhere}
a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.mono,code{font-family:"JetBrains Mono",ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;font-size:.86em}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px 16px;min-width:0}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr))}
.grid>*{min-width:0}
pre.mermaid{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px;overflow-x:auto;margin:0 0 12px;font-size:.8rem}
ol.steps{display:flex;flex-wrap:wrap;gap:6px;list-style:none;padding:0;margin:0 0 14px;counter-reset:s}
ol.steps li{counter-increment:s;background:var(--surface-2);border-radius:999px;padding:2px 10px;font-size:.82rem;color:var(--muted)}
ol.steps li::before{content:counter(s) ". ";font-variant-numeric:tabular-nums}
ul.news{margin:0;padding-left:18px}
ul.news li{margin:2px 0}
details{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:0 0 8px}
summary{cursor:pointer;font-weight:600}
dl.kv{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;margin:8px 0;font-size:.9rem}
dl.kv dt{color:var(--muted)}
dl.kv dd{margin:0;min-width:0;overflow-wrap:anywhere}
.table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
table{border-collapse:collapse;width:100%;font-size:.88rem}
th,td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-weight:600;background:var(--surface-2)}
tr:last-child td{border-bottom:0}
td.num,.num{font-variant-numeric:tabular-nums}
td .sub{color:var(--muted);font-size:.82rem;margin-top:2px}
.pill{display:inline-block;border-radius:999px;padding:1px 9px;font-size:.78rem;font-weight:600;white-space:nowrap}
.pill.pr{background:var(--accent-soft);color:var(--accent)}
.pill.ok{background:var(--ok-soft);color:var(--ok)}
.pill.warn{background:var(--warn-soft);color:var(--warn)}
.pill.bad{background:var(--bad-soft);color:var(--bad)}
.pill.run{background:var(--surface-2);color:var(--fg)}
.pill.mute{background:var(--mute-soft);color:var(--muted)}
.muted{color:var(--muted)}
ul.plain{margin:4px 0 0;padding-left:18px}
.empty{color:var(--muted);font-style:italic}`;

function section(id: string, title: string, body: string): string {
  return `<section id="${id}" aria-labelledby="${id}-h"><h2 id="${id}-h">${esc(title)}</h2>\n${body}\n</section>`;
}

function howItWorks(d: PageData): string {
  return [
    `<p>Each ticket goes through the same steps. The plugin runs them on this computer and asks you in Teams only where a decision is yours.</p>`,
    `<pre class="mermaid">${esc(FLOW)}</pre>`,
    `<ol class="steps" aria-label="The steps in order">${FLOW_STEPS.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>`,
    `<div class="grid">${d.explain.map((e) => `<div class="card"><h3>${esc(e.title)}</h3><p>${esc(e.text)}</p></div>`).join("")}</div>`,
  ].join("\n");
}

function whatsNew(d: PageData): string {
  if (!d.whatsNew.length) return `<p class="empty">No version history found.</p>`;
  return d.whatsNew.map((v, i) => `<details${i < 2 ? " open" : ""}><summary>${esc(v.version)}</summary><ul class="news">${v.items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></details>`).join("\n");
}

function projectsHtml(d: PageData): string {
  if (!d.projects.length) return `<p class="empty">No projects set up yet.</p>`;
  return `<div class="grid">${d.projects.map((p) => `<article class="card"><h3 class="mono">${esc(p.id)}</h3>
<dl class="kv"><dt>Repository</dt><dd class="mono">${esc(p.repo)}</dd><dt>Role</dt><dd>${esc(p.roles.join(", ") || "–")}</dd>${p.group ? `<dt>Group</dt><dd>${esc(p.group)}</dd>` : ""}${p.paired.length ? `<dt>Paired with</dt><dd class="mono">${esc(p.paired.join(", "))}</dd>` : ""}<dt>Base branch</dt><dd class="mono">${esc(p.baseBranch)}</dd><dt>Design</dt><dd>${esc(p.figma)}</dd><dt>Brain</dt><dd class="num">${p.facts.verified} verified, ${p.facts.unverified} unverified fact${p.facts.unverified === 1 ? "" : "s"}${p.facts.other ? `, ${p.facts.other} disputed` : ""} · ${p.lessons.count} lesson${p.lessons.count === 1 ? "" : "s"}</dd></dl>
${p.rules.length ? `<p class="muted">Rules card:</p><ul class="plain">${p.rules.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
<p class="muted" style="margin-top:8px">Latest lessons:</p>${p.lessons.last.length ? `<ul class="plain">${p.lessons.last.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : `<p class="empty">No lessons recorded yet.</p>`}
</article>`).join("\n")}</div>`;
}

function ticketsHtml(d: PageData): string {
  if (!d.tickets.length) return `<p class="empty">No tickets yet.</p>`;
  const rows = d.tickets.map((t) => `<tr><td class="mono">${esc(t.key)}<div class="sub">${esc(t.project)}</div></td><td>${esc(t.title)}${t.design ? `<div class="sub">${esc(t.design)}</div>` : ""}${t.review ? `<div class="sub">${esc(t.review)}</div>` : ""}</td><td>${pill(t.state)}</td><td>${t.prs.length ? t.prs.map((u) => `<a href="${esc(u)}">${esc(u.replace(/^https:\/\/(www\.)?github\.com\//, ""))}</a>`).join("<br>") : `<span class="muted">–</span>`}</td><td class="num">${esc(t.updated)}</td></tr>`).join("\n");
  return `<div class="table-wrap"><table><thead><tr><th scope="col">Ticket</th><th scope="col">Title</th><th scope="col">State</th><th scope="col">Pull requests</th><th scope="col">Last update</th></tr></thead><tbody>
${rows}
</tbody></table></div>`;
}

function healthHtml(d: PageData): string {
  return `<div class="card"><dl class="kv"><dt>Service version</dt><dd class="num">${esc(d.version)}</dd><dt>Auto mode</dt><dd>${d.mode === "auto" ? `<span class="pill ok">on</span>` : `<span class="pill mute">off</span>`}</dd><dt>Connections</dt><dd>${d.connections.length ? d.connections.map((c) => `${esc(c.name)} <span class="pill ${c.status === "connected" ? "ok" : "warn"}">${esc(c.status)}</span>`).join(" ") : `<span class="muted">none</span>`}</dd><dt>Page built</dt><dd class="num"><!--aiw:built--></dd></dl></div>`;
}

export function renderPage(d: PageData): string {
  return `<title>AI Workforce Knowledge</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>
${CSS}
</style>
<div class="wrap">
<header class="top">
<h1>AI Workforce Knowledge</h1>
<p class="lede">AI Workforce is a local AI team member: it watches Jira and GitHub, plans each ticket in a design document, builds and tests it, raises the pull request and fixes CI – and talks with you in Teams. This page is built by the plugin on its own computer and kept up to date; it holds summaries only, never code or credentials.</p>
<nav class="toc" aria-label="Sections"><a href="#how">How it works</a><a href="#new">What's new</a><a href="#projects">Projects</a><a href="#tickets">Tickets</a><a href="#health">Health</a></nav>
<p class="built">Version ${esc(d.version)} · built <span class="num"><!--aiw:built--></span></p>
</header>
${section("how", "How AI Workforce works", howItWorks(d))}
${section("new", "What's new", whatsNew(d))}
${section("projects", "Projects", projectsHtml(d))}
${section("tickets", "Tickets", ticketsHtml(d))}
${section("health", "Health", healthHtml(d))}
</div>
`;
}

// ------------------------------------------------------------------ what changed since the last publish

export interface Snapshot { version: string; mode: string; tickets: Record<string, string>; lessons: number; facts: number; projects: string[]; news: string }

function snapshotOf(d: PageData): Snapshot {
  return {
    version: d.version, mode: d.mode,
    tickets: Object.fromEntries(d.tickets.map((t) => [t.key, sha256(JSON.stringify(t)).slice(0, 12)])),
    lessons: d.projects.reduce((n, p) => n + p.lessons.count, 0),
    facts: d.projects.reduce((n, p) => n + p.facts.verified + p.facts.unverified, 0),
    projects: d.projects.map((p) => p.id),
    news: sha256(JSON.stringify(d.whatsNew)).slice(0, 12),
  };
}

export function describeChanges(prev: Snapshot | undefined, cur: Snapshot): string[] {
  if (!prev) return ["not published yet"];
  const out: string[] = [];
  const keys = new Set([...Object.keys(prev.tickets ?? {}), ...Object.keys(cur.tickets)]);
  const changed = [...keys].filter((k) => (prev.tickets ?? {})[k] !== cur.tickets[k] && cur.tickets[k] !== undefined).length;
  if (changed) out.push(`${changed} ticket${changed === 1 ? "" : "s"} changed`);
  const newLessons = cur.lessons - (prev.lessons ?? 0);
  if (newLessons > 0) out.push(`${newLessons} new lesson${newLessons === 1 ? "" : "s"}`);
  const newFacts = cur.facts - (prev.facts ?? 0);
  if (newFacts > 0) out.push(`${newFacts} new Handbook fact${newFacts === 1 ? "" : "s"}`);
  if (prev.version !== cur.version) out.push(`version ${cur.version}`);
  if (prev.mode !== cur.mode) out.push(`auto mode ${cur.mode === "auto" ? "on" : "off"}`);
  if (JSON.stringify(prev.projects ?? []) !== JSON.stringify(cur.projects)) out.push("projects changed");
  if (prev.news !== cur.news) out.push("what's new updated");
  return out.length ? out : ["details updated"];
}

// ------------------------------------------------------------------ build

export interface BuildResult { path: string; hash: string; changed: boolean; summaryOfChanges: string[]; bytes: number }

/** Build the page; the file is rewritten only when its content changed (or `force`). */
export async function buildKnowledgePage(opts: { force?: boolean; now?: Date } = {}): Promise<BuildResult> {
  const data = await gatherData();
  const html = renderPage(data);
  const hash = sha256(html);
  const file = pagePath();
  const before = getMeta(META.hash);
  const changed = before !== hash || !fs.existsSync(file);
  const snap = snapshotOf(data);
  let prev: Snapshot | undefined;
  try { prev = JSON.parse(getMeta(META.publishedSnapshot) ?? "null") ?? undefined; } catch { /* none */ }
  const changes = describeChanges(prev, snap);
  if (changed || opts.force) {
    const at = (opts.now ?? new Date()).toISOString().slice(0, 16).replace("T", " ") + " UTC";
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, html.replaceAll("<!--aiw:built-->", esc(at)));
    setMeta(META.hash, hash);
    setMeta(META.builtAt, (opts.now ?? new Date()).toISOString());
    setMeta(META.snapshot, JSON.stringify(snap));
  }
  // what changed since the last publish (empty once the current page is the published one)
  setMeta(META.changes, JSON.stringify(getMeta(META.publishedHash) === hash ? [] : changes));
  return { path: file, hash, changed, summaryOfChanges: getMeta(META.publishedHash) === hash ? [] : changes, bytes: fs.statSync(file).size };
}

// ------------------------------------------------------------------ cheap re-check

function mtime(file: string): number { try { return Math.floor(fs.statSync(file).mtimeMs); } catch { return 0; } }

/**
 * A cheap fingerprint of everything the page shows: the newest task change, the Handbook files' times, the rules cards,
 * the design documents of the recent tickets, settings, projects, connections and the plugin handbook.
 */
export function inputFingerprint(): string {
  const parts: unknown[] = [VERSION, readRuntime()?.version ?? ""];
  // 2.6 (E5): what the page shows of the tickets (each recent ticket's state and title) – not every task update, which
  // changed while any work ran and rebuilt the page every few minutes
  try { parts.push(db().prepare("SELECT COUNT(*) AS n, GROUP_CONCAT(x, '|') AS s FROM (SELECT id || ':' || state || ':' || COALESCE(title, '') AS x FROM tasks WHERE kind != 'part' ORDER BY created_at DESC LIMIT ?)").get(MAX_TICKETS)); } catch { parts.push(null); }
  try { parts.push(db().prepare("SELECT MAX(updated_at) AS u, COUNT(*) AS n, GROUP_CONCAT(status) AS s FROM connections").get()); } catch { parts.push(null); }
  try {
    const ids = db().prepare("SELECT id FROM tasks WHERE kind != 'part' ORDER BY updated_at DESC LIMIT ?").all(MAX_TICKETS) as { id: string }[];
    parts.push(ids.map((r) => { try { return mtime(docPath(r.id)); } catch { return 0; } }));
  } catch { parts.push(null); }
  parts.push(mtime(paths.projects()), mtime(paths.settings()), loadSettings().workflow.mode ?? "normal", pluginHandbookHash());
  for (const p of loadProjects()) {
    const dir = p.local?.path ? paths.knowledgeDir(p.local.path) : "";
    let files: [string, number][] = [];
    try { files = fs.readdirSync(dir).sort().map((f) => [f, mtime(path.join(dir, f))]); } catch { /* none */ }
    parts.push([p.id, files, mtime(rulesCardPath(p.id))]);
  }
  return sha256(JSON.stringify(parts));
}

/**
 * The service's upkeep (start, every 10 minutes, daily): the plugin handbook when its inputs changed, then the page when
 * its inputs changed. Returns whether the page content changed.
 */
export async function refreshKnowledge(opts: { force?: boolean } = {}): Promise<{ built: boolean; changed: boolean }> {
  await buildPluginHandbook().catch(() => undefined);
  const fp = inputFingerprint();
  if (!opts.force && getMeta(META.fingerprint) === fp && fs.existsSync(pagePath())) return { built: false, changed: false };
  const r = await buildKnowledgePage();
  setMeta(META.fingerprint, fp);
  return { built: true, changed: r.changed };
}
