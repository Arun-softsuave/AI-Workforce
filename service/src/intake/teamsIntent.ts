import { audit } from "../core/db.js";
import { logger } from "../core/log.js";
import { loadSettings, loadProjects } from "../core/config.js";
import { truncate, redactSecrets as redactKnownKeys } from "../core/util.js";
import { formatChoices, optionNumber, plainNumbers } from "../core/questions.js";
import { listTasks, getTask, type Task } from "../engine/tasks.js";
import { decideAndApply, answerTask, cancelTask, resumeTask, tick, isPaused, resumeAll } from "../engine/engine.js";
import { createRequest, resolveProduct } from "../engine/requests.js";
import { statusText, taskNow, inboxSummaryLine } from "../api/ops.js";
import { answerQuestion, answerWithSuggestion } from "../chat/assistant.js";
import { getFocus, setFocus, catchUpText, redactSecrets as redactChatSecrets } from "../notify/chatLog.js";
import { parsePrRef, reviewCommand, startReviewFromText, REVIEW_EDIT } from "../engine/prReview.js";
import { personIn } from "../engine/targets.js";
import { qaCommand, QA_EDIT } from "../engine/qa.js";
import { keysIn, branchesIn } from "../conductor/find.js";
import { isAskQuestion } from "../chat/askDesk.js";
import { pendingItems, approvalWhat, questionWhat, tasksOfTicket, toolStart, type Pending } from "../conductor/tools.js";
import { getAwaiting, setAwaiting, clearAwaiting, type Awaiting } from "../conductor/state.js";
import { conductorEnabled, conductorTurn, runConfirmed, type TurnContext } from "../conductor/conductor.js";
import { legacyAiIntent, legacyValidate, legacyConfirmText, type Intent, type IntentName } from "../conductor/legacyIntent.js";

/**
 * Teams messages, the FAST PATH (IMPLEMENTATION-PLAN W1 step 1, 5.16): plain rules, no model call, under a second.
 *  - a pending follow-up ("what should I change?", "Cancel KAN-45?", a Conductor question) is answered first;
 *  - yes / no / 1..n / approve / status / details X / exact commands with a key, when the target is known (a quoted
 *    bot message – which sets the focus – a single waiting item, or the focus item);
 *  - thanks / ok / hi: a short reply, no action (J11).
 * Everything else goes to the Conductor (conductor/conductor.ts). While the Conductor switch is off, the older intent
 * model (conductor/legacyIntent.ts) and the read-only assistant handle it as before.
 * Approving, rejecting and cancelling only ever happen when it is unambiguous which item the message is about.
 */
export type { Intent, IntentName, Pending };
export { pendingItems };

const refOf = (t: Task) => t.source_ref ?? t.id;
const KEY = /\b([A-Z][A-Z0-9]+-\d+(?:@[\w-]+)?)\b/;
/** 3.9.1: a message that starts a ticket ("start KAN-5 …", "please work on KAN-5 …") – never a follow-up's answer. */
const START_WORDS = /^\s*(?:please\s+)?(?:start|begin|pick up|work on)\b/i;
const YES = /^(y|ya|yes|yeah|yep|yup|ok|okay|k|sure|approve|approved|go|go ahead|go for it|looks good|looks great|lgtm|ship it|proceed|do it|confirm|confirmed|correct|perfect|fine|raise it|raise the pr|create the pr|start|start it)[\s.!👍✅]*$/i;
// "no need to ask", "no problem", "no rush" are not a "no" (the old rules read "no need to ask for approval" as a rejection)
const NO = /^(no|nope|nah|reject|don'?t|do not|change|instead|not quite|wrong|not like that)\b(?!\s+(?:need|problem|worries|rush|hurry|pressure|issues?)\b)[\s,:.\-–]*([\s\S]*)$/i;
const CANCEL = /^(cancel|stop|abort|drop|kill)\b/i;
const NUMBERS = /^\d+(\s*[,;/ ]\s*\d+)*\.?$/;
const STATUS = /\b(status|progress|how('?s| is| are)? .*(going|doing)|update on|what('?s| is) happening|where are we|done yet|any news|how long|how many (minutes|hours)|when will)\b/i;
/** "status?", "any updates?", "how is it going?" – about AI Workforce's own work. Wider questions go further. */
const STATUS_GENERAL = /^(what('?s| is) the )?(status|progress|updates?)\s*\??$|^(how('?s| is) it going|any (news|updates?)|where are we|what are you (doing|working on))\s*\??$/i;
const START = /\b(plan|work on|work|pick up|pick|start|do|implement|fix|take|handle|begin|run|build|develop|look at|look into|resolve|finish|complete|go ahead|proceed)\b/i;
const IMPERATIVE = /^(please\s+)?((can|could|would) you\s+)?(please\s+)?(add|build|create|implement|make|change|update|remove|delete|fix|refactor|rename|introduce|support|allow)\b/i;
const NEVER_MIND = /^(never ?mind|nothing|forget it|skip)\b/i;
const RESUME = /^(please\s+)?(\/?aiw\s+)?(resume|retry|try again|continue it|unpause)\b/i;
/** J11: small talk – a short reply, never an action, never a model call. */
const THANKS = /^(thanks|thank you|thank u|thx|ty|cheers|many thanks|thanks a lot|thank you so much|ok(ay)?,? thanks?( you)?|great,? thanks?|perfect,? thanks?)[\s.!🙂😊👍🙏]*$/i;
const PRAISE = /^(great|nice|cool|awesome|good job|well done|brilliant|excellent|super|wow)[\s.!🙂😊👍🙏🎉]*$/i;
const HELLO = /^(hi|hello|hey|hiya|good (morning|afternoon|evening)|morning)[\s.!🙂😊👋]*$/i;
const OK_ONLY = /^(ok|okay|k|fine|perfect|alright|got it|noted|👍|🙏)[\s.!]*$/i;
const TAKEOVER = /\b(take (it |this |that )?over|taking over|myself|i'?ll (do|finish|handle|take) (it|this|that)|hand(ing)? (it |this )?back|give (it )?back)\b/i;
/** J10: back after being away – one catch-up summary from the chat history. */
const BACK = /^(i'?m back|back( now)?|what did i miss\??|catch me up|anything new( while i was away)?\??)[\s.!]*$/i;

/** Every ticket key in a message, in order, without repeats ("KAN-60, kan-61 and KAN-62"). */
export function ticketKeysIn(text: string): string[] { return keysIn(text); }
function ticketKeyIn(text: string): string | undefined { return keysIn(text)[0]; }

const REPORT = /\b(pdf|pdfs|report|reports|document|summary document)\b/i;
/** "I don't know, you check the code and decide" – the user leaves the decision to the agent. */
const DELEGATE = /\b(you decide|you can decide|decide (it )?yourself|your call|up to you|i (really )?(do ?n'?t|dont) know|no idea|you choose|choose (the )?best|pick (the )?best|(you )?check the codes?|figure (it )?out|whatever you think|as you see fit|(your|a|the) better (plan|implementation|option|approach)|go with your (plan|recommendation|choice)|your recommendation|recommended (one|option))\b/i;

// --------------------------------------------------------------- rules (no AI)

/** What is waiting, one line per ticket (the conversation's current item first), at most `max` lines. */
function describePending(p: Pending, max = 5): string {
  const focus = getFocus();
  const items = [
    ...p.approvals.map((x) => ({ ref: refOf(x.task), what: approvalWhat(x.approval) })),
    ...p.questions.map((t) => ({ ref: refOf(t), what: questionWhat(t) })),
  ];
  const decisions = items.sort((a, b) => (a.ref === focus ? -1 : b.ref === focus ? 1 : 0)).map((x) => `• ${x.ref} – ${x.what}`);
  const starts = [...new Set(p.starts.map((t) => refOf(t).split("@")[0]))];
  // 2.6.2: every decision and every ticket waiting to start is listed (no "and N more"; `max` is kept for callers)
  void max;
  const lines = [...decisions];
  if (starts.length) lines.push(`• waiting to start: ${starts.join(", ")}`);
  return lines.join("\n");
}

const ambiguous = (p: Pending) => ({ reply: `🤔 **Several things are waiting** – start your reply with the ticket, e.g. "${refOf(p.approvals[0]?.task ?? p.questions[0] ?? p.starts[0])} 1"\n\n${describePending(p)}` });

/** The waiting item the conversation is about right now (a quoted message, the last thing we asked, or the ticket last named). */
function focusItem(p: Pending): ReturnType<typeof itemFor> {
  const f = getFocus();
  return f ? itemFor(p, f) : undefined;
}

/** Find the pending item a ref points to ("KAN-42", "KAN-42@nue-backend", "TASK-7"). */
function itemFor(p: Pending, ref: string): { kind: "approval"; task: Task; approval: Pending["approvals"][number]["approval"] } | { kind: "question" | "start"; task: Task } | undefined {
  const t = getTask(ref);
  if (!t) return undefined;
  const a = p.approvals.find((x) => x.task.id === t.id);
  if (a) return { kind: "approval", ...a };
  if (p.questions.some((x) => x.id === t.id)) return { kind: "question", task: t };
  if (p.starts.some((x) => x.id === t.id)) return { kind: "start", task: t };
  return undefined;
}

type RuleResult = { intent: Intent } | { reply: string } | { option: { ref: string; action: string; n: number } } | undefined;

/** Deterministic understanding of common replies (the fast path). Exported for tests. */
export function ruleIntent(text: string, p: Pending = pendingItems(), aiAvailable = true): RuleResult {
  // a command pasted in quotes or as code ("resume FIX-131@nue-backend", `/aiw status`) is the command itself
  const t = text.trim().replace(/^["'“”‘’`]+\s*|\s*["'“”‘’`]+$/g, "").trim();
  if (!t) return undefined;

  // J11 small talk and J10 "I'm back": short replies, no action
  if (THANKS.test(t) || PRAISE.test(t)) return { reply: "You're welcome 👍" };
  if (HELLO.test(t)) return { reply: `Hi 👋 ${inboxSummaryLine()}` };
  if (BACK.test(t)) return { reply: catchUpText() };

  // Word-matching only decides SHORT, typical replies. Anything longer or unusual is read by the model with the whole
  // conversation – except edits of a waiting review ("change 2: <a long new comment>"), which are exact commands.
  if (aiAvailable) {
    const reviewWaiting = p.approvals.some((x) => x.approval.action === "post_review");
    const reviewEdit = reviewWaiting && (REVIEW_EDIT.test(t) || /^PR-\d+@[\w-]+\s+(post|drop|remove|delete|skip|change|edit|reword)\b/i.test(t));
    const long = t.length > 90 || t.split(/\s+/).length > 12;
    if (long && !reviewEdit) return undefined;
    // several tickets AND an action ("approve KAN-60 and answer KAN-61: …", "KAN-60 1 and KAN-61 2") – the model splits it
    if (ticketKeysIn(t).length >= 2 && /\b(approve|approved|reject|cancel|answer|change|yes|no|post|decide)\b|(^|\s)[123](\s|$|[,.])/i.test(t)) return undefined;
  }

  // a branch name ("finish my branch feat/KAN-106-coupons") is not a ticket to start, and "take over" / "I'll finish it
  // myself" may mean either direction – the Conductor reads those with the conversation
  if (aiAvailable && (branchesIn(t).length || TAKEOVER.test(t))) return undefined;

  // "details KAN-45" – the full text behind a short message (messenger/details.ts), no model call
  const details = /^\s*(?:show\s+)?(?:full\s+)?details?\s+(?:for\s+|of\s+|on\s+)?([A-Za-z][A-Za-z0-9]*-\d+(?:@[\w.-]+)?)\s*[.!?]?\s*$/i.exec(t);
  if (details) return { intent: { intent: "status", ref: details[1].toUpperCase(), text: "details" } };

  // "KAN-42 1", "KAN-42: yes", "TASK-7 only admins" – a reply aimed at one waiting item
  const pre = /^((?:[A-Z][A-Z0-9]+|TASK)-\d+(?:@[\w-]+)?)\s*[:,\-–]?\s+([\s\S]+)$/i.exec(t);
  if (pre) {
    const item = itemFor(p, pre[1].toUpperCase().replace(/@(.*)$/, (_m, r) => `@${r.toLowerCase()}`));
    if (item) return replyTo(item, pre[2].trim());
  }

  // a waiting review: "post", "post 1, 3", "drop 2", "change 2: …" (before "drop" could be read as cancel)
  if (REVIEW_EDIT.test(t)) {
    const reviews = p.approvals.filter((x) => x.approval.action === "post_review");
    const f = getFocus();
    const target = reviews.find((x) => refOf(x.task) === f) ?? (reviews.length === 1 ? reviews[0] : undefined);
    if (target) return replyTo({ kind: "approval", ...target }, t);
    if (reviews.length > 1 && /^post\b/i.test(t)) return { reply: `Several reviews are waiting – start with the one you mean, e.g. "${refOf(reviews[0].task)} post".` };
  }

  // a waiting QA result: "create 1, 3", "create all", "report only"
  if (QA_EDIT.test(t)) {
    const qas = p.approvals.filter((x) => x.approval.action === "create_issues");
    const f = getFocus();
    const target = qas.find((x) => refOf(x.task) === f) ?? (qas.length === 1 ? qas[0] : undefined);
    if (target) return replyTo({ kind: "approval", ...target }, t);
  }

  // Work on PRs – yours or a teammate's; the PR is found from a link, "PR 90", a ticket key or a person ("Eric's PR")
  const key = ticketKeyIn(t);
  const prNamed = !!parsePrRef(t) || !!key || !!personIn(t);
  const prRef = parsePrRef(t) ? undefined : key;
  if (prNamed && /\b(fix|resolve|solve|address)\b/i.test(t) && /\b(qa|q\.a\.)\b/i.test(t) && /\b(issues?|bugs?|findings?)\b/i.test(t)) return { intent: { intent: "fix_qa", text: t, ref: prRef } };
  if (prNamed && /\b(fix|resolve|solve|address|handle)\b/i.test(t) && /\b(comments?|review|feedback|remarks?|suggestions?)\b/i.test(t)) return { intent: { intent: "resolve_comments", text: t, ref: prRef } };
  // H8: "fix these on PR 140" after a review of your own PR – the review's findings (comments path, with the findings)
  if (prNamed && /\b(fix|address|resolve)\b/i.test(t) && /\b(these|them|those|the findings|your findings|what you found)\b/i.test(t)) return { intent: { intent: "resolve_comments", text: t, ref: prRef } };
  // "PR 134 failed, fix it", "fix the CI on KAN-40", "make the checks pass" – CI only
  if (prNamed && /\b(fix|solve|repair|make .{0,20}(pass|green))\b/i.test(t) && CI_WORDS.test(t)) return { intent: { intent: "fix_ci", text: t, ref: prRef } };
  // I5: a bare "fix PR 150" – everything that is red or open on it (CI and review comments)
  if (prNamed && /\b(fix|solve|repair)\b/i.test(t) && !!parsePrRef(t)) return { intent: { intent: "resolve_comments", text: t, ref: prRef } };
  if (prNamed && (/^\s*(please\s+)?(run\s+|do\s+)?(the\s+)?qa\b/i.test(t) || /\b(run|do|start)\s+(the\s+)?qa\b/i.test(t) || /\bqa\s+(the\s+|for\s+|on\s+)?(pr|pull|ticket|it)\b/i.test(t))) return { intent: { intent: "qa_pr", text: t, ref: prRef } };
  // "review PR 90", a PR link, "review KAN-52's PR", "add comments on KAN-60" (a teammate's ticket), "review Eric's PR"
  if (prNamed && /\b(review|add (review |some )?comments?|put (some |review )?comments?|leave (some )?comments?|comment on)\b/i.test(t)) return { intent: { intent: "review_pr", text: t, ref: prRef } };

  if (key && STATUS.test(t)) return { intent: { intent: "status", ref: key } };

  // "resume", "retry", "try again", "resume KAN-52" – continue a paused / failed task
  if (RESUME.test(t)) {
    if (key) return { intent: { intent: "resume", ref: key } };
    if (isPaused()) return { intent: { intent: "resume" } };      // "pause everything" earlier: lift it
    const stopped = listTasks({ states: ["PAUSED", "FAILED", "STALE"] }).filter((x) => x.kind !== "part");
    const f = getFocus();
    const target = stopped.find((x) => refOf(x) === f) ?? (stopped.length === 1 ? stopped[0] : undefined);
    if (target) return { intent: { intent: "resume", ref: refOf(target) } };
    if (!stopped.length) return { reply: "Nothing is paused or failed right now." };
    return { reply: `Which one should I resume? ${stopped.slice(0, 5).map(refOf).join(", ")} – e.g. "resume ${refOf(stopped[0])}".` };
  }
  // "give me the PDF of KAN-52", "send the reports of KAN-52 and KAN-60"
  if (REPORT.test(t) && /\b(give|send|share|get|make|create|need|want|show|where)\b/i.test(t)) {
    const keys = ticketKeysIn(t);
    const f = getFocus();
    const refs = keys.length ? keys : f ? [f.split("@")[0]] : [];
    if (refs.length) return { intent: { intent: "send_report", ref: refs[0], refs } };
    return { reply: "Which ticket's report do you want? e.g. \"PDF of KAN-52\"." };
  }
  // N1–N3 / B14: a test plan, user stories, a design review or a bug is not "start building" – the Conductor picks the role
  const roleWords = /\b(test plan|test cases|qa plan|user stories|stories for|design review|review (the|this) (design|figma)|bug)\b/i.test(t);
  // B19 / B20: a start that carries more ("…first, it's urgent", "…only backend", "…no approval needed") is read whole by
  // the Conductor, so the priority or rule is never lost
  const extra = aiAvailable && /\b(first|urgent|asap|priority|only|don'?t touch|do not touch|no (need|approval)|without (asking|approval)|skip|together|as a batch|separately|then|after|before|depends?)\b/i.test(t);
  if (key && START.test(t) && !roleWords && !extra && (!/\?\s*$/.test(t) || /^(please\s+)?(can|could|would|will) you\b/i.test(t))) {
    const keys = ticketKeysIn(t);
    return { intent: keys.length > 1 ? { intent: "start_ticket", ref: keys[0], refs: keys } : { intent: "start_ticket", ref: key } };
  }
  if (!key && STATUS_GENERAL.test(t)) return { intent: { intent: "status" } };

  const total = p.approvals.length + p.questions.length;
  // A short reply goes to the only waiting item – or, when several wait, to the one the conversation is about.
  const focus = focusItem(p);
  const single = total === 1 ? (p.approvals[0] ? { kind: "approval" as const, ...p.approvals[0] } : { kind: "question" as const, task: p.questions[0] }) : undefined;
  const only = single ?? (focus && focus.kind !== "start" ? focus : undefined);

  // "I don't know – you check the code and decide" → the agent decides (and shows its choice in the plan)
  if (!key && DELEGATE.test(t) && t.length < 300) {
    const target = only?.kind === "question" ? only : focus?.kind === "question" ? focus : undefined;
    if (target) return { intent: { intent: "answer", ref: refOf(target.task), text: t, delegated: true } };
  }

  if (NUMBERS.test(t)) {
    if (only) return replyTo(only, t);
    if (total === 0 && p.starts.length === 1 && t === "1") return { intent: { intent: "approve", ref: refOf(p.starts[0]) } };
    if (total === 0) return { reply: "Nothing is waiting for a choice right now." };
    return ambiguous(p);
  }
  if (YES.test(t)) {
    if (only) return replyTo(only, t);
    if (focus?.kind === "start") return { intent: { intent: "approve", ref: refOf(focus.task) } };
    if (total === 0 && p.starts.length === 1) return { intent: { intent: "approve", ref: refOf(p.starts[0]) } };
    if (total > 1) return ambiguous(p);
    if (OK_ONLY.test(t)) return { reply: "👍" };                // J11: "ok" with nothing waiting is just an acknowledgement
    return { reply: "Nothing is waiting for your approval right now." };
  }
  if (OK_ONLY.test(t)) return { reply: "👍" };
  // "cancel", "stop it", "cancel KAN-48": short exact words only. "stop working on KAN-97, I'll do it" (a takeover) or
  // "drop the CSV export work" (a name) are read by the Conductor.
  const shortCancel = CANCEL.test(t) && (!aiAvailable || t.split(/\s+/).length <= 4);
  if (shortCancel && !key) {
    if (only) return { intent: { intent: "cancel", ref: refOf(only.task) } };
    if (total > 1) return ambiguous(p);
  }
  if (shortCancel && key) return { intent: { intent: "cancel", ref: key } };
  // "no, I meant KAN-47" names ANOTHER ticket than the waiting one: a correction, not a reject – the Conductor decides (J5)
  if (NO.test(t) && only && key && key.split("@")[0].toUpperCase() !== refOf(only.task).split("@")[0].toUpperCase()) return undefined;
  if (NO.test(t) && only) return replyTo(only, t);

  // Without the AI model (offline/mock mode) a few more cases are decided by rules.
  if (!aiAvailable) {
    if (only?.kind === "question" && !/\?$/.test(t)) return { intent: { intent: "answer", ref: refOf(only.task), text: t } };
    if (!key && IMPERATIVE.test(t) && t.length >= 15) return { intent: { intent: "start_request", text: t } };
  }
  return undefined;
}

function replyTo(item: NonNullable<ReturnType<typeof itemFor>>, reply: string): RuleResult {
  const ref = refOf(item.task);
  if (STATUS.test(reply) && reply.length < 60) return { intent: { intent: "status", ref } };
  if (item.kind === "question") return { intent: { intent: "answer", ref, text: reply, ...(DELEGATE.test(reply) && reply.length < 300 && !NUMBERS.test(reply) ? { delegated: true } : {}) } };
  if (item.kind !== "approval") {
    if (/\?\s*$/.test(reply)) return undefined;                // "KAN-42 what is this about?" – a question, not a start
    return YES.test(reply) || reply === "1" || START.test(reply) ? { intent: { intent: "approve", ref } } : { reply: `Reply "yes" to start ${ref}.` };
  }
  // a QA result waiting: "create 1, 3", "create all", "report only"
  if (item.approval.action === "create_issues") {
    const r = qaCommand(item.task, reply);
    if (r && "approve" in r) return { intent: { intent: "approve", ref } };
    if (r) return { reply: r.reply };
  }
  // a review waiting to be posted: "post", "post 1, 3", "drop 2", "change 2: …"
  if (item.approval.action === "post_review") {
    const r = reviewCommand(item.task, reply);
    if (r && "approve" in r) return { intent: { intent: "approve", ref } };
    if (r) return { reply: r.reply };
  }
  // approval: numbers map to the choices, words to approve / change
  if (NUMBERS.test(reply)) {
    const n = Number(reply.replace(/\D.*$/, ""));
    if (n >= 1 && n <= 3) return { option: { ref, action: item.approval.action, n } };
    return { reply: `For ${ref}:\n\n${formatChoices(item.approval.action)}` };
  }
  if (YES.test(reply)) return { intent: { intent: "approve", ref } };
  // D4 "yes but skip the email part" / "ok, but use the existing validator": approve WITH a change – the Conductor decides
  if (/^\s*(yes|yeah|ok|okay|sure|approve[d]?|go ahead|looks good|lgtm)\b[\s,.!-]*(but|except|only|and|just)\b/i.test(reply)) return undefined;
  const no = NO.exec(reply);
  if (no) return no[2].trim().length >= 3 ? { intent: { intent: "reject", ref, text: no[2].trim() } } : { option: { ref, action: item.approval.action, n: 2 } };
  if (CANCEL.test(reply)) return { intent: { intent: "cancel", ref } };
  if (/\?\s*$/.test(reply)) return undefined;                  // "KAN-42 why this approach?" is a question, not a decision
  return { intent: { intent: "reject", ref, text: reply } };   // "KAN-42 use the existing validator" = change request
}

// --------------------------------------------------------------- execution of rule results

async function execute(i: Intent, who: string, original: string): Promise<string> {
  switch (i.intent) {
    case "start_ticket": {
      // one place decides how a ticket starts (B5 someone else's, B6 already has a PR, B17 project not set up, M6 not cloned)
      const r = await toolStart({ ref: i.ref, refs: i.refs }, { who, original });
      if (r.ask) { storeQuestion(r.ask); return [r.reply, r.ask.question].filter(Boolean).join("\n\n"); }
      return r.reply;
    }
    case "send_report": {
      const { requestTicketReport } = await import("../report/ticketReport.js");
      const keys = [...new Set((i.refs?.length ? i.refs : [i.ref ?? ""]).map((k) => k.toUpperCase().split("@")[0]).filter(Boolean))];
      if (!keys.length) return "Which ticket's report do you want? e.g. \"PDF of KAN-52\".";
      const replies: string[] = [];
      for (const k of keys) replies.push(await requestTicketReport(k));
      return replies.join("\n\n");
    }
    case "start_request": {
      const text = i.text?.trim() || original.trim();
      const { project, choices } = resolveProduct(i.project);
      if (!project) {
        if (!choices.length) return "No projects are set up yet – add one with `aiw project add`.";
        setAwaiting({ type: "pick_project", text, choices: choices.map((c) => c.id), at: Date.now() });
        return `❓ **Which project is this for?**\n\n${choices.map((c, n) => `${optionNumber(n)}  ${c.group ?? c.id}`).join("\n\n")}\n\n↩️ Reply with a number.`;
      }
      return startRequestReply(text, who, project.id);
    }
    case "approve": {
      const t = getTask(i.ref ?? "");
      if (t?.state === "AWAITING_START") {
        const { startAwaiting } = await import("../engine/engine.js");
        startAwaiting(refOf(t)); await tick(); return `👍 Starting ${refOf(t)}.`;
      }
      return (await decideAndApply(i.ref ?? "", "approved", who, "teams-personal")).message;
    }
    case "reject": return (await decideAndApply(i.ref ?? "", "rejected", who, "teams-personal", i.text)).message;
    case "answer": return (await answerTask(i.ref, i.text ?? original, who, "teams-personal", { delegated: i.delegated })).message;
    case "cancel": {
      const t = getTask(i.ref ?? "");
      if (!t) return `I can't find ${i.ref}.`;
      setAwaiting({ type: "confirm_cancel", ref: refOf(t), at: Date.now() });
      return `Cancel ${refOf(t)} (${t.title ?? ""})? Reply "yes" to cancel, anything else keeps it.`;
    }
    case "status": {
      if (i.ref && i.text === "details") {
        try {
          const { detailsReply } = await import("../messenger/details.js");
          const d = detailsReply(`details ${i.ref}`);
          if (d && !/^I have no details/.test(d)) return truncate(d, 6000);
        } catch { /* messenger not available: plain status */ }
      }
      if (i.ref) {
        const direct = getTask(i.ref) ? statusText(i.ref) : undefined;
        if (direct) return direct;
        const all = tasksOfTicket(i.ref);        // e.g. the backend and frontend halves of an older ticket
        if (all.length) return all.map((t) => statusText(refOf(t))).join("\n\n");
        return `I don't have a task for ${i.ref}. Say "plan for ${i.ref}" to start it.`;
      }
      const active = listTasks({ states: ["NEEDS_INFO", "AWAITING_START", "QUEUED", "RUNNING", "PAUSED", "AWAITING_APPROVAL", "PUBLISHING", "STALE", "WAITING_PARTS", "PR_OPEN", "BLOCKED"] }).filter((t) => t.kind !== "part");
      if (!active.length) return "Nothing is in progress right now.";
      return `📋 **${inboxSummaryLine()}**\n\n${active.map((t, x) => { const n = taskNow(t); return `${x + 1}. **${refOf(t)}**${t.title ? ` – ${t.title}` : ""} – ${n.now}`; }).join("\n")}`;
    }
    case "resume": {
      if (!i.ref && isPaused()) { resumeAll(); await tick(); return "▶️ Resumed – new work starts again."; }
      const list = getTask(i.ref ?? "") ? [getTask(i.ref ?? "")!] : tasksOfTicket(i.ref ?? "");
      const stopped = list.filter((t) => ["PAUSED", "FAILED", "STALE", "FAILED_PUBLISH"].includes(t.state));
      if (!stopped.length) return list.length ? `${i.ref} isn't paused – ${list.map((t) => `${refOf(t)}: ${taskNow(t).now}`).join("; ")}` : `I can't find ${i.ref}.`;
      const done = stopped.map((t) => resumeTask(refOf(t))).filter((t): t is Task => !!t);
      await tick();
      // Only say "resumed" when it really keeps going: give it a moment, then look again.
      await new Promise((r) => setTimeout(r, 1500));
      const after = done.map((t) => getTask(t.id) ?? t);
      const stuck = after.filter((t) => ["PAUSED", "FAILED"].includes(t.state));
      const going = after.filter((t) => !stuck.includes(t));
      return [
        going.length ? `▶️ Resumed ${going.map(refOf).join(", ")} – continuing from where it stopped.` : "",
        ...stuck.map((t) => `⚠️ ${refOf(t)} stopped again right away: ${truncate(t.error ?? "unknown reason", 300)}`),
      ].filter(Boolean).join("\n");
    }
    case "review_pr": {
      // H4: "review KAN-12" for old work – the Conductor's audit path (merged work against its criteria) when that is meant
      const { wantsAudit } = await import("../conductor/tools.js");
      if (i.ref && !/github\.com\/[^\s]+\/pull\/\d+|\bPR[\s#-]*\d+\b/i.test(i.text ?? original) && wantsAudit(i.text ?? original, i.ref)) {
        const { startAuditFromText } = await import("../engine/steps/audit.js");
        const a = await startAuditFromText(`${i.text ?? original}${(i.text ?? original).includes(i.ref) ? "" : ` ${i.ref}`}`, who); await tick(); return a;
      }
      const r = await startReviewFromText(i.text ?? original, i.ref, who);
      // no open PR for the ticket: its merged work is reviewed instead of a dead end
      if (i.ref && /^❓|no (open )?pull request|couldn'?t find a PR|no PR/i.test(r)) { const { startAuditFromText } = await import("../engine/steps/audit.js"); const a = await startAuditFromText(`review ${i.ref}`, who); await tick(); return a; }
      await tick(); return r;
    }
    case "resolve_comments": case "fix_ci": {
      // the same path as the Conductor: a ticket of yours with an open PR gets the fix as a job on its own item (its
      // rules apply, never a second fixer on the same PR); anything else falls back to a fix task
      const { runTool } = await import("../conductor/tools.js");
      const r = await runTool({ tool: "fix_pr", args: { ref: i.ref, text: i.text ?? original, mode: i.intent === "fix_ci" ? "ci" : "comments" } } as any, { who, original } as any);
      return r.reply;
    }
    case "fix_qa": {
      const { startFixFromText } = await import("../engine/prFix.js");
      const r = await startFixFromText(i.text ?? original, i.ref, who, i.intent === "fix_qa" ? "issues" : i.intent === "fix_ci" ? "ci" : "comments");
      await tick();
      return r;
    }
    case "qa_pr": {
      const { startQaFromText } = await import("../engine/qa.js");
      const r = await startQaFromText(i.text ?? original, i.ref, who);
      await tick();
      return r;
    }
    case "unclear": return unclearReply(pendingItems());
    default: return questionReply(original, who, i.ref);
  }
}

function storeQuestion(ask: { question: string; calls?: any[]; options?: any[] }): void {
  if (ask.calls?.length || ask.options?.length) setAwaiting({ type: "conductor", question: ask.question, calls: ask.calls, options: ask.options, at: Date.now() });
}

/** One short question instead of a long list: "Do you mean KAN-52 (question: …) or KAN-35 (…)?" */
function unclearReply(p: Pending): string {
  const focus = getFocus();
  const items = [
    ...p.approvals.map((x) => ({ ref: refOf(x.task), what: approvalWhat(x.approval) })),
    ...p.questions.map((t) => ({ ref: refOf(t), what: questionWhat(t) })),
  ].sort((a, b) => (a.ref === focus ? -1 : b.ref === focus ? 1 : 0)).slice(0, 3);
  if (!items.length) return "I'm not sure what you mean – nothing is waiting for your decision right now. Ask me anything, or say e.g. \"plan for KAN-42\".";
  return `Do you mean ${items.map((x) => `${x.ref} (${x.what})`).join(" or ")}? Start your reply with the ticket, e.g. "${items[0].ref} 1" or "${items[0].ref} you decide".`;
}

/**
 * A question for the assistant. When it is about a task that is waiting for an answer, the assistant also proposes an
 * answer, and the user can send it to the task with one "yes".
 */
async function questionReply(text: string, who: string, ref?: string): Promise<string> {
  const t = getTask(ref ?? getFocus() ?? "");
  const waiting = t && t.state === "NEEDS_INFO" && t.kind !== "part" ? t : undefined;
  if (!waiting) return answerQuestion(text, who, t ? { task: t } : {});
  const r = await answerWithSuggestion(text, who, waiting);
  if (!r.suggested) return r.text;
  setAwaiting({ type: "confirm_answer", ref: refOf(waiting), text: r.suggested, at: Date.now() });
  return `${r.text}\n\nSend this to ${refOf(waiting)} as your answer?\n"${truncate(r.suggested, 400)}"\nReply "yes" to send it, "no" to keep it waiting, or write your own answer.`;
}

async function startRequestReply(text: string, who: string, projectId: string): Promise<string> {
  const { getProject } = await import("../core/config.js");
  const project = getProject(projectId);
  if (!project) return `Project ${projectId} is not configured.`;
  const t = createRequest(text, who, project, { via: "teams" });
  await tick();
  return `📝 Got it – ${refOf(t)} (${project.group ?? project.id}). Before planning, I'll ask you a few questions here so the requirements are complete.`;
}

async function handleAwaiting(a: Awaiting, text: string, who: string): Promise<string | undefined> {
  const t = text.trim();
  if (a.type === "reject_reason") {
    // A new instruction ("plan for KAN-50", "status") is not the change request – handle it normally, keep waiting.
    if ((KEY.test(t) && !t.toUpperCase().includes(a.ref.split("@")[0])) || (STATUS.test(t) && t.length < 60)) return undefined;
    clearAwaiting();
    if (NEVER_MIND.test(t)) return `OK – ${a.ref} is still waiting for your decision.`;
    if (YES.test(t)) return (await decideAndApply(a.ref, "approved", who, "teams-personal")).message;
    return (await decideAndApply(a.ref, "rejected", who, "teams-personal", t)).message;
  }
  if (a.type === "confirm_cancel") {
    clearAwaiting();
    if (!YES.test(t)) return `OK – ${a.ref} was not cancelled.`;
    const c = await cancelTask(a.ref, `cancelled by ${who} in Teams`);
    return c ? `🛑 Cancelled ${a.ref}. Nothing was published.` : `I can't find ${a.ref}.`;
  }
  if (a.type === "confirm_actions") {
    if (YES.test(t) || /^(do it all|all|both|go)\b/i.test(t)) { clearAwaiting(); return runActions(a.actions as Intent[], who, t); }
    if (NEVER_MIND.test(t) || /^(no|nope|nah|cancel|stop|don'?t)\b[\s.!]*$/i.test(t)) { clearAwaiting(); return "OK – nothing was done."; }
    clearAwaiting();
    return undefined;                                // a correction or a new message – read it again normally
  }
  if (a.type === "conductor") {
    // the Conductor's one short question: a number or a named option picks; "yes" runs it; "no" drops it
    if (a.options?.length) {
      const n = Number(t.replace(/[.!\s]+$/, ""));
      const byKey = a.options.find((o) => o.key && t.toUpperCase().replace(/[.!\s]+$/, "") === o.key.toUpperCase());
      const pick = Number.isInteger(n) && n >= 1 && n <= a.options.length ? a.options[n - 1] : byKey;
      if (pick) { clearAwaiting(); return runConfirmed(pick.calls as any, who, t); }
      // "yes" to a choice is not a choice – never guess, and never let it approve something else
      if (YES.test(t)) return `Which one? Reply with the number (1–${a.options.length}).`;
    } else if (a.calls?.length && YES.test(t)) { clearAwaiting(); return runConfirmed(a.calls as any, who, t); }
    if (NEVER_MIND.test(t) || /^(no|nope|nah|cancel|don'?t|keep it)\b[\s.!]*$/i.test(t)) { clearAwaiting(); return "OK – nothing was done."; }
    clearAwaiting();
    return undefined;                                // something else – read it normally
  }
  if (a.type === "confirm_answer") {
    clearAwaiting();
    if (YES.test(t)) return (await answerTask(a.ref, a.text, who, "teams-personal")).message;
    if (NEVER_MIND.test(t) || /^(no|nope|nah|don'?t)\b[\s.!]*$/i.test(t)) return `OK – not sent. ${a.ref} is still waiting for your answer.`;
    return undefined;                                // their own answer or a new message – handle it normally
  }
  if (a.type === "pick_project") {
    const n = Number(t);
    const id = Number.isInteger(n) && n >= 1 && n <= a.choices.length ? a.choices[n - 1] : a.choices.find((c) => c.toLowerCase() === t.toLowerCase());
    if (!id) return undefined;                       // not an answer to the project question – handle the message normally
    clearAwaiting();
    return startRequestReply(a.text, who, id);
  }
  return undefined;
}

/** What the poller knows about a message beyond its text (W1a): the quoted bot message's item, a quoted teammate's text. */
export type MessageContext = TurnContext;

/** Understand and act on one message from the owner in the Teams chat. Returns the reply to post. */
export async function handleChatMessage(text: string, who: string, ctx: MessageContext = {}): Promise<string> {
  const T = await import("./understandTurn.js");     // 3.9 (T1–T4): what the message's understanding kept
  const turn = T.newTurn();
  return T.finishTurn(await handleChatMessageInner(text, who, ctx, turn), who, turn);
}

async function handleChatMessageInner(text: string, who: string, ctx: MessageContext, turn: import("./understandTurn.js").TurnInputs): Promise<string> {
  text = plainNumbers(text);                       // "1️⃣" copied back from our message means "1"
  // a test login for the live local app / PR screenshots (SET NAME=value lines, a demo account, qa token): saved in the
  // credential vault and used – before anything else reads the message, so it never reaches a model or a rule
  { const { takeQaCredentials } = await import("../engine/qaCredentials.js"); const r = await takeQaCredentials(text, who); if (r) return r; }
  // "skip screenshots KAN-54@web" – the owner's decision to raise a frontend PR without them (never the plugin's)
  { const m = /^\s*skip\s+screenshots?\s+(\S+)\s*$/i.exec(text); if (m) {
    const { getTask, mergeData } = await import("../engine/tasks.js");
    const { resumeTask } = await import("../engine/engine.js");
    const t = getTask(m[1]);
    if (!t) return `I have no task ${m[1]}.`;
    mergeData(t.id, { screenshotsWaived: { by: who, at: new Date().toISOString() } });
    audit(`user:${who}`, "screenshots.waived", t.id, {});
    resumeTask(t.id);
    if (t.data?.leadId) { try { resumeTask(t.data.leadId); } catch { /* not paused */ } }   // a two-repo ticket waits at its lead's publish
    return `OK – ${t.source_ref ?? m[1]} goes on without screenshots; the PR says they were skipped on your request.`;
  } }
  // 2.8: "use test data for the screenshots of KAN-54" / "use fake data for KAN-54" – screenshots on fake API answers,
  // labelled as test data (the sign-in / MFA can't be passed here); the waiting work goes on
  { const m = /^\s*use\s+(?:the\s+)?(?:test|fake|mock|stub(?:bed)?)\s+data\s+(?:for\s+(?:the\s+)?screenshots?\s+)?(?:of\s+|for\s+|on\s+)?([A-Z][A-Z0-9]+-\d+(?:@[\w-]+)?)\s*$/i.exec(text); if (m) {
    const { OPERATOR_ACTIONS } = await import("../chat/operator.js");
    return OPERATOR_ACTIONS.screenshotsMode(m[1].toUpperCase().replace(/@(.*)$/, (_x, r) => `@${r.toLowerCase()}`), "test_data", who);
  } }
  // "screenshots KAN-54@nue-frontend" / "retake screenshots KAN-54@nue-frontend" – (re)take them for its open PR now
  { const m = /^\s*(?:re-?take\s+|take\s+)?screenshots?\s+(?:for\s+)?(\S+)\s*$/i.exec(text); if (m && !/^skip$/i.test(m[1])) {
    const t = getTask(m[1]);
    if (!t) return `I have no task ${m[1]}.`;
    // 3.3: waiting for your PR approval – the pictures taken for the question are dropped and taken again when you approve
    // (before anything is pushed), so the PR gets new ones
    const waiting = t.state === "AWAITING_APPROVAL" || (t.data?.leadId && getTask(t.data.leadId)?.state === "AWAITING_APPROVAL");
    if (waiting) {
      const { mergeData, partsOf } = await import("../engine/tasks.js");
      const targets = t.kind === "part" ? [t] : partsOf(t.id).length ? partsOf(t.id) : [t];
      for (const x of targets) if (x.data?.screenshots) mergeData(x.id, { screenshots: null });
      audit(`user:${who}`, "screenshots.retake_on_approval", t.id, {});
      return `OK – ${t.source_ref ?? m[1]}'s screenshots are taken again when you approve the PR (before anything is pushed): only the pictures that prove the acceptance criteria, signed in with a local session unless the change is about signing in. The PR and the report get the new ones.`;
    }
    if (t.state !== "PR_OPEN") return `${t.source_ref ?? m[1]} has no open PR yet – its screenshots are taken when you approve raising it.`;
    const { queueMissingPrScreenshots } = await import("../engine/screenshots.js");
    const q = queueMissingPrScreenshots(`asked by ${who}`, t.id);
    audit(`user:${who}`, "screenshots.requested", t.id, {});
    return q.length ? `OK – taking the screenshots for ${t.source_ref ?? m[1]}'s PR now (only the pictures that prove the acceptance criteria); they go in the PR description and I'll tell you.` : `Screenshots for ${t.source_ref ?? m[1]} are already being taken.`;
  } }
  // "accept results KAN-54@nue-backend Regression replay" – the owner's decision that a person's check (eval / recorded
  // baseline) has the right new results; the repository's own accept command then runs as CI runs it (never on the
  // plugin's own initiative)
  { const m = /^\s*accept\s+(?:the\s+)?(?:new\s+)?(?:results?|baselines?)\s+(?:for\s+|of\s+)?(\S+)\s*(.*?)\s*$/i.exec(text); if (m) return acceptResultsReply(m[1], m[2], who, text); }
  // 21 Nov (C2): "fix design KAN-54" (another fix round) / "accept design KAN-54" (go on, listed in the PR) – the reply
  // to a design check that still found blockers
  { const m = /^\s*(fix|accept)\s+(?:the\s+)?design\s+(?:for\s+)?([A-Za-z][\w-]*-\d+(?:@[\w.-]+)?)\s*[.!]*\s*$/i.exec(text); if (m) {
    const { designGateReply } = await import("../engine/steps/design_check.js");
    return designGateReply(m[1].toLowerCase() as "fix" | "accept", m[2], who);
  } }
  // 21 Nov (Phase D): "auto mode on" / "auto mode off" / "turn on auto mode" / "auto mode on for KAN-60" / "auto mode status"
  { const { autoModeMessage } = await import("../policy/autoMode.js"); const r = autoModeMessage(text, who, "teams"); if (r) return r; }
  // 21 Nov (Phase D): "undo KAN-60" – take back the item's latest auto decision (anything else: the usual undo)
  { const { UNDO_MSG, undoAutoDecision } = await import("../policy/autoMode.js"); const m = UNDO_MSG.exec(text); if (m) { const r = await undoAutoDecision(m[1], who); if (r) return r; } }
  // 21 Nov (C2): "design file for web-app is https://www.figma.com/design/…" – the project's Figma file
  { const m = /^\s*(?:the\s+)?(?:design|figma)\s+file\s+(?:for|of)\s+(?:project\s+)?([\w.-]+)\s+is\s+(\S+)\s*$/i.exec(text); if (m) {
    const { designFileReply } = await import("../connectors/figmaFiles.js");
    audit(`user:${who}`, "teams.design_file", undefined, { project: m[1] });
    return designFileReply(m[1], m[2], who);
  } }
  // M3 / C10: a pasted secret never reaches a rule, an answer, the Conductor or a model – one safe reply, nothing kept
  if (pastedSecret(text)) {
    audit(`user:${who}`, "teams.secret_blocked", undefined, {});
    return "🔒 That message looks like it contains a secret (a key, token or password), so I did not read it or keep it.\n\n- Please **revoke or rotate it** – it is now in the Teams history.\n- To give me a value safely, run `aiw secret set NAME` on this computer, then reply \"done\".";
  }
  // H4 / H6 / H7: "issues AUDIT-KAN-12" (all) or "issues AUDIT-KAN-12 1, 3" – file the review's drafted issues
  { const m = /^\s*issues?\s+(AUDIT-[\w.@-]+)\s*(.*)$/i.exec(text); if (m) { const { createAuditIssues } = await import("../engine/steps/audit.js"); const picks = (m[2].match(/\d+/g) ?? []).map(Number); return createAuditIssues(m[1].toUpperCase(), picks.length ? picks : "all", who); } }
  // O3: "add rule R1" / "add rule R1: <your wording>" / "skip rule R1" – a rule idea from repeated review comments
  { const m = /^\s*(add|skip)\s+rule\s+(R\d+)\s*(?::\s*(.+))?$/i.exec(text); if (m) {
    const L = await import("../engine/steps/close_out.js");
    for (const p of loadProjects()) {
      const r = m[1].toLowerCase() === "add" ? L.acceptRule(p.id, m[2].toUpperCase(), { by: `user:${who}`, line: m[3] }) : L.rejectRule(p.id, m[2].toUpperCase(), { by: `user:${who}` });
      if (r) return m[1].toLowerCase() === "add" ? `✅ Added to ${p.id}'s rules card: "${r.line}". Every agent follows it from the next step.` : `👍 Skipped ${m[2].toUpperCase()} – I won't suggest it again.`;
    }
    return `I have no rule idea ${m[2].toUpperCase()} waiting.`;
  } }
  // C7: "adapt KAN-45" – take the ticket's change from Jira (re-plan before the PR, update the PR after it)
  { const { ADAPT, adaptTicket } = await import("../engine/adapt.js"); const m = ADAPT.exec(text); if (m) return adaptTicket(m[1], who); }
  // "more": the rest of the last reply that was shortened (R-MSG)
  { const { moreReply } = await import("../messenger/details.js"); const more = moreReply(text); if (more) return more; }
  const awaiting = getAwaiting();
  // 3.9.1: a message that starts a ticket or carries links / files is read for its inputs BEFORE a waiting follow-up
  // can take it ("start KAN-5 <link>" while a question waited lost its link and its start). A start is never the
  // answer to a follow-up, so it skips it (the follow-up keeps waiting); links in a real answer are kept as well.
  let startMsg = false;
  if (awaiting) {
    const UIx = await import("../engine/userInputs.js");
    const ex = UIx.extractInputs(text);
    startMsg = ex.tickets.length > 0 && START_WORDS.test(text);
    if (startMsg || ex.inputs.length) {
      try { const r = await (await import("./understandTurn.js")).understandFirst(text, who, ctx, turn, { inputsOnly: !startMsg }); if (r) return r; }
      catch (e: any) { logger.warn("understanding the message failed – the usual path reads it", { error: e.message }); }
    }
  }
  if (awaiting && !startMsg) {
    const r = await handleAwaiting(awaiting, text, who);
    if (r) { audit(`user:${who}`, "teams.followup", undefined, { type: awaiting.type }); return r; }
  }
  // a quoted bot message sets the item exactly (W1a) – it beats the focus for this message and the next short replies
  if (ctx.quotedItem) setFocus(ctx.quotedItem);
  // 21 Nov (C1): "close it KAN-5" / "add tests only" / "build anyway" (or 1 / 2 / 3) – the reply to "already built?"
  { const K = "([A-Za-z][\\w-]*-\\d+(?:@[\\w.-]+)?)";
    const m = new RegExp(`^\\s*(?:${K}\\s+)?(close it|close the ticket|add tests only|add tests|tests only|build anyway|build it anyway|[123])\\s*(?:${K})?\\s*[.!]*\\s*$`, "i").exec(text);
    if (m) {
      const E = await import("../engine/steps/existingWork.js");
      const choice = E.parseExistingChoice(m[2]);
      const ref = m[1] ?? m[3];
      const r = choice ? await E.existingWorkReply(choice, ref, who, { numbered: /^\d$/.test(m[2]), focus: ctx.quotedItem ?? getFocus() ?? undefined }) : undefined;
      if (r) { audit(`user:${who}`, "teams.existing_work", ref, { choice }); return r; }
    } }
  // 1.3 F2: "fix gaps KAN-5 …" / "accept gaps KAN-5" – the reply to "fix or accept the gaps?"
  { const CV = await import("../engine/steps/criteriaVerify.js");
    const g = CV.parseGapsReply(text);
    if (g) {
      const r = await CV.gapsReply(g.choice, g.ref, g.words, who, { focus: ctx.quotedItem ?? getFocus() ?? undefined });
      if (r) { audit(`user:${who}`, "teams.gaps", g.ref, { choice: g.choice }); return r; }
    } }
  // "1" / "yes" for something you already decided on the dashboard: say so, never act twice
  try {
    const { alreadyDecided } = await import("../api/actions.js");
    const done = alreadyDecided(text, ctx.quotedItem ?? getFocus());
    if (done) return done;
  } catch { /* the normal path decides */ }
  // 3.9 (T1–T4): Claude reads the message; every link, file, folder and note is checked and kept on its ticket
  if (!turn.understood) try { const r = await (await import("./understandTurn.js")).understandFirst(text, who, ctx, turn); if (r) return r; }
  catch (e: any) { logger.warn("understanding the message failed – the usual path reads it", { error: e.message }); }
  // 3.5.1 (L27/L29): design and document links given for a ticket are attached FIRST, whatever answers the message (the
  // Operator, the link reader, the Conductor) – the facts go with the message, and a reply may only claim those
  let linkFacts: import("../conductor/linkStart.js").MessageLinkFacts | undefined;
  try {
    const L = await import("../conductor/linkStart.js");
    const focus = String(ctx.quotedItem ?? getFocus() ?? "").split("@")[0];
    linkFacts = await L.attachMessageLinks(text, who, { focusKey: /^[A-Z][A-Z0-9]+-\d+$/.test(focus) ? focus : undefined });
    if (linkFacts && (linkFacts.attached.length || linkFacts.pending.length)) ctx = { ...ctx, resolvedLinks: [ctx.resolvedLinks, L.linkFactsText(linkFacts)].filter(Boolean).join("\n") };
  } catch (e: any) { logger.warn("attaching the message's links failed", { error: e.message }); }
  // 2.9 (30 Nov): the Operator – one Claude session with the plugin's tools reads every message the exact commands above
  // did not take, and acts (like a Claude Code terminal). A bare yes / no / number while exactly one thing waits (and no
  // other item is quoted) stays with the fast rules below. Off, or failed before acting → the usual path below.
  try {
    const { operatorEnabled, operatorTurn, plainDecision } = await import("../chat/operator.js");
    if (operatorEnabled()) {
      const p0 = pendingItems();
      const waitingRefs = [...p0.approvals.map((a) => a.task), ...p0.questions, ...p0.starts].map((t) => t.source_ref ?? t.id);
      const quotedElsewhere = !!ctx.quotedItem && !waitingRefs.some((r) => r === ctx.quotedItem || r.split("@")[0] === String(ctx.quotedItem).split("@")[0]);
      // a bare yes / number the fast rules can place on ONE item (the only one waiting, or the quoted / focused one) stays
      // with them; anything else – or one they can't place – goes to the Operator
      const plain = plainDecision(text, waitingRefs.length) || (isPlainReply(text) && placedByRules(text, p0));
      if (!plain || quotedElsewhere) {
        const r = await operatorTurn(text, who, ctx);
        if (r !== undefined) {
          // 3.5.1: a ticket the reply just started gets its links now; then the reply is checked against what happened
          const { attachPendingLinks } = await import("../conductor/linkStart.js");
          const late = attachPendingLinks(linkFacts, who);
          const { checkLinkClaims } = await import("../chat/operator.js");
          return checkLinkClaims(r, linkFacts ? [...linkFacts.attached, ...late] : [], text);
        }
      }
    }
  } catch (e: any) { logger.warn("operator failed – using the usual path", { error: e?.message }); }
  // 21 Nov (dev-claude): a message about a ticket led by its own Claude session goes to that session (the fixed
  // commands and answers to its questions stay below); "" = the session already answered in Teams
  // 2.2 (A2): a QUESTION about state (status, CI, cost, what is blocked…) or one naming 0 or 2+ tickets goes to the
  // Ask desk – Claude with read-only tools over every ticket's live state. Commands, answers to waiting questions and
  // change requests keep their paths (the rules below and the ticket's own session).
  if (!ctx.quotedContext && loadSettings().models.provider !== "mock" && process.env.AIW_ASK_DESK !== "code") {
    try {
      const desk = askDeskRoute(text);
      if (desk) { const { askTurn } = await import("../chat/askDesk.js"); return await askTurn(text, who, desk.keys); }
    } catch (e: any) { logger.warn("ask desk route failed – using the usual path", { error: e.message }); }
  }
  if (!ctx.quotedContext) {
    try {
      const { sessionTurn } = await import("../conductor/sessionRoute.js");
      const r = await sessionTurn(text, who);
      if (r !== undefined) return r;
    } catch (e: any) { logger.warn("ticket session route failed – using the usual path", { error: e.message }); }
  }
  // 21 Nov: links in the message are opened through the connected accounts (Jira, Figma, Notion, Confluence, GitHub)
  // or as public pages; tickets with their links start here (conductor/linkStart.ts), other links reach the Conductor
  // as data. Messages asking for something else (review, fix, status…) go on as before.
  try {
    const { linkTurn } = await import("../conductor/linkStart.js");
    const lt = await linkTurn(text, who);
    if (lt?.reply) { audit(`user:${who}`, "teams.intent", undefined, { intent: "links", path: "links" }); return lt.reply; }
    if (lt?.resolvedLinks) ctx = { ...ctx, resolvedLinks: lt.resolvedLinks };
  } catch (e: any) { logger.warn("reading the links failed", { error: e.message }); }
  const p = pendingItems();
  const aiAvailable = loadSettings().models.provider !== "mock";
  // a quote of someone's message carries context: the Conductor reads it with the words ("fix this in KAN-52")
  const rule = ctx.quotedContext && aiAvailable && conductorEnabled() ? undefined : ruleIntent(text, p, aiAvailable);
  if (rule && "reply" in rule) return rule.reply;
  if (rule && "option" in rule) {
    const { ref, n } = rule.option;
    audit(`user:${who}`, "teams.option", ref, { n });
    if (n === 1) return execute({ intent: "approve", ref }, who, text);
    if (n === 2) { setAwaiting({ type: "reject_reason", ref, at: Date.now() }); return `✏️ What should I change for ${ref}?`; }
    return execute({ intent: "cancel", ref }, who, text);
  }
  if (rule && "intent" in rule) {
    const intent = rule.intent;
    audit(`user:${who}`, "teams.intent", intent.ref, { intent: intent.intent, delegated: intent.delegated || undefined, path: "fast" });
    if (intent.ref && intent.intent !== "unclear") setFocus(intent.ref);
    return execute(intent, who, text);
  }
  // Everything else: the Conductor (one model call with tools)
  if (aiAvailable && conductorEnabled()) return (await conductorTurn(text, who, ctx)).reply;
  return legacyPath(text, who, p, aiAvailable);
}

/**
 * 2.2 (A2): is this message for the Ask desk? A question (not a command, not a decision, not an answer the fast rules
 * take) about state, or one that names 0 or 2+ tickets. Returns the tickets it names, or undefined.
 */
export function askDeskRoute(text: string, p: Pending = pendingItems()): { keys: string[] } | undefined {
  // a question waiting for the user's answer: its answers go to the answer path, never to the desk
  if (p.questions?.length && /^\s*(\d+|yes|no|you decide|option)\b/i.test(text)) return undefined;
  const keys = keysIn(text);
  const fast = ruleIntent(text, p, true);
  const isCommand = !!fast && !("intent" in fast && ["status", "unclear"].includes((fast as any).intent?.intent));
  if (isCommand) return undefined;
  return isAskQuestion(text, keys) ? { keys } : undefined;
}

/** A secret pasted into chat: known key formats, JWTs, NAME=secret lines or a long key-like string (URLs ignored). */
/** 3.0: "yes", "1", "2.", "no" … – a short reply the fast rules may settle. */
export function isPlainReply(text: string): boolean {
  return /^(y|ya|yes|yeah|yep|yup|ok|okay|sure|approve|approved|go ahead|lgtm|proceed|do it|no|nope|[1-9])[\s.!👍✅]*$/i.test(String(text ?? "").trim());
}
/** 3.0: the fast rules place this short reply on one item (a decision, not "which one?"). */
export function placedByRules(text: string, p: Pending): boolean {
  const r: any = ruleIntent(text, p, true);
  return !!r && ("option" in r || ("intent" in r && ["approve", "reject", "answer"].includes(r.intent?.intent) && !!r.intent?.ref));
}

export function pastedSecret(text: string): boolean {
  const t = String(text ?? "").replace(/https?:\/\/\S+/g, " ");
  return redactKnownKeys(t) !== t || redactChatSecrets(t) !== t || /\b(AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(t);
}

/** The older path while the Conductor is off: the intent model reads it; decisions are read back first. */
async function legacyPath(text: string, who: string, p: Pending, aiAvailable: boolean): Promise<string> {
  let intent: Intent | { reply: string } | undefined;
  if (aiAvailable) {
    const ai = await legacyAiIntent(text, p);
    if (ai) {
      const all = [ai, ...(ai.more ?? [])].map((x) => legacyValidate({ ...x, more: undefined }, p, ambiguous));
      const ok = all.filter((x): x is Intent => !("reply" in x) && x.intent !== "unclear" && x.intent !== "question");
      if (all.length > 1 || ok.some((x) => DECISIONS.has(x.intent))) {
        if (!ok.length) return "reply" in all[0] ? all[0].reply : unclearReply(p);
        const problems = all.filter((x): x is { reply: string } => "reply" in x).map((x) => x.reply);
        if (ok.some((x) => DECISIONS.has(x.intent)) || ok.length > 1) {
          setAwaiting({ type: "confirm_actions", actions: ok, at: Date.now() });
          if (ok[0].ref) setFocus(ok[0].ref);
          return legacyConfirmText(ok, problems);
        }
        intent = ok[0];
      } else intent = all[0];
    }
  }
  if (intent && "reply" in intent) return intent.reply;
  if (!intent) return questionReply(text, who);
  audit(`user:${who}`, "teams.intent", intent.ref, { intent: intent.intent, delegated: intent.delegated || undefined });
  if (intent.ref && intent.intent !== "unclear") setFocus(intent.ref);
  return execute(intent, who, text);
}

/** Decisions that change a task – repeated back for a "yes" when the model (not an exact rule) understood them. */
const DECISIONS = new Set<IntentName>(["approve", "reject", "cancel"]);
/** A pull request's CI: "failed", "red", "checks", "pipeline", "build", "tests failing", "lint". */
const CI_WORDS = /\b(ci|checks?|pipelines?|builds?|workflows?|actions|failed|failing|fails|broken|red|green|lint|tests?)\b/i;

/** Run confirmed actions in order (a confirmed cancel is not asked again). */
async function runActions(actions: Intent[], who: string, original: string): Promise<string> {
  const out: string[] = [];
  for (const a of actions) {
    try {
      if (a.intent === "cancel") {
        const c = await cancelTask(a.ref ?? "", `cancelled by ${who} in Teams`);
        out.push(c ? `🛑 Cancelled ${a.ref}. Nothing was published.` : `I can't find ${a.ref}.`);
      } else out.push(await execute(a, who, original));
    } catch (e: any) { out.push(`${a.ref ?? a.intent}: ${e.message}`); }
    audit(`user:${who}`, "teams.intent", a.ref, { intent: a.intent, confirmed: true });
  }
  return out.join("\n\n");
}

/**
 * "accept results <ref> [check]": find the person's check waiting for this decision (on the item or its parts), save the
 * acceptance, and continue where it waits – a paused build or fix resumes; an open PR gets a CI fix job that runs the
 * repository's own accept command, checks every CI job and pushes.
 */
export async function acceptResultsReply(ref: string, checkWords: string, who: string, original: string): Promise<string> {
  const { getTask: get, mergeData, partsOf } = await import("../engine/tasks.js");
  const P = await import("../engine/personCheck.js");
  const t = get(ref);
  if (!t) return `I have no task ${ref}.`;
  const want = checkWords.trim().replace(/^["']|["']$/g, "").toLowerCase();
  const hits: { item: Task; name: string; info: import("../engine/personCheck.js").PersonCheckInfo }[] = [];
  for (const item of [t, ...partsOf(t.id)]) {
    for (const [name, info] of Object.entries(P.personChecksOf(item.id))) {
      const n = name.toLowerCase();
      if (!want || n === want || n.includes(want) || want.includes(n)) hits.push({ item, name, info });
    }
  }
  if (!hits.length) return `No check of ${t.source_ref ?? ref} is waiting for your decision${want ? ` with the name "${checkWords.trim()}"` : ""}.`;
  const exact = hits.filter((h) => h.name.toLowerCase() === want);
  const pick = exact.length === 1 ? exact[0] : hits.length === 1 ? hits[0] : undefined;
  if (!pick) return `Which check? ${hits.map((h) => `"accept results ${h.item.source_ref ?? h.item.id} ${h.name}"`).join(" or ")}`;
  const itemRef = pick.item.source_ref ?? pick.item.id;
  if (!pick.info.acceptCommand) return `I could not find how this repository accepts new results for "${pick.name}", so I won't guess. Re-record them as your team does and say "resume ${itemRef}".`;
  if (pick.info.acceptCallsModel) return `Accepting "${pick.name}" calls a paid model or an external service, so please run it yourself: \`${pick.info.acceptCommand}\` – then say "resume ${itemRef}".`;
  mergeData(pick.item.id, { acceptResults: { check: pick.name, command: pick.info.acceptCommand, by: who, at: new Date().toISOString() } });
  audit(`user:${who}`, "ci.results_accept_requested", pick.item.id, { check: pick.name, command: pick.info.acceptCommand });
  const fresh = get(pick.item.id)!;
  const { db } = await import("../core/db.js");
  const waitingJob = db().prepare("SELECT 1 FROM jobs WHERE item_id=? AND state IN ('paused','waiting','queued','running') AND type IN ('ci_fix','comment_fix','build')").get(fresh.id);
  if (fresh.state === "PR_OPEN" && !waitingJob) {
    const { runTool } = await import("../conductor/tools.js");
    await runTool({ tool: "fix_pr", args: { ref: itemRef, text: `accept results ${pick.name}`, mode: "ci" } } as any, { who, original } as any);
  } else {
    resumeTask(fresh.id);
    if (fresh.data?.leadId) { try { resumeTask(fresh.data.leadId); } catch { /* not paused */ } }
  }
  return `OK – for "${pick.name}" on ${itemRef} I run the repository's own \`${pick.info.acceptCommand}\` exactly as CI runs it, check that every CI job passes, and commit only the files it rewrites${fresh.state === "PR_OPEN" ? ", then push to the PR" : ""}. I'll tell you how it went.`;
}
