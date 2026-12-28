import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { newId } from "../core/util.js";
import { fireShare } from "./shared/hook.js";
import { noteRead } from "./shared/gate.js";

// 3.9.3 (G1): every Handbook write also goes to the project's shared brain (background; no-op without one)
const share = (fn: (m: typeof import("./shared/project.js")) => void) => fireShare(async () => fn(await import("./shared/project.js")));

/**
 * The Handbook: human-readable markdown in <repo>/.ai-workforce/knowledge/.
 * Each fact is a bullet with an HTML-comment tag holding its lifecycle metadata, so the file
 * renders cleanly on GitHub while the Brain can track source, status and validity dates.
 *   - Refunds use the Stripe API. <!-- aiw:{"id":"f_1a2b","source":"PR #88","status":"verified","since":"2026-03-02"} -->
 * Facts are never deleted: a replaced fact is struck through and gets an "until" date.
 */
// 21 Nov: "lessons" – what the plugin learned while working in the repository (written automatically by brain/lessons.ts)
export const HANDBOOK_FILES = ["overview", "architecture", "standards", "decisions", "glossary", "lessons"] as const;
export type HandbookFile = (typeof HANDBOOK_FILES)[number];
export type FactStatus = "unverified" | "verified" | "replaced" | "disputed";

/** extra: any other keys of the marker (e.g. a lesson's kind, seen count, last seen) – kept as they are on every write. */
export interface Fact { id: string; file: HandbookFile; text: string; source: string; status: FactStatus; since: string; until?: string; replacedBy?: string; extra?: Record<string, unknown> }
export interface HandbookDoc { file: HandbookFile; narrative: string; facts: Fact[] }

const TITLES: Record<HandbookFile, string> = {
  overview: "Project overview", architecture: "Architecture", standards: "Coding standards & team rules",
  decisions: "Decisions log", glossary: "Business glossary", lessons: "Lessons from earlier work",
};
const KNOWN_META = new Set(["id", "source", "status", "since", "until", "replacedBy"]);
const TAG = /<!--\s*aiw:(\{.*?\})\s*-->/;
const today = () => new Date().toISOString().slice(0, 10);

function filePath(repo: string, f: HandbookFile) { return path.join(paths.knowledgeDir(repo), `${f}.md`); }

export function readDoc(repo: string, file: HandbookFile): HandbookDoc {
  let raw = "";
  try { raw = fs.readFileSync(filePath(repo, file), "utf8"); } catch { return { file, narrative: "", facts: [] }; }
  const [narrativePart, factsPart = ""] = raw.split(/^## Facts\s*$/m);
  const narrative = narrativePart.replace(/^# .*\n/, "").replace(/^> .*\n/m, "").trim();
  const facts: Fact[] = [];
  for (const line of factsPart.split("\n")) {
    const m = TAG.exec(line);
    if (!m || !line.trim().startsWith("-")) continue;
    let meta: any = {};
    try { meta = JSON.parse(m[1]); } catch { continue; }
    const text = line.replace(TAG, "").replace(/^\s*-\s*/, "").replace(/\s*\*\((unverified|disputed[^)]*)\)\*\s*$/, "").trim().replace(/^~~|~~$/g, "").trim();
    const extra = Object.fromEntries(Object.entries(meta).filter(([k]) => !KNOWN_META.has(k)));
    facts.push({ id: meta.id, file, text, source: meta.source ?? "", status: meta.status ?? "unverified", since: meta.since ?? "", until: meta.until, replacedBy: meta.replacedBy, ...(Object.keys(extra).length ? { extra } : {}) });
  }
  return { file, narrative, facts };
}

export function writeDoc(repo: string, doc: HandbookDoc): void {
  ensureDir(paths.knowledgeDir(repo));
  const lines = [`# ${TITLES[doc.file]}`, "", "> Maintained by AI Workforce and reviewed by the team. Facts marked *unverified* await human confirmation.", "",
    doc.narrative.trim(), "", "## Facts", ""];
  for (const f of doc.facts) {
    const meta: any = { id: f.id, source: f.source, status: f.status, since: f.since };
    if (f.until) meta.until = f.until;
    if (f.replacedBy) meta.replacedBy = f.replacedBy;
    for (const [k, v] of Object.entries(f.extra ?? {})) if (!KNOWN_META.has(k) && v !== undefined) meta[k] = v;
    const text = f.status === "replaced" ? `~~${f.text}~~` : f.text;
    const badge = f.status === "unverified" ? " *(unverified)*" : f.status === "disputed" ? " *(disputed – needs review)*" : "";
    lines.push(`- ${text}${badge} <!-- aiw:${JSON.stringify(meta)} -->`);
  }
  fs.writeFileSync(filePath(repo, doc.file), lines.join("\n").replace(/\n{3,}/g, "\n\n") + "\n");
}

export function readHandbook(repo: string): HandbookDoc[] {
  noteRead("readHandbook");                                   // 3.9.4 (B3): readers go through brain/shared/knowledge.ts
  return HANDBOOK_FILES.map((f) => readDoc(repo, f));
}

export function setNarrative(repo: string, file: HandbookFile, narrative: string): void {
  const doc = readDoc(repo, file);
  const changed = doc.narrative.trim() !== narrative.trim();
  doc.narrative = narrative;
  writeDoc(repo, doc);
  if (changed) share((m) => m.shareNarrative(repo, file, narrative));
}

const norm = (s: string) => s.toLowerCase().replace(/\s*\*\((unverified|disputed[^)]*)\)\*\s*/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

/** Add a fact unless an equivalent active fact already exists. Returns the fact (new or existing). */
export function addFact(repo: string, file: HandbookFile, text: string, source: string, status: FactStatus = "unverified"): Fact {
  const doc = readDoc(repo, file);
  const existing = doc.facts.find((f) => f.status !== "replaced" && norm(f.text) === norm(text));
  if (existing) return existing;
  const fact: Fact = { id: newId("f"), file, text: text.trim().replace(/\s+/g, " "), source, status, since: today() };
  doc.facts.push(fact);
  writeDoc(repo, doc);
  share((m) => m.shareFact(repo, file, fact.text, source, status));
  return fact;
}

/** Mark an old fact replaced (kept for history) and add its successor. */
export function replaceFact(repo: string, factId: string, newText: string, source: string): Fact | undefined {
  for (const file of HANDBOOK_FILES) {
    const doc = readDoc(repo, file);
    const old = doc.facts.find((f) => f.id === factId);
    if (!old) continue;
    // shareKey: the text the shared note's stable subject is made of – kept along a chain of replacements
    const shareKey = String((old.extra as any)?.shareKey ?? old.text);
    const next: Fact = { id: newId("f"), file, text: newText, source, status: "unverified", since: today(), extra: { shareKey } };
    old.status = "replaced"; old.until = today(); old.replacedBy = next.id;
    doc.facts.push(next);
    writeDoc(repo, doc);
    // the same stable subject as the old fact: the shared brain keeps the old one as replaced (history)
    share((m) => m.shareFact(repo, file, newText, source, "unverified", shareKey));
    return next;
  }
  return undefined;
}

export function setFactStatus(repo: string, ids: string[] | "all-unverified", status: FactStatus): number {
  let n = 0;
  for (const file of HANDBOOK_FILES) {
    const doc = readDoc(repo, file);
    let changed = false;
    for (const f of doc.facts) {
      if ((ids === "all-unverified" && f.status === "unverified") || (Array.isArray(ids) && ids.includes(f.id))) {
        f.status = status; changed = true; n++;
        // verified / disputed travel as tags (a repeat of the same note adds them on the server)
        if (file !== "lessons" && (status === "verified" || status === "disputed")) { const t = f.text, s = f.source, k = String((f.extra as any)?.shareKey ?? f.text); share((m) => m.shareFact(repo, file, t, s, status, k)); }
      }
    }
    if (changed) writeDoc(repo, doc);
  }
  return n;
}

export function activeFacts(repo: string): Fact[] {
  noteRead("activeFacts");
  return HANDBOOK_FILES.map((f) => readDoc(repo, f)).flatMap((d) => d.facts.filter((f) => f.status !== "replaced"));
}

/** Copy the Handbook from the user's repo into a task worktree so proposed changes travel in the PR. */
export function syncHandbookInto(fromRepo: string, toWorktree: string): void {
  const src = paths.knowledgeDir(fromRepo);
  if (!fs.existsSync(src) || path.resolve(fromRepo) === path.resolve(toWorktree)) return;
  const dst = ensureDir(paths.knowledgeDir(toWorktree));
  for (const f of fs.readdirSync(src)) {
    const target = path.join(dst, f);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(src, f), target);
  }
}
