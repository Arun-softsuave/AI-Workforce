import { z } from "zod";
import { recordActivity } from "../../live/activity.js";
import { readDoc, updateSection, SECTIONS } from "../../knowledge/designDoc.js";
import { getTask, mergeData } from "../../engine/tasks.js";

/**
 * Tools of the Ticket Lead – the one long-lived agent session per Jira ticket. Through them the lead asks the user,
 * sends its plan for approval, reports progress, reads / updates the design document and finishes. The three "turn
 * enders" (ask_user, request_plan_approval, finish) only RECORD the outcome in `holder`; the runner reads it after the
 * turn and acts (Teams message, approval, PR), then resumes the session with the answer.
 */
export const LEAD_SERVER = "aiw_lead";

export interface LeadOutcome {
  kind: "ask" | "plan" | "finish";
  questions?: string[];
  summary?: string;
  plan?: string;
  criteria?: { criterion: string; evidence: string }[];
  gaps?: string[];
}
export interface LeadHolder { outcome?: LeadOutcome }
export interface LeadToolsOpts { taskId: string; itemId: string; holder: LeadHolder; agentLabel?: string }

/** The design document section the plan is written into (the document has no "Plan" section; "Approach" is it). */
export const PLAN_SECTION = "Approach";

const TOOL_NAMES = ["ask_user", "request_plan_approval", "report_progress", "design_doc_read", "design_doc_update", "finish", "send_teams", "queue_change"] as const;

export function leadToolNames(): string[] {
  return TOOL_NAMES.map((t) => `mcp__${LEAD_SERVER}__${t}`);
}

export const LEAD_TOOLS_RULE =
  "Lead tools: ask_user (questions only the user can answer), request_plan_approval (your plan, before you build), " +
  "report_progress (one short line now and then), design_doc_read / design_doc_update (the ticket's design document – keep it current), " +
  "finish (when done: a summary, each acceptance criterion with its evidence, and any gaps). " +
  "After ask_user or request_plan_approval END YOUR TURN IMMEDIATELY – no more tool calls, no more text; you will be resumed with the answer. " +
  "After finish, end your turn too. Never ask questions or seek approval in plain text – use the tools. " +
  "send_teams (a short message to the user in Teams, max 6 lines – e.g. to answer a message they sent you), " +
  "queue_change (record a change the user asked for; it is applied in your next work turn). " +
  "When a tool reply contains \"New message from the user\", answer it with send_teams (and record any requested change with queue_change), then carry on with your work.";

/** Lines a Teams message from the lead may have (the rest is cut with "…"). */
export const TEAMS_MAX_LINES = 6;

/** Teams messages each lead task has sent through send_teams in this process (sessionRoute: did the chat turn reply?). */
const teamsSent = new Map<string, number>();
export function leadTeamsSent(taskId: string): number { return teamsSent.get(taskId) ?? 0; }

/**
 * A Teams message for a ticket whose session is working right now: kept in data.leadInbox and handed to the session in
 * the reply of its next lead tool call (see withInbox).
 */
export function queueLeadMessage(taskId: string, text: string): void {
  const t = getTask(taskId);
  if (!t) throw new Error(`no task ${taskId}`);
  const inbox = Array.isArray(t.data.leadInbox) ? t.data.leadInbox : [];
  mergeData(t.id, { leadInbox: [...inbox, { text: String(text ?? ""), at: new Date().toISOString() }] });
}

/** Take (and clear) the messages waiting for the session. */
export function takeLeadInbox(taskId: string): { text: string; at: string }[] {
  const t = getTask(taskId);
  const inbox: { text: string; at: string }[] = Array.isArray(t?.data.leadInbox) ? t!.data.leadInbox : [];
  if (!t || !inbox.length) return [];
  mergeData(t.id, { leadInbox: [] });
  return inbox;
}

const shortForTeams = (text: string): string => {
  const lines = text.trim().split(/\r?\n/);
  return lines.length > TEAMS_MAX_LINES ? `${lines.slice(0, TEAMS_MAX_LINES).join("\n")}\n…` : lines.join("\n");
};

type Reply = { content: { type: "text"; text: string }[] };
const reply = (text: string): Reply => ({ content: [{ type: "text", text }] });
const errMsg = (e: any) => String(e?.message ?? e).slice(0, 300);

/** Records an outcome. An already recorded outcome is replaced only by "ask" or "plan"; returns a note when one was there. */
function setOutcome(holder: LeadHolder, next: LeadOutcome): string {
  const prev = holder.outcome;
  if (!prev) { holder.outcome = next; return ""; }
  if (next.kind === "ask" || next.kind === "plan") {
    holder.outcome = next;
    return ` (Note: this replaces the earlier ${prev.kind} recorded in this turn.)`;
  }
  return ` (Note: a ${prev.kind} was already recorded in this turn and is kept; this ${next.kind} was not recorded.)`;
}

const cleanList = (xs: unknown): string[] => (Array.isArray(xs) ? xs.map((x) => String(x ?? "").trim()).filter(Boolean) : []);

/** The tool handlers (also used by the unit tests without the SDK). */
export function leadToolHandlers(o: LeadToolsOpts): Record<string, (args: any) => Promise<Reply>> {
  const { taskId, itemId, holder } = o;
  const raw: Record<string, (args: any) => Promise<Reply>> = {
    async ask_user(args: any) {
      const questions = cleanList(args?.questions);
      if (!questions.length) return reply("ask_user needs at least one question. Nothing was recorded.");
      if (questions.length > 8) return reply("ask_user takes at most 8 questions – merge or drop some. Nothing was recorded.");
      const note = setOutcome(holder, { kind: "ask", questions });
      return reply("Questions recorded. End your turn now; you will be resumed with the answers." + note);
    },

    async request_plan_approval(args: any) {
      const summary = String(args?.summary ?? "").trim();
      const plan = String(args?.plan ?? "").trim();
      if (!plan) return reply("request_plan_approval needs the plan. Nothing was recorded.");
      let docNote = "";
      try { updateSection(itemId, PLAN_SECTION, plan, "plan sent for approval"); }
      catch (e) { docNote = ` (The design document could not be updated: ${errMsg(e)})`; }
      const note = setOutcome(holder, { kind: "plan", summary, plan });
      return reply("Plan sent for approval. End your turn now." + note + docNote);
    },

    async report_progress(args: any) {
      const text = String(args?.text ?? "").trim();
      if (!text) return reply("ok");
      const pct = typeof args?.pct === "number" && Number.isFinite(args.pct) ? args.pct : undefined;
      try { recordActivity(taskId, o.agentLabel ?? "lead", "claude_lead", text, pct); } catch { /* the live line is best effort */ }
      return reply("ok");
    },

    async design_doc_read() {
      try {
        const doc = readDoc(itemId);
        return reply(doc?.text?.trim() ? doc.text : "No design document yet.");
      } catch (e) {
        return reply(`The design document could not be read: ${errMsg(e)}`);
      }
    },

    async design_doc_update(args: any) {
      const section = String(args?.section ?? "").trim();
      const text = String(args?.text ?? "");
      try {
        updateSection(itemId, section, text, String(args?.reason ?? "").trim() || `lead updated ${section.toLowerCase()}`);
        return reply("updated");
      } catch (e) {
        return reply(`Not updated: ${errMsg(e)}. Sections: ${SECTIONS.join(", ")}.`);
      }
    },

    async finish(args: any) {
      const summary = String(args?.summary ?? "").trim();
      const criteria = Array.isArray(args?.criteria)
        ? args.criteria.map((c: any) => ({ criterion: String(c?.criterion ?? "").trim(), evidence: String(c?.evidence ?? "").trim() })).filter((c: any) => c.criterion)
        : [];
      const gaps = cleanList(args?.gaps);
      const note = setOutcome(holder, { kind: "finish", summary, criteria, gaps });
      return reply("Recorded. End your turn now." + note);
    },

    async send_teams(args: any) {
      const text = String(args?.text ?? "").trim();
      if (!text) return reply("send_teams needs the text. Nothing was sent.");
      const t = getTask(taskId);
      const ref = t?.source_ref ?? t?.id ?? taskId;
      try {
        const { notify } = await import("../../notify/router.js");
        const n = leadTeamsSent(taskId) + 1;
        // urgent: a direct reply is sent at once – never held for quiet hours or merged with routine updates
        await notify({ kind: "info", taskId: t?.id ?? taskId, taskRef: ref, title: `💬 ${ref}`, body: shortForTeams(text), urgent: true, dedupeKey: `lead-chat:${Date.now()}:${n}` });
        teamsSent.set(taskId, n);
        return reply("sent");
      } catch (e) {
        return reply(`Not sent: ${errMsg(e)}`);
      }
    },

    async queue_change(args: any) {
      const text = String(args?.text ?? "").trim();
      if (!text) return reply("queue_change needs the change. Nothing was queued.");
      const t = getTask(taskId);
      if (!t) return reply(`Not queued: the task ${taskId} was not found.`);
      mergeData(t.id, { feedback: [...(Array.isArray(t.data.feedback) ? t.data.feedback : []), text] });
      return reply("queued – applied in your next work turn");
    },
  };
  // every reply carries the messages the user sent while this session was working (queueLeadMessage)
  const out: Record<string, (args: any) => Promise<Reply>> = {};
  for (const [name, h] of Object.entries(raw)) out[name] = async (args: any) => withInbox(taskId, await h(args));
  return out;
}

/** Append the waiting user messages (data.leadInbox) to a tool reply and clear them. */
function withInbox(taskId: string, r: Reply): Reply {
  let inbox: { text: string }[] = [];
  try { inbox = takeLeadInbox(taskId); } catch { /* the inbox is best effort */ }
  if (!inbox.length) return r;
  const extra = inbox.map((m) => `\n\nNew message from the user (answer it with send_teams, record changes with queue_change): ${m.text}`).join("");
  return { content: [...r.content.slice(0, -1), { type: "text", text: `${r.content[r.content.length - 1]?.text ?? ""}${extra}` }] };
}

/** In-process MCP server (Claude Agent SDK) with the lead tools for one ticket session. */
export async function createLeadToolsServer(o: LeadToolsOpts): Promise<any> {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk");
  const h = leadToolHandlers(o);
  return createSdkMcpServer({
    name: LEAD_SERVER, version: "1.0.0",
    tools: [
      tool("ask_user", "Ask the user questions only they can answer (1-8). Then END YOUR TURN; you are resumed with the answers.",
        { questions: z.array(z.string()).min(1).max(8).describe("The questions, each one short and self-contained") }, h.ask_user),
      tool("request_plan_approval", "Send your plan for the user's approval (it is also written into the design document). Then END YOUR TURN.",
        { summary: z.string().describe("Two or three sentences: what you will change and why"), plan: z.string().describe("The plan: ordered steps, files, tests, risks") }, h.request_plan_approval),
      tool("report_progress", "Report what you are doing now in one short line (shown live on the dashboard).",
        { text: z.string().describe("One short line"), pct: z.number().min(0).max(100).optional().describe("Rough progress 0-100") }, h.report_progress),
      tool("design_doc_read", "Read the ticket's design document.", {}, h.design_doc_read, { annotations: { readOnlyHint: true } }),
      tool("design_doc_update", `Replace one section of the design document. Sections: ${SECTIONS.join(", ")}.`,
        { section: z.string().describe("Section name"), text: z.string().describe("The new section text"), reason: z.string().optional().describe("Why it changed") }, h.design_doc_update),
      tool("finish", "Finish the ticket: a summary, every acceptance criterion with its evidence, and any gaps. Then END YOUR TURN.",
        {
          summary: z.string().describe("What was done"),
          criteria: z.array(z.object({ criterion: z.string(), evidence: z.string() })).describe("Each acceptance criterion and the evidence it is met (test, file:line, output)"),
          gaps: z.array(z.string()).optional().describe("What is not done or not proven"),
        }, h.finish),
      tool("send_teams", `Send a short message to the user in Teams about this ticket (plain words, at most ${TEAMS_MAX_LINES} lines).`,
        { text: z.string().describe("The message") }, h.send_teams),
      tool("queue_change", "Record a change the user asked for; it is applied in your next work turn.",
        { text: z.string().describe("The requested change, self-contained") }, h.queue_change),
    ],
  });
}
