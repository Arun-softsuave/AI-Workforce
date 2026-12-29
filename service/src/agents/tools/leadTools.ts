import { z } from "zod";
import { recordActivity } from "../../live/activity.js";
import { readDoc, updateSection, sectionName, SECTIONS } from "../../knowledge/designDoc.js";
import { outlineText, section as mdSection } from "../../knowledge/outline.js";
import { latestHandoff, writeHandoff, HANDOFF_MAX_CHARS, type HandoffPhase } from "../../knowledge/handoff.js";
import { getTask, mergeData, type Task } from "../../engine/tasks.js";
import { truncate } from "../../core/util.js";
import { loadSettings, judgmentOn, getProject, v37On, v38On, v39On, v310On, type Settings } from "../../core/config.js";
import { normaliseQuestions } from "../../core/questions.js";
import { diskWatch } from "../../engine/preflight.js";
import { rtmGaps as rtmGapsSync, cleanRtm, saveRtm, rtmBlock } from "../../engine/rtm.js";

/**
 * Tools of the Ticket Lead – the one long-lived agent session per Jira ticket. Through them the lead asks the user,
 * sends its plan for approval, reports progress, reads / updates the design document and finishes. The three "turn
 * enders" (ask_user, request_plan_approval, finish) only RECORD the outcome in `holder`; the runner reads it after the
 * turn and acts (Teams message, approval, PR), then resumes the session with the answer.
 */
export const LEAD_SERVER = "aiw_lead";

export interface LeadOutcome {
  kind: "ask" | "plan" | "finish" | "wait" | "stuck";
  /** wait / stuck: what is in the way */
  reason?: string;
  /** Each question with its options (the recommended one first); options may be empty. */
  questions?: { question: string; options: string[]; title?: string; effects?: string[]; multi?: boolean; why?: string; checked?: string[]; recommendation?: string; scope?: "ticket" | "project" }[];
  summary?: string;
  plan?: string;
  criteria?: { criterion: string; evidence: string }[];
  gaps?: string[];
}
export interface LeadHolder { outcome?: LeadOutcome }
export interface LeadToolsOpts {
  taskId: string; itemId: string; holder: LeadHolder; agentLabel?: string;
  /**
   * One session per phase (workflow.leadSessions = "per-phase"): the plan and the finish of a WORK turn are refused
   * until the phase's handoff note is written – the next phase starts a fresh session from it.
   */
  requireHandoff?: boolean;
  /** 3.7 (G-07): the ticket-map gates on request_plan_approval and finish (the lead's plan / build turns; not fix turns) */
  requireRtm?: boolean;
  /** 2.6.7: runs the repository's CI jobs (the whole suite included) on the committed code; the text for the lead. */
  ciChecks?: (repo?: string, opts?: { failedOnly?: boolean; background?: boolean }) => Promise<string>;
  /** 3.3.3: the result of a background ci_checks that has not been delivered as a message (and what still runs). */
  ciChecksResult?: () => string;
  /** 3.3.3: repositories a ci_checks run is still checking – finish waits for it. */
  ciRunning?: () => string[];
  /** 3.4.0: the finish gate – a refusal text, or the gaps to record with the finish */
  ciProof?: () => { refuse?: string; gaps: string[] };
  /** 3.5.1 (L33): record that the USER accepted a repository's remaining check failures (refused without their answer). */
  acceptFailures?: (repo: string, tests: string[], reason: string) => string;
  /** 3.1: the readers request_info uses (tests inject them; default: the real link reader and lookups). */
  infoDeps?: import("../../knowledge/infoRequest.js").InfoDeps;
  /** 3.8 (A1): the phase this session is in – its required skills gate plan approval, the handoff and finish */
  phase?: () => import("../phaseSkills.js").Phase;
}

/** The design document section the plan is written into (the document has no "Plan" section; "Approach" is it). */
export const PLAN_SECTION = "Approach";

const TOOL_NAMES = ["source_skip", "ask_user", "requirements_map", "request_plan_approval", "goldfish_review", "report_progress", "design_doc_outline", "design_doc_section", "design_doc_read", "design_doc_update", "handoff_note", "brain_note", "save_code_note", "finish", "send_teams", "queue_change", "ci_checks", "ci_checks_result", "accept_failures", "request_info", "flag_situation", "brain_search", "need_source"] as const;

/** 3.1: request_info needs judgment.missingInfo, flag_situation judgment.situations (false = the tool is not offered). */
function toolOn(name: string, s: Settings = loadSettings()): boolean {
  // 3.8 (B3): one way to read the design document – design_doc_section (section "all" for the whole of it)
  if (name === "design_doc_read" && v38On("tools", s)) return false;
  if (name === "source_skip" && !v38On("sourceGate", s)) return false;
  if (name === "request_info") return judgmentOn("missingInfo", s);
  if (name === "flag_situation") return judgmentOn("situations", s);
  if (name === "brain_search") return v39On("brainTickets", s);
  if (name === "need_source") return v310On("scout", s);
  return true;
}

export function leadToolNames(s?: Settings): string[] {
  return TOOL_NAMES.filter((t) => toolOn(t, s)).map((t) => `mcp__${LEAD_SERVER}__${t}`);
}

export const LEAD_TOOLS_RULE = [
  "# Your tools",
  "- ask_user, request_plan_approval and finish END YOUR TURN: after calling one, stop – no more tool calls or text. You are resumed with the answer, the approval or the next job.",
  "- Questions and approvals go through these tools only, never as plain text.",
  "- requirements_map, then goldfish_review, before request_plan_approval (required).",
  "- report_progress at each milestone: one line, the phase (understand, plan, build, review, verify), rough progress.",
  "- design_doc_outline, then design_doc_section (design_doc_read only for all of it); design_doc_update keeps it current.",
  "- handoff_note before request_plan_approval and finish: the next phase starts FRESH from the design document and this note – only what neither the document nor the code says.",
  "- brain_note saves a durable project fact or lesson.",  "- ci_checks: quick checks on committed code; the full CI runs on GitHub after the PR. Never the whole suite via Bash.",
  "- save_code_note keeps what you or the explorer found in a repository (files, lines, how it works) for later turns and fixes.",
  "- send_teams writes to the user in Teams: a bold first line, then short bullets, as long as the content needs. When a tool reply contains \"New message from the user\", answer it with send_teams, record any requested change with queue_change, then carry on.",
].join("\n");

/** The phases a lead reports (shown as the ticket's stage on the dashboard). */
export const LEAD_PHASES = ["understand", "plan", "build", "review", "verify"] as const;
export type LeadPhase = typeof LEAD_PHASES[number];

/** Teams messages each lead task has sent through send_teams in this process (sessionRoute: did the chat turn reply?). */
const teamsSent = new Map<string, number>();
export function leadTeamsSent(taskId: string): number { return teamsSent.get(taskId) ?? 0; }

/**
 * A Teams message for a ticket whose session is working right now: kept in data.leadInbox.
 * 3.5.1 (L30): it goes to the LEAD only – pushed straight into its open session (streaming input, setLeadPusher), else
 * in the reply of the lead's next own tool call (never a helper's read tools: withInbox). It stays until the lead
 * answers (send_teams / queue_change); unanswered after LEAD_ACK_MS, Teams is told once.
 */
export interface InboxItem { text: string; at: string; deliveredAt?: string; alerted?: boolean }
export const LEAD_ACK_MS = 10 * 60_000;
let leadPusher: ((taskId: string, text: string) => boolean) | undefined;
/** The running sessions register how to push a message into an open session (claudeLead). */
export function setLeadPusher(f: typeof leadPusher): void { leadPusher = f; }
const inboxOf = (t?: Task): InboxItem[] => (Array.isArray(t?.data.leadInbox) ? t!.data.leadInbox : []);
export const inboxText = (m: InboxItem) => `\n\nNew message from the user – answer it with send_teams (that confirms you got it); record a change with queue_change: ${m.text}`;

export function queueLeadMessage(taskId: string, text: string): void {
  const t = getTask(taskId);
  if (!t) throw new Error(`no task ${taskId}`);
  const item: InboxItem = { text: String(text ?? ""), at: new Date().toISOString() };
  try { if (leadPusher?.(t.id, inboxText(item).trim())) item.deliveredAt = new Date().toISOString(); } catch { /* the next tool reply carries it */ }
  mergeData(t.id, { leadInbox: [...inboxOf(t), item] });
  const timer = setTimeout(() => { void alertUnanswered(t.id); }, LEAD_ACK_MS + 5_000);
  (timer as any).unref?.();
}

/** Take the messages not yet handed to the session (they stay, marked delivered, until the lead answers). */
export function takeLeadInbox(taskId: string): InboxItem[] {
  const t = getTask(taskId);
  const inbox = inboxOf(t);
  const fresh = inbox.filter((m) => !m.deliveredAt);
  if (!t || !fresh.length) return [];
  const now = new Date().toISOString();
  mergeData(t.id, { leadInbox: inbox.map((m) => (m.deliveredAt ? m : { ...m, deliveredAt: now })) });
  return fresh;
}

/** The lead answered (send_teams / queue_change): the delivered messages are done. */
export function ackLeadInbox(taskId: string): void {
  const t = getTask(taskId);
  const inbox = inboxOf(t);
  if (t && inbox.some((m) => m.deliveredAt)) mergeData(t.id, { leadInbox: inbox.filter((m) => !m.deliveredAt) });
}

/** 3.5.1 (L30): a message the lead has not answered after LEAD_ACK_MS – the user hears it once, with what happens next. */
export async function alertUnanswered(taskId: string, now = Date.now()): Promise<number> {
  const t = getTask(taskId);
  const inbox = inboxOf(t);
  const late = inbox.filter((m) => !m.alerted && now - Date.parse(m.at) >= LEAD_ACK_MS);
  if (!t || !late.length) return 0;
  mergeData(t.id, { leadInbox: inbox.map((m) => (late.includes(m) ? { ...m, alerted: true } : m)) });
  try {
    const { notify } = await import("../../notify/router.js");
    const ref = t.source_ref ?? t.id;
    const what = late.map((m) => `"${truncate(m.text, 120)}"`).join(", ");
    await notify({ kind: "info", taskId: t.id, taskRef: ref, title: `⏳ ${ref} – your message isn't confirmed yet`,
      body: `${ref}'s session has not confirmed your message yet (${what}). ${late.some((m) => m.deliveredAt) ? "It was handed to the session; it answers at its next step." : "The session hasn't picked it up yet – it gets it at its next step."} Nothing is lost: the message stays until the session answers.`,
      dedupeKey: `lead-inbox-late:${t.id}:${late[0].at}` });
  } catch { /* the inbox keeps the message */ }
  return late.length;
}

/** The lead's Teams text as written: trimmed, runs of blank lines collapsed – never cut (the channel splits long text). */
export const tidyForTeams = (text: string): string => text.trim().replace(/\n{3,}/g, "\n\n");

type Reply = { content: { type: "text"; text: string }[] };
const reply = (text: string): Reply => ({ content: [{ type: "text", text }] });
const errMsg = (e: any) => String(e?.message ?? e).slice(0, 300);

/** 3.1: add questions to this turn's ask (several requests in one turn become one message), or record a new ask. */
function addAsk(holder: LeadHolder, questions: { question: string; options: string[] }[]): string {
  if (holder.outcome?.kind === "ask") { holder.outcome = { ...holder.outcome, questions: [...(holder.outcome.questions ?? []), ...questions].slice(0, 8) }; return ""; }
  return setOutcome(holder, { kind: "ask", questions });
}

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

/** ask_user's questions: plain strings or { question, options } (options: at most 4, the recommended one first). */
/** 3.8 (A1): the refusal when the phase's required skills were not loaded by this ticket's sessions (or undefined). */
export async function skillGate(taskId: string, phase: import("../phaseSkills.js").Phase): Promise<string | undefined> {
  const P = await import("../phaseSkills.js");
  const E = await import("../../engine/sessionEvents.js");
  return P.skillGateText(phase, P.missingSkills(phase, E.skillsLoaded(taskId)));
}

export function cleanQuestions(xs: unknown): import("../../engine/askLadder.js").AskQ[] {
  if (!Array.isArray(xs)) return [];
  return xs.map((x: any) => {
    if (typeof x === "string") return { question: x.trim(), options: [] };
    const n = normaliseQuestions([{ ...x, question: String(x?.question ?? "") }])[0];
    const q: import("../../engine/askLadder.js").AskQ = { question: String(x?.question ?? "").trim(), options: n?.options ?? [] };
    if (n?.title) q.title = n.title;
    if (n?.effects) q.effects = n.effects;
    if (n?.multi) q.multi = true;
    if (typeof x?.why_it_matters === "string" && x.why_it_matters.trim()) q.why = x.why_it_matters.trim();
    if (Array.isArray(x?.checked)) q.checked = x.checked.map((c: unknown) => String(c ?? "").trim()).filter(Boolean).slice(0, 10);
    if (typeof x?.recommendation === "string" && x.recommendation.trim()) q.recommendation = x.recommendation.trim();
    if (x?.scope === "project" || x?.scope === "ticket") q.scope = x.scope;
    return q;
  }).filter((q) => q.question);
}

const cleanList = (xs: unknown): string[] => (Array.isArray(xs) ? xs.map((x) => String(x ?? "").trim()).filter(Boolean) : []);

/** Goldfish rounds a ticket's plan may have: the review and one re-audit (EGM: "each stage allows a maximum of 1 re-audit"). */
export const GOLDFISH_MAX_ROUNDS = 2;

/**
 * The plan gate (§3): request_plan_approval is refused until goldfish_review has run on the design document. Off only
 * with AIW_NO_GOLDFISH_GATE=1 (tests of other behaviour). Returns the refusal text, or undefined when the plan may go.
 */
export function goldfishGate(taskId: string): string | undefined {
  if (process.env.AIW_NO_GOLDFISH_GATE === "1") return undefined;
  const t = getTask(taskId);
  if (!t) return undefined;
  if (t.data.goldfishReview?.rounds > 0) return undefined;
  return "Not sent: run goldfish_review first. Fresh reviewers must read the design document (Approach, Files, Contract, Tests) before the plan goes to the user. Write the plan into the design document with design_doc_update, call goldfish_review, resolve what it finds, then call request_plan_approval again.";
}

/**
 * 3.7 (G-07): the ticket-map gate – the plan and the finish are refused while a ticket line has no criterion or a left-out
 * line was not accepted by the user. Off with workflow.v37.rtm=false. Returns the refusal, or undefined.
 */
export function rtmGate(taskId: string): string | undefined {
  if (!v37On("rtm")) return undefined;
  const t = getTask(taskId);
  if (!t) return undefined;
  const gaps = rtmGapsSync(t.data?.rtm, t.data);
  if (!gaps.length) return undefined;
  return `Not sent: the ticket map is not complete (skill aiw-requirements):\n${gaps.map((g) => `- ${g}`).join("\n")}\nFix it with requirements_map, then call this again.`;
}

async function scopeOf(taskId: string): Promise<string> {
  if (!v37On("rtm")) return "";
  const t = getTask(taskId);
  const R = await import("../../engine/rtm.js");
  return R.scopeLine(t?.data?.rtm, t?.data);
}

/** The model tier the goldfish reviewers run on: reading one document is a small job (S / M → small; L → medium). */
export function goldfishTier(_size?: string | null): "small" | "medium" {
  // 2.4: quality first – fresh eyes are a check, so every size keeps the reviewers' medium tier (2.3 used small for S / M)
  return "medium";
}

/** The phase a handoff note belongs to: plan until the plan is approved, then build. */
export function leadPhaseOf(taskId: string): Exclude<HandoffPhase, "fix"> {
  return getTask(taskId)?.data?.lead?.phase === "build" ? "build" : "plan";
}

/**
 * The handoff gate (Navex "one task per context"): with one session per phase, the plan (phase plan) and the finish
 * (phase build) are refused until that phase's handoff note exists. Returns the refusal text, or undefined.
 */
export function handoffGate(itemId: string, phase: Exclude<HandoffPhase, "fix">): string | undefined {
  if (latestHandoff(itemId, phase)) return undefined;
  const next = phase === "plan" ? "the build" : "the pull-request fixes";
  return `Not recorded: write the handoff note first (handoff_note) – ${next} starts a FRESH session from the design document and this note. Only what it cannot derive: decisions not in the document yet, what you tried and rejected (and why), constraints it will hit, where you stopped. Then call this again.`;
}

/** Report of one goldfish round: what each fresh reviewer understood and asked, as markdown. */
function goldfishReport(round: number, version: number, results: { check: string; understanding?: string; findings: { question: string; kind: string; section?: string; options: string[] }[] }[]): string {
  const lines = [`# Goldfish review – round ${round} (design document v${version})`, ""];
  for (const r of results) {
    lines.push(`## ${r.check}`);
    if (r.understanding) lines.push(`Understood: ${r.understanding}`, "");
    if (!r.findings.length) lines.push("No questions – ready.", "");
    for (const [i, f] of r.findings.entries()) lines.push(`${i + 1}. [${f.kind}${f.section ? ` · ${f.section}` : ""}] ${f.question}${f.options.length ? ` (options: ${f.options.join(" / ")})` : ""}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** The tool handlers (also used by the unit tests without the SDK). */
export function leadToolHandlers(o: LeadToolsOpts): Record<string, (args: any) => Promise<Reply>> {
  const { taskId, itemId, holder } = o;
  const raw: Record<string, (args: any) => Promise<Reply>> = {
    /** 3.8 (A2): skip one required source with a reason (recorded; shown in the plan message and the report). */
    async source_skip(args: any) {
      const id = String(args?.id ?? "").trim();
      const why = String(args?.why ?? "").trim();
      if (!id || !why) return reply("source_skip needs the source id and why.");
      // 3.10: a service that is down is waited for – never planned around
      if (o.phase?.() === "plan") {
        const t0 = getTask(itemId);
        const down = t0 ? (await (await import("../../engine/sourceLedger.js")).sourcesDown(t0).catch(() => [])) : [];
        if (down.length) { o.holder.outcome = { kind: "wait", reason: `${[...new Set(down.map((d) => d.provider))].join(" and ")} cannot be reached; the plan needs ${down.map((d) => d.label).join(", ")}` }; return reply("That source cannot be opened because its service is down. The ticket waits for it and you are resumed then. End your turn now."); }
      }
      const E = await import("../../engine/sessionEvents.js");
      E.recordEvent(itemId, "source_skip", { ref: id, detail: why.slice(0, 300), phase: o.phase?.() });
      return reply(`Skipped ${id}: ${why}. It is listed in the plan message.`);
    },

    async ask_user(args: any) {
      const questions = cleanQuestions(args?.questions);
      if (!questions.length) return reply("ask_user needs at least one question. Nothing was recorded.");
      if (v310On("questionFormat") && questions.length > 4) return reply("ask_user takes at most 4 questions at a time. Keep the ones where a wrong guess costs most; decide the small ones yourself (say so in the design document's Decisions). Nothing was recorded.");
      if (questions.length > 8) return reply("ask_user takes at most 8 questions – merge or drop some. Nothing was recorded.");
      // 3.8 (C1): the ask ladder – a question says what was already checked, why it matters and what you recommend
      const A = await import("../../engine/askLadder.js");
      const ladder = A.ladderGate(questions);
      if (ladder) return reply(ladder);
      // 3.8 (C2): never ask twice – an answered question (this ticket, or project-wide) comes back without a message
      const { fresh, reused } = A.splitAnswered(itemId, questions);
      if (!fresh.length) return reply(`Already answered – nothing sent:\n${reused.map((r) => `- ${r.question} → ${r.answer} (${r.by}, ${r.at.slice(0, 10)})`).join("\n")}\nUse these answers and carry on.`);
      const open = A.openDuplicate(itemId, fresh);
      if (open) return reply(open);
      const note = setOutcome(holder, { kind: "ask", questions: fresh });
      return reply((reused.length ? `Already answered (not asked again):\n${reused.map((r) => `- ${r.question} → ${r.answer}`).join("\n")}\n` : "") + "Questions recorded. End your turn now; you will be resumed with the answers." + note);
    },

    /** 3.7 (G-07): the ticket map – every line of the ORIGINAL ticket as a row, each linked to the criteria that prove it. */
    async requirements_map(args: any) {
      const { rows, errors } = cleanRtm(args?.rows);
      if (!rows.length) return reply(`requirements_map needs the rows (one per line of the ticket: use-case steps, UI expectations, edge cases, rules, design frames).${errors.length ? ` Problems: ${errors.join("; ")}.` : ""} Nothing was recorded.`);
      const rtm = saveRtm(taskId, rows);
      const t = getTask(taskId);
      const gaps = rtmGapsSync(rtm, t?.data);
      return reply(`Ticket map v${rtm.version} saved: ${rows.length} rows, ${rtm.criteria.length} criteria.${errors.length ? ` Skipped: ${errors.join("; ")}.` : ""}${gaps.length ? `\nStill open (the plan and finish are refused until these are fixed):\n${gaps.map((g) => `- ${g}`).join("\n")}` : "\nComplete – every ticket line has a criterion or an accepted cut."}`);
    },

    async request_plan_approval(args: any) {
      const summary = String(args?.summary ?? "").trim();
      const plan = String(args?.plan ?? "").trim();
      if (!plan) return reply("request_plan_approval needs the plan. Nothing was recorded.");
      // §3 (EGM): the plan goes to the user only after fresh eyes read the design document – enforced here, not in the prompt
      const gate = goldfishGate(taskId);
      if (gate) return reply(gate);
      if (o.requireHandoff) { const h = handoffGate(itemId, "plan"); if (h) return reply(h); }
      // 3.7 (G-07): every line of the ticket is in the plan, or the user accepted leaving it out
      const rg = o.requireRtm ? rtmGate(taskId) : undefined;
      if (rg) return reply(rg);
      // 3.7 (G-04 / G-26): linked tickets and the requirement ids the ticket names were actually read
      if (o.requireRtm && v37On("research")) { const r = (await import("../../knowledge/research.js")).researchGate(itemId); if (r) return reply(r); }
      // 3.8 (A1, A2): the phase's skills were really loaded, and every required source was read or skipped with a reason
      if (o.requireRtm) {
        const sg = await skillGate(taskId, o.phase?.() ?? "plan");
        if (sg) return reply(sg);
        const SL = await import("../../engine/sourceLedger.js");
        const src = await SL.sourceGate(itemId);
        if (src) return reply(src);
      }
      let docNote = "";
      try { updateSection(itemId, PLAN_SECTION, plan, "plan sent for approval"); }
      catch (e) { docNote = ` (The design document could not be updated: ${errMsg(e)})`; }
      // 3.7 (G-11): the plan message says what it leaves out and whether the use case still works
      const scope = o.requireRtm ? await scopeOf(taskId) : "";
      let skipped = "", design = "";
      // 3.10.1: which design it builds from, and how to correct it – always said
      if (o.requireRtm && v310On("designFinder")) { const now = getTask(itemId); if (now) design = (await import("../../engine/designFinder.js")).designLine(now); }
      try { const SL = await import("../../engine/sourceLedger.js"); const sk = SL.skippedSources(itemId); if (sk.length) skipped = `Sources not read (and why):\n${sk.map((x) => `- ${x.id}: ${x.why}`).join("\n")}`; } catch { /* none */ }
      const note = setOutcome(holder, { kind: "plan", summary, plan: [plan, design, scope, skipped].filter(Boolean).join("\n\n") });
      return reply("Plan sent for approval. End your turn now." + note + docNote);
    },

    /**
     * §3 – goldfish review (Google's elephant–goldfish model): FRESH reviewers with no history read only the design
     * document and the files it names. Readiness (can I build this first time? – it restates the work, so it is also the
     * comprehension test) for every ticket; critic too for L and two-repository tickets. At most GOLDFISH_MAX_ROUNDS.
     */
    async goldfish_review() {
      const t = getTask(taskId);
      if (!t) return reply("No ticket.");
      const prev = t.data.goldfishReview ?? { rounds: 0 };
      const G = await import("../../knowledge/goldfish.js");
      const profile = G.goldfishProfile(t);
      // only the rounds the ticket's size needs (S: one), never more than GOLDFISH_MAX_ROUNDS
      const maxRounds = Math.max(1, Math.min(GOLDFISH_MAX_ROUNDS, profile.maxRounds || 1));
      if (prev.rounds >= maxRounds) {
        return reply(`Round limit reached (${maxRounds}). Do not run it again: put what is still open under "Open questions" in the design document as accepted trade-offs (one line each, with why), and send the plan.`);
      }
      const doc = readDoc(itemId);
      if (!doc || !doc.sections.Approach?.trim()) return reply("The design document has no plan yet. Write Approach, Files to change and why, Tests (and Contract for two repositories) with design_doc_update first.");
      const { getRunner } = await import("../runner.js");
      const { partsOf, addUsage } = await import("../../engine/tasks.js");
      const roots = partsOf(t.id).filter((p) => p.worktree).map((p) => ({ id: p.project_id, path: p.worktree! }));
      const checks = profile.checks.length ? profile.checks : (["readiness"] as const);
      // the reviewers' model tier (medium – quality first, 2.4)
      const call = G.runnerCall(getRunner(), goldfishTier(t.size), v37On("verify") ? roots.map((r) => r.path) : []);
      const results: { check: string; understanding?: string; findings: ReturnType<typeof G.significantQuestions> }[] = [];
      // 2.6: the reviewers are independent (each reads only the document) – they run at the same time, not one after another
      const runs = await Promise.all(checks.map(async (c) => ({ c, r: await call(G.agentFor(c), G.goldfishPrompt(itemId, c, roots)) })));
      for (const { c, r } of runs) {
        // 2.4 (F3): a steps row with the cache split – the cost view and the daily budget see the goldfish too
        try { const { recordUsage } = await import("../../engine/tasks.js"); recordUsage(`goldfish:${c}`, r as any, { taskId: t.id, agent: G.agentFor(c) }); } catch { try { addUsage(t.id, (r.tokensIn ?? 0) + (r.tokensOut ?? 0), r.costUsd ?? 0); } catch { /* usage is best effort */ } }
      }
      for (const { c, r } of runs) {
        if (!r.ok) return reply(`The ${c} reviewer could not run (${errMsg(r.error)}). Try goldfish_review once more; if it fails again, say so in the plan.`);
        results.push({ check: c, understanding: typeof r.data?.understanding === "string" ? r.data.understanding : undefined, findings: G.significantQuestions(c, r.data) });
      }
      const round = prev.rounds + 1;
      const report = goldfishReport(round, doc.version, results);
      let file = "";
      try {
        const fs = await import("node:fs"); const path = await import("node:path");
        file = path.join(path.dirname(doc.path), `goldfish-round-${round}.md`);
        fs.writeFileSync(file, report);
      } catch { /* the report is also in the reply */ }
      const open = results.reduce((n, r) => n + r.findings.length, 0);
      mergeData(t.id, { goldfishReview: { rounds: round, at: new Date().toISOString(), docVersion: doc.version, open, report: file || undefined } });
      try { recordActivity(taskId, "goldfish", "claude_lead", open ? `Fresh-eyes review: ${open} point${open === 1 ? "" : "s"} to resolve` : "Fresh-eyes review: ready"); } catch { /* best effort */ }
      const how = open
        ? `Resolve each point: a FACT the code or ticket answers → fix the design document (design_doc_update); a PRODUCT decision only the user can make → put it in ONE ask_user batch with options (recommended first); a point you disagree with → write why under "Open questions". ${round < maxRounds ? "Then you may call goldfish_review once more to re-check, or send the plan." : "This was the last round – send the plan with what is left as accepted trade-offs."}`
        : "The document is ready – send the plan with request_plan_approval.";
      return reply(`${report}\n${how}`);
    },

    /**
     * §4 – write back to the Brain: a durable fact about the project (architecture, standards, decisions, glossary,
     * overview) or a lesson. Saved as UNVERIFIED for the team to confirm; never ticket-only details, never secrets.
     */
    /** 3.9 Shared Brain (M8): the team's notes (decisions, requirements, answers, owners, dates) for this ticket's repositories. */
    async brain_search(args: any) {
      const q = String(args?.q ?? args?.query ?? "").trim();
      if (!q) return reply("brain_search needs the words to search for.");
      const t = getTask(taskId);
      if (!t) return reply("No ticket.");
      const { partsOf } = await import("../../engine/tasks.js");
      (await import("../../knowledge/research.js")).recordLookup(itemId, "brain_search", { q });
      const projects = [...new Set([t.project_id, ...partsOf(t.id).map((p) => p.project_id)])];
      const K = await import("../../brain/shared/knowledge.js");      // 3.9.4 (B1): the one read gateway
      const { formatNotes } = await import("../../brain/shared/reader.js");
      const out: string[] = [];
      for (const pid of projects) {
        const notes = await K.searchTeam(pid, q, 8).catch(() => []);
        if (notes.length) out.push(`${projects.length > 1 ? `${pid}:\n` : ""}${formatNotes(notes)}`);
      }
      return reply(out.length ? `${out.join("\n\n")}\n("(not agreed)" = still open in the team; ask before relying on it.)` : `Nothing in the team's notes about "${q}".`);
    },

    /** 3.10: the session found something else this ticket depends on – it joins the must-open list. */
    async need_source(args: any) {
      const what = String(args?.what ?? "").trim(), why = String(args?.why ?? "").trim();
      if (!what || !why) return reply("need_source needs what (a ticket key, a Figma link, document#heading or a file) and why.");
      return reply((await import("../../engine/contextNeeds.js")).addNeed(itemId, what, why));
    },

    async brain_note(args: any) {
      const kind = String(args?.kind ?? "").trim();
      const text = String(args?.text ?? "").trim().replace(/\s+/g, " ");
      const repo = String(args?.repository ?? "").trim();
      if (!text) return reply("brain_note needs the text.");
      if (text.length > 400) return reply("Keep a note to one or two sentences (at most 400 characters).");
      if (/(sk-|ghp_|github_pat_|xox[bp]-|AKIA)[A-Za-z0-9_-]{8,}|password\s*[:=]/i.test(text)) return reply("Not saved: the note looks like it contains a secret.");
      const t = getTask(taskId);
      if (!t) return reply("No ticket.");
      const { partsOf } = await import("../../engine/tasks.js");
      const repos = [...new Set([t.project_id, ...partsOf(t.id).map((p) => p.project_id)])];
      const target = repo && repos.includes(repo) ? repo : repos.length === 1 ? repos[0] : "";
      if (!target) return reply(`Say which repository it is about: ${repos.join(" or ")}.`);
      const source = t.source_ref ?? t.id;
      try {
        if (kind === "lesson") {
          const { recordLesson } = await import("../../brain/lessons.js");
          recordLesson(target, { kind: "review", text, source });
        } else {
          const files = ["overview", "architecture", "standards", "decisions", "glossary"];
          if (!files.includes(kind)) return reply(`kind must be one of: ${files.join(", ")}, lesson.`);
          const { addFact } = await import("../../brain/handbook.js");
          const { getProject } = await import("../../core/config.js");
          addFact(getProject(target)?.local?.path ?? target, kind as any, text, source, "unverified");
        }
      } catch (e) { return reply(`Not saved: ${errMsg(e)}`); }
      mergeData(t.id, { brainNotes: [...(t.data.brainNotes ?? []), { kind, repo: target, text, at: new Date().toISOString() }] });
      return reply(`Saved to the ${target} Brain as an unverified ${kind} (the team confirms it).`);
    },

    /** §4 – the ticket's code note per repository (knowledge/codeNote.ts): later turns get it back with what changed since. */
    async save_code_note(args: any) {
      const text = String(args?.text ?? "").trim();
      const repo = String(args?.repository ?? "").trim();
      const files = cleanList(args?.files).slice(0, 60);
      if (!text) return reply("save_code_note needs the text.");
      const t = getTask(taskId);
      if (!t) return reply("No ticket.");
      const { partsOf } = await import("../../engine/tasks.js");
      const parts = partsOf(t.id);
      const part = parts.find((p) => p.project_id === repo) ?? (parts.length === 1 ? parts[0] : undefined);
      if (!part?.worktree) return reply(`Say which repository: ${parts.map((p) => p.project_id).join(" or ")}.`);
      try {
        const { writeCodeNote } = await import("../../knowledge/codeNote.js");
        writeCodeNote(t.id, part.project_id, part.worktree, text.slice(0, 12_000), files);
      } catch (e) { return reply(`Not saved: ${errMsg(e)}`); }
      return reply(`Code note for ${part.project_id} saved (${files.length} file${files.length === 1 ? "" : "s"} tracked for changes).`);
    },

    async report_progress(args: any) {
      const text = String(args?.text ?? "").trim();
      if (!text) return reply("ok");
      const pct = typeof args?.pct === "number" && Number.isFinite(args.pct) ? Math.max(0, Math.min(100, Math.round(args.pct))) : undefined;
      const phase = LEAD_PHASES.includes(args?.phase) ? args.phase as LeadPhase : undefined;
      try { recordActivity(taskId, o.agentLabel ?? "lead", "claude_lead", text, pct); } catch { /* the live line is best effort */ }
      // the dashboard shows the phase and progress at once, not only when the turn ends (L2 / L18)
      if (phase || pct !== undefined) {
        try {
          const t = getTask(taskId);
          if (t) {
            mergeData(t.id, { lead: { ...(t.data.lead ?? {}), ...(phase ? { livePhase: phase } : {}), ...(pct !== undefined ? { livePct: pct } : {}), liveAt: new Date().toISOString() } });
            const { publish } = await import("../../live/bus.js");
            publish("item", { taskId: t.id, ref: t.source_ref, phase, pct });
          }
        } catch { /* progress is best effort */ }
      }
      return reply("ok");
    },

    /** Navex doc_outline: the sections that are filled, with what each costs to read – read this before a section. */
    async design_doc_outline() {
      try {
        const doc = readDoc(itemId);
        if (!doc?.text?.trim()) return reply("No design document yet.");
        const filled = SECTIONS.filter((s) => doc.sections[s]?.trim());
        const empty = SECTIONS.filter((s) => !doc.sections[s]?.trim());
        const rows = filled.map((s) => `- ${s} (~${Math.ceil(doc.sections[s].length / 4)} tokens)`);
        return reply(`${doc.title} – design document v${doc.version}\n${rows.join("\n") || "- (no section filled yet)"}${empty.length ? `\nEmpty: ${empty.join(", ")}` : ""}\nRead one with design_doc_section.`);
      } catch (e) {
        return reply(`The design document could not be read: ${errMsg(e)}`);
      }
    },

    /** Navex doc_section: one section by name (short names work: approach, files, tests, contract, decisions …). */
    async design_doc_section(args: any) {
      const want = String(args?.section ?? "").trim();
      if (!want) return reply(`Name a section: ${SECTIONS.join(", ")}.`);
      try {
        const doc = readDoc(itemId);
        if (!doc?.text?.trim()) return reply("No design document yet.");
        if (/^(all|whole|everything|\*)$/i.test(want)) return reply(doc.text);
        let name: string | undefined;
        try { name = sectionName(want); } catch { name = undefined; }
        if (name) {
          const body = (doc.sections as Record<string, string>)[name]?.trim();
          return reply(body ? `## ${name}\n\n${body}` : `${name} is empty.`);
        }
        const any = mdSection(doc.text, want);
        return reply(any ?? `No section "${want}". Sections: ${SECTIONS.join(", ")}.`);
      } catch (e) {
        return reply(`The design document could not be read: ${errMsg(e)}`);
      }
    },

    /** The phase's handoff note (knowledge/handoff.ts): what the next phase's fresh session needs and cannot derive. */
    async handoff_note(args: any) {
      const text = String(args?.text ?? "").trim();
      if (!text) return reply("handoff_note needs the text.");
      if (/(sk-|ghp_|github_pat_|xox[bp]-|AKIA)[A-Za-z0-9_-]{8,}|password\s*[:=]/i.test(text)) return reply("Not saved: the note looks like it contains a secret.");
      const asked = String(args?.phase ?? "").trim();
      const phase: HandoffPhase = asked === "plan" || asked === "build" || asked === "fix" ? asked : leadPhaseOf(taskId);
      try {
        const e = writeHandoff(itemId, phase, text);
        const cut = e.text.length < text.length ? ` (cut to ${HANDOFF_MAX_CHARS} characters – keep it shorter)` : "";
        return reply(`Handoff note for the ${phase} phase saved${cut}.`);
      } catch (err) {
        return reply(`Not saved: ${errMsg(err)}`);
      }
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
      if (o.requireHandoff) { const h = handoffGate(itemId, "build"); if (h) return reply(h); }
      { const sg = o.phase ? await skillGate(taskId, o.phase()) : undefined; if (sg) return reply(sg); }
      // 3.9 (T6): every link, file and folder the owner sent in Teams was opened (or skipped with a reason)
      { const ig = (await import("../../engine/userInputs.js")).inputGate(itemId, "finish"); if (ig) return reply(ig); }
      { const busy = o.ciRunning?.() ?? []; if (busy.length) return reply(`Not yet: ci_checks is still running on ${busy.join(", ")} – wait for its result, then finish.`); }
      const proof = o.ciProof?.();
      if (proof?.refuse) return reply(proof.refuse);
      // 3.7 (G-07): the map is complete, and every criterion of it has evidence in finish
      {
        const rg = o.requireRtm ? rtmGate(taskId) : undefined;
        if (rg) return reply(rg);
        const R = await import("../../engine/rtm.js");
        const missing = o.requireRtm && v37On("rtm") ? R.unprovenCriteria(getTask(taskId)?.data?.rtm, criteria) : [];
        if (missing.length) return reply(`Not finished: these acceptance criteria of the ticket map have no evidence in finish:\n${missing.map((m) => `- ${m}`).join("\n")}\nProve each (a test id that ran, a screenshot, a file:line), or – if it can't be done – ask_user whether to leave its row out. Then call finish again with every criterion.`);
        // 3.7 (G-33): a test id given as evidence must be one a recorded run passed (when the runner wrote a report)
        if (o.requireRtm && v37On("testProof")) {
          const { partsOf } = await import("../../engine/tasks.js");
          const ids = partsOf(taskId).flatMap((p) => (Array.isArray(p.data?.leadCi?.tests?.ids) ? p.data.leadCi.tests.ids : []));
          const fake = R.unprovenTestIds(criteria, ids);
          if (fake.length) return reply(`Not finished: these test ids are given as evidence but no recorded ci_checks run passed them:\n${fake.map((m) => `- ${m}`).join("\n")}\nRun ci_checks on the current commit (it records the runner's own report), then cite ids from that run – or give other evidence.`);
        }
      }
      for (const g of proof?.gaps ?? []) if (!gaps.includes(g)) gaps.push(g);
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
        await notify({ kind: "info", taskId: t?.id ?? taskId, taskRef: ref, title: `💬 ${ref}`, body: tidyForTeams(text), urgent: true, dedupeKey: `lead-chat:${Date.now()}:${n}` });
        teamsSent.set(taskId, n);
        ackLeadInbox(taskId);
        return reply("sent");
      } catch (e) {
        return reply(`Not sent: ${errMsg(e)}`);
      }
    },

    async ci_checks(args: any) {
      if (!o.ciChecks) return reply("ci_checks is not available in this session.");
      try { return reply(await o.ciChecks(typeof args?.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined, { failedOnly: args?.failed_only === true, background: args?.background === true })); }
      catch (e) { return reply(`ci_checks could not run: ${errMsg(e)}`); }
    },

    /** 3.5.1 (L33): the user accepted these failures (after ask_user) – the finish check then lets them through. */
    async accept_failures(args: any) {
      if (!o.acceptFailures) return reply("accept_failures is not available in this session.");
      const tests = Array.isArray(args?.tests) ? args.tests.map((x: any) => String(x).trim()).filter(Boolean) : [];
      return reply(o.acceptFailures(String(args?.repo ?? "").trim(), tests, String(args?.reason ?? "").trim()));
    },

    /** 3.3.3: the result of a background ci_checks, when it did not arrive as a message. */
    async ci_checks_result() {
      return reply(o.ciChecksResult ? o.ciChecksResult() : "No background ci_checks in this session.");
    },

    /** 3.1 (A1): something the work depends on is missing – code fetches it (link, ticket, PR, document, code graph) or asks. */
    async request_info(args: any) {
      if (!toolOn("request_info")) return reply("request_info is not available in this session.");
      const { handleInfoRequest } = await import("../../knowledge/infoRequest.js");
      const r = await handleInfoRequest(taskId, { what: args?.what, why: args?.why, source: args?.source, kind: args?.kind, blocking: !!args?.blocking }, o.infoDeps);
      if (r.kind === "ask") return reply(r.reply + addAsk(holder, [r.question]));
      return reply(r.reply);
    },

    /** 3.1 (B1): a stage doesn't fit this ticket – one move from a fixed list; code checks it and acts (or asks). */
    async flag_situation(args: any) {
      if (!toolOn("flag_situation")) return reply("flag_situation is not available in this session.");
      const { handleFlag } = await import("../../engine/situations.js");
      const { isFrontendProject } = await import("../../engine/steps.js");
      const r = await handleFlag(taskId, { what: args?.what, why: args?.why, move: args?.move, options: args?.options },
        (id) => { const p = getProject(id); return !!p && isFrontendProject(p); });
      if (r.kind === "ask") return reply(r.reply + addAsk(holder, [r.question]));
      return reply(r.reply);
    },

    async queue_change(args: any) {
      const text = String(args?.text ?? "").trim();
      if (!text) return reply("queue_change needs the change. Nothing was queued.");
      const t = getTask(taskId);
      if (!t) return reply(`Not queued: the task ${taskId} was not found.`);
      mergeData(t.id, { feedback: [...(Array.isArray(t.data.feedback) ? t.data.feedback : []), text] });
      ackLeadInbox(t.id);
      return reply("queued – applied in your next work turn");
    },
  };
  // every reply carries the messages the user sent while this session was working (queueLeadMessage)
  const out: Record<string, (args: any) => Promise<Reply>> = {};
  for (const [name, h] of Object.entries(raw)) out[name] = HELPER_SHARED_TOOLS.has(name) ? h : async (args: any) => withInbox(taskId, await h(args));
  return out;
}

/** Append the waiting user messages (data.leadInbox) to a tool reply and clear them. */
/** 3.5.1 (L30): the lead tools helpers are given too (HELPER_READ_TOOLS) – their replies never carry the user's messages. */
export const HELPER_SHARED_TOOLS = new Set(["design_doc_outline", "design_doc_section", "ci_checks_result"]);

function withInbox(taskId: string, r: Reply): Reply {
  let inbox: InboxItem[] = [];
  try { inbox = takeLeadInbox(taskId); } catch { /* the inbox is best effort */ }
  // 3.7 (G-30): the disk watch – below the floor the lead is told to stop and ask the user, before ENOSPC
  let disk: string | undefined;
  try { if (v37On("preflight")) disk = diskWatch(); } catch { /* best effort */ }
  if (!inbox.length && !disk) return r;
  const extra = inbox.map((m) => inboxText(m)).join("") + (disk ? `\n\n${disk}` : "");
  return { content: [...r.content.slice(0, -1), { type: "text", text: `${r.content[r.content.length - 1]?.text ?? ""}${extra}` }] };
}

/** 3.10 (part 6): the tools every ticket uses, there from the first call; the others are found by tool search when needed. */
export const ALWAYS_LOADED = new Set(["ask_user", "request_plan_approval", "finish", "requirements_map", "goldfish_review", "design_doc_outline", "design_doc_section", "design_doc_update", "handoff_note", "brain_search", "source_skip", "need_source", "ci_checks", "report_progress", "send_teams"]);

/** In-process MCP server (Claude Agent SDK) with the lead tools for one ticket session. */
export async function createLeadToolsServer(o: LeadToolsOpts): Promise<any> {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk");
  const h = leadToolHandlers(o);
  return createSdkMcpServer({
    name: LEAD_SERVER, version: "1.0.0",
    tools: ([
      tool("ask_user", "Ask the user questions only they can answer (1-4), all at once. Not for facts you can look up, broken tools (they are repaired for you) or small choices you can change later (decide and note them). Then END YOUR TURN; you are resumed with the answers.",
        { questions: z.array(z.object({
            question: z.string().describe("One short, self-contained question"),
            title: z.string().optional().describe("3-6 words"),
            options: z.array(z.union([z.string(), z.object({ label: z.string(), effect: z.string().describe("What happens when this is chosen") })])).max(4).optional().describe("2-4 answers to choose from, your recommended one FIRST, each with what it leads to"),
            multi: z.boolean().optional().describe("true when several options can be chosen together"),
          why_it_matters: z.string().optional().describe("What a wrong guess would cost (skill aiw-ask)"),
          checked: z.array(z.string()).optional().describe("Where you already looked: ticket, linked tickets, product document, Figma, code, git history, Brain, sibling tickets - at least two"),
          recommendation: z.string().optional().describe("Your pick and why, in one line"),
          scope: z.enum(["ticket", "project"]).optional().describe("project = the answer holds for every ticket of this project (reused, never asked again)"),
          })).min(1).max(8) }, h.ask_user),
      ...(toolOn("source_skip") ? [tool("source_skip", "A required source (listed under Required sources) you cannot or need not read: its id and why. The user sees the reason in the plan.",
        { id: z.string().describe("The source id from the list, e.g. figma:12:34 or ticket:ABC-1"), why: z.string().describe("Why it is skipped, in one line") }, h.source_skip)] : []),
      tool("requirements_map", "The ticket map (skill aiw-requirements): every line of the ORIGINAL ticket – use-case steps, UI expectations, edge cases, rules, design frames – as a row with the acceptance criteria that prove it. Required before request_plan_approval and finish; call it again whenever the plan or the ticket changes. A row you propose to leave out gets out_of_scope:true and needs the user's answer (ask_user option marked [drops: <row id>]).",
        { rows: z.array(z.object({
            id: z.string().optional().describe("R1, R2 … (stable across updates)"),
            text: z.string().describe("The ticket's own words for this line"),
            kind: z.enum(["use_case", "ui", "edge_case", "rule", "design", "data", "other"]).describe("What kind of line it is"),
            criteria: z.array(z.string()).describe("The acceptance criteria that prove it (exact text; the same criterion may serve several rows)"),
            sources: z.array(z.string()).optional().describe("Ids of the sources that decided this row (from Must open / Required sources), e.g. past:ABC-1"),
            out_of_scope: z.boolean().optional().describe("true = you propose to leave it out (needs the user's acceptance)"),
            why: z.string().optional().describe("Why it is left out"),
          })).min(1) }, h.requirements_map),
      tool("request_plan_approval", "Send your plan for the user's approval (it is also written into the design document). Then END YOUR TURN.",
        { summary: z.string().describe("Two or three sentences: what you will change and why"), plan: z.string().describe("The plan: ordered steps, files, tests, risks") }, h.request_plan_approval),
      tool("report_progress", "Report what you are doing now in one short line, with the phase you are in (shown live on the dashboard).",
        { text: z.string().describe("One short line"), phase: z.enum(LEAD_PHASES).optional().describe("understand, plan, build, review or verify"),
          pct: z.number().min(0).max(100).optional().describe("Rough progress of the whole ticket, 0-100") }, h.report_progress),
      tool("goldfish_review", "Fresh reviewers with no history read ONLY the design document and the files it names, and report what is unclear or wrong. Required before request_plan_approval; at most 2 rounds.",
        {}, h.goldfish_review),
      tool("brain_note", "Save one durable project fact or lesson to the repository's Brain (unverified until the team confirms). Not for ticket-only details.",
        { kind: z.enum(["overview", "architecture", "standards", "decisions", "glossary", "lesson"]), text: z.string().describe("One or two sentences"), repository: z.string().optional().describe("The repository it is about (needed when the ticket has several)") }, h.brain_note),
      ...(toolOn("need_source") ? [tool("need_source", "You found something else this ticket depends on (another ticket, a design frame, a document section, a file): it joins the must-open list, so it cannot be forgotten.",
        { what: z.string().describe("A ticket key, a Figma link, document#heading, or a file path"), why: z.string().describe("What it decides for this ticket, in one line") }, h.need_source)] : []),
      ...(toolOn("brain_search") ? [tool("brain_search", "Search what the team decided (shared brain: Teams, Slack, call transcripts, earlier tickets) - decisions, requirements, answers, owners, dates. Check it before ask_user.",
        { q: z.string().describe("Words to search for, e.g. 'refund limit'") }, h.brain_search, { annotations: { readOnlyHint: true } })] : []),
      tool("save_code_note", "Save what is known about the relevant code of one repository (files, lines, how it works). Later turns and fixes start from it; files that change are flagged.",
        { repository: z.string().describe("The repository id"), text: z.string().describe("The findings, with file:line"), files: z.array(z.string()).describe("The relevant files (repository-relative)") }, h.save_code_note),
      tool("design_doc_outline", "The design document's filled sections with what each costs to read. Read this first, then design_doc_section.", {}, h.design_doc_outline, { annotations: { readOnlyHint: true } }),
      tool("design_doc_section", `Read ONE section of the design document (short names work: approach, files, tests, contract, decisions, criteria). Sections: ${SECTIONS.join(", ")}.`,
        { section: z.string().describe("Section name") }, h.design_doc_section, { annotations: { readOnlyHint: true } }),
      ...(toolOn("design_doc_read") ? [tool("design_doc_read", "Read the WHOLE design document – prefer design_doc_outline + design_doc_section.", {}, h.design_doc_read, { annotations: { readOnlyHint: true } })] : []),
      tool("handoff_note", "Write the handoff for the next phase (it starts a fresh session): decisions not in the design document yet, what you tried and rejected and why, constraints, where you stopped. Short – at most 1500 characters.",
        { text: z.string().describe("The note: short bullets"), phase: z.enum(["plan", "build", "fix"]).optional().describe("Defaults to the phase you are in") }, h.handoff_note),
      tool("design_doc_update", `Replace one section of the design document. Sections: ${SECTIONS.join(", ")}.`,
        { section: z.string().describe("Section name"), text: z.string().describe("The new section text"), reason: z.string().optional().describe("Why it changed") }, h.design_doc_update),
      tool("finish", "Finish the ticket: a summary, every acceptance criterion with its evidence, and any gaps. Then END YOUR TURN.",
        {
          summary: z.string().describe("What was done"),
          criteria: z.array(z.object({ criterion: z.string(), evidence: z.string() })).describe("Each acceptance criterion and the evidence it is met (test, file:line, output)"),
          gaps: z.array(z.string()).optional().describe("What is not done or not proven"),
        }, h.finish),
      tool("send_teams", "Send a message to the user in Teams about this ticket. Plain words, a bold first line, then short bullets; as long as the content needs.",
        { text: z.string().describe("The message") }, h.send_teams),
      tool("queue_change", "Record a change the user asked for; it is applied in your next work turn.",
        { text: z.string().describe("The requested change, self-contained") }, h.queue_change),
      ...(toolOn("request_info") ? [tool("request_info", "Something the work depends on is missing or unreadable: say what, why, and where it is (a link, a ticket key, a PR, a document name, or a question about the code). The plugin fetches it and returns it now; when it can't, a blocking need becomes a question to the user (END YOUR TURN then) and a non-blocking one is recorded as a gap.",
        { what: z.string().describe("What is missing, e.g. 'the API spec for the refund endpoint'"),
          why: z.string().describe("What it blocks or decides"),
          source: z.string().optional().describe("Where it is: a URL, a ticket key, a PR number/URL, a document name, or a code question"),
          kind: z.enum(["url", "ticket", "pr", "document", "code", "other"]).optional().describe("What the source is (guessed when left out)"),
          blocking: z.boolean().optional().describe("true = you cannot do the work correctly without it") }, h.request_info)] : []),
      ...(toolOn("flag_situation") ? [tool("flag_situation", "A stage of the flow doesn't fit this ticket, or the user must know something now. Pick ONE move; the plugin checks it and acts. needs_user and stop_ticket END YOUR TURN (they become a question).",
        { what: z.string().describe("What you found, in plain words"),
          why: z.string().optional().describe("The evidence (file:line, output, ticket text)"),
          move: z.enum(["skip_screenshots", "no_tests_possible", "needs_user", "stop_ticket", "note"]),
          options: z.array(z.string()).max(4).optional().describe("For needs_user: 2-4 answers, your recommended one FIRST") }, h.flag_situation)] : []),
      tool("ci_checks", "Check a repository's COMMITTED code before the PR. Default (localCi quick): the CI jobs' lint / format / type work, the team's checks, the change's tests and the guard tests – minutes; the whole suite, E2E and service jobs run on GitHub's CI after the PR. With localCi full: every CI job exactly as the PR runs them. EVERY failure is listed (with a file holding the complete list): fix them all in one round. failed_only re-runs only the tests that failed last time (minutes) – use it after the fix round, then one full run. background returns at once and the result arrives as a message (do not edit or commit in that repository meanwhile). Commit first.",
        { repo: z.string().optional().describe("Repository name (default: every repository of the ticket)"),
          failed_only: z.boolean().optional().describe("Only the tests that failed in the last ci_checks, each with its job's own command – after the fix round, before the full run"),
          background: z.boolean().optional().describe("Start it and continue with other work; the result arrives as a message") }, h.ci_checks),
      ...(o.ciChecksResult ? [tool("ci_checks_result", "The result of a background ci_checks, if it has not arrived as a message yet; else the last stored result per repository with its failure report.", {}, h.ci_checks_result)] : []),
      ...(o.acceptFailures ? [tool("accept_failures", "ONLY after the user answered (ask_user) that a repository's remaining check failures may be accepted (e.g. they fail only on this computer): records it, so finish lets exactly these failing tests through and the PR lists them. Refused without a newer user answer; a new failing test is never covered.",
        { repo: z.string().describe("Repository name"),
          tests: z.array(z.string()).describe("The failing test ids the user accepted (as ci_checks listed them)"),
          reason: z.string().describe("Why, in the user's terms (e.g. 'fails only with this computer's test database; GitHub CI uses its own')") }, h.accept_failures)] : []),
    ] as any[]).map((t: any) => (ALWAYS_LOADED.has(t.name) ? { ...t, _meta: { ...(t._meta ?? {}), "anthropic/alwaysLoad": true } } : t)),
  });
}
