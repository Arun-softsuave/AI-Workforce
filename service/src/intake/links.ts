import { clients, isConnected, connectionMeta } from "../connectors/registry.js";
import { figmaKeyFromText, notionPageText, figmaFrameIndex, type FigmaFrameRef } from "../connectors/docs.js";
import { v37On } from "../core/config.js";
import { figmaNodeFromText } from "../connectors/figmaDesktop.js";
import { framePointer, figmaReady, getFrame, fileVersion, type FramePointer, type FigmaDeps } from "../knowledge/figma.js";
import { jiraLinkKeys, keysIn, knownPrefixes } from "../conductor/find.js";
import { safeFetchText, PageRefused, type SafeFetchDeps } from "../core/safeFetch.js";
import { truncate } from "../core/util.js";
import { getMeta } from "../core/db.js";
import { logger } from "../core/log.js";

/**
 * 21 Nov – links you send in Teams are opened and used.
 *
 * 1. parseLinkMessage(text): code only, no model. Finds every link and the tickets, and which link belongs to which
 *    ticket from the layout: a block is a header line ("FR047"), a blank line or a new Jira ticket link; a Figma link
 *    belongs to its block's ticket; "UI not available" / "N/A" / "no design" next to a Figma label means "no design on
 *    purpose". A single ticket gets every link of the message.
 * 2. resolveLinks(plan): opens each link through the connected account of its tool (Jira, Figma, Notion, GitHub,
 *    Confluence) or, for anything else, as a public page (core/safeFetch.ts – never the local network).
 * Everything read is data for the agents (wrapped as untrusted where it is used), never orders.
 */

export type LinkKind = "jira" | "jira-board" | "figma" | "notion" | "confluence" | "github-pr" | "web";

export interface LinkRef {
  url: string;
  kind: LinkKind;
  /** jira: the ticket key */
  key?: string;
  /** figma: file key + node id ("950:5717") */
  fileKey?: string;
  nodeId?: string;
}

export interface ResolvedLink extends LinkRef {
  ok: boolean;
  /** Short name: ticket title, frame name, page title. */
  title?: string;
  /** What was read (text for the agents; cut). */
  text?: string;
  /** Which connected account / route read it. */
  via?: string;
  /** Why it could not be read (plain words). */
  error?: string;
  /** figma: the frame pointer (also when it could not be read now – the link itself names the frame). */
  frame?: FramePointer;
  /** figma (3.7): a section's every frame – all become the ticket's frame pointers */
  frames?: FramePointer[];
  /** jira: the ticket's assignee name, when it is someone else's. */
  assignee?: string;
  assigneeId?: string;
}

export interface TicketLinks {
  key: string;
  /** The header line of the block ("FR047"), when there is one. */
  label?: string;
  links: LinkRef[];
  /** "Figma Link - UI not available": no design on purpose. */
  noDesign: boolean;
}

export interface LinkPlan {
  tickets: TicketLinks[];
  /** Links that belong to no ticket. */
  loose: LinkRef[];
  /** Every link in the message (Teams message links excluded). */
  all: LinkRef[];
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;
/** Teams message links are handled by the chat itself (B3), never read here. */
const SKIP_HOST = /(^|\.)teams\.microsoft\.com$|(^|\.)teams\.live\.com$/i;
const NO_DESIGN = /\b(not available|unavailable|n\/?a|no ui|no design|none|not applicable|not needed|tbd|backend only|no screen)\b/i;
const DESIGN_LABEL = /\b(figma|design|ui|ux|screen|mock-?up|prototype)\b/i;

/** Every URL in the text, in order, without repeats (trailing punctuation removed). */
export function urlsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text ?? "").matchAll(URL_RE)) {
    const u = m[0].replace(/[.,;:!?]+$/, "");
    try { if (SKIP_HOST.test(new URL(u).hostname)) continue; } catch { continue; }
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

/** What a link points at. */
export function classifyLink(url: string): LinkRef {
  let u: URL | undefined;
  try { u = new URL(url); } catch { /* kept as web */ }
  const host = u?.hostname.toLowerCase() ?? "";
  if (/(^|\.)figma\.com$/.test(host) && figmaKeyFromText(url)) return { url, kind: "figma", fileKey: figmaKeyFromText(url), nodeId: figmaNodeFromText(url) };
  if (/\.atlassian\.net$|(^|\.)jira\./.test(host)) {
    if (/\/wiki\//.test(u?.pathname ?? "")) return { url, kind: "confluence" };
    const key = jiraLinkKeys(url)[0];
    return key ? { url, kind: "jira", key } : { url, kind: "jira-board" };
  }
  if (/(^|\.)notion\.(so|site)$/.test(host)) return { url, kind: "notion" };
  if (/(^|\.)github\.com$/.test(host) && /\/pull\/\d+/.test(u?.pathname ?? "")) return { url, kind: "github-pr" };
  return { url, kind: "web" };
}

/** A short header line that names a block ("FR047", "FR-36", "Story 3:"), not a sentence. */
function isHeader(line: string): boolean {
  const s = line.trim().replace(/[:\-–]+$/, "").trim();
  // a typed ticket key ("KAN-79") is a ticket, not a header
  if (!s || s.length > 24 || /https?:\/\//i.test(s) || projectKeys(s).length) return false;
  return /^[A-Za-z]{1,10}[\s-]?\d{1,6}[A-Za-z]?$|^(story|ticket|item|task|feature|req|requirement)\s*#?\d+$/i.test(s);
}

/** Ticket keys a line names outside its links (keys inside Jira links are read from the links). */
function lineKeys(line: string): string[] {
  return projectKeys(line.replace(URL_RE, " "));
}

/** Keys of the configured Jira projects only ("FR-36" as a header is not a ticket here). */
function projectKeys(text: string): string[] {
  const known = knownPrefixes();
  return keysIn(text).filter((k) => known.has(k.split("-")[0].toUpperCase()));
}

/**
 * The message as tickets with their links (code only). Returns tickets in the order written.
 * Keys come from Jira links (…/browse/KEY, ?selectedIssue=KEY) and from keys typed in the text.
 */
export function parseLinkMessage(text: string): LinkPlan {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  type Block = { label?: string; keys: string[]; links: LinkRef[]; noDesign: boolean };
  const blocks: Block[] = [];
  let cur: Block = { keys: [], links: [], noDesign: false };
  const close = () => { if (cur.keys.length || cur.links.length || cur.noDesign) blocks.push(cur); cur = { keys: [], links: [], noDesign: false }; };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { close(); continue; }
    if (isHeader(line) && (cur.keys.length || cur.links.length)) close();
    if (isHeader(line)) { cur.label = line.replace(/[:\-–]+$/, "").trim(); continue; }
    const links = urlsIn(line).map(classifyLink);
    const jiraKeys = links.filter((l) => l.kind === "jira").map((l) => l.key!);
    const typed = lineKeys(line).filter((k) => !jiraKeys.includes(k));
    const keys = [...new Set([...jiraKeys, ...typed])];
    // a new ticket while this block already has one: a new block (a list without blank lines or headers)
    if (keys.length && cur.keys.length && !keys.every((k) => cur.keys.includes(k))) close();
    // several keys on one line and nothing else ("start KAN-1 KAN-2 KAN-3"): one block each
    if (keys.length > 1 && !links.some((l) => l.kind !== "jira")) {
      for (const k of keys) { if (cur.keys.length) close(); cur.keys.push(k); }
      cur.links.push(...links);
      close();
      continue;
    }
    for (const k of keys) if (!cur.keys.includes(k)) cur.keys.push(k);
    cur.links.push(...links);
    if (!links.some((l) => l.kind === "figma") && DESIGN_LABEL.test(line) && NO_DESIGN.test(line.replace(URL_RE, " "))) cur.noDesign = true;
  }
  close();
  const all: LinkRef[] = [];
  for (const u of urlsIn(text)) all.push(classifyLink(u));
  const tickets: TicketLinks[] = [];
  const loose: LinkRef[] = [];
  for (const b of blocks) {
    if (!b.keys.length) { loose.push(...b.links.filter((l) => l.kind !== "jira")); continue; }
    const [first, ...rest] = b.keys;
    const mine = (k: string) => tickets.find((t) => t.key === k);
    const t = mine(first) ?? (tickets.push({ key: first, label: b.label, links: [], noDesign: false }), tickets[tickets.length - 1]);
    for (const l of b.links) if (!(l.kind === "jira" && l.key !== first) && !t.links.some((x) => x.url === l.url)) t.links.push(l);
    t.noDesign = t.noDesign || b.noDesign;
    for (const k of rest) if (!mine(k)) tickets.push({ key: k, links: [], noDesign: false });
  }
  // one ticket in the whole message: every link is about it
  if (tickets.length === 1 && loose.length) { for (const l of loose) if (!tickets[0].links.some((x) => x.url === l.url)) tickets[0].links.push(l); loose.length = 0; }
  return { tickets, loose, all };
}

// ------------------------------------------------------------------ reading the links

export interface ResolveDeps { figma?: FigmaDeps; web?: SafeFetchDeps; timeoutMs?: number }

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} took too long`)), ms).unref?.())]);

/** Open one link through its connector (or as a public page). Never throws: a failure is `ok:false` with the reason. */
export async function resolveLink(l: LinkRef, deps: ResolveDeps = {}): Promise<ResolvedLink> {
  const ms = deps.timeoutMs ?? 25_000;
  try {
    return await withTimeout(readLink(l, deps), ms, "reading it");
  } catch (e: any) {
    const base: ResolvedLink = { ...l, ok: false, error: truncate(String(e?.message ?? e), 200) };
    if (l.kind === "figma" && l.fileKey && l.nodeId) base.frame = framePointer(`Frame ${l.nodeId} you sent`, l.nodeId, l.fileKey);
    return base;
  }
}

async function readLink(l: LinkRef, deps: ResolveDeps): Promise<ResolvedLink> {
  switch (l.kind) {
    case "jira": {
      const jira = clients.jira();
      if (!jira) return { ...l, ok: false, error: "Jira isn't connected – run `aiw connect jira`" };
      const i = await jira.getIssue(l.key!);
      if (!i) return { ...l, ok: false, error: `Jira has no ticket ${l.key} (or the connected account can't see it)` };
      const me = getMeta("jira.accountId");
      const someoneElse = i.assignee && me && i.assignee !== me;
      return { ...l, ok: true, title: i.title, text: truncate(`${i.title}\n\n${i.description ?? ""}`, 6000), via: "Jira (connected account)",
        ...(someoneElse ? { assignee: i.assigneeName ?? "someone else", assigneeId: i.assignee } : {}) };
    }
    case "jira-board":
      return { ...l, ok: false, error: "a Jira board or filter link without a ticket in it – send the ticket link (…/browse/KAN-1)" };
    case "figma": {
      if (!figmaReady(deps.figma)) {
        const frame = l.nodeId ? framePointer(`Frame ${l.nodeId} you sent`, l.nodeId, l.fileKey!) : undefined;
        return { ...l, ok: false, frame, error: "Figma isn't connected with a token – run `aiw connect figma`; the frame is kept and read once it is" };
      }
      if (!l.nodeId) {
        const v = await fileVersion(l.fileKey!, deps.figma);
        // 3.7 (G-36): a whole file – its frames are listed so the right one is CHOSEN (by you when unclear), never guessed
        const index = v37On("figmaFull") ? await figmaFrameIndex(l.fileKey!).catch(() => []) : [];
        const list = index.filter((x) => x.type !== "SECTION").map((x) => `- ${x.path} (node ${x.id})`);
        return { ...l, ok: true, title: v.name ? `Figma file "${v.name}" (no frame in the link)` : "Figma file (no frame in the link)", via: "Figma (connected token)",
          text: `A whole Figma file was linked, not one frame: ${l.url}${list.length ? `\nIts ${list.length} frames (choose by the ticket; ask the user when none clearly fits or the subject differs):\n${list.join("\n")}` : ""}` };
      }
      const f = await getFrame(l.fileKey!, l.nodeId, "values", deps.figma);
      // 3.7 (G-01 / G-36): a section (or a frame holding screens) is every frame inside it – each read whole, each a pointer
      const inner = v37On("figmaFull") && /^(SECTION|CANVAS|GROUP)$/.test(f.type) ? await sectionFrames(l.fileKey!, f.nodeId, undefined, f.type === "CANVAS" ? f.name : undefined).catch(() => []) : [];
      if (inner.length) {
        const parts: string[] = [], frames: FramePointer[] = [];
        for (const x of inner) {
          frames.push(framePointer(x.name, x.id, l.fileKey!));
          try { const g = await getFrame(l.fileKey!, x.id, "visual", deps.figma); parts.push(`${g.text}${g.image ? `\n(image: ${g.image})` : ""}`); }
          catch (e: any) { parts.push(`# Figma frame "${x.name}" (${x.id}) – NOT read: ${truncate(String(e?.message ?? e), 160)}`); }
        }
        return { ...l, ok: true, title: `${f.name} (${inner.length} frames)`, via: "Figma (connected token)", frame: frames[0], frames,
          text: `Figma section "${f.name}" holds ${inner.length} frames – every one is part of the design:\n${inner.map((x) => `- ${x.path} (node ${x.id})`).join("\n")}\n\n${parts.join("\n\n")}` };
      }
      const full = v37On("figmaFull");
      if (full) { try { await getFrame(l.fileKey!, l.nodeId, "visual", deps.figma); } catch { /* the image is a bonus (G-03) */ } }
      return { ...l, ok: true, title: f.name, text: full ? f.text : truncate(f.text, 8000), via: "Figma (connected token)", frame: framePointer(f.name, f.nodeId, f.fileKey) };
    }
    case "notion": {
      if (!isConnected("notion")) return { ...l, ok: false, error: "Notion isn't connected – run `aiw connect notion`" };
      const text = await notionPageText(l.url);
      return { ...l, ok: true, title: firstLine(text) || "Notion page", text: truncate(text, 12000), via: "Notion (connected account)" };
    }
    case "confluence": return readConfluence(l);
    case "github-pr": {
      const gh = clients.github();
      const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(l.url);
      if (!gh?.getPr || !m) return { ...l, ok: false, error: "GitHub isn't connected – run `aiw connect github`" };
      const pr = await gh.getPr(m[1], Number(m[2]));
      return { ...l, ok: true, title: `PR #${m[2]}: ${(pr as any).title ?? ""}`.trim(), text: truncate(`${(pr as any).title ?? ""}\n\n${(pr as any).body ?? ""}`, 6000), via: "GitHub (connected account)" };
    }
    default: {
      try {
        const p = await safeFetchText(l.url, deps.web);
        if (!p.text.trim()) return { ...l, ok: false, error: "the page has no readable text (it may need a browser or a sign-in)" };
        return { ...l, ok: true, title: p.title || new URL(p.url).hostname, text: truncate(p.text, 12000) + (p.truncated ? "\n…[the rest of the page was not read]" : ""), via: "public web page" };
      } catch (e: any) {
        const why = e instanceof PageRefused ? e.message : String(e?.message ?? e);
        const hint = /private/.test(why) ? " – share it publicly, connect its tool, or send it as a PDF in Teams" : "";
        return { ...l, ok: false, error: `${why}${hint}` };
      }
    }
  }
}

async function readConfluence(l: LinkRef): Promise<ResolvedLink> {
  const pageId = /\/pages\/(\d+)/.exec(l.url)?.[1];
  const { hasAtlassianLogin, listAtlassianTools, callAtlassian } = await import("../connectors/atlassianMcp.js");
  const cloudId = connectionMeta("jira")?.cloudId;
  if (!pageId || !hasAtlassianLogin() || !cloudId) return { ...l, ok: false, error: "Confluence pages are read through the Atlassian sign-in – run `aiw connect jira` and choose the Atlassian login" };
  const tools = await listAtlassianTools();
  const tool = tools.find((t) => /^getConfluencePage$/i.test(t)) ?? tools.find((t) => /confluence.*page/i.test(t) && /^get/i.test(t));
  if (!tool) return { ...l, ok: false, error: "the Atlassian sign-in has no Confluence access" };
  const r = await callAtlassian(tool, { cloudId, pageId, contentFormat: "markdown" });
  const text = typeof r === "string" ? r : String(r?.body ?? r?.content ?? JSON.stringify(r ?? ""));
  return { ...l, ok: true, title: r?.title ?? (firstLine(text) || "Confluence page"), text: truncate(text, 12000), via: "Confluence (Atlassian sign-in)" };
}

const firstLine = (s: string) => (String(s ?? "").split("\n").map((x) => x.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "").slice(0, 100);

/** Open every link of the plan at once (each with its own timeout). Keyed by URL. */
export async function resolveLinks(links: LinkRef[], deps: ResolveDeps = {}): Promise<Map<string, ResolvedLink>> {
  const unique = links.filter((l, i) => links.findIndex((x) => x.url === l.url) === i).slice(0, 20);
  const out = new Map<string, ResolvedLink>();
  const results = await Promise.all(unique.map((l) => resolveLink(l, deps)));
  for (const r of results) {
    out.set(r.url, r);
    if (!r.ok) logger.info("link not read", { kind: r.kind, error: r.error });
  }
  return out;
}

/** One line for the chat: what a link is and whether it was read. */
export function linkLine(r: ResolvedLink): string {
  const what = r.kind === "figma" ? "Figma" : r.kind === "notion" ? "Notion" : r.kind === "confluence" ? "Confluence" : r.kind === "github-pr" ? "GitHub" : r.kind.startsWith("jira") ? "Jira" : "Page";
  return r.ok ? `${what}: ${truncate(r.title ?? r.url, 70)} ✅` : `${what}: ⚠️ ${truncate(r.error ?? "could not read it", 160)}`;
}

/**
 * 3.7 (G-01 / G-36): the frames inside a section (any depth of sections), from the file's frame index – never the
 * first few by layer order. Sections themselves are not frames.
 */
export async function sectionFrames(fileKey: string, sectionId: string, index?: FigmaFrameRef[], page?: string): Promise<FigmaFrameRef[]> {
  const all = index ?? await figmaFrameIndex(fileKey);
  return all.filter((x) => x.type !== "SECTION" && (x.ancestors.includes(sectionId) || (!!page && x.page === page && !x.ancestors.length)));
}
