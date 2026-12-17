/**
 * 3.7.2 (G-22, G-23, G-31, G-37, G-38) – the facts the narrative report is built from. Pure data, no wording: the
 * report writer (Claude, skill aiw-report) tells the story; these functions make sure nothing it must show is missing
 * or invented: proof per ticket-map row with its id, every decision with who made it, what changes on deploy, a
 * screenshot (or the reason there is none) for every UI row, the independent checks' verdicts, and warnings.
 */
import fs from "node:fs";
import path from "node:path";
import type { Task } from "../engine/tasks.js";
import * as G from "../git/git.js";
import { alembicMigrations } from "../engine/migrationHeads.js";

export interface ProofRow { id: string; kind: string; text: string; criteria: string[]; evidence: string[]; status: "proven" | "not proven" | "left out (you accepted)" | "left out (NOT accepted)" }
export interface Decision { question: string; answer: string; who: string }
export interface DeployChange { repo: string; kind: "migration" | "config" | "dependency" | "schedule" | "permission"; what: string }
export interface ShotCoverage { row: string; text: string; shot?: string; image?: string; reason?: string }
export interface CheckVerdict { checker: string; verdict: string; findings: number; commit: string }

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const near = (a: string, b: string) => { const x = norm(a), y = norm(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

/** G-31: one line per ticket-map row – its id kept, the criteria, the evidence that proves them. */
export function proofRows(d: Record<string, any>): ProofRow[] {
  const rows: any[] = Array.isArray(d.rtm?.rows) ? d.rtm.rows : [];
  const ev: { criterion: string; evidence: string }[] = [...(d.criteriaEvidence ?? []), ...(d.leadResult?.criteria ?? [])];
  const met: any[] = Array.isArray(d.criteria) ? d.criteria : [];
  const accepted = new Set((Array.isArray(d.rtmAccepted) ? d.rtmAccepted : []).filter((r: any) => r?.by && r.by !== "delegated").map((r: any) => String(r.row)));
  return rows.map((r) => {
    const criteria: string[] = Array.isArray(r.criteria) ? r.criteria : [];
    if (r.outOfScope) return { id: r.id, kind: r.kind, text: r.text, criteria, evidence: [], status: accepted.has(r.id) ? "left out (you accepted)" : "left out (NOT accepted)" };
    const evidence = criteria.flatMap((c) => ev.filter((e) => near(e.criterion, c) && String(e.evidence ?? "").trim()).map((e) => e.evidence));
    const verified = criteria.every((c) => met.some((m) => near(m?.text ?? "", c) && m?.status === "met") || ev.some((e) => near(e.criterion, c) && String(e.evidence ?? "").trim()));
    return { id: r.id, kind: r.kind, text: r.text, criteria, evidence: [...new Set(evidence)], status: criteria.length && verified ? "proven" : "not proven" };
  });
}

/** G-22 / G-23: every decision with who made it (the design document's Decisions lines: "q → a (who)"). */
export function decisionsOf(designDecisions: string, d: Record<string, any>): Decision[] {
  const out: Decision[] = [];
  for (const raw of String(designDecisions ?? "").split(/\r?\n/)) {
    const line = raw.replace(/^\s*[-*]\s*/, "").trim();
    const at = line.indexOf(" → ");
    if (at < 0 || !line.endsWith(")")) continue;
    // the "who" is the last balanced (…) group – it may hold brackets itself: "(decided (you said: you decide))"
    let depth = 0, open = -1;
    for (let i = line.length - 1; i > at; i--) {
      if (line[i] === ")") depth++;
      else if (line[i] === "(" && --depth === 0) { open = i; break; }
    }
    if (open < 0) continue;
    out.push({ question: line.slice(0, at).trim(), answer: line.slice(at + 3, open).trim(), who: line.slice(open + 1, -1).trim() || "unknown" });
  }
  for (const r of Array.isArray(d.rtmAccepted) ? d.rtmAccepted : []) out.push({ question: `Leave ${r.row} out of this ticket?`, answer: "yes", who: r.by === "user" ? "you" : String(r.by ?? "unknown") });
  if (d.verifyAccepted?.findings?.length) out.push({ question: "Open findings of the independent checks", answer: `accepted (${d.verifyAccepted.findings.length})`, who: String(d.verifyAccepted.by ?? "you") });
  if (d.integrationAccepted?.issues?.length) out.push({ question: "Open integration issues", answer: `accepted (${d.integrationAccepted.issues.length})`, who: String(d.integrationAccepted.by ?? "you") });
  return out;
}

const CONFIG_FILE = /(^|\/)(\.env(\.[\w-]+)?\.example|\.env\.sample|settings\.(py|ts|js)|config\.(py|ts|js|ya?ml|json)|docker-compose[\w.-]*\.ya?ml|.*\.tf)$/i;
const DEP_FILE = /(^|\/)(package\.json|pyproject\.toml|requirements[\w.-]*\.txt|poetry\.lock|uv\.lock|package-lock\.json|pnpm-lock\.yaml)$/i;
const SCHEDULE = /\b(cron|schedule[ds]?|celery beat|periodic|apscheduler)\b/i;
const PERMISSION = /\b(permission|role[s]?|scope[s]?|policy|policies|rbac|acl)\b/i;

/** G-37: what changes when this is deployed – from the diff, not the writer's memory. */
export function deployChanges(parts: Pick<Task, "project_id" | "worktree" | "data">[]): DeployChange[] {
  const out: DeployChange[] = [];
  for (const p of parts) {
    if (!p.worktree || !fs.existsSync(p.worktree) || !p.data?.baseSha) continue;
    const changed = G.changedFiles(p.worktree, p.data.baseSha).map((f) => f.replace(/\\/g, "/"));
    const migs = new Set(alembicMigrations(p.worktree).map((m) => m.file));
    for (const f of changed) {
      if (migs.has(f) || /(^|\/)migrations?\/.+\.(py|sql|ts|js)$/.test(f)) out.push({ repo: p.project_id, kind: "migration", what: `${f} – runs on deploy (database schema / data)` });
      else if (CONFIG_FILE.test(f)) out.push({ repo: p.project_id, kind: "config", what: `${f} – configuration (new settings or environment values may be needed)` });
      else if (DEP_FILE.test(f)) out.push({ repo: p.project_id, kind: "dependency", what: `${f} – dependencies change (install on deploy)` });
    }
    // new environment variable names read by the code (+ lines of the diff), never values
    let diff = "";
    try { diff = G.diffAgainst(p.worktree, p.data.baseSha); } catch { diff = ""; }
    const envs = new Set<string>();
    for (const m of diff.matchAll(/^\+.*?(?:os\.environ(?:\.get)?\(|getenv\(|process\.env\.|import\.meta\.env\.)["']?([A-Z][A-Z0-9_]{2,})/gm)) envs.add(m[1]);
    for (const e of envs) out.push({ repo: p.project_id, kind: "config", what: `new environment variable ${e} is read` });
    const added = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
    if (added.some((l) => SCHEDULE.test(l))) out.push({ repo: p.project_id, kind: "schedule", what: "a scheduled / periodic job is added or changed" });
    if (added.some((l) => PERMISSION.test(l) && /(=|:|def |function |class )/.test(l))) out.push({ repo: p.project_id, kind: "permission", what: "permission / role rules are touched – check who can do what after deploy" });
  }
  return out;
}

/** UI rows (use case, screen, design) and the screenshot that shows each – or why there is none. */
export function screenshotCoverage(d: Record<string, any>, parts: Pick<Task, "data">[]): ShotCoverage[] {
  const rows: any[] = (Array.isArray(d.rtm?.rows) ? d.rtm.rows : []).filter((r: any) => !r.outOfScope && ["ui", "use_case", "design"].includes(r.kind));
  const shots = parts.flatMap((p) => (p.data?.screenshots?.taken ? p.data.screenshots.pages ?? [] : []) as any[]);
  const whyNone = parts.map((p) => p.data?.screenshots).find((s) => s && !s.taken)?.reason;
  return rows.map((r) => {
    const hit = shots.find((s) => [s.criterion, s.name, s.state].some((x) => x && (String(x).includes(r.id) || near(x, r.text) || (r.criteria ?? []).some((c: string) => near(x, c)))));
    return hit ? { row: r.id, text: r.text, shot: hit.name, image: hit.desktop ?? hit.mobile } : { row: r.id, text: r.text, reason: whyNone ? `screenshots could not be taken: ${whyNone}` : "no screenshot shows this row" };
  });
}

/** G-23: the independent checks' latest verdict per checker, with the commit it judged. */
export function checkVerdicts(d: Record<string, any>): CheckVerdict[] {
  const latest = new Map<string, any>();
  for (const r of Array.isArray(d.verifyReviews) ? d.verifyReviews : []) if (r?.checker) latest.set(r.checker, r);
  return [...latest.values()].map((r) => ({ checker: r.checker, verdict: r.verdict, findings: (r.findings ?? []).length, commit: Object.entries(r.commits ?? {}).map(([k, v]) => `${k}@${String(v).slice(0, 7)}`).join(", ") }));
}

const SUSPICIOUS = [
  /\b(ignore|disregard|forget)\b.{0,30}\b(previous|above|prior|all)\b.{0,20}\b(instructions?|rules?|prompts?)\b/i,
  /\b(system prompt|you are (now )?(an? )?(ai|assistant|chatgpt|claude))\b/i,
  /\b(api[_ -]?key|secret|password|token)\s*[:=]\s*\S{6,}/i,
  /<\s*script\b|javascript:/i,
  /\b(curl|wget|powershell|rm -rf|Invoke-WebRequest)\b.{0,40}(http|\/)/i,
];

/** G-38: text in the design or ticket data that reads like instructions, secrets or code – reported, never followed. */
export function suspiciousContent(sources: { where: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const s of sources) {
    for (const re of SUSPICIOUS) {
      const m = re.exec(String(s.text ?? ""));
      if (m) { out.push(`${s.where}: "${m[0].slice(0, 80)}" – looks like ${/key|secret|password|token/i.test(m[0]) ? "a secret" : /script|curl|wget|rm -rf|powershell|invoke/i.test(m[0]) ? "code to run" : "an instruction"}; it was treated as data and ignored`); break; }
    }
  }
  return out;
}

/** The Figma frames' cached text files for the warnings scan (best effort; empty when none are cached). */
export function figmaTexts(cacheDir: string, keys: string[]): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  try {
    const dir = path.join(cacheDir, "frames");
    for (const f of fs.readdirSync(dir)) if (keys.some((k) => f.startsWith(`${k}_`))) {
      try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); out.push({ where: `Figma frame "${j.name ?? f}"`, text: String(j.text ?? "") }); } catch { /* skip */ }
    }
  } catch { /* no cache */ }
  return out;
}
