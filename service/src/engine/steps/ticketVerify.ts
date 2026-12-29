/**
 * 3.7 (G-15, G-19, G-25, G-21, G-13, G-20, G-35) – the independent verify step of a Claude-led ticket.
 *
 * The session that built the work no longer grades it. After the handback, FRESH checker sessions – reviewer,
 * reachability, criteria – get the ORIGINAL ticket, the ticket map, the design document, the Figma pointers and every
 * repository's diff (never the lead's opinion), and can read the code. Their instructions live in the lead-kit skill
 * aiw-verify (an .md file – changed without a release). Code only:
 *  - stores each verdict as data (data.verifyReviews: checker, verdict, findings, the commits it judged),
 *  - sends a `fail` or an open major / blocker finding back to the ticket's session, then runs the checkers again on
 *    the new commits (a pass counts only for the commits it judged),
 *  - after two rounds asks the user: fix once more, or accept the findings (listed in the PR).
 */
import fs from "node:fs";
import path from "node:path";
import type { StepCtx, StepResult } from "../steps.js";
import type { AgentDef } from "../../agents/catalog.js";
import { untrusted } from "../../agents/runner.js";
import { truncate } from "../../core/util.js";
import { serviceRoot } from "../../core/paths.js";

export const CHECKERS = ["reviewer", "reachability", "criteria", "contract"] as const;   // 3.7 (G-28): + contract
export type Checker = (typeof CHECKERS)[number];
export interface Finding { severity: "blocker" | "major" | "minor"; repo?: string; row?: string; description: string; fix?: string; evidence?: string }
export interface Review { checker: Checker; verdict: "pass" | "fail"; findings: Finding[]; evidence: string[]; commits: Record<string, string>; round: number; at: string }

export const VERIFY_ROUNDS = 2;

const str = { type: "string" };
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
export const TICKET_CHECKER_AGENT: AgentDef = {
  tier: "large",
  system: "You are an independent checker of a finished ticket. Follow the instructions in the prompt exactly.",
  schema: obj({
    verdict: { type: "string", enum: ["pass", "fail"] },
    summary: str,
    findings: { type: "array", items: obj({ severity: { type: "string", enum: ["blocker", "major", "minor"] }, repo: str, row: str, description: str, fix: str, evidence: str }) },
    evidence: { type: "array", items: str },
  }),
  tools: ["Read", "Grep", "Glob"],
  maxTurns: 40,
  effort: "high",
};

/** The checker's instructions from the lead-kit skill aiw-verify: the shared severity part plus its own section. */
export function checkerInstructions(checker: Checker, file = skillFile()): string {
  let text = "";
  try { text = fs.readFileSync(file, "utf8").replace(/^---[\s\S]*?---\s*/, ""); } catch { /* fallback below */ }
  const section = (name: string) => {
    const m = new RegExp(`^## ${name}\\s*$([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "mi").exec(text);
    return m ? m[1].trim() : "";
  };
  const severity = section("Severity \\(all checkers\\)") || "blocker/major block; minor never blocks; \"could not check\" is major.";
  const own = section(checker) || `Check the change as the ${checker} checker against the ORIGINAL ticket and its map.`;
  return `# Severity\n${severity}\n\n# Your job (${checker})\n${own}\n\nverdict = "fail" when any finding is blocker or major. row = the ticket-map row id it concerns, or "". Never modify files.`;
}

/** 3.7 (G-20): the shared severity rubric (aiw-verify skill) – the integration reviewer judges by the same rules. */
export function severityRubric(file = skillFile()): string {
  return checkerInstructions("reviewer", file).split("\n\n# Your job")[0].replace(/^# Severity\n/, "");
}

function skillFile(): string {
  const dir = process.env.AIW_LEAD_KIT ?? path.join(serviceRoot(), "..", "lead-kit");
  return path.join(dir, "skills", "aiw-verify", "SKILL.md");
}

/** Findings that block: blocker / major, or any finding of a "fail" verdict with no severity given. */
export function blockingFindings(reviews: Review[]): (Finding & { checker: Checker })[] {
  const out: (Finding & { checker: Checker })[] = [];
  for (const r of reviews) {
    const real = r.findings.filter((f) => f.severity !== "minor");
    for (const f of real) out.push({ ...f, checker: r.checker });
    if (r.verdict === "fail" && !real.length) out.push({ severity: "major", description: `${r.checker} said "fail" without a specific finding`, checker: r.checker });
  }
  return out;
}

/** Did every checker pass on exactly these commits? (G-25: a pass on an older commit does not count) */
export function passedAt(reviews: Review[] | undefined, heads: Record<string, string>): boolean {
  if (!reviews?.length) return false;
  const latest = CHECKERS.map((c) => [...reviews].reverse().find((r) => r.checker === c));
  return latest.every((r) => !!r && r.verdict === "pass" && !blockingFindings([r]).length && Object.entries(heads).every(([k, v]) => r.commits[k] === v));
}

function cleanReview(checker: Checker, data: any, commits: Record<string, string>, round: number): Review {
  const findings: Finding[] = (Array.isArray(data?.findings) ? data.findings : []).map((f: any) => ({
    severity: ["blocker", "major", "minor"].includes(f?.severity) ? f.severity : "major",
    repo: String(f?.repo ?? "").trim() || undefined, row: String(f?.row ?? "").trim() || undefined,
    description: String(f?.description ?? "").trim(), fix: String(f?.fix ?? "").trim() || undefined, evidence: String(f?.evidence ?? "").trim() || undefined,
  })).filter((f: Finding) => f.description);
  return { checker, verdict: data?.verdict === "pass" ? "pass" : "fail", findings, evidence: (Array.isArray(data?.evidence) ? data.evidence : []).map(String).slice(0, 40), commits, round, at: new Date().toISOString() };
}

/** What the lead claims as evidence, and what the quick CI really ran (ids, counts) – the criteria checker verifies it. */
function evidenceBlock(d: any, parts: { project_id: string; data: any }[]): string {
  const claimed = (d.criteriaEvidence ?? []).map((c: any) => `- ${c.criterion}\n  evidence claimed: ${c.evidence}`).join("\n") || "(the lead gave none)";
  const ci = parts.map((p) => {
    const lc = p.data.leadCi ?? {};
    return `- ${p.project_id}: ${lc.ok ? "quick CI passed" : lc.ok === false ? "quick CI FAILED" : "no quick CI result"}${lc.head ? ` at ${String(lc.head).slice(0, 8)}` : ""}${lc.counts ? ` – ${JSON.stringify(lc.counts)}` : ""}${lc.passedIds?.length ? `\n  passed test ids (sample): ${lc.passedIds.slice(0, 40).join(", ")}` : ""}`;
  }).join("\n");
  return `## The lead's claimed evidence (verify it – read each named test and check it really proves its criterion)\n${claimed}\n\n## What the quick CI ran\n${ci}`;
}

export async function ticket_verify(ctx: StepCtx): Promise<StepResult> {
  const { v37On } = await import("../../core/config.js");
  if (!v37On("verify", ctx.settings)) return { status: "ok", note: "independent verify switched off (workflow.v37.verify)" };
  const S = await import("../steps.js");
  const sup = await S.superviseParts(ctx);
  if (sup.status !== "ok") return sup;
  const { partsOf, getTask } = await import("../tasks.js");
  const G = await import("../../git/git.js");
  const parts = partsOf(ctx.task.id).filter((p) => p.state === "PART_READY" && p.worktree);
  if (!parts.length) return { status: "ok", note: "no repository to verify" };
  const heads = Object.fromEntries(parts.map((p) => [p.project_id, G.headSha(p.worktree!)]));
  const d = ctx.task.data;
  let rounds: number = d.verifyRounds ?? 0;

  // the user's answer to "fix once more or accept?" (asked after VERIFY_ROUNDS)
  if (d.verifyAsked) {
    const last = (d.clarifications ?? []).at(-1);
    const accept = last && /accept/i.test(String(last.answer ?? last.reply ?? "")) && !last.delegated;
    if (accept) {
      ctx.save({ verifyAsked: null, verifyAccepted: { at: new Date().toISOString(), by: last.by, findings: d.verifyOpen ?? [] } });
      return { status: "ok", note: "the user accepted the open verify findings (listed in the PR)" };
    }
    // 3.7.4: "fix them" – the open findings go to the ticket's session NOW (before, the local counter kept its old value,
    // so the checkers re-ran on the unchanged code and the same question came back every few minutes)
    ctx.save({ verifyAsked: null, verifyRounds: 0 });
    rounds = 0;
    const open: OpenFinding[] = d.verifyOpen ?? [];
    if (open.length) return sendVerifyFix(ctx, parts, open, d.verifyReviews ?? [], rounds);
  }
  if (passedAt(d.verifyReviews, heads)) return { status: "ok", note: "verified on these commits" };

  const R = await import("../rtm.js");
  const figma = (d.framePointers ?? []).map((f: any) => `- ${f.name ?? ""} (file ${f.fileKey}, node ${f.nodeId})`).join("\n");
  const diffs = parts.map((p) => `### ${p.project_id} (folder ${p.worktree}, branch ${p.branch})\n${untrusted(`diff:${p.project_id}`, truncate(G.diffAgainst(p.worktree!, p.data.baseSha), 40_000))}`).join("\n\n");
  const shared = [
    "## The original ticket",
    S.ticketBlock(ctx.task),
    // 3.9 (T8): the owner's own instructions – a check does not fail work they asked for
    (await import("../userInputs.js")).checkerNoteBlock(ctx.task),
    `## The ticket map (every line of the ticket → the criteria that prove it)\n${R.rtmBlock(d.rtm, d)}`,
    S.designDocFor(ctx.task, "integration_check"),
    figma ? `## Figma frames of this ticket (read them with the figma lookup when you need values)\n${figma}` : "",
    `## Repositories\n${parts.map((p) => `- ${p.project_id}: ${p.worktree}`).join("\n")}`,
    `## The changes\n${diffs}`,
  ].filter(Boolean).join("\n\n");

  // 3.8 (C4): every checker sees what the CI ran (counts, failing and passed ids) and may run targeted tests itself;
  // 3.8 (C5): the findings the session says it fixed are named, so each fix is confirmed or reported back
  const { v38On } = await import("../../core/config.js");
  const J = await import("../verifyJudge.js");
  const prevOpen: OpenFinding[] = v38On("fixApplied", ctx.settings) ? (d.verifyOpen ?? []) : [];
  const fixedNote = prevOpen.length ? J.fixedBlock(prevOpen, heads) : "";
  const checkerTests = v38On("checkerTests", ctx.settings);
  const compact = checkerTests ? await checkerCompact(parts[0]) : undefined;
  const { gateOn } = await import("../askGate.js");
  const gated = gateOn(ctx);
  const runOne = async (c: Checker): Promise<Review> => {
    const req = checkerRequest(c, { shared, d, parts, checkerTests, compact, fixedNote });
    let r = await ctx.agent("ticket-checker", req.prompt, req.opts);
    // 3.10: a checker that did not finish is run again – that says nothing about the code
    if (!r.ok && gated) r = await ctx.agent("ticket-checker", `${req.prompt}\n\nAn earlier run of this check ended without a result. Go straight to the most important points and give your verdict.`, req.opts);
    if (!r.ok) return cleanReview(c, { verdict: "fail", findings: [{ severity: "major", description: `the ${c} checker could not finish (${String((r as any).error ?? "out of turns")}) – not verified` }] }, heads, rounds + 1);
    return cleanReview(c, r.data, heads, rounds + 1);
  };
  const reviews = await Promise.all(CHECKERS.map(runOne));
  const all = [...(getTask(ctx.task.id)?.data.verifyReviews ?? []), ...reviews].slice(-30);
  const found = blockingFindings(reviews);
  // 3.10: "I had no tool to run it" is not a problem of the code: never a fix round or a question – listed in the PR as not
  // checked here (GitHub's CI runs the whole suite)
  const unchecked = gated ? found.filter((f) => J.couldNotCheck(f.description)) : [];
  const blocking = found.filter((f) => !unchecked.includes(f));
  if (gated) {
    const notes = unchecked.map((f) => ({ what: `Not checked independently here: ${truncate(f.description, 220)}`, why: "GitHub's CI runs the full suite on the PR", move: "note", by: "ticket_verify", gap: true, at: new Date().toISOString() }));
    const kept = (getTask(ctx.task.id)?.data.situations ?? []).filter((s: any) => s.by !== "ticket_verify");
    if (notes.length || kept.length !== (getTask(ctx.task.id)?.data.situations ?? []).length) ctx.save({ situations: [...kept, ...notes].slice(-30) });
  }
  if (!blocking.length) {
    ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: null });
    return { status: "ok", note: `independent checks passed (${CHECKERS.join(", ")})` };
  }
  const lines = verifyLines(blocking);
  // 3.8 (C5): which findings came back after the session said they were fixed
  const reopened = prevOpen.length ? J.reopenedFindings(ctx.task.id, prevOpen, blocking, heads) : [];
  // 3.8 (C3): a fresh judge decides – no fixed "after N rounds ask" rule. Hard stop after maxCheckerRounds.
  if (v38On("noFixedAsks", ctx.settings)) {
    const { v38Num } = await import("../../core/config.js");
    const maxRounds = v38Num("maxCheckerRounds", 6, ctx.settings);
    const history = [...((d.verifyHistory ?? []) as { round: number; findings: OpenFinding[] }[]), { round: rounds + 1, findings: blocking }].slice(-10);
    // 3.10: at the limit the judge decides first (a new way to fix it, mistaken, or a person) – at most 3 more rounds
    const stuck = rounds + 1 >= maxRounds ? await J.judgeStuck(ctx, { used: rounds + 1 - maxRounds, max: 3, rounds: rounds + 1, cwd: parts[0].worktree!, dirs: parts.slice(1).map((p) => p.worktree!), findings: blocking, ci: evidenceBlock(d, parts) }) : undefined;
    if (stuck?.verdict === "fix") { ctx.save({ verifyHistory: history }); return sendVerifyFix(ctx, parts, blocking, all, rounds, stuck.why); }
    if (stuck?.verdict === "wrong" && blocking.every((f) => stuck.dismissed.some((x) => J.sameFinding(x, f.description)))) {
      ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: null, verifyHistory: history, verifyDismissed: [...(d.verifyDismissed ?? []), ...blocking.map((f) => ({ ...f, by: "judge", why: stuck.why }))] });
      return { status: "ok", note: `the judge found the remaining findings mistaken (${stuck.why.slice(0, 160)}) – listed in the PR question` };
    }
    if (rounds + 1 >= maxRounds) {
      ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: blocking, verifyAsked: true, verifyHistory: history });
      return { status: "need_info", context: "Independent checks after the build", questions: [{
        mustAsk: true, ...(stuck?.why ? { why: stuck.why } : {}),
        question: `The independent checks still find ${blocking.length} problem${blocking.length === 1 ? "" : "s"} after ${rounds + 1} rounds (the limit):\n${lines.slice(0, 12).join("\n")}${reopened.length ? `\n${reopened.length} came back after being reported fixed.` : ""}\nWhat should happen?`,
        options: ["Fix them – one more round by the ticket's session", "Accept them – list them in the PR and go on"],
      }] };
    }
    if (rounds + 1 >= 2 || reopened.length) {
      const jr = await ctx.agent("verify-judge", J.judgePrompt({ ticket: [S.ticketBlock(ctx.task), (await import("../userInputs.js")).checkerNoteBlock(ctx.task)].filter(Boolean).join("\n\n"), rounds: history, reopened, ci: evidenceBlock(d, parts) }), {
        cwd: parts[0].worktree!, dirs: parts.slice(1).map((p) => p.worktree!), tools: ["Read", "Grep", "Glob"], maxTurns: 30, softMaxTurns: true,
      });
      const judge = jr.ok ? J.cleanJudge(jr.data) : { verdict: "fix" as const, why: "the judge could not run – one more fix round", dismissed: [] as string[] };
      const { recordEvent } = await import("../sessionEvents.js");
      recordEvent(ctx.task.id, "judge", { ref: judge.verdict, detail: judge.why.slice(0, 400) });
      if (judge.verdict === "wrong") {
        const keep = blocking.filter((f) => !judge.dismissed.some((x) => J.sameFinding(x, f.description)));
        const dismissed = blocking.filter((f) => !keep.includes(f));
        const prevDismissed = d.verifyDismissed ?? [];
        ctx.save({ verifyDismissed: [...prevDismissed, ...dismissed.map((f) => ({ ...f, by: "judge", why: judge.why }))] });
        if (!keep.length) {
          ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: null, verifyHistory: history });
          return { status: "ok", note: `the judge found the remaining findings mistaken (${judge.why.slice(0, 160)}) – listed in the PR question` };
        }
        ctx.save({ verifyHistory: history });
        return sendVerifyFix(ctx, parts, keep, all, rounds);
      }
      if (judge.verdict === "human") {
        ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: blocking, verifyAsked: true, verifyHistory: history });
        const opts = judge.options?.length ? judge.options : ["Fix them – one more round by the ticket's session", "Accept them – list them in the PR and go on"];
        return { status: "need_info", context: "Independent checks after the build", questions: [{
          mustAsk: true,
          question: `${judge.question || "The independent checks need your decision."}\n${lines.slice(0, 8).join("\n")}\nMy pick: ${judge.recommendation || opts[0]} – ${judge.why.slice(0, 200)}`,
          options: opts,
        }] };
      }
      ctx.save({ verifyHistory: history });
      if (gated) return sendVerifyFix(ctx, parts, blocking, all, rounds, judge.why);
    }
    return sendVerifyFix(ctx, parts, blocking, all, rounds);
  }
  if (rounds + 1 >= VERIFY_ROUNDS) {
    ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: blocking, verifyAsked: true });
    return { status: "need_info", context: "Independent checks after the build", questions: [{
      question: `After ${rounds + 1} rounds the independent checkers still find ${blocking.length} problem${blocking.length === 1 ? "" : "s"}:\n${lines.slice(0, 12).join("\n")}\nWhat should happen?`,
      options: ["Fix them – one more round by the ticket's session", "Accept them – list them in the PR and go on"],
    }] };
  }
  return sendVerifyFix(ctx, parts, blocking, all, rounds);
}

/** The ticket's own session fixes the findings (it wrote the code); the repositories it moved run their final checks again, then the checkers run on the new commits. */
async function sendVerifyFix(ctx: StepCtx, parts: import("../tasks.js").Task[], blocking: OpenFinding[], all: Review[], rounds: number, hint?: string): Promise<StepResult> {
  const S = await import("../steps.js");
  const { getTask } = await import("../tasks.js");
  const G = await import("../../git/git.js");
  const lines = verifyLines(blocking);
  const { fixWithSession } = await import("./claudeLead.js");
  const r = await fixWithSession(ctx.task.id, undefined, `## The independent checkers found problems (round ${rounds + 1})\nThey read the ORIGINAL ticket, the ticket map and your diff. Fix each one (or, for a ticket line you cannot deliver, ask_user whether to leave its row out – never drop it yourself). Run the affected tests, commit, update the ticket map if it changed, then finish.\n${untrusted("verify", lines.join("\n"))}${hint ? `\n\n## What to do differently this time\n${untrusted("judge", hint)}` : ""}`).catch(() => ({ handled: false } as any));
  // 3.10: the fix needs a person – the question goes through the gate, and this check runs again with the answer
  if (r?.asked?.length) return { status: "need_info", context: "Fixing what the independent checks found", questions: r.asked };
  ctx.save({ verifyReviews: all, verifyRounds: rounds + 1, verifyOpen: blocking });
  if (r?.stuck) return { status: "pause", reason: r.stuck };
  if (!r?.handled) return { status: "pause", reason: `The independent checks found ${blocking.length} problem(s) and the ticket's session could not take the fix:\n${lines.slice(0, 8).join("\n")}` };
  for (const p of parts) {
    const fc = getTask(p.id)?.data.finalChecks;
    const moved = !fc?.head || G.headSha(p.worktree!) !== fc.head || G.git(p.worktree!, ["status", "--porcelain"], { allowFail: true }).trim().length > 0;
    if (moved) S.reworkPart(p, "Re-check after the session fixed the independent checkers' findings", "prepublish");
  }
  return { status: "wait", state: "WAITING_PARTS", note: `the ticket's session fixed ${blocking.length} verify finding(s) – final checks, then the checkers again (round ${rounds + 1})` };
}

/** 3.8 (C4): one checker's prompt and session options – read-only tools, the CI facts and (when possible) targeted run_tests. */
export function checkerRequest(c: Checker, i: {
  shared: string; d: any; parts: { project_id: string; worktree?: string | null; data: any }[]; checkerTests: boolean;
  compact?: import("../../agents/tools/compact.js").CompactProfile; fixedNote?: string;
}): { prompt: string; opts: { cwd: string; dirs: string[]; tools: string[]; maxTurns: number; softMaxTurns: boolean; compact?: import("../../agents/tools/compact.js").CompactProfile } } {
  const extra = c === "criteria" || i.checkerTests ? `\n\n${evidenceBlock(i.d, i.parts)}` : "";
  const testNote = i.compact ? "\n\nYou may run targeted tests yourself (run_tests with the test files) to confirm a doubt. \"Could not check\" is allowed only with the exact reason (what you tried and what stopped it)." : "";
  return {
    prompt: `${i.shared}${extra}${i.fixedNote ? `\n\n${i.fixedNote}` : ""}\n\n${checkerInstructions(c)}${testNote}`,
    opts: { cwd: i.parts[0].worktree!, dirs: i.parts.slice(1).map((p) => p.worktree!), tools: ["Read", "Grep", "Glob"], maxTurns: 40,
      softMaxTurns: true, ...(i.compact ? { compact: i.compact } : {}) },
  };
}

/** 3.8 (C4): targeted test tools for a checker – only when the tests need no database (the CI facts cover the rest). */
async function checkerCompact(part: import("../tasks.js").Task): Promise<import("../../agents/tools/compact.js").CompactProfile | undefined> {
  try {
    const { getProject } = await import("../../core/config.js");
    const pr = getProject(part.project_id);
    const cmd = pr?.local?.testCommand;
    if (!pr || !cmd) return undefined;
    const { testsNeedDatabase } = await import("../localStack.js");
    if (testsNeedDatabase(pr)) return undefined;
    const { profileOf } = await import("../testProfile.js");
    return { testCommand: cmd, testFiles: profileOf(pr).testFiles, lintCommands: [], base: part.data.baseSha, taskId: part.id };
  } catch { return undefined; }
}

export const TICKET_VERIFY_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = { ticket_verify };

type OpenFinding = Finding & { checker: Checker };
const verifyLines = (blocking: OpenFinding[]) => blocking.map((f) => `- [${f.checker}${f.repo ? ` · ${f.repo}` : ""}${f.row ? ` · ${f.row}` : ""} · ${f.severity}] ${f.description}${f.fix ? ` → fix: ${f.fix}` : ""}`);
