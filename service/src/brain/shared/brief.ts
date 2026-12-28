/**
 * 3.9 Shared Brain (M8): "What the team decided" in a ticket brief – the cached team notes that match the ticket's
 * words, newest first, each with who said it and where; open (not agreed) notes are labelled. Held to a token budget
 * (workflow.v39.brainBriefTokens, default 400) with the same token estimate the brief budget uses.
 */
import { v39On, v39Num } from "../../core/config.js";
import { estTokens } from "../../engine/sessionEvents.js";
import { searchCache } from "./cache.js";
import { tokens } from "./notes.js";

const STOP = new Set(("the and for with that this from are was were will should must have has not but you your our can all any " +
  "into when then than there their what which who how why use used using also only more most such each other new add page user users " +
  "able need needs make made like just very some them they its it's been being does done get set").split(" "));

export const TEAM_HEADING = "### What the team decided (shared brain)";

export function teamBlock(projectId: string, ticketText: string, budgetTokens = v39Num("brainBriefTokens", 400)): string {
  if (!v39On("brainTickets") || !ticketText.trim()) return "";
  const words = tokens(ticketText.slice(0, 4000)).filter((w) => w.length > 2 && !STOP.has(w));
  if (!words.length) return "";
  const notes = searchCache(projectId, [...new Set(words)].join(" "), { limit: 12 }).filter((n) => (n.score ?? 0) >= 2);   // at least one exact word in common
  if (!notes.length) return "";
  const lines: string[] = [TEAM_HEADING];
  let used = estTokens(TEAM_HEADING);
  let shown = 0;
  for (const n of notes) {
    const line = `- ${n.claim}${n.status === "open" ? " (not agreed)" : ""} – ${n.said_by || "team"}, ${String(n.said_at ?? "").slice(0, 10)}, ${n.source}${n.source_ref ? ` ${String(n.source_ref).slice(0, 80)}` : ""} [${n.id}]`;
    const t = estTokens(line);
    if (used + t > budgetTokens) break;
    lines.push(line); used += t; shown++;
  }
  if (!shown) return "";
  if (notes.length > shown) lines.push(`- … ${notes.length - shown} more: brain_search`);
  lines.push("Follow these unless the ticket says otherwise; a \"(not agreed)\" note is still open – ask before relying on it.");
  return lines.join("\n");
}
