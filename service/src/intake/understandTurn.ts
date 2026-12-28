/**
 * 3.9 (T1–T4): the part of handling one Teams message that belongs to understanding it – kept out of teamsIntent.ts.
 *
 *  - understandFirst: Claude reads a message that carries more than a bare command; its inputs are stored on each
 *    ticket they belong to (or kept until the ticket's item exists). An approve / reject reading is acted on only
 *    with clear words (T2) – otherwise one short question, nothing decided.
 *  - finishTurn: after the usual path acted (e.g. a start created the item), the inputs that waited are stored and
 *    the reply gets one line saying what was kept and what was not.
 */
import { audit } from "../core/db.js";
import { logger } from "../core/log.js";
import { v39On } from "../core/config.js";
import { getFocus } from "../notify/chatLog.js";
import type { Understood } from "./understand.js";
import type { InputDraft } from "../engine/userInputs.js";

export interface TurnInputs { understood?: Understood; stored: { key: string; count: number }[]; pending: string[] }
export interface TurnMeta { quotedItem?: string; quotedContext?: string; fromMsg?: number | null }

export const newTurn = (): TurnInputs => ({ stored: [], pending: [] });
const DONE = ["DONE", "CANCELLED", "CLOSED", "MERGED"];

/** Returns a reply to send instead of acting (an unclear decision), or undefined (the usual path goes on). */
export async function understandFirst(text: string, who: string, ctx: TurnMeta, turn: TurnInputs, o: { inputsOnly?: boolean } = {}): Promise<string | undefined> {
  if (!v39On("understand")) return undefined;
  const U = await import("./understand.js");
  if (!U.needsUnderstanding(text)) return undefined;
  const focus = String(ctx.quotedItem ?? getFocus() ?? "") || undefined;
  const u = await U.understandMessage(text, await U.understandCtx(ctx.quotedContext, focus));
  turn.understood = u;
  // inputsOnly (3.9.1): read before a waiting follow-up – the follow-up decides, this only keeps the inputs
  if (u.via === "claude" && !o.inputsOnly) {
    const { pendingItems } = await import("../conductor/tools.js");
    const waiting = pendingItems().approvals.map((a) => a.task.source_ref ?? a.task.id);
    const chk = U.riskyActionCheck(u, text, waiting);
    if (!chk.act) { audit(`user:${who}`, "teams.unclear_decision", undefined, { intent: u.intent }); return chk.ask; }
  }
  const UI = await import("../engine/userInputs.js");
  const { itemForKey } = await import("../conductor/find.js");
  const byKey = new Map<string, InputDraft[]>();
  for (const i of u.inputs) {
    if (!i.forTicket) continue;
    const k = i.forTicket.toUpperCase().split("@")[0];
    byKey.set(k, [...(byKey.get(k) ?? []), i]);
  }
  for (const [key, list] of byKey) {
    const item = itemForKey(key);
    if (item && !DONE.includes(item.state)) {
      const r = UI.addInputs(item.id, list, { from: "teams", who, ...(ctx.fromMsg ? { messageId: String(ctx.fromMsg) } : {}) });
      turn.stored.push({ key, count: r.added.length });
    } else { await UI.keepPending(key, list); turn.pending.push(key); }
  }
  audit(`user:${who}`, "teams.understood", undefined, { via: u.via, intent: u.intent, tickets: u.tickets, inputs: u.inputs.length, refused: u.refused.length, fallback: u.fallback || undefined });
  return undefined;
}

/** After the action: inputs that waited for a new item are stored; the reply gets the one-line confirmation. */
export async function finishTurn(reply: string, who: string, turn: TurnInputs): Promise<string> {
  const u = turn.understood;
  if (!u) return reply;
  try {
    const UI = await import("../engine/userInputs.js");
    const { itemForKey } = await import("../conductor/find.js");
    for (const key of turn.pending) {
      const added = await UI.flushPending(key, itemForKey(key), { who });
      if (added.length) turn.stored.push({ key, count: added.length });
    }
  } catch (e: any) { logger.warn("keeping the message's inputs failed", { error: e?.message }); }
  const { inputsReplyLine } = await import("./understand.js");
  const line = inputsReplyLine(u, turn.stored);
  return line && reply ? `${reply}\n\n${line}` : reply || line;
}
