// Note model: frontmatter parse/serialize, validation, normalisation, secret scan.
import { createHash } from "node:crypto";

// 3.9.3: rule, lesson, convention, doc (full product document text) and hub (graph cluster notes made by the server)
export const KINDS = ["decision", "requirement", "answer", "owner", "date", "fact", "open", "rule", "lesson", "convention", "doc", "hub"];
export const STATUSES = ["active", "replaced", "wrong", "open"];
export const SOURCES = ["teams", "slack", "transcript", "ticket", "document", "handbook", "aiw", "obsidian"];
export const FIELDS = ["id", "project", "kind", "status", "source", "source_ref", "said_by", "said_at", "subject", "claim",
  "replaces", "replaced_by", "conflicts_with", "seen_in", "tags", "wrong_by", "wrong_reason", "created_at", "updated_at"];
const ARRAY_FIELDS = new Set(["seen_in", "tags", "conflicts_with"]);

// 3.9.3: 16 KB per note (Handbook sections), 900 KB for a "doc" note (a whole PRD), 2 MB per request
export const LIMITS = { noteBytes: 16 * 1024, docBytes: 900 * 1024, notesPerRequest: 200, requestBytes: 2 * 1024 * 1024 };
export const noteLimit = (kind) => (kind === "doc" ? LIMITS.docBytes : LIMITS.noteBytes);

/** @typedef {{[k:string]: any, body: string}} Note */

// project / space folder names: plain ids ("p1") and repo-style ids ("owner__name", up to 39 + 2 + 100 chars); never a
// path separator, never "..", never a leading dot – so a name can only ever be one folder directly under the vault
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/;
export function safeName(s) { return typeof s === "string" && SAFE_NAME.test(s) && !s.includes(".."); }

/** Serialize a note to markdown with YAML frontmatter (values in JSON flow style, which is valid YAML). */
export function serialize(note) {
  const lines = ["---"];
  for (const k of FIELDS) {
    const v = note[k];
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length && !ARRAY_FIELDS.has(k))) continue;
    lines.push(`${k}: ${JSON.stringify(v)}`);
  }
  lines.push("---", "", (note.body || "").trimEnd(), "");
  return lines.join("\n");
}

/** Parse markdown with frontmatter written by serialize (also tolerates bare scalars). */
export function parse(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  /** @type {Note} */
  const note = { body: m[2].replace(/^\r?\n/, "").trimEnd() };
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    const raw = line.slice(i + 1).trim();
    let v = raw;
    if (raw.startsWith('"') || raw.startsWith("[")) { try { v = JSON.parse(raw); } catch { v = raw; } }
    note[k] = v;
  }
  for (const k of ARRAY_FIELDS) if (!Array.isArray(note[k])) note[k] = note[k] ? [String(note[k])] : [];
  return note;
}

export function norm(s) {
  return String(s || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function tokens(s) {
  return norm(s).split(" ").filter((t) => t.length > 1);
}

export function links(body) {
  const out = new Set();
  for (const m of String(body || "").matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) out.add(m[1].trim());
  return [...out];
}

/** 3.9.3 (G6): link targets that get a lightweight hub note: topics, people, documents and ticket keys. */
export function isHubTarget(t) {
  return typeof t === "string" && safeName(t) && (/^(topic|person|doc)-[a-z0-9][a-z0-9-]{0,80}$/.test(t) || /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(t));
}

export function slugify(s) {
  return norm(s).replace(/ /g, "-").slice(0, 48).replace(/-+$/, "") || "note";
}

export function makeId(c) {
  const h = createHash("sha256").update([c.project, c.kind, c.subject, c.claim, c.said_by, c.said_at, Date.now(), Math.random()].join("\u0000")).digest("hex").slice(0, 8);
  // 3.9.4 (O4): the file name reads like the note – its statement (a document: its subject), plus a short hash
  return `${slugify(c.kind === "doc" || !c.claim ? c.subject || c.claim : c.claim)}-${h}`;
}

const KIND_LABEL = { decision: "Decision", requirement: "Requirement", answer: "Answer", owner: "Owner", date: "Date", fact: "Fact", open: "Open question",
  rule: "Rule", lesson: "Lesson", convention: "Convention", doc: "Document", hub: "Hub" };
export const HEADER_RE = /^> \*\*[A-Z][A-Za-z ]+\*\* · [^\n]*\n\n/;
/** 3.9.4 (O4): one readable line on top of a new note: what it is, who said it and when, where it came from. */
export function withHeader(note) {
  const body = String(note.body ?? "");
  if (HEADER_RE.test(body)) return body;
  const src = [note.source, note.source_ref].filter(Boolean).join(": ").replace(/\s+/g, " ").slice(0, 160);
  return `> **${KIND_LABEL[note.kind] || note.kind}** · ${note.said_by || "team"} · ${String(note.said_at || "").slice(0, 10)}${src ? ` · ${src}` : ""}\n\n${body}`;
}

// Common secret shapes (mirrors the AIW service's secret patterns).
const SECRET_PATTERNS = [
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

export function hasSecret(note) {
  const text = [note.claim, note.subject, note.body, note.source_ref, ...(note.tags || [])].filter(Boolean).join("\n");
  return SECRET_PATTERNS.some((re) => re.test(text));
}

/** Validate and normalise a candidate. Returns {note} or {error}. */
export function validateCandidate(c, defaultSaidBy) {
  if (!c || typeof c !== "object") return { error: "not an object" };
  if (!safeName(c.project)) return { error: "bad project" };
  if (!KINDS.includes(c.kind)) return { error: "bad kind" };
  const claim = String(c.claim ?? c.body ?? "").trim();
  if (!claim) return { error: "missing claim" };
  if (c.source && !SOURCES.includes(c.source)) return { error: "bad source" };
  if (c.said_at && Number.isNaN(Date.parse(c.said_at))) return { error: "bad said_at" };
  const note = {
    project: c.project, kind: c.kind,
    claim, subject: String(c.subject || "").trim(),
    source: c.source || "ticket", source_ref: c.source_ref ? String(c.source_ref) : "",
    said_by: String(c.said_by || defaultSaidBy || ""), said_at: c.said_at ? new Date(c.said_at).toISOString() : new Date().toISOString(),
    tags: Array.isArray(c.tags) ? c.tags.map(String).slice(0, 20) : [],
    body: String(c.body ?? claim),
  };
  if (Number.isNaN(Date.parse(note.said_at))) return { error: "bad said_at" };
  if (Buffer.byteLength(serialize(note)) > noteLimit(note.kind)) return { error: "note too large" };
  return { note };
}
