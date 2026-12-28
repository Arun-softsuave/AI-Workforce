/**
 * 3.9 Shared Brain (M4/M7): call transcripts uploaded on the dashboard or sent in Teams ("transcript for <project>").
 * Each upload is cleaned (VTT/SRT timings dropped), split into chunks and queued; the reader takes the chunks in order.
 */
import fs from "node:fs";
import path from "node:path";
import { sharedDir } from "../backend.js";
import { getCursor, type SourceAdapter, type SourceItem } from "./types.js";

export const TRANSCRIPT_EXTS = [".txt", ".vtt", ".srt", ".md"];
export const MAX_TRANSCRIPT_CHARS = 2_000_000;
export const CHUNK_CHARS = 6000;

const dir = (projectId: string) => path.join(sharedDir(projectId), "transcripts");

/** Drop WEBVTT headers, cue numbers and timing lines; keep "Name: words". */
export function cleanTranscript(text: string): string {
  return text.replace(/\r/g, "").split("\n")
    .filter((l) => !/^WEBVTT\b/.test(l) && !/^\d+$/.test(l.trim()) && !/^\s*\d{1,2}:\d{2}(:\d{2})?[.,]\d{1,3}\s*-->/.test(l) && !/^NOTE\b/.test(l))
    .map((l) => l.replace(/<v\s+([^>]+)>/g, "$1: ").replace(/<\/?[^>]+>/g, "").trimEnd())
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Split at line ends into chunks of at most `max` characters. */
export function chunkText(text: string, max = CHUNK_CHARS): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if (cur && cur.length + line.length + 1 > max) { out.push(cur); cur = ""; }
    if (line.length > max) { for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max)); continue; }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** Queue a transcript for the reader. Returns the number of chunks. */
export function addTranscript(projectId: string, name: string, text: string, by = ""): { id: string; chunks: number } {
  const ext = path.extname(name).toLowerCase();
  if (ext && !TRANSCRIPT_EXTS.includes(ext)) throw new Error(`unsupported file type ${ext} (use ${TRANSCRIPT_EXTS.join(", ")})`);
  if (!text.trim()) throw new Error("the transcript is empty");
  if (text.length > MAX_TRANSCRIPT_CHARS) throw new Error("the transcript is too large");
  const chunks = chunkText(cleanTranscript(text));
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${path.basename(name).replace(/[^\w.-]+/g, "_").slice(0, 60) || "transcript"}`;
  fs.mkdirSync(dir(projectId), { recursive: true });
  fs.writeFileSync(path.join(dir(projectId), `${id}.json`), JSON.stringify({ id, name, by, at: new Date().toISOString(), chunks }));
  return { id, chunks: chunks.length };
}

export function pendingTranscripts(projectId: string, after?: string): string[] {
  try { return fs.readdirSync(dir(projectId)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort().filter((id) => !after || id > after); } catch { return []; }
}

export const transcriptSource: SourceAdapter = {
  id: "transcript", kind: "transcript",
  enabled: (projectId) => pendingTranscripts(projectId, getCursor(projectId, "transcript")).length > 0,
  async listNew(projectId, since) {
    const ids = pendingTranscripts(projectId, since).slice(0, 5);
    const items: SourceItem[] = [];
    for (const id of ids) {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(dir(projectId), `${id}.json`), "utf8"));
        (t.chunks as string[]).forEach((c, i) => items.push({ id: `${id}#${i + 1}`, text: c, said_at: t.at, source_ref: `transcript:${t.name}#${i + 1}`, where: `transcript "${t.name}" part ${i + 1}/${t.chunks.length}` }));
      } catch { /* unreadable – skipped */ }
    }
    return { items, cursor: ids.length ? ids[ids.length - 1] : since ?? "" };
  },
};
