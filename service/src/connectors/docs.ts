import { httpJson, truncate } from "../core/util.js";
import { getSecret } from "../core/secrets.js";
import { hasMcpLogin, callMcp, listMcpTools, type McpService } from "./mcpOAuth.js";
import { figmaDesktopSummary } from "./figmaDesktop.js";
import { preferredFigmaMode } from "./registry.js";
import type { ConnectionTest } from "./types.js";

// ------------------------------------------------------------------ Notion

/** Notion's official MCP server: "Sign in with Notion" in the browser (OAuth, no integration token). */
export const NOTION_MCP: McpService = { id: "notion", label: "Notion", url: process.env.AIW_NOTION_MCP ?? "https://mcp.notion.com/mcp", store: "notion-oauth" };

/** Links to Notion pages in a ticket or document. */
export function notionLinksIn(text: string): string[] {
  return [...new Set((text.match(/https?:\/\/(?:www\.)?[\w-]*\.?notion\.(?:so|site)\/[^\s)>\]"']+/g) ?? []).map((u) => u.replace(/[.,;]+$/, "")))];
}

/** Which tool argument carries the page id/URL (Notion has renamed it before – read it from the tool's schema). */
async function fetchTool(): Promise<{ name: string; param: string }> {
  const tools = await listMcpTools(NOTION_MCP);
  const t = tools.find((x) => x.name === "notion-fetch") ?? tools.find((x) => /fetch/.test(x.name));
  if (!t) throw new Error("Notion's MCP server offers no fetch tool");
  return { name: t.name, param: t.params.find((p) => /^(id|url|page_?id|uri)$/i.test(p)) ?? t.params[0] ?? "id" };
}

/** Notion (read-only): page text for business context. Uses the browser sign-in; an integration token is the fallback. */
export async function notionPageText(pageIdOrUrl: string): Promise<string> {
  if (hasMcpLogin(NOTION_MCP)) {
    const f = await fetchTool();
    const r = await callMcp(NOTION_MCP, f.name, { [f.param]: pageIdOrUrl });
    const text = typeof r === "string" ? r : r?.text ?? r?.content ?? JSON.stringify(r);
    return truncate(String(text), 20_000);
  }
  const token = getSecret("notion.token");
  if (!token) throw new Error("Notion is not connected – run `aiw connect notion` to sign in");
  const pageId = /([0-9a-f]{32}|[0-9a-f-]{36})(?:[?#].*)?$/i.exec(pageIdOrUrl)?.[1] ?? pageIdOrUrl;
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": "2022-06-28" };
  const page = await httpJson(`https://api.notion.com/v1/pages/${pageId}`, { headers });
  const titleProp: any = Object.values(page.properties ?? {}).find((p: any) => p.type === "title");
  const title = (titleProp?.title ?? []).map((t: any) => t.plain_text).join("") || pageId;
  const blocks = await httpJson(`https://api.notion.com/v1/blocks/${pageId}/children?page_size=100`, { headers });
  const lines = (blocks.results ?? []).map((b: any) => {
    const rich = b[b.type]?.rich_text ?? [];
    const text = rich.map((t: any) => t.plain_text).join("");
    return b.type.startsWith("heading") ? `## ${text}` : b.type.includes("list_item") ? `- ${text}` : text;
  });
  return truncate(`# ${title}\n\n${lines.filter(Boolean).join("\n")}`, 20_000);
}

/** Who is signed in to Notion (for `aiw connections`). */
export async function notionAccount(): Promise<string> {
  const tools = await listMcpTools(NOTION_MCP);
  const self = tools.find((t) => t.name === "notion-get-self");
  if (self) {
    const r = await callMcp(NOTION_MCP, self.name, {});
    return r?.name ?? r?.user?.name ?? r?.email ?? "Notion user";
  }
  return `Notion (${tools.length} tools available)`;
}

export async function testNotion(token: string): Promise<ConnectionTest> {
  try {
    const r = await httpJson("https://api.notion.com/v1/users/me", { headers: { Authorization: `Bearer ${token}`, "Notion-Version": "2022-06-28" } });
    return { ok: true, account: r.name ?? r.bot?.owner?.type ?? "integration" };
  } catch (e: any) { return { ok: false, detail: e.message }; }
}

// ------------------------------------------------------------------ Figma

/**
 * Figma (read-only): pages, frames, components and styles for design review.
 * With a personal access token any file can be read by its key; without one, the Figma desktop app's MCP server
 * reads the file that is open in the app (no token, no sign-in).
 */
export async function figmaFileSummary(fileKey: string, nodeId?: string): Promise<string> {
  const token = getSecret("figma.token");
  // token first; the desktop app's MCP server when there is no token or you chose it (`aiw connect figma --desktop`)
  if (!token || preferredFigmaMode() === "desktop") return figmaDesktopSummary(nodeId);
  if (nodeId) return figmaNodeSummary(fileKey, nodeId, token);
  const f = await httpJson(`https://api.figma.com/v1/files/${fileKey}?depth=3`, { headers: { "X-Figma-Token": token } });
  const out: string[] = [`# Figma file: ${f.name} (last modified ${f.lastModified})`];
  for (const page of f.document?.children ?? []) {
    out.push(`## Page: ${page.name}`);
    for (const frame of (page.children ?? []).slice(0, 40)) {
      const kids = (frame.children ?? []).slice(0, 15).map((c: any) => `${c.type}:${c.name}`).join(", ");
      out.push(`- ${frame.type} "${frame.name}" ${kids ? `→ ${kids}` : ""}`);
    }
  }
  const comps = Object.values(f.components ?? {}).slice(0, 60).map((c: any) => c.name);
  if (comps.length) out.push(`## Components\n${comps.join(", ")}`);
  const styles = Object.values(f.styles ?? {}).slice(0, 60).map((s: any) => `${s.styleType}:${s.name}`);
  if (styles.length) out.push(`## Styles\n${styles.join(", ")}`);
  return truncate(out.join("\n"), 20_000);
}

/** One frame/node from a Figma link: its layer tree with names, sizes, text content, colours and auto-layout. */
async function figmaNodeSummary(fileKey: string, nodeId: string, token: string): Promise<string> {
  const r = await httpJson(`https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}&depth=6`, { headers: { "X-Figma-Token": token } });
  const doc = r.nodes?.[nodeId]?.document;
  if (!doc) throw new Error(`Figma node ${nodeId} not found in file ${fileKey}`);
  const hex = (c: any) => (c ? `#${[c.r, c.g, c.b].map((v: number) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}` : "");
  const lines: string[] = [`# Figma: ${r.name ?? fileKey} – ${doc.type} "${doc.name}" (node ${nodeId})`];
  const walk = (n: any, depth: number) => {
    if (lines.length > 250 || n.visible === false) return;
    const box = n.absoluteBoundingBox ? ` ${Math.round(n.absoluteBoundingBox.width)}×${Math.round(n.absoluteBoundingBox.height)}` : "";
    const fill = n.fills?.find((f: any) => f.type === "SOLID" && f.visible !== false)?.color;
    const layout = n.layoutMode ? ` layout=${n.layoutMode.toLowerCase()} gap=${n.itemSpacing ?? 0}` : "";
    const text = n.type === "TEXT" && n.characters ? ` "${truncate(n.characters.replace(/\s+/g, " "), 120)}"${n.style?.fontSize ? ` ${n.style.fontSize}px ${n.style.fontWeight ?? ""}` : ""}` : "";
    lines.push(`${"  ".repeat(depth)}- ${n.type} ${n.name}${box}${fill ? ` fill=${hex(fill)}` : ""}${layout}${text}`);
    for (const c of n.children ?? []) walk(c, depth + 1);
  };
  walk(doc, 0);
  return truncate(lines.join("\n"), 20_000);
}

/**
 * Frames (and sections) of a file whose NAME mentions a ticket key – e.g. "KAN-38, KAN-39, KAN-41 · Chat with Need
 * Summary". Teams often name frames after tickets, so a ticket without a link still finds its design. API-token mode
 * only (the desktop app has no file listing); [] otherwise.
 */
export async function figmaFramesFor(fileKey: string, ticketKey: string, http?: FigmaHttp): Promise<{ id: string; name: string; page: string }[]> {
  if (!ticketKey) return [];
  return framesNamedFor(await figmaFrameIndex(fileKey, http), ticketKey).map((x) => ({ id: x.id, name: x.name, page: x.page }));
}

/** A Figma read (JSON). Tests inject one; the default calls the REST API with the saved token. */
export type FigmaHttp = (url: string) => Promise<any>;

/** One frame-like node of a design file: where it sits (page › sections) and the sections above it. */
export interface FigmaFrameRef { id: string; name: string; page: string; path: string; type: string; ancestors: string[] }

/** Never old / discarded designs. */
const ARCHIVED = /\b(bin|trash|archive[ds]?|old|deprecated|unused|graveyard|scratch|sandbox|playground)\b|🗑/i;

/**
 * The frames, sections and components of a file. Sections can hold sections: they are opened level by level, up to 5
 * levels (only sections – never the layers inside frames). API-token mode only (the desktop app has no file listing).
 */
export async function figmaFrameIndex(fileKey: string, http?: FigmaHttp): Promise<FigmaFrameRef[]> {
  const token = getSecret("figma.token");
  if (!http && !token) return [];
  const get: FigmaHttp = http ?? ((url) => httpJson(url, { headers: { "X-Figma-Token": token! } }));
  const f = await get(`https://api.figma.com/v1/files/${fileKey}?depth=2`);
  const out: FigmaFrameRef[] = [];
  type Level = { node: any; page: string; path: string; ancestors: string[] };
  let level: Level[] = (f.document?.children ?? []).filter((p: any) => !ARCHIVED.test(p.name ?? "")).map((p: any) => ({ node: p, page: p.name, path: p.name, ancestors: [] }));
  for (let depth = 0; depth < 5 && level.length; depth++) {
    const sections: Omit<Level, "node">[] = [];
    const ids: string[] = [];
    for (const { node, page, path, ancestors } of level) {
      for (const c of node.children ?? []) {
        if (!["FRAME", "SECTION", "COMPONENT", "COMPONENT_SET", "GROUP"].includes(c.type) || ARCHIVED.test(c.name ?? "")) continue;
        const at = `${path} › ${c.name ?? ""}`;
        out.push({ id: c.id, name: c.name ?? "", page, path: at, type: c.type, ancestors });
        if (c.type === "SECTION") { sections.push({ page, path: at, ancestors: [...ancestors, c.id] }); ids.push(c.id); }
      }
    }
    if (!ids.length) break;
    const next: Level[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const r = await get(`https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(batch.join(","))}&depth=1`);
      batch.forEach((id, j) => { const doc = r.nodes?.[id]?.document; if (doc) next.push({ node: doc, ...sections[i + j] }); });
    }
    level = next;
  }
  return out;
}

/** Frames whose name mentions the ticket key as a whole word (a section named after the key stands for what is inside). */
export function framesNamedFor(index: FigmaFrameRef[], ticketKey: string): FigmaFrameRef[] {
  if (!ticketKey) return [];
  const re = new RegExp(`(^|[^A-Za-z0-9])${ticketKey.replace(/[^A-Za-z0-9-]/g, "")}(?![0-9])`, "i");
  const hits = index.filter((x) => re.test(x.name));
  const ids = new Set(hits.map((x) => x.id));
  return hits.filter((x) => !x.ancestors.some((a) => ids.has(a)));
}

/** Words that say nothing about which screen is meant (English filler and ticket / design jargon). */
const STOPWORDS = new Set(("the and for with from that this into when then than have has had are was were will would should could can not but all any each " +
  "its our your their there here what which who how why where also only just more most some such very via per new add adds added make makes show shows " +
  "user users page pages screen screens view frame frames section design ticket story task feature update updates change changes fix bug use using able " +
  "need needs want copy final draft wip version mobile desktop web app").split(" "));

/** The words of a text that can tell screens apart: lower case, no punctuation, no filler, no 1–2 letter words or numbers. */
export function significantWords(text: string): Set<string> {
  const plain = String(text ?? "").replace(/\b[A-Z][A-Z0-9]+-\d+\b/g, " ").toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s]+/g, " ");
  const out = new Set<string>();
  for (const w of plain.split(/\s+/)) {
    if (w.length < 3 || STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
    // plural and singular are one word ("replies" / "reply", "chips" / "chip")
    out.add(w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  }
  return out;
}

/**
 * 21 Nov: frames were found only when their name carried the ticket key, so on three real tickets the design check was
 * skipped. Each frame is now scored by the significant words its name (and its page / sections' names) shares with the
 * ticket title, summary and the screens the ticket mentions. Best first; frames that share nothing are left out.
 */
export function scoreFrames(index: FigmaFrameRef[], ticketText: string, max = 10): (FigmaFrameRef & { score: number; shared: string[] })[] {
  const want = significantWords(ticketText);
  if (!want.size) return [];
  return index.filter((x) => x.type !== "SECTION").map((x) => {
    const own = significantWords(x.name);
    const around = significantWords(x.path);
    const shared = [...want].filter((w) => around.has(w));
    // a word in the frame's own name counts more than one only in its page or section; a short name is more specific
    const score = shared.reduce((n, w) => n + (own.has(w) ? 1 : 0.5), 0) + (shared.length ? shared.length / (own.size + 2) / 10 : 0);
    return { ...x, score: Math.round(score * 1000) / 1000, shared };
  }).filter((x) => x.shared.length)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, max);
}

export function figmaKeyFromText(text: string): string | undefined {
  return /figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]{10,})/.exec(text)?.[1];
}

export async function testFigma(token: string): Promise<ConnectionTest> {
  try {
    const r = await httpJson("https://api.figma.com/v1/me", { headers: { "X-Figma-Token": token } });
    return { ok: true, account: r.handle ?? r.email };
  } catch (e: any) { return { ok: false, detail: e.message }; }
}
