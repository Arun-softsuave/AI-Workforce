import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { slugify, truncate, nowIso } from "../core/util.js";
import { db, audit } from "../core/db.js";
import { getProject, loadSettings, v311On, type ProjectConfig } from "../core/config.js";
import { addFact, readDoc, writeDoc, HANDBOOK_FILES, type HandbookFile } from "./handbook.js";
import { getRunner, untrusted } from "../agents/runner.js";
import { recordUsage } from "../engine/tasks.js";
import { AGENTS } from "../agents/catalog.js";
import { fireShare } from "./shared/hook.js";
import { noteRead } from "./shared/gate.js";

/**
 * Product documents (PRD, requirements, specs) in the Brain.
 *  - Text is extracted (.md .txt .pdf .docx), stored as markdown and split into sections.
 *  - Shared docs live in <repo>/.ai-workforce/knowledge/docs/ (reviewed with the team like the Handbook);
 *    `private` docs live in ~/.ai-workforce/projects/<id>/docs/ and never enter the repository.
 *  - Sections are indexed, so each task's context pack receives only the relevant parts.
 */
export const SUPPORTED_DOCS = [".md", ".markdown", ".txt", ".pdf", ".docx"];
export const MAX_DOC_CHARS = 400_000;

export async function extractText(file: string): Promise<string> {
  const ext = path.extname(file).toLowerCase();
  if (!SUPPORTED_DOCS.includes(ext)) throw new Error(`Unsupported document type ${ext} – use ${SUPPORTED_DOCS.join(", ")}`);
  if (ext === ".pdf") {
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(fs.readFileSync(file)), { verbosity: 0 } as any);   // silence font-hinting warnings
    const { text } = await pdfText(pdf, { mergePages: false });
    return (Array.isArray(text) ? text : [text]).map((p, i) => `\n\n<!-- page ${i + 1} -->\n${p}`).join("").trim();
  }
  if (ext === ".docx") {
    const mammoth: any = await import("mammoth");
    const r = await (mammoth.default ?? mammoth).convertToMarkdown?.({ path: file }) ?? await (mammoth.default ?? mammoth).extractRawText({ path: file });
    return String(r.value ?? "").trim();
  }
  return decodeText(fs.readFileSync(file)).trim();
}
/** Text as people save it on Windows too: UTF-8 with or without a mark, or UTF-16. */
export function decodeText(b: Buffer): string {
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString("utf16le");
  return b.toString("utf8").replace(/^\uFEFF/, "");
}

/** Replace inline base64 images (markdown `![alt](data:…)` and HTML `<img src="data:…">`) with a short placeholder. */
export function stripEmbeddedImages(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\(data:[^)]*\)/g, (_m, alt: string) => (alt.trim() ? `[image: ${alt.trim()}]` : "[image]"))
    .replace(/<img\b[^>]*\bsrc\s*=\s*["']data:[^"']*["'][^>]*>/gi, "[image]");
}

export interface DocSection { heading: string; body: string }

/** Split markdown/plain text into sections of at most ~1800 chars, keeping headings with their text. */
export function splitSections(text: string, maxChars = 1800): DocSection[] {
  // 3.7 (G-05): markdown escapes from converters ("FR\-212") are undone, so ids read and index as written
  const lines = unescapeMarkdown(text.replace(/\r/g, "")).split("\n");
  const raw: DocSection[] = [];
  let heading = "Introduction", buf: string[] = [];
  const flush = () => { const b = buf.join("\n").trim(); if (b) raw.push({ heading, body: b }); buf = []; };
  for (const l of lines) {
    const h = /^(#{1,4})\s+(.+)$/.exec(l) ?? /^((?:\d+\.)+\d*)\s+([A-Z][^\n]{2,80})$/.exec(l.trim());
    if (h) { flush(); heading = h[2].trim(); continue; }
    buf.push(l);
  }
  flush();
  const out: DocSection[] = [];
  for (const s of raw) {
    if (s.body.length <= maxChars) { out.push(s); continue; }
    const paras = s.body.split(/\n\s*\n/);
    let cur = "", part = 1;
    for (const p of paras) {
      if (cur && cur.length + p.length > maxChars) { out.push({ heading: `${s.heading} (part ${part++})`, body: cur.trim() }); cur = ""; }
      cur += (cur ? "\n\n" : "") + (p.length > maxChars ? p.slice(0, maxChars) : p);
    }
    if (cur.trim()) out.push({ heading: part > 1 ? `${s.heading} (part ${part})` : s.heading, body: cur.trim() });
  }
  return out;
}

export function docsDir(p: ProjectConfig, privateDoc: boolean): string {
  return privateDoc ? path.join(paths.projectDir(p.id), "docs") : path.join(paths.knowledgeDir(p.local.path), "docs");
}

export interface StoredDoc { project: string; file: string; title: string; sections: number; chars: number; private: boolean; facts: number;
  /** 3.11: the document's id for life, and which version this is */ id: string; version: number; /** the very same text was already in use: nothing was written */ unchanged?: boolean }

/** What the first line of a stored document says about it. */
export interface DocMeta { title: string; source?: string; added?: string; private?: boolean; truncated?: boolean; version?: number; by?: string; shared?: string; retired?: string }
const META_RE = /<!-- aiw-doc: (\{.*?\}) -->\n?/;
export function docMeta(file: string): DocMeta | undefined {
  try { const m = META_RE.exec(fs.readFileSync(file, "utf8").slice(0, 2000)); return m ? JSON.parse(m[1]) : { title: path.basename(file, ".md") }; } catch { return undefined; }
}
/** A stored document's own text, without the line about it and the title line. */
export const docText = (file: string): string => fs.readFileSync(file, "utf8").replace(META_RE, "").replace(/^# .*\n+/, "").trim();
const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
/** One stored document: the line about it, its title and the text. */
export const docFileText = (meta: DocMeta, text: string) => `<!-- aiw-doc: ${JSON.stringify(meta).replace(/-->/g, "->")} -->\n# ${meta.title}\n\n${text}\n`;

const DOC_ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
/**
 * 3.11: older versions, outside the repository and outside every folder that is read or indexed:
 * ~/.ai-workforce/projects/<id>/docs/.history/<document>/<version>.md
 */
/** The id a new document with this title gets. */
export const docIdOf = (title: string) => slugify(title, 60);
const historyDir = (projectId: string, id: string) => path.join(paths.projectDir(projectId), "docs", ".history", id);

export interface DocVersion { version: number; title: string; added?: string; by?: string; source?: string; private: boolean; retired?: string; file: string; current: boolean }
/** The document in use under this id (the private and the shared folder are looked at). */
export function currentDoc(projectId: string, id: string): { file: string; private: boolean; meta: DocMeta } | undefined {
  const p = getProject(projectId);
  if (!p || !DOC_ID.test(id)) return undefined;
  for (const priv of [true, false]) {
    const file = path.join(docsDir(p, priv), `${id}.md`);
    if (fs.existsSync(file)) return { file, private: priv, meta: docMeta(file) ?? { title: id } };
  }
  return undefined;
}
/** Every version of a document, newest first. */
export function docVersions(projectId: string, id: string): DocVersion[] {
  if (!DOC_ID.test(id)) return [];
  const row = (file: string, m: DocMeta, version: number, current: boolean): DocVersion => ({ version, title: m.title, added: m.added, by: m.by, source: m.source, private: !!m.private, retired: m.retired, file, current });
  const out: DocVersion[] = [];
  const now = currentDoc(projectId, id);
  if (now) out.push(row(now.file, { ...now.meta, private: now.private }, now.meta.version ?? 1, true));
  const dir = historyDir(projectId, id);
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) {
    const n = Number(/^(\d+)\.md$/.exec(f)?.[1]), m = n ? docMeta(path.join(dir, f)) : undefined;
    if (m) out.push(row(path.join(dir, f), m, n, false));
  }
  return out.sort((x, y) => y.version - x.version);
}
/** Documents that were taken out of use (their versions can be put back). */
export function removedDocs(projectId: string): (DocVersion & { id: string })[] {
  const root = path.join(paths.projectDir(projectId), "docs", ".history");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((id) => DOC_ID.test(id) && !currentDoc(projectId, id)).flatMap((id) => docVersions(projectId, id).slice(0, 1).map((v) => ({ ...v, id })));
}

/** Take the version in use out of use: its text goes to the history, its index entries and unproven facts go. */
function archiveDoc(p: ProjectConfig, id: string, why: string): number {
  const cur = currentDoc(p.id, id);
  if (!cur) return Math.max(0, ...docVersions(p.id, id).map((v) => v.version));
  const version = cur.meta.version ?? 1;
  const dir = ensureDir(historyDir(p.id, id));
  fs.writeFileSync(path.join(dir, `${version}.md`), docFileText({ ...cur.meta, private: cur.private, version, retired: why }, docText(cur.file)));
  fs.rmSync(cur.file);
  db().prepare("DELETE FROM brain_index WHERE project_id=? AND ref LIKE ?").run(p.id, `docs/${id}.md#%`);
  if (!cur.private && p.local?.path) removeUnprovenFacts(p.local.path, `document: ${cur.meta.title}`);
  return Math.max(version, ...docVersions(p.id, id).map((v) => v.version));
}
/** For documents that arrive from the shared brain: keep what is here now as a version. Returns the newest version number. */
export const keepVersion = archiveDoc;

/** Handbook facts taken from a document that is not in use any more – only those nobody has verified. */
function removeUnprovenFacts(repo: string, source: string): void {
  for (const file of HANDBOOK_FILES) {
    const doc = readDoc(repo, file), keep = doc.facts.filter((f) => f.source !== source || f.status !== "unverified");
    if (keep.length !== doc.facts.length) writeDoc(repo, { ...doc, facts: keep });
  }
}

export interface AddDocOpts { title?: string; private?: boolean; /** 3.11: the id of the document this one is the new version of */ replaces?: string; by?: string; /** the file's own name when `source` is a temporary copy */ name?: string;
  /** tell the user which open tickets name a changed requirement (default true) */ tell?: boolean }

/**
 * Store a document for one or more projects (all members of a multi-repo product share the same PRD).
 * The source file is never modified; a markdown copy with a provenance header is written.
 */
export async function addDocument(projectIds: string[], source: string, opts: AddDocOpts = {}): Promise<StoredDoc[]> {
  if (!fs.existsSync(source)) throw new Error(`File not found: ${source}`);
  return storeDocument(projectIds, await extractText(source), { ...opts, name: opts.name ?? path.basename(source) });
}

/** 3.11: the same for text that was already read (the dashboard, a version that is put back, notes of a private call). */
export async function storeDocument(projectIds: string[], raw: string, opts: AddDocOpts & { name: string }): Promise<StoredDoc[]> {
  // embedded images (base64 data URIs, e.g. from .docx) carry no text but can be MBs – drop them before the size cap
  let text = stripEmbeddedImages(raw);
  if (!text) throw new Error("No text could be extracted (scanned PDF images are not supported – export the document as text or .docx)");
  const truncated = text.length > MAX_DOC_CHARS;
  text = text.slice(0, MAX_DOC_CHARS);
  const versions = v311On("docVersions");
  if (opts.replaces && !versions) throw new Error("Document versions are switched off (workflow.v311.docVersions).");
  if (opts.replaces && !projectIds.some((id) => currentDoc(id, opts.replaces!) || docVersions(id, opts.replaces!).length)) throw new Error(`There is no document "${opts.replaces}" to replace.`);
  const title = (opts.title?.trim() || opts.name.replace(/\.[^.]+$/, "")).slice(0, 200);
  const slug = opts.replaces ?? slugify(title, 60);
  for (const id of projectIds) if (!getProject(id)) throw new Error(`Unknown project "${id}"`);
  const sections = splitSections(text);
  const isPrivate = !!opts.private;
  const unchanged = (id: string) => { const c = currentDoc(id, slug); return versions && c && c.private === isPrivate && c.meta.title === title && sameText(docText(c.file), text) ? c : undefined; };
  let facts: { file: string; text: string }[] = [];
  if (loadSettings().models.provider !== "mock" && !isPrivate && !projectIds.every(unchanged)) facts = await extractFacts(title, text);   // private docs: no fact extraction into the shared Handbook
  const results: StoredDoc[] = [];
  const before = projectIds.map((id) => currentDoc(id, slug)).find(Boolean);
  const oldText = before ? docText(before.file) : undefined;
  for (const id of projectIds) {
    const p = getProject(id)!;
    const same = unchanged(id);
    if (same) { results.push({ project: id, file: same.file, title, sections: sections.length, chars: text.length, private: isPrivate, facts: 0, id: slug, version: same.meta.version ?? 1, unchanged: true }); continue; }
    const old = currentDoc(id, slug);
    const version = versions ? archiveDoc(p, slug, "replaced by a newer version") + 1 : 1;
    const dir = ensureDir(docsDir(p, isPrivate));
    const file = path.join(dir, `${slug}.md`);
    fs.writeFileSync(file, docFileText({ title, source: opts.name, added: nowIso(), private: isPrivate, truncated, version, ...(opts.by ? { by: opts.by } : {}) }, text));
    indexDocument(id, file, title);
    let n = 0;
    if (!isPrivate) for (const f of facts.slice(0, 15)) { addFact(p.local.path, f.file as HandbookFile, f.text, `document: ${title}`, "unverified"); n++; }
    // 3.9.3 (G1): a non-private document goes to the shared brain – full text (kind doc) + requirements / rules /
    // decisions / open questions per section; private documents never leave this computer.
    // 3.11: what the older shared version said and this one does not is retired there
    if (!isPrivate || (versions && old && !old.private)) shareVersion(id, slug, old && !old.private ? [old.meta.title] : []);
    results.push({ project: id, file, title, sections: sections.length, chars: text.length, private: isPrivate, facts: n, id: slug, version });
    audit("user", "brain.add_doc", id, { title, sections: sections.length, private: isPrivate, version });
  }
  if (versions && oldText !== undefined && opts.tell !== false && results.some((r) => !r.unchanged)) await tellOpenTickets(projectIds, title, compareDocuments(oldText, text)).catch(() => 0);
  return results;
}

/** Share the version in use (or, for a private / removed document, only retire what the shared brain still has of it). */
function shareVersion(projectId: string, id: string, oldTitles: string[]): void {
  fireShare(async () => (await import("./shared/project.js")).shareDocVersion(projectId, id, oldTitles));
}

/** Take a document out of use. Its versions stay and can be put back. */
export function removeDocument(projectIds: string[], id: string, by = "user"): number {
  let n = 0;
  for (const pid of projectIds) {
    const p = getProject(pid), old = currentDoc(pid, id);
    if (!p || !old) continue;
    archiveDoc(p, id, "removed"); n++;
    if (!old.private) shareVersion(pid, id, [old.meta.title]);
    audit(by, "brain.remove_doc", pid, { id });
  }
  return n;
}

/** Put an older version back in use: it becomes the newest version; nothing is lost. */
export async function restoreDocument(projectIds: string[], id: string, version: number, by?: string): Promise<StoredDoc[]> {
  const from = projectIds.map((pid) => docVersions(pid, id).find((v) => v.version === version)).find(Boolean);
  if (!from) throw new Error(`Version ${version} of "${id}" was not found.`);
  return storeDocument(projectIds, docText(from.file), { title: from.title, private: from.private, replaces: id, name: from.source ?? `${id}.md`, by });
}

// ---------------------------------------------------------------------------- 3.11: what a new version changes

export interface DocChange { what: "added" | "changed" | "removed"; /** a requirement id (as written) or the section's heading */ key: string; requirement: boolean; old?: string; new?: string }
/** "FR-212", "BR 7", "NFR-SEC-3" at the start of a line, a bullet, a table row or a heading. */
const REQ_LINE = /^[\s>*\-•|#\d.)]*\**\[?([A-Z][A-Z]{0,7}(?:-[A-Z]{1,6})?[-_ ]?\d{1,6}(?:\.\d{1,3})*)\b/;
function pieces(text: string): Map<string, { key: string; requirement: boolean; text: string }> {
  const out = new Map<string, { key: string; requirement: boolean; text: string }>();
  const put = (key: string, requirement: boolean, line: string) => {
    const k = (requirement ? "r:" : "s:") + key.toLowerCase().replace(requirement ? /[-_ ]/g : /^[\d.\s]+|[^\p{L}\p{N}]+/gu, requirement ? "" : " ").trim();
    const e = out.get(k); if (e) e.text += `\n${line}`; else out.set(k, { key, requirement, text: line });
  };
  for (const s of splitSections(text.replace(/<!-- page \d+ -->/g, ""), Infinity)) {
    let req = REQ_LINE.exec(`${s.heading} `)?.[1];
    for (const line of s.body.split("\n")) {
      const id = REQ_LINE.exec(line)?.[1];
      if (id) req = id; else if (!line.trim() && req && !REQ_LINE.test(s.heading)) req = undefined;
      if (line.trim()) put(req ?? s.heading, !!req, line.trim());
    }
  }
  return out;
}
const plainText = (t: string) => t.replace(/[*_`|#>]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
/** Requirements by their id, everything else by its heading – no model. A reworded requirement counts as changed. */
export function compareDocuments(oldText: string, newText: string): DocChange[] {
  const a = pieces(oldText), b = pieces(newText), out: DocChange[] = [];
  for (const [k, n] of b) {
    const o = a.get(k);
    if (!o) out.push({ what: "added", key: n.key, requirement: n.requirement, new: truncate(n.text, 1200) });
    else if (plainText(o.text) !== plainText(n.text)) out.push({ what: "changed", key: n.key, requirement: n.requirement, old: truncate(o.text, 1200), new: truncate(n.text, 1200) });
  }
  for (const [k, o] of a) if (!b.has(k)) out.push({ what: "removed", key: o.key, requirement: o.requirement, old: truncate(o.text, 1200) });
  return out;
}

/** One message when unfinished tickets name a requirement the new version changed or removed. Nothing is stopped. */
export async function tellOpenTickets(projectIds: string[], title: string, changes: DocChange[]): Promise<number> {
  const reqs = changes.filter((c) => c.requirement && c.what !== "added");
  if (!reqs.length) return 0;
  const { listTasks } = await import("../engine/tasks.js");
  const hits: string[] = [];
  for (const t of listTasks({ limit: 1000 })) {
    if (!projectIds.includes(t.project_id) || t.kind === "part" || ["DONE", "CLOSED", "CANCELLED", "MERGED", "FAILED"].includes(t.state)) continue;
    const said = `${t.title ?? ""}\n${JSON.stringify([t.data?.ticket?.description, t.data?.ticket?.acceptance, t.data?.requirements, t.data?.rtm, t.data?.analysis])}`;
    const named = reqs.filter((c) => new RegExp(`(?<![\\w-])${c.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[-_ ]/g, "[-_ ]?")}(?![\\w]|[-.]\\d)`, "i").test(said));
    if (named.length) hits.push(`- **${t.source_ref ?? t.id}**: ${named.map((c) => `${c.key} (${c.what})`).join(", ")}`);
  }
  if (!hits.length) return 0;
  const { notify } = await import("../notify/router.js");
  await notify({ kind: "info", dedupeKey: `doc:${slugify(title, 40)}:${Date.now()}`, title: `📄 "${title}" has a new version – ${hits.length} open ticket${hits.length === 1 ? "" : "s"} may be affected`,
    body: `${hits.slice(0, 15).join("\n")}\nNothing was stopped. Tell me if one of them should be planned again.` });
  return hits.length;
}

/** (Re)index one stored document's sections into the Brain search index. */
export function indexDocument(projectId: string, file: string, title?: string): number {
  const text = fs.readFileSync(file, "utf8");
  const meta = /<!-- aiw-doc: (\{.*?\}) -->/.exec(text);
  const docTitle = title ?? (meta ? JSON.parse(meta[1]).title : path.basename(file, ".md"));
  const body = text.replace(/<!-- aiw-doc:.*?-->\n?/, "").replace(/^# .*\n/, "");
  const ref = `docs/${path.basename(file)}`;
  db().prepare("DELETE FROM brain_index WHERE project_id=? AND ref LIKE ?").run(projectId, `${ref}#%`);
  const ins = db().prepare("INSERT INTO brain_index (project_id, kind, ref, title, body) VALUES (?,?,?,?,?)");
  const sections = splitSections(body);
  sections.forEach((s, i) => ins.run(projectId, "knowledge", `${ref}#${i + 1}`, `${docTitle} › ${s.heading}`, `${s.heading}\n${s.body}`));
  return sections.length;
}

export interface DocRow { title: string; file: string; private: boolean; added?: string; /** 3.11 */ id: string; version: number; by?: string; source?: string }
export function listDocuments(projectId: string): DocRow[] {
  noteRead("listDocuments");                                  // 3.9.4 (B3): readers go through brain/shared/knowledge.ts
  return docsOf(projectId);
}
function docsOf(projectId: string): DocRow[] {
  const p = getProject(projectId);
  if (!p) return [];
  const out: DocRow[] = [];
  for (const priv of [false, true]) {
    const dir = docsDir(p, priv);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md"))) {
      const file = path.join(dir, f);
      const meta = docMeta(file);
      if (!meta) continue;
      out.push({ title: meta.title ?? f, file, private: priv, added: meta.added, id: path.basename(f, ".md"), version: meta.version ?? 1, by: meta.by, source: meta.source });
    }
  }
  return out;
}

export function reindexDocuments(projectId: string): number {
  return docsOf(projectId).reduce((n, d) => n + indexDocument(projectId, d.file, d.title), 0);
}

/** With a real model: pull durable product facts (business rules, glossary, constraints) out of the document. */
async function extractFacts(title: string, text: string): Promise<{ file: string; text: string }[]> {
  const def = AGENTS["doc-reader"];
  const r = await getRunner().run({
    agent: "doc-reader", tier: def.tier, system: def.system, schema: def.schema,
    prompt: `Document: ${title}\n\n${untrusted(`document:${title}`, truncate(text, 60_000))}`,
  });
  recordUsage("brain:documents", r, { agent: "doc-reader" });
  return r.ok ? (r.data?.facts ?? []) : [];
}

/** "FR\-212", "a\_b", "1\." → "FR-212", "a_b", "1." (markdown converters escape these; ids must stay findable). */
export function unescapeMarkdown(text: string): string {
  return String(text ?? "").replace(/\\([-_.*#()[\]+!|`>])/g, "$1");
}
