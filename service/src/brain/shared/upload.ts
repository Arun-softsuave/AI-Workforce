/**
 * 3.9 Shared Brain (M7): transcript uploads – from the dashboard (POST /api/brain/transcript, JSON {project, name, text};
 * the page reads the file in the browser) or from Teams. The text is kept as an input (inputs table, kind "transcript")
 * and queued, in chunks, for the reader.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { v39On, getProject } from "../../core/config.js";
import { db } from "../../core/db.js";
import { sharedDir } from "./backend.js";
import { addTranscript, TRANSCRIPT_EXTS, MAX_TRANSCRIPT_CHARS } from "./sources/transcript.js";

/** Keep the original text and a row in the inputs table (no item: it belongs to the project's brain). */
export function saveTranscriptInput(projectId: string, name: string, text: string, msgId: string | null = null): string {
  const folder = path.join(sharedDir(projectId), "uploads");
  fs.mkdirSync(folder, { recursive: true });
  const id = `in_${randomUUID().slice(0, 12)}`;
  const file = path.join(folder, `${id}-${path.basename(name).replace(/[^\w.-]+/g, "_").slice(0, 80)}`);
  fs.writeFileSync(file, text);
  db().prepare("INSERT INTO inputs (id, item_id, msg_id, kind, name, path, sha, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, null, msgId, "transcript", name, file, createHash("sha256").update(text).digest("hex"), `transcript for ${projectId}`, new Date().toISOString());
  return id;
}

export function uploadTranscript(b: { project?: unknown; name?: unknown; text?: unknown }, by = "dashboard"): { ok: true; project: string; chunks: number; id: string } {
  if (!v39On("brainUpload")) throw Object.assign(new Error("transcript upload is switched off (workflow.v39.brainUpload)"), { status: 403 });
  const project = String(b.project ?? "");
  const name = String(b.name ?? "transcript.txt").slice(0, 200);
  const text = String(b.text ?? "");
  if (!getProject(project)) throw Object.assign(new Error("unknown project"), { status: 404 });
  const ext = path.extname(name).toLowerCase();
  if (ext && !TRANSCRIPT_EXTS.includes(ext)) throw Object.assign(new Error(`use ${TRANSCRIPT_EXTS.join(", ")}`), { status: 400 });
  if (!text.trim()) throw Object.assign(new Error("empty transcript"), { status: 400 });
  if (text.length > MAX_TRANSCRIPT_CHARS) throw Object.assign(new Error("transcript too large"), { status: 413 });
  const r = addTranscript(project, name, text, by);
  saveTranscriptInput(project, name, text);
  return { ok: true, project, chunks: r.chunks, id: r.id };
}
