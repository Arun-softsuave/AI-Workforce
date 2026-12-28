import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../core/paths.js";
import { audit } from "../core/db.js";
import { getTask, mergeData, type Task } from "./tasks.js";

/**
 * 3.6.0-A: live context updates for a Claude-led ticket. Before this, a Jira edit, a new Jira comment, a Figma change or
 * a link added later only landed BETWEEN steps – and the Ticket Lead is one long step – so the running session built from
 * stale facts (audit 14 Dec, gaps 1–6). Now code only DELIVERS: the full new facts go into a file under
 * items/<lead>/context/, a short note is pushed into the running session (or kept for its next start), and Claude decides
 * what it means with the skill aiw-context-update. Code never restarts the ticket for such a change.
 */

/** 3.9 (T6): user_input – a link, file, folder or note the owner sent in Teams for this ticket while it runs. */
export type ContextUpdateKind = "ticket_edited" | "criteria_edited" | "jira_comments" | "design_changed" | "new_links" | "connector_back" | "user_input";
export interface ContextUpdate { kind: ContextUpdateKind; summary: string; file?: string; at: string; deliveredAt?: string }

/** The playbooks whose lead is one Claude session (updates go into it instead of restarting steps). */
export const CLAUDE_LED = new Set(["dev-claude"]);
export const isClaudeLed = (t: Pick<Task, "playbook"> | undefined | null): boolean => !!t?.playbook && CLAUDE_LED.has(t.playbook);

let pusher: ((taskId: string, text: string) => boolean) | undefined;
/** The running lead sessions register how to push text into an open session (claudeLead). */
export function setContextPusher(f: typeof pusher): void { pusher = f; }

const safeId = (id: string) => /^[A-Za-z0-9_.@-]{1,120}$/.test(id) && !id.includes("..");

/** Write one context file for a lead (items/<lead>/context/<name>.md); returns its path, or undefined. */
export function writeContextFile(leadId: string, name: string, text: string): string | undefined {
  if (!safeId(leadId) || !/^[a-z0-9-]{1,60}$/.test(name)) return undefined;
  try {
    const dir = ensureDir(path.join(paths.home(), "items", leadId, "context"));
    const file = path.join(dir, `${name}.md`);
    fs.writeFileSync(file, text, "utf8");
    return file;
  } catch { return undefined; }
}

/** The note the session reads. Short on purpose: the facts are in the file. */
export function updateNote(u: Pick<ContextUpdate, "kind" | "summary" | "file">): string {
  return `Context update (${u.kind.replace(/_/g, " ")}): ${u.summary}${u.file ? `\nThe full, current text: ${u.file} – read it.` : ""}\nUse the skill aiw-context-update to decide what it means for your work (no effect / adjust and tell the user / ask the user / re-plan with the user's OK).`;
}

/** Deliver an update to a Claude-led ticket: pushed now when its session runs, else kept for the next start. */
export function pushContextUpdate(leadId: string, kind: ContextUpdateKind, summary: string, file?: string): ContextUpdate | undefined {
  const lead = getTask(leadId);
  if (!lead) return undefined;
  const u: ContextUpdate = { kind, summary: summary.slice(0, 600), ...(file ? { file } : {}), at: new Date().toISOString() };
  try { if (pusher?.(lead.id, updateNote(u))) u.deliveredAt = new Date().toISOString(); } catch { /* kept for the next start */ }
  const list: ContextUpdate[] = Array.isArray(lead.data.contextUpdates) ? lead.data.contextUpdates : [];
  mergeData(lead.id, { contextUpdates: [...list, u].slice(-50) });
  audit("service", "lead.context_update", lead.id, { kind, delivered: !!u.deliveredAt });
  return u;
}

/** The updates the session has not received yet (marked delivered now) – for the start / resume prompt. */
export function takeContextUpdates(leadId: string): ContextUpdate[] {
  const lead = getTask(leadId);
  const list: ContextUpdate[] = Array.isArray(lead?.data.contextUpdates) ? lead!.data.contextUpdates : [];
  const fresh = list.filter((u) => !u.deliveredAt);
  if (!fresh.length) return [];
  const now = new Date().toISOString();
  mergeData(leadId, { contextUpdates: list.map((u) => (u.deliveredAt ? u : { ...u, deliveredAt: now })) });
  return fresh;
}

/** The block for a start / resume prompt. */
export function contextUpdatesBlock(updates: ContextUpdate[]): string {
  return updates.length ? `## Context updates since you last worked\n${updates.map((u) => `- ${updateNote(u).replace(/\n/g, " ")}`).join("\n")}` : "";
}

/**
 * 3.6.0-A (gap 18): move the ticket's Jira status when the user set jira.moveOnStart / jira.moveOnPr. Once per ticket and
 * setting; a workflow that does not allow it is said once in Teams. Never throws.
 */
export async function moveJiraFor(lead: Task, when: "moveOnStart" | "moveOnPr"): Promise<void> {
  try {
    const { loadSettings } = await import("../core/config.js");
    const to = (loadSettings() as any).jira?.[when] as string | undefined;
    if (!to || lead.source !== "jira") return;
    const done = (lead.data.jiraMovedFor ?? {}) as Record<string, string>;
    if (done[when]) return;
    const { jiraKey } = await import("./tasks.js");
    const key = jiraKey(lead);
    if (!key) return;
    const { clients } = await import("../connectors/registry.js");
    const r = await clients.jira()?.moveTo?.(key, to);
    if (r?.moved) { mergeData(lead.id, { jiraMovedFor: { ...done, [when]: r.status } }); audit("service", "jira.moved", lead.id, { to: r.status, when }); return; }
    if (r) {
      mergeData(lead.id, { jiraMovedFor: { ...done, [when]: "not allowed" } });
      const { notify } = await import("../notify/router.js");
      await notify({ kind: "info", taskId: lead.id, taskRef: lead.source_ref ?? undefined, dedupeKey: `jira-move:${lead.id}:${when}`, title: `${key}: couldn't move it to "${to}" in Jira`, body: `Its workflow allows: ${(r.options ?? []).join(", ") || "no moves from here"}.` });
    }
  } catch { /* Jira optional */ }
}

/** The ticket as one readable file (description, criteria, every comment – nothing cut). */
export function ticketFileText(t: Record<string, any>): string {
  const comments = (Array.isArray(t.comments) ? t.comments : []).map((c: any) => `### ${c.author ?? "?"} – ${c.created ?? ""}\n${c.body ?? ""}`).join("\n\n");
  return [
    `# ${t.key ?? ""}: ${t.title ?? ""}`,
    t.status ? `Status: ${t.status}` : "",
    `## Description\n${t.description ?? ""}`,
    t.acceptanceCriteria ? `## Acceptance criteria\n${t.acceptanceCriteria}` : "",
    (t.attachments ?? []).length ? `## Attachments\n${(t.attachments as any[]).map((a) => `- ${typeof a === "string" ? a : a.filename ?? a.name ?? JSON.stringify(a)}`).join("\n")}` : "",
    comments ? `## Comments (all)\n${comments}` : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * A ticket edit for a Claude-led ticket: the stored ticket is refreshed AT ONCE (the lookup tools and every later prompt
 * read the new text) and the session is told. Returns true when it handled the change.
 */
export function ticketEdited(lead: Task, ticket: Record<string, any>, major: boolean, criteriaChanged = false): boolean {
  if (!isClaudeLed(lead)) return false;
  mergeData(lead.id, { ticket, ticketChange: null, pendingTicket: null });
  const file = writeContextFile(lead.id, "ticket", ticketFileText(ticket));
  const what = criteriaChanged ? "the acceptance criteria were edited in Jira" : major ? "the ticket description changed a lot in Jira" : "the ticket description was edited in Jira (small change)";
  pushContextUpdate(lead.id, criteriaChanged ? "criteria_edited" : "ticket_edited", what, file);
  return true;
}
