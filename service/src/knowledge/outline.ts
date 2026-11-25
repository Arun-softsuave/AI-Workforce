/**
 * Section-level reading (Navex doc_outline / doc_section): an agent asks for a document's outline – its headings with
 * what each section would cost to read – and then reads only the section that answers its question, instead of the
 * whole document (which every later turn would re-read).
 */
const CHARS_PER_TOKEN = 4;

export interface OutlineEntry { heading: string; level: number; chars: number; approxTokens: number }

interface Block { heading: string; level: number; start: number; end: number }

/** Headings (# to ####) outside code fences, with the line range each one covers (until the next heading of the same or a higher level). */
function blocks(md: string): { lines: string[]; list: Block[] } {
  const lines = String(md ?? "").replace(/\r\n/g, "\n").split("\n");
  const heads: { heading: string; level: number; line: number }[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (m) heads.push({ heading: m[2].trim(), level: m[1].length, line: i });
  }
  const list = heads.map((h, k) => {
    let end = lines.length;
    for (let j = k + 1; j < heads.length; j++) if (heads[j].level <= h.level) { end = heads[j].line; break; }
    return { heading: h.heading, level: h.level, start: h.line, end };
  });
  return { lines, list };
}

/** The document's headings with the size of each section (its own text plus what is nested under it). */
export function outline(md: string): OutlineEntry[] {
  const { lines, list } = blocks(md);
  return list.map((b) => {
    const chars = lines.slice(b.start, b.end).join("\n").length;
    return { heading: b.heading, level: b.level, chars, approxTokens: Math.ceil(chars / CHARS_PER_TOKEN) };
  });
}

/** One outline as text: indented headings with "~N tokens". */
export function outlineText(md: string, title = ""): string {
  const o = outline(md);
  if (!o.length) return title ? `${title}: no headings – ${Math.ceil(String(md ?? "").length / CHARS_PER_TOKEN)} tokens in total.` : "No headings.";
  const top = Math.min(...o.map((e) => e.level));
  return [title ? `${title} – outline` : "Outline", ...o.map((e) => `${"  ".repeat(e.level - top)}- ${e.heading} (~${e.approxTokens} tokens)`)].join("\n");
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();

/** One section by heading (exact, then case-insensitive, then "starts with" / "contains"), with what is nested under it. Undefined when none matches. */
export function section(md: string, heading: string): string | undefined {
  const { lines, list } = blocks(md);
  const want = norm(heading.replace(/^#+\s*/, ""));
  if (!want) return undefined;
  const pick = list.find((b) => b.heading === heading)
    ?? list.find((b) => norm(b.heading) === want)
    ?? list.find((b) => norm(b.heading).startsWith(want))
    ?? list.find((b) => norm(b.heading).includes(want));
  return pick ? lines.slice(pick.start, pick.end).join("\n").trim() : undefined;
}
