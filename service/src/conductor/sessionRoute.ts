import fs from "node:fs";
import { audit } from "../core/db.js";
import { notify } from "../notify/router.js";
import { loadSettings } from "../core/config.js";
import { truncate } from "../core/util.js";
import { getTask, partsOf, type Task } from "../engine/tasks.js";
import { leadOf, leadBusy, leadTurn } from "../engine/steps/claudeLead.js";
import { queueLeadMessage, takeLeadInbox, leadTeamsSent, tidyForTeams } from "../agents/tools/leadTools.js";
import { getFocus, setFocus } from "../notify/chatLog.js";
import { keysIn } from "./find.js";
import { pendingItems } from "./tools.js";
import { ruleIntent } from "../intake/teamsIntent.js";

/**
 * Teams → the ticket's own Claude session (21 Nov, dev-claude). A message about a ticket that is led by ONE long-lived
 * Claude session (engine/steps/claudeLead.ts) goes to that session, which reads the words itself and answers with
 * send_teams – instead of the keyword rules and the generic Conductor. The fixed commands (approve / reject / 1..n,
 * start, pause, resume, cancel, status, retry, explain, adopt, review, fix, qa, accept, rules …) and answers to the
 * ticket's open questions stay on their existing paths, exactly as before.
 */

export type SessionRoute = "command" | "answer" | "session" | "none";

/** A ticket in these states has no session to talk to any more. */
const ENDED = new Set(["DONE", "CANCELLED", "MERGED", "CLOSED", "REJECTED"]);
/** "KAN-81 …" / "KAN-81@web: …" at the start of a message (the rest is what the user says to it). */
const KEY_PREFIX = /^\s*(?:[A-Z][A-Z0-9]+|TASK)-\d+(?:@[\w.-]+)?\s*[:,\-–]?\s*/i;
/** The fixed commands, as the first word(s) of the message. The existing code must handle them exactly. */
const COMMAND = /^(?:please\s+)?(?:\/?aiw\s+)?(?:start|pause|resume|unpause|continue it|cancel|stop|abort|drop|kill|status|progress|retry|try again|explain|adopt|finish my branch|review|fix|qa|accept|approve|approved|reject|rules?|add rule|skip rule|undo|details?|more|screenshots?|skip screenshots|retake|take screenshots|issues?|adapt|auto mode|plan for|run|rebase|merge|close it|build anyway|add tests only|tests only)\b/i;
/** A standing rule ("no plan approval for KAN-45", "from now on …") – the Conductor's rules tool. */
const RULE_WORDS = /\b(rules?|from now on|always ask|never ask|without (asking|approval)|no (plan |pr )?approval( needed)?|auto mode)\b/i;
/** A decision on a waiting approval: yes / no / 1..n / approve / reject / change … */
const DECISION = /^(?:y|ya|yes|yeah|yep|yup|ok|okay|k|sure|approve[d]?|reject(ed)?|no|nope|nah|don'?t|do not|change|instead|go|go ahead|lgtm|looks good|ship it|proceed|confirm(ed)?|raise it|post|drop|create|report only|\d+(?:\s*[,;/ ]\s*\d+)*)\b/i;

/**
 * Pure routing decision for one message about one task (exported for tests):
 *  - "none"    – no Claude session leads this ticket (or it has ended): the old path;
 *  - "answer"  – the ticket waits for answers to its questions: the existing answer path (answerTask);
 *  - "command" – a fixed command, a decision on a waiting approval, or a reply the fast rules decide exactly;
 *  - "session" – everything else: the ticket's own session reads it.
 */
export function routeDecision(text: string, task: Task | undefined): SessionRoute {
  const lead = task ? leadOf(task.id) : undefined;
  if (!lead || ENDED.has(lead.state)) return "none";
  const t = String(text ?? "").trim().replace(/^["'“”‘’`]+\s*|\s*["'“”‘’`]+$/g, "").trim();
  if (!t) return "none";
  const words = t.replace(KEY_PREFIX, "").trim();
  if (!words) return "command";                                  // just "KAN-81": the old path (status / start)
  if (COMMAND.test(t) || COMMAND.test(words) || RULE_WORDS.test(t)) return "command";
  // its open questions are answered by the existing answer path (numbers, "you decide", free text)
  if (lead.state === "NEEDS_INFO") return "answer";
  const p = pendingItems();
  const approvalWaiting = lead.state === "AWAITING_APPROVAL" || p.approvals.some((x) => x.task.id === lead.id || x.task.data?.leadId === lead.id);
  if (approvalWaiting && DECISION.test(words)) return "command";
  // the fast rules decide short typical replies exactly ("yes", "1", "how is KAN-81 going?", "thanks") – keep them
  const rule = ruleIntent(t, p, true);
  if (rule) {
    if ("intent" in rule && rule.intent.intent === "answer") return "answer";
    // "can you also handle the empty state on KAN-81" reads as a start to the rules – the ticket already runs, so it is
    // a message to its session (an explicit "start KAN-81" was caught as a command above)
    if ("intent" in rule && rule.intent.intent === "start_ticket" && lead.state !== "AWAITING_START" && (rule.intent.refs?.length ?? 1) <= 1) return "session";
    return "command";
  }
  if (/https?:\/\//i.test(t)) return "none";                       // links are opened by conductor/linkStart.ts
  return "session";
}

/** 2.6.7: a question (a question mark, or a question opening) – not an instruction for the session. */
export function looksLikeQuestion(text: string): boolean {
  const t = String(text ?? "").trim();
  // "can you also handle the empty state?" is work for the session, not a question about it
  if (/\b(also|add|change|rename|remove|handle|implement|instead|please|fix|make it|use|don'?t|do not)\b/i.test(t)) return false;
  return /\?\s*$/.test(t) || /^(what|when|where|why|how|which|who|whose|is|are|was|were|will|would|can|could|should|did|does|do|has|have|any|tell me|give me|show me|list|at what)\b/i.test(t);
}

/** The ticket a message is about: its one explicit key, else the conversation's current item. */
function targetOf(text: string): string | undefined {
  const keys = keysIn(text);
  if (keys.length > 1) return undefined;                          // several tickets: the Conductor splits it
  return keys[0] ?? getFocus();
}

const short = (text: string): string => tidyForTeams(text);

/**
 * A Teams message for a ticket led by a Claude session: hand it to that session. Returns the reply to post ("" = the
 * session already answered with send_teams), or undefined when the message is not for a session (the old path goes on).
 */
export async function sessionTurn(text: string, who: string): Promise<string | undefined> {
  if (loadSettings().models.provider === "mock") return undefined;   // no model: the rules and the old path decide
  const ref = targetOf(text);
  if (!ref) return undefined;
  const lead = leadOf(ref);
  if (!lead) return undefined;
  const route = routeDecision(text, getTask(lead.id));
  if (route !== "session") return undefined;
  const key = lead.source_ref ?? lead.id;
  setFocus(key);
  audit(`user:${who}`, "teams.intent", lead.id, { intent: "lead_session", path: "session" });
  const busyReply = `📨 ${key} is working right now – I passed your message to it; it will answer here.`;
  if (leadBusy(lead.id)) {
    queueLeadMessage(lead.id, text);
    // 2.6.7: a QUESTION is answered at once from the ticket's live state (the Ask desk reads the session's own latest
    // messages, its helpers, commits and the step now); the session still gets it and may add more. 26 Nov: "when will
    // KAN-90 complete?" waited 87 minutes for the busy session to end its work turn.
    if (looksLikeQuestion(text)) {
      try {
        const { askTurn } = await import("../chat/askDesk.js");
        const answer = (await askTurn(text, who, [key])).trim();
        if (answer) return `${answer}\n\n📨 I also passed your message to the ${key} session – it adds anything more here when its current step ends.`;
      } catch { /* the session answers later */ }
    }
    return busyReply;
  }

  // no workspace left (merged / cleaned): say so at once, without a model call
  const ws = partsOf(lead.id).filter((p) => p.worktree && fs.existsSync(p.worktree) && p.state !== "CANCELLED");
  if (!ws.length) return `Couldn't reach the ${key} session: the ticket's workspaces are gone (merged or cleaned)`;

  // messages that waited for a session which ended its turn before reading them go along with this one
  const waiting = takeLeadInbox(lead.id);
  const message = waiting.length ? `${waiting.map((m) => `(earlier) ${m.text}`).join("\n\n")}\n\n${text}` : text;
  // the turn runs in the background: Teams (and other messages) never wait for it; the session answers itself
  void runChatTurn(lead.id, key, text, message, waiting);
  return `💬 Asked ${key}'s session – it will answer here.`;
}

/** One background chat turn; anything the session could not send itself is sent here. */
async function runChatTurn(leadId: string, key: string, text: string, message: string, waiting: { text: string }[]): Promise<void> {
  const before = leadTeamsSent(leadId);
  let r: Awaited<ReturnType<typeof leadTurn>>;
  try { r = await leadTurn(leadId, message, "chat"); }
  catch (e: any) { r = { ok: false, text: "", error: String(e?.message ?? e), tokens: 0, costUsd: 0 }; }
  const say = (body: string) => notify({ kind: "info", taskId: leadId, taskRef: key, title: `💬 ${key}`, body, urgent: true, dedupeKey: `lead-chat:${leadId}:${Date.now()}` } as any).catch(() => undefined);
  if (r.busy) {
    for (const m of waiting) queueLeadMessage(leadId, m.text);
    queueLeadMessage(leadId, text);
    return;
  }
  if (leadTeamsSent(leadId) > before) return;
  if (!r.ok) {
    for (const m of waiting) queueLeadMessage(leadId, m.text);
    queueLeadMessage(leadId, text);   // 3.6.0-A (gap 17): the message that failed is kept too – the next session start reads it
    await say(`Couldn't reach the ${key} session: ${truncate(r.error ?? "unknown error", 200)}`);
    return;
  }
  // the session answered in its final text instead of send_teams: pass that on
  await say(r.text.trim() ? short(r.text) : `${key}'s session read your message but sent no reply.`);
}
