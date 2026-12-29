import fs from "node:fs";
import path from "node:path";
import { db, audit } from "../core/db.js";
import { ensureDir } from "../core/paths.js";
import { newId, nowIso, sha256, truncate } from "../core/util.js";
import { getTask, mergeData, type Task } from "../engine/tasks.js";
import { framePointerLine, parseFramePointers, type FramePointer } from "./figma.js";
import { itemInputsDir } from "./inputs.js";
import type { ResolvedLink } from "../intake/links.js";
import * as DD from "./designDoc.js";

/**
 * 21 Nov – the links you sent for a ticket, kept on its item so every step uses them:
 *  - Figma frames → data.framePointers (findDesignFrames then never searches or asks; the planners, the builder and the
 *    design check read exactly that frame) and a Decision line in the design document;
 *  - "UI not available" → designFrameChoice "none" (never asked about a frame);
 *  - every link → an `inputs` row (kind "link") with what was read, so inputsContext() gives it to the agents, plus a
 *    line under "Inputs from you" in the design document.
 * Re-sending the same link adds nothing. A link that could not be read is kept with the reason (and read again later).
 */

export interface AttachResult {
  added: number;
  frames: FramePointer[];
  noDesign: boolean;
  /** The ticket was already read (planned or building): the new links need a re-plan ("adapt KEY"). */
  needsAdapt: boolean;
}

/** Has this item already read its ticket and docs (so a new link changes nothing until it re-plans)? */
export function alreadyRead(t: Task): boolean {
  return !!(t.data.linkedDocs || t.data.contextPack || t.data.plan || t.data.understanding);
}

export function attachLinks(taskId: string, links: ResolvedLink[], opts: { noDesign?: boolean; who?: string; label?: string } = {}): AttachResult {
  const t = getTask(taskId);
  if (!t) return { added: 0, frames: [], noDesign: false, needsAdapt: false };
  const before = alreadyRead(t);
  let added = 0;
  const dir = ensureDir(itemInputsDir(t.id));
  for (const l of links) {
    if (l.kind === "jira" && l.key && (t.data.ticket?.key ?? t.source_ref ?? "").split("@")[0].toUpperCase() === l.key.toUpperCase()) continue;   // its own ticket link
    const sha = sha256(l.url);
    const known = db().prepare("SELECT id FROM inputs WHERE item_id=? AND kind='link' AND sha=?").get(t.id, sha) as { id: string } | undefined;
    const file = path.join(dir, `link-${sha.slice(0, 10)}`);
    const head = [`Link: ${l.url}`, `Read: ${l.ok ? `yes, via ${l.via ?? "?"}` : `no – ${l.error ?? "unknown reason"}`}`, ...(l.title ? [`Title: ${l.title}`] : [])];
    const body = `${head.join("\n")}\n\n${l.text ?? ""}`.trim();
    fs.writeFileSync(`${file}.txt`, body);
    const summary = truncate(`${kindName(l)} – ${l.ok ? l.title ?? "read" : `not read: ${l.error ?? "?"}`} – ${l.url}`, 400);
    if (known) { db().prepare("UPDATE inputs SET summary=? WHERE id=?").run(summary, known.id); continue; }
    db().prepare("INSERT INTO inputs (id, item_id, msg_id, kind, name, path, sha, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(newId("in"), t.id, null, "link", truncate(l.title ?? l.url, 120), file, sha, summary, nowIso());
    added++;
    try { DD.addInput(t.id, `${opts.label ? `${opts.label}: ` : ""}${summary}`); } catch { /* the document is optional */ }
  }
  // the design frames you named win over any search (and over an earlier choice)
  // 3.7: a section link brings every frame in it
  const frames = links.flatMap((l) => (l.frames?.length ? l.frames : l.frame ? [l.frame] : [])).filter((f): f is FramePointer => !!f);
  const data: Record<string, unknown> = {};
  if (frames.length) {
    // 3.10.1: a design AIW found itself is replaced by the one you name, not kept next to it
    const have = t.data.designFrameChoice?.by === "aiw" ? [] : (Array.isArray(t.data.framePointers) ? t.data.framePointers : []).flatMap((p: any) => typeof p === "string" ? parseFramePointers(p) : []);
    const merged = [...frames, ...have.filter((h: FramePointer) => !frames.some((f) => f.fileKey === h.fileKey && f.nodeId === h.nodeId))];
    data.framePointers = merged.map(framePointerLine);
    data.designFrameChoice = { how: "you sent it in Teams", at: nowIso() };
    data.frameQuestion = null;
    try { DD.addDecision(t.id, "Which Figma frame is this ticket built from?", frames.map((f) => `${f.name} (${f.nodeId})`).join(", "), opts.who ? `${opts.who} in Teams` : "you in Teams"); } catch { /* optional */ }
  } else if (opts.noDesign && !(t.data.framePointers ?? []).length) {
    data.designFrameChoice = { how: "none", at: nowIso(), note: "you said there is no UI design for it" };
    data.frameQuestion = null;
    try { DD.addDecision(t.id, "Which Figma frame is this ticket built from?", "none – no UI design for it", opts.who ? `${opts.who} in Teams` : "you in Teams"); } catch { /* optional */ }
  }
  // what was read before is out of date: the next read of the docs takes the new links
  if (added || frames.length) data.linkedDocs = null;
  const needsAdapt = before && (added > 0 || frames.length > 0);
  if (needsAdapt) data.newLinks = { at: nowIso(), lines: links.map((l) => `${kindName(l)}: ${l.title ?? l.url}`).slice(0, 8) };
  if (Object.keys(data).length) mergeData(t.id, data);
  audit(`user:${opts.who ?? "you"}`, "item.links", t.id, { added, frames: frames.length, noDesign: !!opts.noDesign });
  return { added, frames, noDesign: !!opts.noDesign && !frames.length, needsAdapt };
}

function kindName(l: ResolvedLink): string {
  return l.kind === "figma" ? "Figma design" : l.kind === "notion" ? "Notion page" : l.kind === "confluence" ? "Confluence page" : l.kind === "github-pr" ? "GitHub PR" : l.kind.startsWith("jira") ? "Jira" : "Web page";
}
