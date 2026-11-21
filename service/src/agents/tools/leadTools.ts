import { z } from "zod";
import { recordActivity } from "../../live/activity.js";
import { readDoc, updateSection, SECTIONS } from "../../knowledge/designDoc.js";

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

const TOOL_NAMES = ["ask_user", "request_plan_approval", "report_progress", "design_doc_read", "design_doc_update", "finish"] as const;

export function leadToolNames(): string[] {
  return TOOL_NAMES.map((t) => `mcp__${LEAD_SERVER}__${t}`);
}

export const LEAD_TOOLS_RULE =
  "Lead tools: ask_user (questions only the user can answer), request_plan_approval (your plan, before you build), " +
  "report_progress (one short line now and then), design_doc_read / design_doc_update (the ticket's design document – keep it current), " +
  "finish (when done: a summary, each acceptance criterion with its evidence, and any gaps). " +
  "After ask_user or request_plan_approval END YOUR TURN IMMEDIATELY – no more tool calls, no more text; you will be resumed with the answer. " +
  "After finish, end your turn too. Never ask questions or seek approval in plain text – use the tools.";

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
  return {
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
  };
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
    ],
  });
}
