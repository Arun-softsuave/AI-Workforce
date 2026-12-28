/**
 * 3.8 (A2): every source the ticket points to must be read – or skipped with a reason the user sees – before the plan is
 * sent. Extends 3.7's research gate (linked tickets, requirement ids) with the Figma frames and the other repositories'
 * instruction files. Data only: the list comes from the ticket, never from project names.
 */
import fs from "node:fs";
import path from "node:path";
import { getTask, partsOf, type Task } from "./tasks.js";
import { v38On } from "../core/config.js";
import { eventsOf } from "./sessionEvents.js";
import { inputsOf, inputWasRead, sourceId, type UserInput } from "./userInputs.js";

export interface RequiredSource { id: string; kind: "ticket" | "requirement" | "figma" | "instructions" | "user_input"; label: string; how: string }

const norm = (s: string) => s.toLowerCase().replace(/\\/g, "/").replace(/[-_\s:]+/g, "");

/** The sources this ticket needs read before planning. */
export async function requiredSources(lead: Task): Promise<RequiredSource[]> {
  const out: RequiredSource[] = [];
  // 3.9 (T5): what the owner sent in Teams comes first (a note is in the brief word for word – not a source to open)
  try {
    const { v39On } = await import("../core/config.js");
    if (v39On("brief")) {
      const UI = await import("./userInputs.js");
      for (const i of UI.inputsOf(lead)) if (i.kind !== "text_note") out.push({ id: UI.sourceId(i), kind: "user_input", label: `your ${UI.labelOf(i)} (from Teams)`, how: UI.howToOpen(i) });
    }
  } catch { /* no inputs */ }
  try {
    const R = await import("../knowledge/research.js");
    for (const n of R.researchNeeds(lead.data, lead.project_id))
      out.push(n.kind === "ticket"
        ? { id: `ticket:${n.id}`, kind: "ticket", label: `${n.id} (${n.why})`, how: `jira_get_issue("${n.id}")` }
        : { id: `requirement:${n.id}`, kind: "requirement", label: `${n.id} (product document)`, how: `prd("${n.id}")` });
  } catch { /* no research data */ }
  try {
    const { itemFramePointers } = await import("../knowledge/figma.js");
    for (const f of itemFramePointers(lead)) if (!out.some((o) => o.kind === "user_input" && o.how.includes(`"${f.nodeId}"`))) out.push({ id: `figma:${f.nodeId}`, kind: "figma", label: `Figma frame "${f.name}" (${f.nodeId})`, how: `figma(frame: "${f.nodeId}")` });
  } catch { /* no Figma */ }
  for (const p of partsOf(lead.id).slice(1)) {
    if (!p.worktree) continue;
    for (const f of ["CLAUDE.md", "AGENTS.md", path.join(".claude", "CLAUDE.md")]) {
      const file = path.join(p.worktree, f);
      try { if (fs.existsSync(file)) out.push({ id: `file:${file.replace(/\\/g, "/").toLowerCase()}`, kind: "instructions", label: `${p.project_id}: ${f}`, how: `Read ${file}` }); } catch { /* skip */ }
    }
  }
  return out;
}

/** Is one source read, judged from the item's recorded lookups and the session's audit? */
export function wasRead(src: RequiredSource, lookups: string[], readRefs: string[], lead?: Task): boolean {
  if (src.kind === "user_input") {
    const i = lead ? userInputOf(lead, src.id) : undefined;
    return !!i && inputWasRead(i, lookups, readRefs);
  }
  if (src.kind === "instructions") return readRefs.some((r) => norm(r) === norm(src.id));
  const id = norm(src.id.replace(/^[a-z]+:/, ""));
  if (src.kind === "ticket") return lookups.some((l) => /^(jira_get_issue|ticket|jira_search):/.test(l) && norm(l).includes(id));
  if (src.kind === "requirement") return lookups.some((l) => /^(prd|doc_get_page|doc_section|ask):/.test(l) && norm(l).includes(id));
  if (src.kind === "figma") return lookups.some((l) => /^(figma|figma_get_design):/.test(l) && norm(l).includes(id));
  return false;
}

/** Sources neither read nor skipped. */
export async function unreadSources(itemId: string): Promise<RequiredSource[]> {
  const lead = getTask(itemId);
  if (!lead) return [];
  const lookups: string[] = Array.isArray(lead.data.lookups) ? lead.data.lookups : [];
  const readRefs = eventsOf(itemId, "source_read").map((e) => e.ref ?? "");
  const skipped = new Set(eventsOf(itemId, "source_skip").map((e) => norm(e.ref ?? "")));
  return (await requiredSources(lead)).filter((s) => !skipped.has(norm(s.id)) && !wasRead(s, lookups, readRefs, lead));
}

// 3.9 (T5): matching a user input by its kind (Figma by file + node, a folder when any file inside was read, …)
function userInputOf(lead: Task, id: string): UserInput | undefined { return inputsOf(lead).find((i) => sourceId(i) === id); }

/** The gate for request_plan_approval: refusal text, or undefined. */
export async function sourceGate(itemId: string): Promise<string | undefined> {
  if (!v38On("sourceGate")) return undefined;
  const miss = await unreadSources(itemId);
  if (!miss.length) return undefined;
  return `Not sent: ${miss.length} required source${miss.length === 1 ? " is" : "s are"} not read yet (skill aiw-research):\n${miss.map((m) => `- ${m.label} → ${m.how}  [id ${m.id}]`).join("\n")}\nRead each and put what it says in the design document and the ticket map. One you cannot use: source_skip with its id and why (the user sees the reason in the plan). Then request_plan_approval again.`;
}

/** The skipped sources and why – for the plan message and the report. */
export function skippedSources(itemId: string): { id: string; why: string }[] {
  return eventsOf(itemId, "source_skip").map((e) => ({ id: e.ref ?? "", why: e.detail ?? "" }));
}

/** The "Required sources" block of the first brief. */
export async function requiredSourcesBlock(lead: Task): Promise<string> {
  if (!v38On("sourceGate")) return "";
  const list = await requiredSources(lead);
  if (!list.length) return "";
  return `## Required sources (read each before the plan – the plan is refused until each is read or skipped with source_skip)\n${list.map((s) => `- ${s.label} → ${s.how}`).join("\n")}`;
}
