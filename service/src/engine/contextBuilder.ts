/**
 * 3.10 (part 3): one message to the lead session, put together from blocks instead of one long text.
 *
 *   must-know – word for word, never cut: the ticket, the user's answers and rules, what the scout says it depends on;
 *   state     – where the work stands, the design document and handoff a phase needs;
 *   links     – background that helps only sometimes: one line each, with the file that holds the whole text;
 *   event     – why this message is sent now, always last.
 *
 * A session never gets the same block twice: the blocks it saw are recorded (session_events), an unchanged one is left
 * out, a changed one is marked. After a compaction the must-know blocks are given again. Stable text comes first.
 */
import { sha256 } from "../core/util.js";
import { db } from "../core/db.js";
import { v38On, v38Num } from "../core/config.js";
import { phaseBlock, type Phase } from "../agents/phaseSkills.js";
import { eventsOf, estTokens, recordEvent, savePrompt } from "./sessionEvents.js";
import { fitBudget } from "./briefBudget.js";
import { writeContextFile } from "./contextUpdates.js";
import { TRUST_ORDER } from "./contextNeeds.js";

export type BlockKind = "instructions" | "must" | "state" | "link" | "event";
export interface MsgBlock { id: string; kind: BlockKind; heading: string; text: string; hash: string }
export interface SentBlock { id: string; kind: BlockKind; heading: string; hash: string; tokens: number; as: "full" | "link" | "changed" }

const MUST = /^(# Ticket|## (Ticket|The ticket|Acceptance|Your instructions from Teams|Repositories|Required sources|Team rules|Project rules|Area rules|Scope|Failures the user accepted|Changes|Must open|Team notes this|Contradictions|Instruction files|What the user sent|When sources))/i;
const EVENT = /^(You are resumed|## (Your plan is APPROVED|The user's answers|Your questions, settled|Messages from the user|Feedback|Context update|Work on your pull request|Your first job|Message from))/i;
/** background: its whole text goes to a file, the message names it. CI facts stay in full while building (guard tests decide how code is written). */
const LINK = /^## (Project knowledge|Where the code graph|What CI checks|What you already know about the code|Open tickets|Sibling|What other tickets|Lessons|Earlier needs|Context manifest|Links in|May help|How .* runs here)/i;
const LINK_LATER = /^## Documents linked/i;
/** a fix needs the decisions, the criteria and the contract word for word; how it was built is read when the fix touches it. */
const LINK_FIX = /^#{2,3} (How the system works today|Approach|Files to change|Alternatives|Problem and goal|Code note|CI on every pull request|Design document – how)/i;
const FIX_KEEP = /^### (Decisions|Acceptance|Contract|Scope|Risks|Tests)/i;
/** The design document of a fix message in two blocks: what binds the fix, and the background. */
function splitDesign(b: { heading: string; text: string }): { heading: string; text: string }[] {
  if (!/^## Design document/i.test(b.heading)) return [b];
  const parts = b.text.split(/\n(?=### )/), keep = parts.filter((p, i) => i === 0 || FIX_KEEP.test(p)), rest = parts.filter((p, i) => i > 0 && !FIX_KEEP.test(p));
  if (!rest.length || keep.length < 2) return [b];
  const h = "## Design document – how it works and the approach";
  return [{ heading: b.heading, text: keep.join("\n") }, { heading: h, text: `${h}\n${rest.join("\n")}` }];
}
const LINK_MIN = 150;                                             // tokens – a shorter block is cheaper shown than linked

/** Split at top-level headings, never inside a code fence or a marked block of outside text. */
export function blocksOf(text: string): { heading: string; text: string }[] {
  const out: { heading: string; text: string }[] = [];
  let cur: string[] = [], fence = false, outside = 0;
  const push = () => { const t = cur.join("\n").trim(); if (t) out.push({ heading: t.split("\n")[0].slice(0, 140), text: t }); cur = []; };
  for (const l of text.split("\n")) {
    if (!outside && !fence && /^#{1,2} /.test(l)) push();
    if (/^\s*```/.test(l) && !outside) fence = !fence;
    if (/^<untrusted source=/i.test(l)) outside++;
    if (/<\/untrusted>\s*$/i.test(l)) outside = Math.max(0, outside - 1);
    cur.push(l);
  }
  push();
  return out;
}

const idOf = (heading: string) => heading.replace(/^#+\s*/, "").replace(/\s*[(:–].*$/, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60) || "text";

export function classify(text: string, phase: Phase, first: boolean): MsgBlock[] {
  const seen = new Map<string, number>();
  const blocks = blocksOf(text);
  return (phase === "fix" ? blocks.flatMap(splitDesign) : blocks).map((b) => {
    const base = idOf(b.heading), n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    const kind: BlockKind = EVENT.test(b.heading) ? "event" : MUST.test(b.heading) ? "must"
      : (LINK.test(b.heading) && !(phase === "build" && /^## What CI checks/i.test(b.heading))) || (phase !== "plan" && LINK_LATER.test(b.heading)) || (phase === "fix" && LINK_FIX.test(b.heading)) ? "link"
      : first || /^## (This computer|Where the ticket stands|Design document|Handoff|Small ticket)/i.test(b.heading) ? "state" : "event";
    return { id: n > 1 ? `${base}-${n}` : base, kind, heading: b.heading, text: b.text, hash: sha256(b.text.replace(/\s+/g, " ")).slice(0, 16) };
  });
}

/** What a session already has: the blocks sent to it since its last compaction (id → hash). */
export function alreadySent(taskId: string, sessionId: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!sessionId) return out;
  const ev = eventsOf(taskId);
  const last = Math.max(0, ...ev.filter((e) => e.kind === "compacted").map((e) => e.id));
  for (const e of ev) {
    if (e.kind !== "message" || e.session_id !== sessionId || e.id < last) continue;
    try { for (const b of JSON.parse(e.detail ?? "{}").blocks ?? []) if (b.as !== "link") out.set(b.id, b.hash); } catch { /* not readable */ }
  }
  return out;
}

const WHY: [RegExp, string][] = [
  [/^## Work on your pull request/im, "something on your pull request needs a fix"], [/^## Your plan is APPROVED/im, "the user approved your plan – build it"],
  [/^## Feedback/im, "the user asked for a change"], [/^## The user's answers/im, "the user answered you"], [/^## Your questions, settled/im, "your questions are settled"],
  [/^## Messages from the user/im, "the user wrote to you"], [/^## Context update/im, "something the ticket depends on changed"],
];
export const whyOf = (text: string, phase: Phase, first: boolean): string => WHY.find(([re]) => re.test(text))?.[1] ?? (first ? (phase === "plan" ? "the ticket starts – understand and plan it" : `the ${phase} phase starts`) : "the work continues");

/** The message as it is sent. Everything that decides it is code; nothing is dropped without a line saying where it is. */
export function composeMessage(taskId: string, phase: Phase, text: string, o: { first: boolean; sessionId?: string }): string {
  const why = whyOf(text, phase, o.first);
  const known = alreadySent(taskId, o.sessionId);
  const pb = text.includes("<phase_instructions>") ? "" : phaseBlock(phase);
  const all: MsgBlock[] = [...(pb ? [{ id: "phase-instructions", kind: "instructions" as const, heading: "Phase instructions", text: pb, hash: sha256(pb).slice(0, 16) }] : []), ...classify(text, phase, o.first)];
  const sent: SentBlock[] = [], left: string[] = [], links: string[] = [];
  const parts: Record<BlockKind, string[]> = { instructions: [], must: [], state: [], link: [], event: [] };
  const put = (b: MsgBlock, t: string, as: SentBlock["as"]) => { parts[b.kind].push(t); sent.push({ id: b.id, kind: b.kind, heading: b.heading, hash: b.hash, tokens: estTokens(t), as }); };
  for (const b of all) {
    const before = known.get(b.id);
    if (b.kind !== "event" && before === b.hash) { left.push(b.heading); continue; }
    if (b.kind === "link" && estTokens(b.text) > LINK_MIN) {
      const file = writeContextFile(taskId, `more-${b.id}`.replace(/[^a-z0-9-]/g, "").slice(0, 60).replace(/-+$/, ""), b.text);
      if (file) {
        const line = `- ${b.heading.replace(/^#+\s*/, "")} (~${estTokens(b.text)} tokens) → Read ${file}`;
        links.push(line); sent.push({ id: b.id, kind: "link", heading: b.heading, hash: b.hash, tokens: estTokens(line), as: "link" });
        continue;
      }
    }
    if (before && b.kind !== "event") put(b, b.text.replace(/^(.*)$/m, "$1 (changed since you last saw it)"), "changed");
    else put(b, b.text, "full");
  }
  if (o.first && parts.must.length) parts.must.push(`When sources disagree, trust them in this order: ${TRUST_ORDER}. A contradiction that changes what is built and that this does not settle: ask_user.`);
  let body = [...parts.instructions, ...parts.must, ...parts.state].join("\n\n");
  if (o.first && v38On("budget")) {
    // must-know blocks are not offered to the cutter at all
    const fixed = [...parts.instructions, ...parts.must].join("\n\n");
    const room = Math.max(2000, v38Num("briefTokens", 12_000) - estTokens(fixed) - estTokens(parts.event.join("\n\n")));
    body = [fixed, fitBudget(parts.state.join("\n\n"), room).text].filter(Boolean).join("\n\n");
  }
  const out = [
    `Why you get this message: ${why}.`,
    body,
    [...parts.link, links.length ? `## Background, one line each (open what the work needs; send a helper the file, not its text)\n${links.join("\n")}` : ""].filter(Boolean).join("\n\n"),
    parts.event.join("\n\n"),
  ].filter(Boolean).join("\n\n");
  const file = savePrompt(taskId, phase, out, o.sessionId);
  recordEvent(taskId, "message", { ref: file ? file.split(/[\\/]/).pop() : undefined, phase, sessionId: o.sessionId, tokens: estTokens(out), detail: JSON.stringify({ why, blocks: sent, unchanged: left }) });
  return out;
}

/** A message that went out without a session id yet (a new session): bound as soon as the id is known. */
export function bindMessages(taskId: string, sessionId: string): void {
  try { db().prepare("UPDATE session_events SET session_id=? WHERE task_id=? AND session_id IS NULL AND kind IN ('message','brief_sent','first_call')").run(sessionId, taskId); } catch { /* audit only */ }
}

/** A short message pushed into an open session (a nudge, a CI result, a Teams message) – listed in the Context tab. */
export function noteMessage(taskId: string, sessionId: string | undefined, phase: string, why: string, text: string): void {
  recordEvent(taskId, "message", { phase, sessionId, tokens: estTokens(text), detail: JSON.stringify({ why, blocks: [], text: text.slice(0, 2000) }) });
}

/** After a compaction: the must-know blocks of the ticket again, word for word. */
export function mustKnowAgain(text: string, phase: Phase): string {
  return classify(text, phase, true).filter((b) => b.kind === "must").map((b) => b.text).join("\n\n");
}
