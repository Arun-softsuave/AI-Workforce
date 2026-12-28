import fs from "node:fs";
import path from "node:path";
import { db } from "../core/db.js";
import { v37On } from "../core/config.js";
import { paths, ensureDir } from "../core/paths.js";
import * as Knowledge from "./shared/knowledge.js";
import { loadCodeMap } from "./codemap.js";
import { reindexDocuments } from "./docs.js";

/**
 * The Index: SQLite FTS5 (BM25) over Handbook, Diary and Map. It is a derived copy –
 * delete it any time and `rebuildIndex` restores it from the other three parts.
 * Decision: v1 is keyword (BM25) only; an embedding index can be added behind `searchBrain`.
 */
export interface Hit { kind: "knowledge" | "diary" | "code"; ref: string; title: string; body: string; score: number }

/** Names, sizes and times of every file under these folders (no content read) – changes when anything there changes. */
function inputsFingerprint(dirs: string[], extra: string): string {
  const parts: string[] = [extra];
  const walk = (dir: string, depth = 0) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, f);
      try { const s = fs.statSync(p); if (s.isDirectory()) walk(p, depth + 1); else parts.push(`${p}:${s.size}:${s.mtimeMs}`); } catch { /* gone */ }
    }
  };
  for (const d of dirs) walk(d);
  return parts.join("|");
}

/**
 * 2.6 (E4): rebuilt only when the Handbook, the diary, the documents or the code map changed since the last rebuild
 * (a stat of their files – nothing is read). `force` rebuilds anyway (a deleted index, a repair).
 */
export function rebuildIndex(projectId: string, repoPath: string, force = false): number {
  const d = db();
  let fp = "";
  try {
    const map = loadCodeMap(projectId);
    fp = inputsFingerprint([paths.knowledgeDir(repoPath), paths.diaryDir(projectId), path.join(paths.projectDir(projectId), "docs")], `${map?.generatedAt ?? ""}:${map?.files?.length ?? 0}`);
    const key = `brainIndex.fp:${projectId}`;
    const row = d.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value?: string } | undefined;
    const have = (d.prepare("SELECT COUNT(*) AS n FROM brain_index WHERE project_id=?").get(projectId) as { n: number }).n;
    if (!force && have > 0 && row?.value === fp) return have;
  } catch { fp = ""; }
  const n = rebuildIndexNow(projectId, repoPath);
  if (fp) { try { d.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`brainIndex.fp:${projectId}`, fp); } catch { /* best effort */ } }
  return n;
}

function rebuildIndexNow(projectId: string, repoPath: string): number {
  const d = db();
  d.prepare("DELETE FROM brain_index WHERE project_id=?").run(projectId);
  const ins = d.prepare("INSERT INTO brain_index (project_id, kind, ref, title, body) VALUES (?,?,?,?,?)");
  let n = 0;
  for (const doc of Knowledge.handbook(repoPath)) {
    if (doc.narrative) { ins.run(projectId, "knowledge", `${doc.file}.md`, `${doc.file} (summary)`, doc.narrative); n++; }
    for (const f of doc.facts.filter((x) => x.status !== "replaced")) { ins.run(projectId, "knowledge", `${doc.file}.md#${f.id}`, `${doc.file} fact`, f.text); n++; }
  }
  for (const e of readDiary(projectId)) { ins.run(projectId, "diary", e.file, e.title, e.body); n++; }
  n += reindexDocuments(projectId);
  const map = loadCodeMap(projectId);
  for (const f of map?.files ?? []) {
    ins.run(projectId, "code", f.path, f.path, `${f.path.replace(/[/._-]/g, " ")} ${f.symbols.join(" ")} ${f.routes.join(" ")}`);
    n++;
  }
  return n;
}

export function indexDiaryEntry(projectId: string, file: string, title: string, body: string): void {
  db().prepare("DELETE FROM brain_index WHERE project_id=? AND ref=?").run(projectId, file);
  db().prepare("INSERT INTO brain_index (project_id, kind, ref, title, body) VALUES (?,?,?,?,?)").run(projectId, "diary", file, title, body);
}

const STOP = new Set("the a an and or to of in on for with is are be this that it as at by from should must can will user users when then into not no all any".split(" "));

/** 3.7 (G-05): requirement-style ids in a text ("FR-212", "BR_7", "US 14") as the index tokenises them ("fr 212"). */
export function idPhrases(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text ?? "").matchAll(/\b([A-Za-z]{1,8})[-_ ]?(\d{1,6})\b/g)) {
    if (!/[A-Z]/.test(m[1]) && !/[-_]/.test(m[0])) continue;            // "fr-212" or "FR212", not "page 3"
    const p = `${m[1].toLowerCase()} ${m[2]}`;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export function queryTerms(text: string, max = 12): string[] {
  const words = (text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []).filter((w) => !STOP.has(w));
  const freq = new Map<string, number>();
  for (const w of words) freq.set(w, (freq.get(w) ?? 0) + 1);
  // 3.7 (G-05): ids first – before, "FR-212" became nothing ("fr" too short, "212" not a word) and was unsearchable
  const ids = v37On("research") ? idPhrases(text) : [];
  return [...ids, ...[...freq.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w)].slice(0, max);
}

export function searchBrain(projectId: string, text: string, limit = 10, kinds?: Hit["kind"][]): Hit[] {
  const terms = queryTerms(text);
  if (!terms.length) return [];
  const match = terms.map((t) => `"${t}"*`).join(" OR ");
  const rows = db().prepare(
    `SELECT kind, ref, title, body, bm25(brain_index) AS score FROM brain_index
     WHERE brain_index MATCH ? AND project_id = ? ORDER BY score LIMIT ?`,
  ).all(match, projectId, limit * 3) as any[];
  return rows.filter((r) => !kinds || kinds.includes(r.kind)).slice(0, limit)
    .map((r) => ({ kind: r.kind, ref: r.ref, title: r.title, body: r.body, score: -r.score }));
}

// ---------------- Diary ----------------

export interface DiaryEntry { file: string; title: string; body: string }

export function writeDiary(projectId: string, key: string, content: string): string {
  const dir = ensureDir(paths.diaryDir(projectId));
  const file = path.join(dir, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.md`);
  fs.writeFileSync(file, content);
  return file;
}

export function readDiary(projectId: string): DiaryEntry[] {
  const dir = paths.diaryDir(projectId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => {
    const body = fs.readFileSync(path.join(dir, f), "utf8");
    return { file: f, title: body.split("\n")[0].replace(/^#\s*/, ""), body };
  });
}
