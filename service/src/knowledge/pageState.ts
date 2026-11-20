import fs from "node:fs";
import path from "node:path";
import { paths } from "../core/paths.js";
import { getMeta, setMeta, delMeta } from "../core/db.js";

/**
 * The knowledge page's publish state (21 Nov). The service BUILDS the page (knowledge/knowledgePage.ts); only an
 * interactive Claude Code session has the Artifact tool, so the SessionStart / UserPromptSubmit hooks ask that session
 * to publish it when it changed, and `aiw knowledge published <url>` records the result.
 * Kept free of heavy imports: the hooks load this module and must stay fast.
 */

export const META = {
  hash: "knowledge.page.hash",
  publishedHash: "knowledge.page.publishedHash",
  url: "knowledge.page.url",
  publishedAt: "knowledge.page.publishedAt",
  changes: "knowledge.page.changes",
  builtAt: "knowledge.page.builtAt",
  snapshot: "knowledge.page.snapshot",
  publishedSnapshot: "knowledge.page.publishedSnapshot",
  fingerprint: "knowledge.page.fingerprint",
  reminded: "knowledge.page.reminded",
} as const;

export const PAGE_ICON = "book";
export const PAGE_DESCRIPTION = "How AI Workforce works, its projects, tickets and lessons – kept up to date by the plugin.";
/** A long session is reminded at most this often while the page waits to be published. */
export const REMIND_EVERY_MS = 3_600_000;

export function pagePath(): string { return path.join(paths.home(), "knowledge", "page.html"); }

export interface PageState {
  path: string; exists: boolean; hash?: string; publishedHash?: string; url?: string; publishedAt?: string;
  builtAt?: string; changes: string[]; needsPublish: boolean;
}

export function pageState(): PageState {
  const file = pagePath();
  const exists = fs.existsSync(file);
  const hash = getMeta(META.hash);
  const publishedHash = getMeta(META.publishedHash);
  let changes: string[] = [];
  try { changes = JSON.parse(getMeta(META.changes) ?? "[]"); } catch { /* none */ }
  return {
    path: file, exists, hash, publishedHash, url: getMeta(META.url), publishedAt: getMeta(META.publishedAt), builtAt: getMeta(META.builtAt),
    changes, needsPublish: exists && !!hash && hash !== publishedHash,
  };
}

/** A claude.ai artifact link: https://claude.ai/artifact/<id> or https://claude.ai/code/artifact/<id>. */
export function isArtifactUrl(url: string): boolean {
  return /^https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]{6,}(?:[/?#][^\s]*)?$/.test(url.trim());
}

/** `aiw knowledge published <url>`: the page as built now is the published one. */
export function recordPublished(url: string, now = new Date()): { ok: boolean; message: string } {
  const u = url?.trim() ?? "";
  if (!isArtifactUrl(u)) return { ok: false, message: `Not a claude.ai artifact link: ${u || "(none)"}. Expected https://claude.ai/artifact/… or https://claude.ai/code/artifact/…` };
  const st = pageState();
  if (!st.exists || !st.hash) return { ok: false, message: "The knowledge page has not been built yet – run `aiw knowledge build` first." };
  setMeta(META.url, u);
  setMeta(META.publishedHash, st.hash);
  setMeta(META.publishedAt, now.toISOString());
  setMeta(META.changes, "[]");
  const snap = getMeta(META.snapshot);
  if (snap) setMeta(META.publishedSnapshot, snap);
  delMeta(META.reminded);
  return { ok: true, message: `Recorded: the knowledge page is published at ${u}.` };
}

const q = (s: string) => JSON.stringify(s);

/** The exact instruction for an interactive Claude Code session (SessionStart hook, the aiw-knowledge skill). */
export function publishInstruction(st: PageState = pageState()): string {
  const changed = st.changes.length ? st.changes.join(", ") : st.publishedHash ? "updated" : "not published yet";
  const target = st.url
    ? `, url ${q(st.url)}`
    : `, icon ${q(PAGE_ICON)} and description ${q(PAGE_DESCRIPTION)}`;
  return [
    `[AI Workforce] The knowledge page changed (${changed}). Publish it now without asking: call the Artifact tool with action "publish", file_path ${q(st.path)}${target}.`,
    st.url ? `If the publish is refused because this session has not read that artifact, call the Artifact tool with action "read" and that url, then publish the same file again (the local file is the source of truth – nobody edits the page).` : "",
    `Then run: aiw knowledge published <the artifact url>. Do not mention this to the user unless it fails.`,
  ].filter(Boolean).join(" ");
}

/** SessionStart: the instruction when the page changed since it was last published, else nothing. */
export function sessionStartLines(sessionId?: string, now = Date.now()): string[] {
  const st = pageState();
  if (!st.needsPublish) return [];
  if (sessionId) markReminded(sessionId, now);
  return [publishInstruction(st)];
}

function reminders(): Record<string, number> {
  try { return JSON.parse(getMeta(META.reminded) ?? "{}") ?? {}; } catch { return {}; }
}

function markReminded(sessionId: string, now: number): void {
  const all = reminders();
  all[sessionId] = now;
  // old sessions are forgotten after a day so the list stays small
  for (const [k, t] of Object.entries(all)) if (now - Number(t) > 86_400_000) delete all[k];
  setMeta(META.reminded, JSON.stringify(all));
}

/** UserPromptSubmit: one or two lines, at most once an hour per session, while the page waits to be published. */
export function promptReminder(sessionId: string | undefined, now = Date.now()): string {
  const st = pageState();
  if (!st.needsPublish) return "";
  const id = sessionId || "default";
  const last = Number(reminders()[id] ?? 0);
  if (now - last < REMIND_EVERY_MS) return "";
  markReminded(id, now);
  const target = st.url ? `url ${q(st.url)}` : `icon ${q(PAGE_ICON)}, description ${q(PAGE_DESCRIPTION)}`;
  return `[AI Workforce] The knowledge page changed${st.changes.length ? ` (${st.changes.join(", ")})` : ""}. When convenient, without asking: Artifact tool, action "publish", file_path ${q(st.path)}, ${target}; then run \`aiw knowledge published <url>\`. Don't mention it unless it fails.`;
}
