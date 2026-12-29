/**
 * 3.11: the dashboard's "Add knowledge" page – documents (PRD, specs) and call transcripts are added here, and it shows
 * exactly which documents AI Workforce uses and where they are stored.
 *
 *  1. upload  – the raw file is streamed to ~/.ai-workforce/knowledge-inbox/<item>/ (same token and host checks as every
 *               other call, before any byte is read), its text is read and checked;
 *  2. confirm – the person says what it is and who may use it; only then it is stored or read, one item at a time.
 * Every item's state is a file, so a refresh or a restart of the service loses nothing. What is uploaded is data: no code
 * here ever runs it, and the readers wrap it as untrusted.
 */
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { loadProjects, getProject, v311On } from "../core/config.js";
import { paths, ensureDir } from "../core/paths.js";
import { newId, nowIso, truncate } from "../core/util.js";
import { logger } from "../core/log.js";
import * as D from "../brain/docs.js";
import { documents } from "../brain/shared/knowledge.js";
import { secretLine } from "../brain/shared/notes.js";

export const MAX_UPLOAD = 30 * 1024 * 1024;
const TRANSCRIPT_ONLY = [".vtt", ".srt"];
const TYPES = [...D.SUPPORTED_DOCS, ...TRANSCRIPT_ONLY];
const ID = /^k_[0-9a-f]{12}$/;
const DAY = 86_400_000;

const err = (status: number, message: string) => Object.assign(new Error(message), { status });
const inbox = () => path.join(paths.home(), "knowledge-inbox");
const dirOf = (id: string) => { if (!ID.test(id)) throw err(400, "bad item"); return path.join(inbox(), id); };

export type ItemKind = "document" | "transcript";
export interface KnowledgeItem {
  id: string; name: string; size: number; at: string; by: string;
  /** preview: waits for the person · waiting / reading: at work · saved · failed */
  state: "preview" | "waiting" | "reading" | "saved" | "failed";
  kind: ItemKind; title: string; chars: number; sections: string[]; truncated?: boolean;
  /** the document this looks like a new version of */ suggests?: string;
  group?: string; share?: boolean; replaces?: string;
  /** what is happening now, and how far it is */ step?: string; done?: number; of?: number;
  error?: string; result?: string; docId?: string; notes?: number; transcript?: string; finished?: string;
}

const save = (i: KnowledgeItem) => {
  const f = path.join(ensureDir(dirOf(i.id)), "item.json");
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(i)); fs.renameSync(`${f}.tmp`, f);
  return i;
};
export function getItem(id: string): KnowledgeItem {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), "item.json"), "utf8")); } catch { throw err(404, "This upload is no longer here."); }
}
const drop = (id: string) => fs.rmSync(dirOf(id), { recursive: true, force: true });
const textOf = (id: string) => fs.readFileSync(path.join(dirOf(id), "text.txt"), "utf8");
export function items(): KnowledgeItem[] {
  if (!fs.existsSync(inbox())) return [];
  return fs.readdirSync(inbox()).filter((x) => ID.test(x)).flatMap((x) => { try { return [getItem(x)]; } catch { return []; } }).sort((a, b) => b.at.localeCompare(a.at));
}

/** Uploads nobody confirmed go after a day; finished ones leave the list after two weeks (what they saved stays). */
export function cleanItems(now = Date.now()): number {
  if (!fs.existsSync(inbox())) return 0;
  let n = 0;
  for (const id of fs.readdirSync(inbox()).filter((x) => ID.test(x))) {
    let i: KnowledgeItem | undefined; try { i = getItem(id); } catch { /* an upload that was cut off */ }
    const age = now - (i ? Date.parse(i.finished ?? i.at) : fs.statSync(dirOf(id)).mtimeMs);
    if ((!i || i.state === "preview") ? age > DAY : (i.state === "saved" || i.state === "failed") && age > 14 * DAY) { drop(id); n++; }
  }
  return n;
}

// ---------------------------------------------------------------------------- projects

export interface ProjectGroup { key: string; label: string; projects: string[] }
/** Repositories of one product are always handled together (they share the same documents). */
export function groups(): ProjectGroup[] {
  const out = new Map<string, ProjectGroup>();
  for (const p of loadProjects()) {
    const key = p.group ? `g:${p.group}` : `p:${p.id}`;
    const g = out.get(key) ?? { key, label: p.group || p.id, projects: [] };
    g.projects.push(p.id); out.set(key, g);
  }
  return [...out.values()];
}
const groupOf = (key: unknown): ProjectGroup => { const g = groups().find((x) => x.key === key); if (!g) throw err(400, "Choose a project."); return g; };

// ---------------------------------------------------------------------------- 1. upload

function on(): void { if (!v311On("knowledgePage")) throw err(403, "Adding knowledge is switched off (workflow.v311.knowledgePage)."); }

/** The raw file of a request → a checked item that waits for the person's choice. */
export async function receiveUpload(req: http.IncomingMessage, url: URL, by: string): Promise<KnowledgeItem> {
  on();
  const name = path.basename(String(url.searchParams.get("name") ?? "").replace(/\\/g, "/")).replace(/[\u0000-\u001f<>:"|?*]+/g, " ").trim().slice(0, 150);
  const ext = path.extname(name).toLowerCase();
  if (!name || !TYPES.includes(ext)) throw err(415, `This file type can't be read. Use ${TYPES.join(", ")}.`);
  if (Number(req.headers["content-length"] ?? 0) > MAX_UPLOAD) throw err(413, "The file is larger than 30 MB.");
  cleanItems();
  const id = newId("k"), dir = ensureDir(dirOf(id)), file = path.join(dir, `upload${ext}`);
  try {
    let size = 0;
    const out = fs.createWriteStream(file);
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_UPLOAD) throw err(413, "The file is larger than 30 MB.");
        if (!out.write(chunk)) await new Promise<void>((r, no) => { out.once("drain", r); out.once("error", no); });
      }
    } finally { await new Promise<void>((r) => out.end(() => r())); }
    if (!req.complete) throw err(400, "The upload was cut off. Please try again.");
    if (!size) throw err(400, "The file is empty.");
    return save(await check({ id, name, size, at: nowIso(), by } as KnowledgeItem, file, ext));
  } catch (e) { drop(id); throw e; }
}

/** Read the text and say what this looks like – or why it can't be used. */
async function check(i: KnowledgeItem, file: string, ext: string): Promise<KnowledgeItem> {
  let text: string;
  try { text = TRANSCRIPT_ONLY.includes(ext) ? D.decodeText(fs.readFileSync(file)).trim() : D.stripEmbeddedImages(await D.extractText(file)); }
  catch (e: any) { throw err(422, `The file could not be read (${truncate(String(e?.message ?? e), 120)}). Is it damaged or protected with a password?`); }
  const words = text.replace(/<!-- page \d+ -->|\[image[^\]]*\]/g, "").trim();
  if (!words) throw err(422, ext === ".pdf" ? "This PDF has no text (it looks scanned). Please export it as text or .docx." : "There is no text in this file.");
  if (words.includes("\u0000")) throw err(422, "This is not a text file.");
  const line = secretLine(text);
  if (line) throw err(422, `Line ${line} looks like a password or key. Please take it out and upload the file again. Nothing was saved.`);
  fs.writeFileSync(path.join(path.dirname(file), "text.txt"), text);
  const title = i.name.replace(/\.[^.]+$/, "").replace(/_/g, " ").trim() || i.name;
  const lines = text.split("\n").filter((l) => l.trim()), talk = lines.filter((l) => /^\s*(\[?\d{1,2}:\d{2}|[\p{Lu}][\p{L} .'-]{1,40}(\s*\([^)]*\))?:\s)/u.test(l)).length;
  const kind: ItemKind = TRANSCRIPT_ONLY.includes(ext) || (talk >= 5 && talk / lines.length > 0.4) ? "transcript" : "document";
  return { ...i, state: "preview", kind, title, chars: text.length, truncated: text.length > D.MAX_DOC_CHARS || undefined,
    sections: [...new Set(D.splitSections(text, Infinity).map((s) => s.heading))].slice(0, 40), suggests: likelyOlder(title) };
}

/** A stored document with the same name apart from its version, date or number ("PRD v0.4" ↔ "PRD v0.5 final"). */
function likelyOlder(title: string): string | undefined {
  const bare = (t: string) => t.toLowerCase().replace(/\b(v|ver|version|rev|final|draft|copy|new|updated?)\b|v?\d+/g, " ").replace(/[^\p{L}]+/gu, " ").trim();
  const want = bare(title);
  if (want.length < 3) return undefined;
  for (const p of loadProjects()) { const d = documents(p.id).find((x) => bare(x.title) === want); if (d) return d.id; }
  return undefined;
}

/** What a new version changes against the document in use (or against any stored version). */
export function changesOf(id: string, group: unknown, replaces: string): { changes: D.DocChange[]; from: string; same: boolean } {
  const cur = groupOf(group).projects.map((p) => D.currentDoc(p, replaces)).find(Boolean);
  if (!cur) throw err(404, "This document is not in use any more.");
  const changes = D.compareDocuments(D.docText(cur.file), textOf(id));
  return { changes: changes.slice(0, 200), from: `${cur.meta.title} (version ${cur.meta.version ?? 1})`, same: !changes.length };
}

// ---------------------------------------------------------------------------- 2. confirm, then one item at a time

export function confirmItem(id: string, b: any): KnowledgeItem {
  on();
  const i = getItem(id);
  if (i.state !== "preview" && i.state !== "failed") throw err(409, "This upload is already being read.");
  if (typeof b.share !== "boolean") throw err(400, "Choose who can use it.");
  const g = groupOf(b.group), kind: ItemKind = b.kind === "transcript" ? "transcript" : "document";
  const replaces = kind === "document" && b.replaces ? String(b.replaces) : undefined;
  if (replaces && !g.projects.some((p) => D.currentDoc(p, replaces))) throw err(400, "The document to replace is not in use any more. Please choose again.");
  const title = truncate(String(b.title ?? "").trim() || i.title, 150);
  // a different document under a name that is taken would replace it without a word
  if (kind === "document" && !replaces) { const taken = g.projects.map((p) => D.currentDoc(p, D.docIdOf(title))).find(Boolean);
    if (taken) throw err(409, `"${taken.meta.title}" is already in use. Choose "New version of a document", or give this one another name.`); }
  save({ ...i, state: "waiting", step: "Waiting for its turn", kind, group: g.key, share: b.share, replaces, title, error: undefined, result: undefined, done: undefined, of: undefined });
  void work();
  return getItem(id);
}
export function retryItem(id: string): KnowledgeItem {
  on();
  const i = getItem(id);
  if (i.state !== "failed" || !i.group) throw err(409, "There is nothing to try again.");
  save({ ...i, state: "waiting", step: "Waiting for its turn", error: undefined }); void work();
  return getItem(id);
}
export function discardItem(id: string): { ok: true } {
  if (["waiting", "reading"].includes(getItem(id).state)) throw err(409, "It is being read now.");
  drop(id); return { ok: true };
}

let working: Promise<void> | undefined;
/** Work through the confirmed items, oldest first, one at a time (one reading session, never several). */
export function work(): Promise<void> {
  return working ??= (async () => {
    for (let i = next(); i; i = next()) {
      try { await processItem(i); }
      catch (e: any) {
        logger.warn("knowledge item failed", { id: i.id, error: e?.message });
        try { save({ ...getItem(i.id), state: "failed", step: undefined, error: truncate(String(e?.message ?? e), 300), finished: nowIso() }); } catch { return; }
      }
    }
  })().finally(() => { working = undefined; if (next()) void work(); });
}
const next = () => items().filter((x) => x.state === "waiting" || x.state === "reading").sort((a, b) => a.at.localeCompare(b.at))[0];
/** After a restart: what was confirmed and not finished goes on (storing the same text twice changes nothing). */
export function resumeItems(): number { if (!v311On("knowledgePage")) return 0; cleanItems(); const n = items().filter((x) => ["waiting", "reading"].includes(x.state)).length; if (n) void work(); return n; }

async function processItem(i: KnowledgeItem): Promise<void> {
  const g = groupOf(i.group), text = textOf(i.id);
  const step = (s: string, done?: number, of?: number) => save({ ...getItem(i.id), state: "reading", step: s, done, of });
  const finish = (x: Partial<KnowledgeItem>) => {
    save({ ...getItem(i.id), state: "saved", step: undefined, done: undefined, of: undefined, finished: nowIso(), ...x });
    for (const f of fs.readdirSync(dirOf(i.id))) if (f !== "item.json") fs.rmSync(path.join(dirOf(i.id), f), { force: true });   // the stored copy is the one that counts
  };
  if (i.kind === "document") {
    step(i.share ? "Reading its rules and facts" : "Storing it");
    const r = await D.storeDocument(g.projects, text, { title: i.title, private: !i.share, replaces: i.replaces, by: i.by, name: i.name });
    let later = "";
    if (i.share) { step("Sharing it with your team"); later = await shared(g.projects, r[0].id); }
    const what = r.every((x) => x.unchanged) ? "The same text was already in use." : `${r[0].version > 1 ? `Version ${r[0].version} is in use now` : "In use now"}: ${r[0].sections} section${r[0].sections === 1 ? "" : "s"}${r[0].facts ? `, ${r[0].facts} facts` : ""}.`;
    return finish({ docId: r[0].id, result: what + later });
  }
  const from = truncate(i.title, 100), R = await import("../brain/shared/reader.js");
  if (!i.share) {
    step("Reading the call", 0, 1);
    const notes = await R.readPrivately(g.projects[0], from, text, (done, of) => step("Reading the call", done, of));
    if (!notes.length) return finish({ notes: 0, result: "Read. Nothing was decided in it, so nothing was saved." });
    const kinds = [...new Set(notes.map((n) => n.kind))];
    const md = kinds.map((k) => `## ${k[0].toUpperCase()}${k.slice(1)}\n\n${notes.filter((n) => n.kind === k).map((n) => `- ${n.claim.replace(/\s+/g, " ")}${n.said_by ? ` (${n.said_by})` : ""}`).join("\n")}`).join("\n\n");
    const r = await D.storeDocument(g.projects, md, { title: `Call notes ${from}`, private: true, by: i.by, name: i.name, tell: false });
    return finish({ notes: notes.length, docId: r[0].id, result: `${notes.length} note${notes.length === 1 ? "" : "s"} saved, only on this computer.` });
  }
  const { spaceOf } = await import("../brain/shared/backend.js"), S = await import("../brain/shared/sources/transcript.js"), { getCursor } = await import("../brain/shared/sources/types.js");
  const U = await import("../brain/shared/upload.js");
  const targets = [...new Map(g.projects.map((p) => [spaceOf(p), p])).values()];                     // one reading per shared brain
  if (!i.transcript) {
    const name = `${from.replace(/[^\p{L}\p{N} ._-]+/gu, " ").trim() || "call"}.txt`;
    save({ ...getItem(i.id), transcript: targets.map((p) => U.uploadTranscript({ project: p, name, text }, i.by).id).join("\n") });
  }
  let notes = 0, queued = 0;
  for (const [n, id] of getItem(i.id).transcript!.split("\n").entries()) {
    const p = targets[n];
    if (!p || !S.pendingTranscripts(p, getCursor(p, "transcript")).includes(id)) continue;              // the background reader was faster
    step("Reading the call", n, targets.length);
    let run = (await R.runReader(p, { only: "transcript" }))[0];
    for (let k = 0; run?.status === "locked" && k < 20; k++) { step("Waiting: a teammate's computer is reading now"); await new Promise((x) => setTimeout(x, 15_000)); run = (await R.runReader(p, { only: "transcript" }))[0]; }
    if (run && !["ok", "empty"].includes(run.status)) throw new Error(run.detail || "The call could not be read.");
    notes += run?.saved ?? 0; queued += run?.queued ?? 0;
  }
  finish({ notes: notes + queued, result: notes + queued ? `${notes + queued} note${notes + queued === 1 ? "" : "s"} saved in the shared brain${queued ? ` (${queued} wait until it can be reached)` : ""}.` : "Read. Nothing new was decided in it, so no note was added." });
}

/** Wait (at most a minute) until the shared brain has it; what to add to the result when it has not. */
async function shared(projects: string[], docId: string): Promise<string> {
  const { flushShared } = await import("../brain/shared/hook.js"), P = await import("../brain/shared/project.js");
  let t: NodeJS.Timeout | undefined;
  await Promise.race([flushShared(), new Promise((r) => { t = setTimeout(r, 60_000); })]); clearTimeout(t);
  return projects.some((p) => P.docIsWaiting(p, docId)) ? " The shared brain can't be reached now; your team gets it when it can." : "";
}

// ---------------------------------------------------------------------------- the page

export interface UsedDoc { group: string; id: string; title: string; version: number; versions: number; private: boolean; added?: string; by?: string; source?: string; paths: string[]; projects: string[] }
export async function knowledgeView() {
  on();
  const gs = groups();
  const docs = gs.flatMap((g) => {
    const by = new Map<string, UsedDoc>();
    for (const p of g.projects) for (const d of documents(p)) {
      const e = by.get(d.id);
      if (e) { e.paths.push(d.file); e.projects.push(p); continue; }
      by.set(d.id, { group: g.key, id: d.id, title: d.title, version: d.version, versions: D.docVersions(p, d.id).length, private: d.private, added: d.added, by: d.by, source: d.source, paths: [d.file], projects: [p] });
    }
    return [...by.values()];
  });
  const removed = gs.flatMap((g) => [...new Map(g.projects.flatMap((p) => D.removedDocs(p)).map((d) => [d.id, { group: g.key, id: d.id, title: d.title, version: d.version, private: d.private }])).values()])
    .filter((r) => !docs.some((d) => d.group === r.group && d.id === r.id));
  return { groups: gs, items: items(), docs: docs.sort((a, b) => String(b.added ?? "").localeCompare(String(a.added ?? ""))), removed, sources: await otherSources(gs), types: TYPES, maxBytes: MAX_UPLOAD };
}

/** What else is read, and where it lives (read-only here). */
async function otherSources(gs: ProjectGroup[]): Promise<{ group: string; what: string; name: string; where: string; link?: boolean }[]> {
  const out: { group: string; what: string; name: string; where: string; link?: boolean }[] = [];
  const { chatsList } = await import("../brain/shared/chats.js"), K = await import("../brain/shared/knowledge.js");
  const chats = chatsList();
  for (const g of gs) for (const id of g.projects) {
    const p = getProject(id); if (!p) continue;
    for (const f of p.conventions?.instructionFiles ?? []) { const full = path.join(p.local.path, f); if (fs.existsSync(full)) out.push({ group: g.key, what: "Team instructions", name: `${id} › ${f}`, where: full }); }
    for (const k of p.figma?.fileKeys ?? []) out.push({ group: g.key, what: "Figma design file", name: id, where: `https://www.figma.com/design/${k}/`, link: true });
    const c = chats.find((x) => x.project === id), n = (c?.teamsChats.length ?? 0) + (c?.slackChannels.length ?? 0);
    if (n) out.push({ group: g.key, what: "Team chats", name: `${n} chosen for ${id}`, where: `Reader: ${c!.reader}${c!.lastRun ? `, last read ${c!.lastRun.slice(0, 16).replace("T", " ")} UTC` : ""}` });
  }
  for (const s of K.viewSpaces()) { const g = gs.find((x) => x.projects.some((p) => s.projects.includes(p))); if (g) out.push({ group: g.key, what: "Shared brain", name: s.name, where: `${s.notes} notes, ${s.state === "local" ? "on this computer" : s.state}` }); }
  return out;
}

/** One stored version's text, to read in the page. */
export function docView(group: unknown, id: string, version?: number): { title: string; version: number; text: string; file: string; versions: Omit<D.DocVersion, "file">[] } {
  on();
  const p = groupOf(group).projects.find((x) => D.docVersions(x, id).length);
  const all = p ? D.docVersions(p, id) : [], v = version ? all.find((x) => x.version === version) : all[0];
  if (!v) throw err(404, "This document was not found.");
  return { title: v.title, version: v.version, text: D.docText(v.file), file: v.file, versions: all.map(({ file: _f, ...x }) => x) };
}
export async function docAction(b: any, by: string): Promise<{ ok: true; message: string }> {
  on();
  const g = groupOf(b.group), id = String(b.id ?? "");
  if (b.action === "remove") {
    if (!D.removeDocument(g.projects, id, by)) throw err(404, "This document is not in use any more.");
    return { ok: true, message: "It is not used any more. You can put it back under \"Not used any more\"." };
  }
  if (b.action === "restore") {
    const r = await D.restoreDocument(g.projects, id, Number(b.version), by);
    return { ok: true, message: `"${r[0].title}" is in use again (as version ${r[0].version}).` };
  }
  throw err(400, "Unknown action.");
}

/** The person's decision on a proposed project rule – the same function as "rule confirm" in Teams. */
export async function ruleAction(b: any): Promise<{ ok: boolean; message: string }> {
  const { decideRule } = await import("../brain/projectRules.js");
  const state = b.state === "confirmed" ? "confirmed" : "rejected";
  const r = decideRule(String(b.project ?? ""), String(b.id ?? ""), state);
  return r ? { ok: true, message: state === "confirmed" ? "Rule kept: every ticket follows it now." : "Rule dropped." } : { ok: false, message: "This rule was already decided." };
}
