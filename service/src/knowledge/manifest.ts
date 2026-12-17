/**
 * 3.7 (G-06) – the context manifest: every source the lead's brief draws on, and whether it was given in FULL,
 * SUMMARISED (shortened / titles only) or NOT GIVEN – with how to read the rest. Before 3.7 each cap was silent, so the
 * lead could not know what it hadn't seen. Data only; the lead decides what to read (skill aiw-research §2).
 */
import type { Task } from "../engine/tasks.js";

export type Coverage = "full" | "summarised" | "cut" | "not given";
export interface ManifestLine { source: string; coverage: Coverage; how?: string }

export interface ManifestInput {
  /** ticketText(t) without a cap, and the text the brief actually holds */
  ticketFull: string; ticketShown: string;
  frames: number; productDocs: string[];
  leadDocsCut?: boolean;
}

export function contextManifest(t: Pick<Task, "data">, inp: ManifestInput): ManifestLine[] {
  const k = t.data?.ticket ?? {};
  const out: ManifestLine[] = [];
  out.push(inp.ticketShown.length + 50 < inp.ticketFull.length
    ? { source: `ticket text (${inp.ticketFull.length} chars)`, coverage: "cut", how: `shortened to ~${inp.ticketShown.length} chars (description first) – read it whole with the ticket lookup` }
    : { source: "ticket text", coverage: "full" });
  const comments = Array.isArray(k.comments) ? k.comments : [];
  const longComments = comments.filter((c: any) => String(c?.body ?? "").length > 600).length;
  if (comments.length) out.push({ source: `${comments.length} ticket comment(s)`, coverage: longComments ? "summarised" : "full", ...(longComments ? { how: `${longComments} shortened to 600 chars – ticket lookup` } : {}) });
  if (k.parent?.description && String(k.parent.description).length > 1500) out.push({ source: `epic ${k.parentKey ?? ""} goal`, coverage: "summarised", how: `jira_get_issue("${k.parentKey ?? ""}")` });
  else if (k.parentKey) out.push({ source: `parent ${k.parentKey}`, coverage: k.parent?.description ? "full" : "not given", ...(k.parent?.description ? {} : { how: `jira_get_issue("${k.parentKey}")` }) });
  for (const l of Array.isArray(k.linkedIssues) ? k.linkedIssues : []) out.push({ source: `linked ${l.key} (${l.how ?? "relates to"})`, coverage: "summarised", how: `title only – jira_get_issue("${l.key}")` });
  const att = Array.isArray(k.attachments) ? k.attachments : [];
  if (att.length) out.push({ source: `${att.length} attachment(s)`, coverage: "not given", how: "names only – images and files are not in the brief; ask_user if one matters" });
  if (t.data?.leadDocs) out.push({ source: "documents linked from the ticket", coverage: inp.leadDocsCut ? "cut" : "full", ...(inp.leadDocsCut ? { how: "the rest is in the file named at the cut" } : {}) });
  if (inp.frames) out.push({ source: `${inp.frames} Figma frame(s)`, coverage: "not given", how: "pointers only – read each with the figma lookup tool (exact values + image)" });
  for (const d of inp.productDocs) out.push({ source: `product document "${d}"`, coverage: "not given", how: "prd(<requirement id or topic>)" });
  return out;
}

export function manifestBlock(lines: ManifestLine[]): string {
  if (!lines.length) return "";
  return `## What this brief contains (context manifest – read what is cut or not given when it matters)\n${lines.map((l) => `- ${l.source}: ${l.coverage.toUpperCase()}${l.how ? ` – ${l.how}` : ""}`).join("\n")}`;
}
