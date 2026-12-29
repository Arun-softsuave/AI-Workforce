/**
 * 3.9 Shared Brain (M2): the note model – a port of memory-server/src/notes.js, kept IDENTICAL in behaviour so the
 * local and git backends save exactly like the server: frontmatter serialize/parse, normalisation, the dedupe key,
 * validation, size caps and the secret scan.
 */
import { createHash } from "node:crypto";

// 3.9.3: project-level kinds (rule, lesson, convention, doc) and hub (graph clusters, made by the server)
export const KINDS = ["decision", "requirement", "answer", "owner", "date", "fact", "open", "rule", "lesson", "convention", "doc", "hub"] as const;
export const STATUSES = ["active", "replaced", "wrong", "open"] as const;
export const SOURCES = ["teams", "slack", "transcript", "ticket", "document", "handbook", "aiw", "obsidian"] as const;
export type NoteKind = (typeof KINDS)[number];
export type NoteStatus = (typeof STATUSES)[number];
export type NoteSource = (typeof SOURCES)[number];
export const FIELDS = ["id", "project", "kind", "status", "source", "source_ref", "said_by", "said_at", "subject", "claim",
  "replaces", "replaced_by", "conflicts_with", "seen_in", "tags", "wrong_by", "wrong_reason", "created_at", "updated_at"] as const;
const ARRAY_FIELDS = new Set(["seen_in", "tags", "conflicts_with"]);

export const LIMITS = { noteBytes: 16 * 1024, docBytes: 900 * 1024, notesPerRequest: 200, requestBytes: 2 * 1024 * 1024 };
export const noteLimit = (kind: string): number => (kind === "doc" ? LIMITS.docBytes : LIMITS.noteBytes);

export interface Note {
  id: string; project: string; kind: NoteKind; status: NoteStatus; source: NoteSource; source_ref: string;
  said_by: string; said_at: string; subject: string; claim: string; body: string;
  replaces?: string; replaced_by?: string; conflicts_with: string[]; seen_in: string[]; tags: string[];
  wrong_by?: string; wrong_reason?: string; created_at?: string; updated_at?: string;
  score?: number;
  [k: string]: any;
}

/** What a reader, a retro or a person hands to save(). */
export interface Candidate {
  project: string; kind: NoteKind | string; claim: string; subject?: string; body?: string;
  source?: NoteSource | string; source_ref?: string; said_by?: string; said_at?: string; tags?: string[];
}

export type SaveAction = "created" | "skipped" | "replaced" | "open" | "dropped" | "rejected";
export interface SaveResult { commit: string | null; droppedSecrets: number; results: { action: SaveAction; id?: string; reason?: string; replaces?: string; conflicts_with?: string }[] }

// 3.9.2: up to 160 chars so repo-style space ids ("owner__name") fit; still one folder name (no separators, no "..")
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/;
export function safeName(s: unknown): s is string { return typeof s === "string" && SAFE_NAME.test(s) && !s.includes(".."); }

/** Serialize a note to markdown with YAML frontmatter (values in JSON flow style, which is valid YAML). */
export function serialize(note: Partial<Note>): string {
  const lines = ["---"];
  for (const k of FIELDS) {
    const v = (note as any)[k];
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length && !ARRAY_FIELDS.has(k))) continue;
    lines.push(`${k}: ${JSON.stringify(v)}`);
  }
  lines.push("---", "", (note.body || "").trimEnd(), "");
  return lines.join("\n");
}

/** Parse markdown with frontmatter written by serialize (also tolerates bare scalars). */
export function parse(text: string): Note | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const note: any = { body: m[2].replace(/^\r?\n/, "").trimEnd() };
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    const raw = line.slice(i + 1).trim();
    let v: any = raw;
    if (raw.startsWith('"') || raw.startsWith("[")) { try { v = JSON.parse(raw); } catch { v = raw; } }
    note[k] = v;
  }
  for (const k of ARRAY_FIELDS) if (!Array.isArray(note[k])) note[k] = note[k] ? [String(note[k])] : [];
  return note as Note;
}

export function norm(s: unknown): string {
  return String(s || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function tokens(s: unknown): string[] {
  return norm(s).split(" ").filter((t) => t.length > 1);
}

export function links(body: unknown): string[] {
  const out = new Set<string>();
  for (const m of String(body || "").matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) out.add(m[1].trim());
  return [...out];
}

export function slugify(s: unknown): string {
  return norm(s).replace(/ /g, "-").slice(0, 48).replace(/-+$/, "") || "note";
}

export function makeId(c: Partial<Note>): string {
  const h = createHash("sha256").update([c.project, c.kind, c.subject, c.claim, c.said_by, c.said_at, Date.now(), Math.random()].join("\u0000")).digest("hex").slice(0, 8);
  // 3.9.4 (O4, as the server): the file name reads like the note – its statement (a document: its subject)
  return `${slugify(c.kind === "doc" || !c.claim ? c.subject || c.claim : c.claim)}-${h}`;
}

const KIND_LABEL: Record<string, string> = { decision: "Decision", requirement: "Requirement", answer: "Answer", owner: "Owner", date: "Date", fact: "Fact", open: "Open question",
  rule: "Rule", lesson: "Lesson", convention: "Convention", doc: "Document", hub: "Hub" };
export const HEADER_RE = /^> \*\*[A-Z][A-Za-z ]+\*\* · [^\n]*\n\n/;
/** 3.9.4 (O4, as the server): one readable line on top of a new note – what, who, when, where from. */
export function withHeader(note: Partial<Note>): string {
  const body = String(note.body ?? "");
  if (HEADER_RE.test(body)) return body;
  const src = [note.source, note.source_ref].filter(Boolean).join(": ").replace(/\s+/g, " ").slice(0, 160);
  return `> **${KIND_LABEL[String(note.kind)] || note.kind}** · ${note.said_by || "team"} · ${String(note.said_at || "").slice(0, 10)}${src ? ` · ${src}` : ""}\n\n${body}`;
}

/** The dedupe key: the normalised subject and claim (two notes with the same key are the same statement). */
export function dedupeKey(c: { subject?: string; claim?: string }): string {
  return `${norm(c.subject)}|${norm(c.claim)}`;
}

// Common secret shapes (the same list as memory-server/src/notes.js – keep them in step).
export const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*\S{4,}/i,
  /aws_secret_access_key\s*[:=]/i,
];

/** 3.11: "Password: must be …", "Token: JWT" – a label followed by ordinary words (or a type), not by a value. */
export const PLAIN_LABEL = /\b(password|passwd|pwd|secret|api[_-]?key|token)\s*[:=]\s*(?=(?:[A-Za-z]{2,}[,;]?[ \t]+[A-Za-z(]|(?:string|text|jwt|bearer|required|optional|hidden|masked|none|null|true|false|number|yes|no)\b[.,;)]?\s*(?:\||$)))/gim;
/** 3.11: the line of a text that looks like a password or key (its number only – the text itself is never repeated). */
export function secretLine(text: string): number | undefined {
  const i = String(text ?? "").replace(/\r/g, "").split("\n").findIndex((l) => textHasSecret(l.replace(PLAIN_LABEL, "$1 – ")));
  return i < 0 ? undefined : i + 1;
}

export function textHasSecret(text: string): boolean { return SECRET_PATTERNS.some((re) => re.test(text)); }

export function hasSecret(note: Partial<Note>): boolean {
  const text = [note.claim, note.subject, note.body, note.source_ref, ...(note.tags || [])].filter(Boolean).join("\n");
  return textHasSecret(text);
}

/** Validate and normalise a candidate. Returns {note} or {error}. */
export function validateCandidate(c: any, defaultSaidBy?: string): { note: Omit<Note, "id" | "status" | "seen_in" | "conflicts_with">; error?: undefined } | { error: string; note?: undefined } {
  if (!c || typeof c !== "object") return { error: "not an object" };
  if (!safeName(c.project)) return { error: "bad project" };
  if (!(KINDS as readonly string[]).includes(c.kind)) return { error: "bad kind" };
  const claim = String(c.claim ?? c.body ?? "").trim();
  if (!claim) return { error: "missing claim" };
  if (c.source && !(SOURCES as readonly string[]).includes(c.source)) return { error: "bad source" };
  if (c.said_at && Number.isNaN(Date.parse(c.said_at))) return { error: "bad said_at" };
  const note = {
    project: c.project, kind: c.kind as NoteKind,
    claim, subject: String(c.subject || "").trim(),
    source: (c.source || "ticket") as NoteSource, source_ref: c.source_ref ? String(c.source_ref) : "",
    said_by: String(c.said_by || defaultSaidBy || ""), said_at: c.said_at ? new Date(c.said_at).toISOString() : new Date().toISOString(),
    tags: Array.isArray(c.tags) ? c.tags.map(String).slice(0, 20) : [],
    body: String(c.body ?? claim),
  };
  if (Number.isNaN(Date.parse(note.said_at))) return { error: "bad said_at" };
  if (Buffer.byteLength(serialize(note as any)) > noteLimit(note.kind)) return { error: "note too large" };
  return { note };
}
