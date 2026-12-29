/**
 * 3.7 (G-04, G-05, G-26) – the research a plan needs, proven from what the session actually looked up.
 *
 * The lead (Claude, skill aiw-research) decides HOW to research. Code only keeps a record of the lookups each item's
 * agents made (tool + key) and, before the plan goes to the user, names what the ticket points to that nobody opened:
 * linked / parent tickets, and requirement ids (e.g. "FR-212") of the project's product documents. Data only – no
 * project names; ids and links come from the ticket itself.
 */
import { getTask, mergeData } from "../engine/tasks.js";
import { idPhrases } from "../brain/index.js";
import * as Knowledge from "../brain/shared/knowledge.js";
import { knownPrefixes } from "../conductor/find.js";
import { getProject } from "../core/config.js";

const MAX_RECORDED = 300;

/** One lookup an item's agent made ("jira_get_issue:KAN-145", "prd:fr 212 reviewer edits"). Never throws. */
export function recordLookup(itemId: string | undefined, tool: string, args: any): void {
  if (!itemId) return;
  try {
    const t = getTask(itemId);
    if (!t) return;
    const key = String(args?.key ?? args?.ticket ?? args?.query ?? args?.q ?? args?.frame ?? args?.url ?? args?.heading ?? args?.page ?? args?.path ?? args?.symbol ?? "").trim().slice(0, 160);
    const entry = `${tool}:${key}`.toLowerCase();
    const have: string[] = Array.isArray(t.data.lookups) ? t.data.lookups : [];
    if (have.includes(entry)) return;
    mergeData(itemId, { lookups: [...have, entry].slice(-MAX_RECORDED) });
  } catch { /* recording never breaks a lookup */ }
}

export interface ResearchNeed { kind: "ticket" | "requirement"; id: string; why: string }

/** What the ticket points to: linked / parent tickets and product-document requirement ids (not Jira keys). */
export function researchNeeds(data: Record<string, any>, projectId?: string): ResearchNeed[] {
  const tk = data?.ticket ?? {};
  const out: ResearchNeed[] = [];
  const add = (n: ResearchNeed) => { if (!out.some((x) => x.kind === n.kind && x.id.toLowerCase() === n.id.toLowerCase())) out.push(n); };
  for (const l of Array.isArray(tk.linkedIssues) ? tk.linkedIssues : []) if (l?.key) add({ kind: "ticket", id: String(l.key), why: `linked ticket (${l.how ?? "relates to"})` });
  if (tk.parentKey) add({ kind: "ticket", id: String(tk.parentKey), why: "parent / epic" });
  const project = projectId ? getProject(projectId) : undefined;
  const hasDocs = !!project && Knowledge.documents(project.id).length > 0;
  if (hasDocs) {
    const jira = knownPrefixes();
    const ac = tk.acceptanceCriteria ?? tk.criteria ?? "";
    const text = `${tk.title ?? ""}\n${tk.description ?? data?.ticketText ?? ""}\n${Array.isArray(ac) ? ac.join("\n") : String(ac)}`;
    for (const p of idPhrases(text)) {
      const [prefix, num] = p.split(" ");
      if (jira.has(prefix.toUpperCase())) continue;                     // a Jira key, not a document id
      add({ kind: "requirement", id: `${prefix.toUpperCase()}-${num}`, why: "named in the ticket – read it in the product document (prd)" });
    }
  }
  return out;
}

/** The needs nobody looked up yet (from the recorded lookups of this item). */
export function researchGaps(itemId: string): ResearchNeed[] {
  const t = getTask(itemId);
  if (!t) return [];
  const looked: string[] = Array.isArray(t.data.lookups) ? t.data.lookups : [];
  const norm = (s: string) => s.toLowerCase().replace(/[-_\s]+/g, "");
  return researchNeeds(t.data, t.project_id).filter((n) => {
    const id = norm(n.id);
    if (n.kind === "ticket") return !looked.some((l) => /^(jira_get_issue|ticket|jira_search):/.test(l) && norm(l).includes(id));
    return !looked.some((l) => /^(prd|doc_get_page|doc_section|ask):/.test(l) && norm(l).includes(id));
  });
}

/** The refusal text for request_plan_approval, or undefined when the research is complete. */
export function researchGate(itemId: string): string | undefined {
  const gaps = researchGaps(itemId);
  if (!gaps.length) return undefined;
  return `Not sent: the ticket points to material nobody has read yet (skill aiw-research):\n${gaps.map((g) => `- ${g.id}: ${g.why}${g.kind === "ticket" ? ` → jira_get_issue("${g.id}")` : ` → prd("${g.id}")`}`).join("\n")}\nRead each, update the design document and the ticket map with what it says, then call request_plan_approval again. If one cannot be read, say so under "Open questions" and ask_user.`;
}
