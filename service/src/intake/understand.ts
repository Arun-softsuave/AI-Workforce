/**
 * 3.9 (T1–T3): Claude reads a Teams message – what the owner wants, which tickets, every link, file, folder and note,
 * and which ticket each belongs to. One short structured call; the instructions live in the lead-kit skill
 * aiw-understand (an .md file, changed without a release). Code only CHECKS what comes back:
 *  - a ticket, link or path the message does not contain is dropped (the model may not invent one);
 *  - secrets are refused, local paths must be inside the allowed folders (T2);
 *  - each input is opened lightly at once (T3), so a problem is said in the reply.
 * Exact one-line commands never come here (the fast path). When the model is not reachable the code reading
 * (engine/userInputs.extractInputs) is used and the reply says so – nothing is lost silently.
 */
import fs from "node:fs";
import path from "node:path";
import { serviceRoot } from "../core/paths.js";
import { logger } from "../core/log.js";
import { loadProjects, loadSettings, v39On } from "../core/config.js";
import { extractInputs, classifyUrl, classifyPath, safeInputs, checkInputs, labelOf, INPUT_KINDS, type InputDraft, type InputKind, type Refused, type CheckDeps } from "../engine/userInputs.js";

export const INTENTS = ["start", "answer", "approve", "reject", "question", "status", "new_request", "review_pr", "other"] as const;
export type UnderstoodIntent = (typeof INTENTS)[number];

export interface Understood {
  intent: UnderstoodIntent;
  tickets: string[];
  note: string;
  inputs: InputDraft[];
  confidence: "high" | "low";
  clarify?: string;
  /** who read it: Claude, or the code reading because the model was not reachable */
  via: "claude" | "code";
  /** inputs refused by the safety rules (T2), with the reason */
  refused: Refused[];
  /** the model was wanted but not reachable */
  fallback?: boolean;
}

export interface UnderstandCtx {
  quoted?: string;
  focus?: string;
  /** what waits on the owner, one line each ("approval KAN-7: open the PR") */
  pending?: string[];
  projects?: { id: string; keys: string[] }[];
}

/** One call to the model: the prompt in, the parsed JSON out (undefined = not reachable). Tests inject a fake. */
export type UnderstandRunner = (system: string, prompt: string, schema: Record<string, unknown>) => Promise<any | undefined>;
let runner: UnderstandRunner | undefined;
export function setUnderstandRunner(r: UnderstandRunner | undefined): void { runner = r; }

const str = { type: "string" };
export const UNDERSTAND_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  required: ["intent", "tickets", "note", "inputs", "confidence", "clarify"],
  properties: {
    intent: { type: "string", enum: [...INTENTS] },
    tickets: { type: "array", items: str },
    note: str,
    inputs: { type: "array", items: { type: "object", additionalProperties: false, required: ["kind", "url", "path", "note", "forTicket"],
      properties: { kind: { type: "string", enum: INPUT_KINDS }, url: str, path: str, note: str, forTicket: str } } },
    confidence: { type: "string", enum: ["high", "low"] },
    clarify: str,
  },
};

/** The exact one-line commands that never need a model (they go straight to executeCommand / the fast rules). */
const EXACT = /^\s*(?:aiw\s+)?(?:(?:approve|reject|cancel|resume|show|status|inputs|run)\s+[A-Za-z][A-Za-z0-9]*-\d+(?:@[\w.-]+)?|start\s+all|status|help|inbox|waiting|rules|new|more|yes|no|ok|okay|\d)\s*[.!]?\s*$/i;
export function isExactCommand(text: string): boolean { return EXACT.test(String(text ?? "")); }

/** Does the message carry something to understand beyond a bare command (a link, a path, or more words with a ticket)? */
export function needsUnderstanding(text: string): boolean {
  const t = String(text ?? "");
  if (isExactCommand(t)) return false;
  const x = extractInputs(t);
  return x.inputs.length > 0 || (x.tickets.length > 0 && !!x.note);
}

function skillText(): string {
  const dir = process.env.AIW_LEAD_KIT ?? path.join(serviceRoot(), "..", "lead-kit");
  try { return fs.readFileSync(path.join(dir, "skills", "aiw-understand", "SKILL.md"), "utf8").replace(/^---[\s\S]*?---\s*/, ""); }
  catch { return "Read the owner's Teams message and return the JSON the schema asks for: intent, tickets, note, inputs (each with forTicket), confidence, clarify. Never invent a ticket, link or path."; }
}

function promptOf(text: string, ctx: UnderstandCtx): string {
  return [
    `<message>\n${text}\n</message>`,
    ctx.quoted ? `<replied_to>\n${ctx.quoted}\n</replied_to>` : "",
    ctx.focus ? `Ticket in focus: ${ctx.focus}` : "",
    ctx.pending?.length ? `Waiting on the owner:\n${ctx.pending.slice(0, 12).map((p) => `- ${p}`).join("\n")}` : "Nothing is waiting on the owner.",
    ctx.projects?.length ? `Known projects: ${ctx.projects.map((p) => `${p.id} (${p.keys.join(", ") || "no Jira key"})`).join("; ")}` : "",
    "Return only the JSON.",
  ].filter(Boolean).join("\n\n");
}

async function defaultRunner(): Promise<UnderstandRunner | undefined> {
  if (process.env.AIW_UNDERSTAND === "code") return undefined;
  if (loadSettings().models.provider === "mock") return undefined;
  return async (system, prompt, schema) => {
    const { getRunner } = await import("../agents/runner.js");
    const r = await getRunner().run({ agent: "understand", tier: "small", system, prompt, schema, tools: [], maxTurns: 1 });
    return r.ok ? r.data : undefined;
  };
}

const KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const squash = (s: string) => s.toLowerCase().replace(/\\/g, "/").replace(/\s+/g, "");

/**
 * Check what the model returned against the message: only tickets, links and paths the message (or the focus /
 * quoted message, for "this ticket") contains; kinds from the list; ids (Figma file + node, Jira key) taken from
 * the link by code, never from the model.
 */
export function validateUnderstood(raw: any, text: string, ctx: UnderstandCtx = {}): Omit<Understood, "refused" | "via"> {
  const hay = squash(`${text}\n${ctx.quoted ?? ""}`);
  const allowedKeys = new Set([...(text.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? []), ...((ctx.quoted ?? "").match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? []), ...(ctx.focus ? [ctx.focus.split("@")[0]] : [])]);
  const intent: UnderstoodIntent = (INTENTS as readonly string[]).includes(raw?.intent) ? raw.intent : "other";
  const tickets = [...new Set((Array.isArray(raw?.tickets) ? raw.tickets : []).map((k: any) => String(k).toUpperCase().trim()).filter((k: string) => KEY.test(k) && allowedKeys.has(k)))] as string[];
  const inputs: InputDraft[] = [];
  for (const i of Array.isArray(raw?.inputs) ? raw.inputs : []) {
    const kind = String(i?.kind ?? "") as InputKind;
    if (!INPUT_KINDS.includes(kind)) continue;
    const url = String(i?.url ?? "").trim();
    const p = String(i?.path ?? "").trim();
    const note = String(i?.note ?? "").trim().slice(0, 2000);
    const forTicket = KEY.test(String(i?.forTicket ?? "").toUpperCase()) && tickets.includes(String(i.forTicket).toUpperCase()) ? String(i.forTicket).toUpperCase() : tickets[0] ?? ctx.focus?.split("@")[0];
    if (kind === "text_note") { if (note) inputs.push({ kind, note, forTicket }); continue; }
    if (url) { if (!hay.includes(squash(url))) continue; inputs.push({ ...classifyUrl(url), ...(note ? { note } : {}), forTicket }); continue; }
    if (p) { if (!hay.includes(squash(p))) continue; inputs.push({ ...classifyPath(p), ...(note ? { note } : {}), forTicket }); }
  }
  const note = String(raw?.note ?? "").trim().slice(0, 4000);
  const confidence = raw?.confidence === "high" ? "high" : "low";
  const clarify = String(raw?.clarify ?? "").trim().slice(0, 300) || undefined;
  return { intent, tickets, note, inputs, confidence, ...(confidence === "low" && clarify ? { clarify } : {}) };
}

/** The code reading (model not reachable, or the switch off): links, paths, keys and the note – nothing guessed. */
function codeReading(text: string, ctx: UnderstandCtx): Omit<Understood, "refused" | "via"> {
  const x = extractInputs(text, ctx.focus?.split("@")[0]);
  const start = /^\s*(please\s+)?(start|pick up|work on|begin)\b/i.test(text);
  return { intent: start ? "start" : "other", tickets: x.tickets, note: x.note, inputs: x.inputs, confidence: start && x.tickets.length ? "high" : "low" };
}

/** T1: read one message. Never throws. */
export async function understandMessage(text: string, ctx: UnderstandCtx = {}, o: { checkDeps?: CheckDeps; roots?: string[] } = {}): Promise<Understood> {
  let base: Omit<Understood, "refused" | "via"> | undefined;
  let via: Understood["via"] = "code";
  let fallback = false;
  if (v39On("understand")) {
    const run = runner ?? await defaultRunner();
    if (run) {
      try {
        const raw = await run(skillText(), promptOf(text, ctx), UNDERSTAND_SCHEMA);
        if (raw && typeof raw === "object") { base = validateUnderstood(raw, text, ctx); via = "claude"; }
        else fallback = true;
      } catch (e: any) { fallback = true; logger.warn("understand: the model call failed – the code reading is used", { error: e?.message }); }
    } else fallback = process.env.AIW_UNDERSTAND !== "code" && loadSettings().models.provider !== "mock" ? true : false;
  }
  if (!base) base = codeReading(text, ctx);
  // the message's note goes in as one input of its own (word for word), for the first ticket
  const inputs = [...base.inputs];
  if (base.note && !inputs.some((i) => i.kind === "text_note")) inputs.push({ kind: "text_note", note: base.note, forTicket: base.tickets[0] ?? ctx.focus?.split("@")[0] });
  const safe = safeInputs(inputs, { roots: o.roots });
  const checked = await checkInputs(safe.ok, o.checkDeps);
  return { ...base, inputs: checked, via, refused: safe.refused, ...(fallback ? { fallback: true } : {}) };
}

/** The context for a call: what waits, the focus, the projects – read from the stores. */
export async function understandCtx(quoted?: string, focus?: string): Promise<UnderstandCtx> {
  const out: UnderstandCtx = { ...(quoted ? { quoted } : {}), ...(focus ? { focus } : {}) };
  try {
    const { pendingItems } = await import("../conductor/tools.js");
    const p = pendingItems();
    const ref = (t: any) => t.source_ref ?? t.id;
    out.pending = [...p.approvals.map((a) => `approval ${ref(a.task)}: ${a.approval.action}`), ...p.questions.map((q) => `question ${ref(q)}`), ...p.starts.map((s) => `waiting to start ${ref(s)}`)];
  } catch { /* nothing waiting */ }
  try { out.projects = loadProjects().map((p) => ({ id: p.id, keys: p.jira?.keys ?? [] })); } catch { /* none */ }
  return out;
}

// ------------------------------------------------------------------ T2: actions with risk stay checked by code

const CLEAR_YES = /^\s*(yes|yep|yeah|y|approve[ds]?|approved|go ahead|lgtm|ship it|confirm(ed)?|do it)\b/i;
const CLEAR_NO = /^\s*(no|nope|reject(ed)?|don'?t|do not|stop)\b/i;

/**
 * T2: may an approve / reject reading be acted on? Only with clear words and a high-confidence reading naming exactly
 * one target (a ticket in the message, or the only thing waiting). Otherwise: one short question, nothing decided.
 */
export function riskyActionCheck(u: Pick<Understood, "intent" | "confidence" | "tickets" | "clarify">, text: string, waiting: string[]): { act: true } | { act: false; ask: string } {
  if (!v39On("safety") || (u.intent !== "approve" && u.intent !== "reject")) return { act: true };
  const clear = u.intent === "approve" ? CLEAR_YES.test(text) : CLEAR_NO.test(text) || /\breject\b/i.test(text);
  const target = u.tickets.length === 1 ? u.tickets[0] : waiting.length === 1 ? waiting[0] : undefined;
  if (u.confidence === "high" && clear && target) return { act: true };
  if (target) return { act: false, ask: `${u.intent === "approve" ? "Approve" : "Reject"} ${target}? Reply "${u.intent === "approve" ? "yes" : "no"} ${target}".` };
  return { act: false, ask: u.clarify || (waiting.length ? `Which one do you mean – ${waiting.slice(0, 5).join(", ")}? Reply e.g. "approve ${waiting[0]}".` : "Nothing is waiting for a decision right now.") };
}

/** T3: the one-line confirmation of what was kept (and what was not). */
export function inputsReplyLine(u: Pick<Understood, "inputs" | "refused" | "fallback" | "note">, stored: { key: string; count: number }[] = []): string {
  const items = u.inputs.filter((i) => i.kind !== "text_note");
  const ok = items.filter((i) => i.check?.ok !== false);
  const bad = items.filter((i) => i.check?.ok === false);
  const parts: string[] = [];
  if (ok.length) parts.push(`With your ${ok.map((i) => labelOf(i as any)).join(", ")}${stored.length ? ` (kept on ${stored.map((s) => s.key).join(", ")})` : ""}.`);
  else if (u.inputs.some((i) => i.kind === "text_note") && stored.length) parts.push(`Your note is kept on ${stored.map((s) => s.key).join(", ")}.`);
  for (const b of bad) parts.push(`⚠️ ${b.check!.detail}.`);
  for (const r of u.refused) parts.push(`⛔ Not kept: ${r.what} – ${r.why}.`);
  if (u.fallback && (items.length || u.note)) parts.push("(The model is not reachable right now, so I read only the ticket, the links and the paths – resend your note when it is back if its meaning matters.)");
  return parts.join("\n");
}
