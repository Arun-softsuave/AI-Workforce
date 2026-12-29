/**
 * dev-claude tickets: a failing CI check or review comments on one of the ticket's PRs are fixed by the ticket's OWN
 * Claude session (it knows the whole ticket), not by the fresh fix agents. Everything around it stays the existing code:
 *   fix_prepare (failing checks + logs, comments, the PR branch in the fix folder, lint/format by the project's own command)
 *   → fix_plan: routes here when the PR's item belongs to a dev-claude lead → claude_fix (one "fix" turn of the session)
 *   → fix_apply / fix_review: skipped for the session's change → fix_gate (full CI here, approval rules) → fix_publish
 *   (push, replies, CI watched again with the round limit, lessons).
 *
 * Where the change is made: the session works in the PART's worktree (its branch IS the PR's branch – publish_parts
 * pushed it). Before the turn that worktree is fast-forwarded to the fix folder's HEAD (the PR head + any lint/format
 * commits); after it, the fix folder is fast-forwarded to the session's commits. fix_publish then pushes from the fix
 * folder exactly as today, and the part's worktree stays at the pushed commit for the session's next turn.
 * Anything unexpected (no session, busy → later, diverged or dirty worktree, turn failed) → the old agent path.
 */
import fs from "node:fs";
import { truncate, truncateMiddle } from "../../core/util.js";
import { untrusted } from "../../agents/runner.js";
import * as G from "../../git/git.js";
import { getTask, partsOf, type Task } from "../tasks.js";
import { CLAUDE_PLAYBOOK, leadOf, leadBusy, leadTurn, type LeadTurnResult } from "./claudeLead.js";
import type { StepCtx, StepResult } from "../steps.js";

// ------------------------------------------------------------------ test hooks

interface LeadHooks {
  leadOf: (ref: string) => Task | undefined;
  leadBusy: (leadId: string) => boolean;
  leadTurn: (ref: string, message: string, mode: "fix") => Promise<LeadTurnResult>;
}
const REAL: LeadHooks = { leadOf, leadBusy, leadTurn: (ref, msg, mode) => leadTurn(ref, msg, mode) };
let hooks: LeadHooks = REAL;
/** Tests: replace the lead session calls (null = the real ones). */
export function setLeadTurnForTests(h: Partial<LeadHooks> | null): void { hooks = h ? { ...REAL, ...h } : REAL; }

// ------------------------------------------------------------------ routing (pure)

type Routable = Pick<Task, "id" | "playbook" | "data">;

/**
 * Who fixes a PR item: "claude" when the item is a dev-claude lead with a session, or a part of one; "agents" (the
 * fresh fix agents, today's path) for everything else.
 */
export function fixRoute(item: Routable | undefined, lead: Routable | undefined): "claude" | "agents" {
  if (!item || !lead) return "agents";
  if (lead.playbook !== CLAUDE_PLAYBOOK || !lead.data?.lead?.sessionId) return "agents";
  if (item.id === lead.id || item.data?.leadId === lead.id) return "claude";
  return "agents";
}

/** The items the session has to handle: everything except checks the project's own command already fixed. */
export function itemsForLead(items: any[]): { open: any[]; autoDone: any[] } {
  const autoDone = items.filter((i) => i.ciClass === "auto" && i.autoFixed)
    .map((i) => ({ n: i.n, action: "auto", reason: `fixed with \`${i.fixCommand}\``, instruction: `ran \`${i.fixCommand}\``, reply: "" }));
  return { open: items.filter((i) => !autoDone.some((x) => x.n === i.n)), autoDone };
}

function itemLabel(i: any): string {
  if (i.kind === "check") return `failing CI check "${i.check}"${i.word && i.word !== i.check ? ` (${i.word})` : ""}`;
  if (i.kind === "thread") return `review comment on \`${i.path ?? "?"}\`${i.line ? ` line ${i.line}` : ""} by ${i.author}`;
  if (i.kind === "issue") return `QA issue #${i.issue}`;
  if (i.kind === "request") return "request from another repository of this ticket";
  return `general PR comment by ${i.author}`;
}

/** The fix brief for the session: the PR, its folder, each item (CI log excerpt / comment with file:line) and how to finish. */
export function fixBrief(o: { repo: string; num: number; title?: string; body?: string; folder: string; branch: string; projectId: string; items: any[]; feedback?: string[]; answers?: { questions: string[]; answer: string }[]; earlier?: string[] }): string {
  const checks = o.items.filter((i) => i.kind === "check");
  const rest = o.items.filter((i) => i.kind !== "check");
  const block = (i: any) => `**Item ${i.n} – ${itemLabel(i)}**${i.url ? ` (${i.url})` : ""}\n${untrusted(i.kind === "check" ? `ci-log:${i.check}` : `comment:${i.id}`, (i.kind === "check" ? truncateMiddle(String(i.body ?? ""), 12_000, 0.3) : truncateMiddle(String(i.body ?? ""), 4000, 0.3)))}`;
  return [
    `Pull request #${o.num} in ${o.repo}${o.title ? ` – ${o.title}` : ""} (repository ${o.projectId}).`,
    o.body ? `## The pull request description\n${untrusted(`pr-description:${o.num}`, truncate(o.body, 3000))}` : "",
    o.earlier?.length ? `## Already handled in earlier rounds (do not redo; keep what was agreed)\n${o.earlier.map((x) => `- ${x}`).join("\n")}` : "",
    `Work ONLY in ${o.folder} (branch ${o.branch} – the PR's branch, already at the PR's latest commit). Do not change the other repositories in this turn; if an item needs a change there, say so in gaps.`,
    checks.length ? `## Failing CI checks (${checks.length}) – with the failing log\n${checks.map(block).join("\n\n")}` : "",
    rest.length ? `## Review comments / requests (${rest.length})\n${rest.map(block).join("\n\n")}` : "",
    o.answers?.length ? `## Answers to your questions\n${o.answers.map((a) => `- ${a.questions.join(" / ")} → ${a.answer}`).join("\n")}` : "",
    o.feedback?.length ? `## The developer wants this changed in your previous fix\n${o.feedback.map((f) => `- ${f}`).join("\n")}` : "",
    [
      "## How to do it",
      "- Find the root cause of each failing check from its log and fix the code (never skip, disable or weaken a test or check).",
      "- For each comment: change the code when it is right; when no change is needed or you disagree, change nothing and give a short, polite reply with the reason.",
      "- If a comment asks for something outside the ticket, or a real product decision only the user can make, call ask_user (once, all questions) and end your turn.",
      "- Run the relevant tests and linters until they pass, run the reviewer subagent on your diff and fix what it finds, then commit on the current branch. Never push.",
      "- Then call finish: summary = what you changed; criteria = ONE entry per item: criterion \"Item <n>\", evidence \"<fixed|answered|disagreed>: <what you did> || Reply: <one or two sentences for the reviewer>\"; gaps = anything you could not fix.",
    ].join("\n"),
  ].filter(Boolean).join("\n\n");
}

/** The per-item decisions (fix_publish's fixPlan.items) from the session's finish. */
export function decisionsFromFinish(items: any[], outcome: any, changed: boolean): any[] {
  const crit: { criterion: string; evidence: string }[] = Array.isArray(outcome?.criteria) ? outcome.criteria : [];
  const summary = String(outcome?.summary ?? "").trim();
  return items.map((i) => {
    const c = crit.find((x) => new RegExp(`\\bitem\\s*#?${i.n}\\b`, "i").test(x.criterion));
    if (!c) {
      const action = changed ? "fix" : "skip";
      return { n: i.n, action, instruction: truncate(summary || "fixed by the ticket's session", 400), reason: changed ? "" : "no change was made for it", reply: changed && i.kind !== "check" ? "Done – thanks." : "", by: "lead" };
    }
    const ev = String(c.evidence ?? "");
    const [what, reply = ""] = ev.split(/\s*\|\|\s*reply:\s*|\s+reply:\s*/i);
    const head = /^\s*(fixed|fix|changed|done|answered|answer|no change|disagreed|disagree)\b[:\s-]*/i.exec(what);
    const word = head?.[1].toLowerCase() ?? "";
    const action = /^disagree/.test(word) ? "disagree" : /^(answer|no change)/.test(word) ? "answer" : /^(fix|changed|done)/.test(word) ? "fix" : changed ? "fix" : "answer";
    const text = (head ? what.slice(head[0].length) : what).trim();
    return { n: i.n, action, instruction: truncate(text || summary, 400), reason: action === "fix" ? "" : truncate(text, 300), reply: i.kind === "check" ? "" : reply.trim(), by: "lead" };
  });
}

// ------------------------------------------------------------------ the step

const isAncestor = (dir: string, a: string, b: string): boolean => { try { G.git(dir, ["merge-base", "--is-ancestor", a, b]); return true; } catch { return false; } };
const dirty = (dir: string): boolean => G.git(dir, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;

/** The dev-claude lead and the part (repository) behind this fix, or undefined (→ the fresh fix agents). */
async function target(ctx: StepCtx): Promise<{ lead: Task; part: Task } | undefined> {
  let item: Task | undefined = ctx.task;
  let lead = hooks.leadOf(ctx.task.id);
  // a v1 FIX-n task ("fix the CI on PR 7") has no leadId: the ticket item that raised the PR has
  if (!lead && ctx.task.kind === "pr_fix" && ctx.task.data.fix?.repo) {
    const { itemForPr } = await import("../../kernel/prs.js");
    const it = itemForPr(ctx.task.data.fix.repo, Number(ctx.task.data.fix.num));
    item = it ? getTask(it.id) : undefined;
    lead = item ? hooks.leadOf(item.id) : undefined;
  }
  if (!item || fixRoute(item, lead) !== "claude") return undefined;
  const part = item.data?.leadId === lead!.id && item.project_id === ctx.project.id ? getTask(item.id) : partsOf(lead!.id).find((p) => p.project_id === ctx.project.id);
  return part ? { lead: lead!, part } : undefined;
}

/**
 * The session's fix turn. Returns the step result, or null when the old agent path must run instead (not a dev-claude
 * ticket, or anything went wrong – never worse than today).
 */
export async function claudeFix(ctx: StepCtx): Promise<StepResult | null> {
  const d = ctx.task.data;
  if (d.claudeFix?.fallback) return null;                       // the session could not do this fix: the agents do it
  const t = await target(ctx);
  if (!t) return null;
  const { lead, part } = t;
  const fallback = (reason: string): null => { ctx.save({ claudeFix: { ...(d.claudeFix ?? {}), fallback: reason, at: new Date().toISOString() } }); return null; };
  const wt = ctx.task.worktree;
  const pwt = part.worktree;
  if (!wt || !fs.existsSync(wt) || !d.baseSha) return fallback("the fix folder is missing");
  if (!pwt || !fs.existsSync(pwt)) return fallback("the ticket's workspace for this repository is gone");
  if (d.prHeadRef && part.branch && part.branch !== d.prHeadRef) return fallback(`the workspace is on ${part.branch}, the PR on ${d.prHeadRef}`);
  const { open, autoDone } = itemsForLead(d.fixItems ?? []);
  if (!open.length) return null;                                // only lint/format fixed by the project's own commands: no AI at all
  const feedback: string[] = d.feedback ?? [];
  const answers = (d.clarifications ?? []).map((c: any) => ({ questions: c.questions ?? [], answer: String(c.answer ?? "") }));
  // already done for this job (a re-run after a crash), and nothing new from the developer
  if (d.claudeFix?.head && d.fixPlan && G.headSha(wt) === d.claudeFix.head && feedback.length === (d.claudeFix.feedbackSeen ?? 0) && answers.length === (d.claudeFix.answersSeen ?? 0)) {
    return { status: "ok", note: "already fixed by the ticket's session" };
  }
  if (hooks.leadBusy(lead.id)) return { status: "later", reason: "the ticket's session is working right now", retryAt: new Date(Date.now() + 2 * 60_000).toISOString() };

  // the part's worktree at the fix folder's HEAD (the PR head + any lint/format commits) – the same commit fix_publish pushes on top of
  const target0 = G.headSha(wt);
  if (dirty(pwt)) return fallback("the ticket's workspace has uncommitted changes");
  const pHead = G.headSha(pwt);
  if (pHead !== target0) {
    if (isAncestor(pwt, pHead, target0)) {
      try { G.git(pwt, ["merge", "--ff-only", "--quiet", target0]); } catch (e: any) { return fallback(`could not bring the workspace to the PR head: ${truncate(e.message, 160)}`); }
    } else if (!(d.claudeFix?.partHead === pHead && isAncestor(pwt, target0, pHead))) {
      return fallback("the ticket's workspace and the PR branch have diverged");
    }
  }

  const brief = fixBrief({ repo: d.fix?.repo ?? "", num: Number(d.fix?.num ?? d.prInfo?.number ?? 0), title: d.prInfo?.title, body: d.prInfo?.body, earlier: d.fix?.repo ? (await import("../prFix.js")).earlierRepliesFor(d.fix.repo, Number(d.fix.num)) : [], folder: pwt, branch: part.branch ?? d.prHeadRef ?? "", projectId: ctx.project.id, items: open, feedback, answers });
  const r = await hooks.leadTurn(part.id, brief, "fix");
  if (r.busy) return { status: "later", reason: "the ticket's session is working right now", retryAt: new Date(Date.now() + 2 * 60_000).toISOString() };
  if (!ctx.usage.agents.includes("lead")) ctx.usage.agents.push("lead");   // tokens and cost are added to the ticket by leadTurn
  const o = r.outcome;
  if (o?.kind === "ask" && (o.questions ?? []).length) {
    ctx.save({ claudeFix: { ...(d.claudeFix ?? {}), lead: lead.id, part: part.id, partHead: G.headSha(pwt), asked: o.questions } });
    return { status: "need_info", questions: (o.questions as any[]).map((q) => (typeof q === "string" ? { question: q, options: [] } : { ...q, options: q.options ?? [] })), context: `While fixing PR #${d.fix?.num}` };
  }
  if (!r.ok || o?.kind !== "finish") return fallback(r.error ? `the session's fix turn failed: ${truncate(r.error, 160)}` : "the session ended without finishing");

  // leftovers the session did not commit are its work: commit them (attribution is stripped from the message)
  if (dirty(pwt)) { try { G.commitAll(pwt, "fix: address the pull request feedback"); } catch (e: any) { return fallback(`could not commit the session's change: ${truncate(e.message, 160)}`); } }
  const endHead = G.headSha(pwt);
  const changed = endHead !== target0;
  if (changed) {
    if (!isAncestor(pwt, target0, endHead)) return fallback("the session rewrote the PR branch history");
    try { G.git(wt, ["merge", "--ff-only", "--quiet", endHead]); } catch (e: any) { return fallback(`could not take the session's commits: ${truncate(e.message, 160)}`); }
  }
  // a failing check needs a code change: a session that changed nothing did not fix it → the agents try
  if (!changed && open.some((i) => i.kind === "check")) return fallback("the session made no change for the failing check");

  const decisions = decisionsFromFinish(open, o, changed);
  const fixes = decisions.filter((x) => x.action === "fix");
  const pr = d.prInfo ?? {};
  const files = changed ? G.changedFiles(wt, d.baseSha) : [];
  ctx.save({
    fixPlan: { summary: String(o.summary ?? "").trim() || "Fixed by the ticket's session.", items: [...decisions, ...autoDone], cross: [], by: "lead" },
    plan: { summary: open.every((i) => i.kind === "check") ? `Make the failing CI checks pass on PR #${pr.number ?? d.fix?.num}` : `Address the review feedback on PR #${pr.number ?? d.fix?.num}`,
      steps: fixes.map((x) => { const i = open.find((y) => y.n === x.n); return `Item ${x.n}${i?.check ? ` (CI check "${i.check}")` : i?.path ? ` (${i.path}${i.line ? `:${i.line}` : ""})` : ""}: ${x.instruction}`; }), files, tests: [], risks: [] },
    requirements: { acceptanceCriteria: fixes.map((x) => `Item ${x.n} is addressed: ${x.instruction}`) },
    ciFailures: open.filter((i) => i.kind === "check").map((i) => truncate(String(i.body ?? ""), 8000)),
    implementation: changed ? { summary: String(o.summary ?? ""), files, by: "lead" } : null,
    claudeFix: { lead: lead.id, part: part.id, head: G.headSha(wt), partHead: endHead, changed, files, gaps: o.gaps ?? [], feedbackSeen: feedback.length, answersSeen: answers.length, tokens: r.tokens, costUsd: r.costUsd, at: new Date().toISOString() },
  });
  return { status: "ok", note: `fixed by the ticket's session: ${fixes.length} to fix, ${decisions.length - fixes.length} replies only${changed ? ` · ${files.length} file(s)` : ""}` };
}

/** Did the ticket's session make the change now in the fix folder (fix_apply / fix_review are then not needed)? */
export function fixedByLead(t: Pick<Task, "worktree" | "data">): boolean {
  const c = t.data?.claudeFix;
  return !!(c?.head && !c.fallback && t.worktree && fs.existsSync(t.worktree) && G.headSha(t.worktree) === c.head);
}

export const CLAUDE_FIX_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  /** The ticket's own session fixes the PR (dev-claude); otherwise, or when it cannot, the old fix_plan + fix_apply. */
  async claude_fix(ctx) {
    const r = await claudeFix(ctx);
    if (r) return r;
    const { FIX_STEPS } = await import("../prFix.js");
    const plan = await FIX_STEPS.fix_plan(ctx);         // claudeFix returns null again here (fallback saved / not a lead)
    if (plan.status !== "ok") return plan;
    return FIX_STEPS.fix_apply(ctx);
  },
};
