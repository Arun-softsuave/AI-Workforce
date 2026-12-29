/**
 * 3.8 (C3, C5): after a checker round with open findings, a FRESH Claude judge (skill aiw-verify, section "judge") reads the
 * whole history – every round's findings, which ones the session said it fixed and at which commit, which came back –
 * and decides: keep fixing, the finding is wrong (with evidence), or a human must decide. Only the last becomes a
 * question. Replaces the fixed "after N rounds ask" rule (that rule asked the same question 5 times in 11 minutes).
 */
import fs from "node:fs";
import path from "node:path";
import type { AgentDef } from "../agents/catalog.js";
import { serviceRoot } from "../core/paths.js";
import { recordEvent } from "./sessionEvents.js";

export type JudgeVerdict = "fix" | "wrong" | "human";
export interface JudgeResult { verdict: JudgeVerdict; why: string; dismissed: string[]; question?: string; options?: string[]; recommendation?: string }
export interface RoundFinding { checker: string; severity: string; description: string; repo?: string; row?: string; fix?: string; evidence?: string }

const str = { type: "string" };
export const JUDGE_AGENT: AgentDef = {
  tier: "large",
  system: "You are the independent judge of a ticket's verification rounds. Follow the instructions in the prompt exactly.",
  schema: {
    type: "object", additionalProperties: false,
    properties: {
      verdict: { type: "string", enum: ["fix", "wrong", "human"] },
      why: str,
      dismissed: { type: "array", items: str },
      question: str,
      options: { type: "array", items: str },
      recommendation: str,
    },
    required: ["verdict", "why", "dismissed", "question", "options", "recommendation"],
  },
  tools: ["Read", "Grep", "Glob"],
  maxTurns: 30,
  effort: "high",
};

/** The judge's instructions from the aiw-verify skill ("## judge"), with a short fallback. */
export function judgeInstructions(file = path.join(process.env.AIW_LEAD_KIT ?? path.join(serviceRoot(), "..", "lead-kit"), "skills", "aiw-verify", "SKILL.md")): string {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { /* fallback */ }
  const m = /^## judge\s*$([\s\S]*?)(?=^## |$(?![\s\S]))/mi.exec(text);
  return m?.[1]?.trim() || [
    "Decide ONE verdict for the open findings:",
    "- fix: the findings are real and the session can fix them – say what it must do differently this time.",
    "- wrong: a finding is mistaken – prove it from the code (file:line) and list its description in dismissed.",
    "- human: only a person can settle it (scope, product choice, accepting a gap) – write ONE short question, 2-3 options, your recommendation first.",
    "A finding that came back after the session said it was fixed counts against \"fix\" unless you see a new, concrete way to fix it.",
  ].join("\n");
}

/** Normalised words of a finding – to tell whether the same finding came back. */
export function sameFinding(a: string, b: string): boolean {
  const w = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((x) => x.length > 3));
  const A = w(a), B = w(b);
  if (!A.size || !B.size) return false;
  const common = [...A].filter((x) => B.has(x)).length;
  return common / Math.min(A.size, B.size) >= 0.6;
}

/**
 * C5: the findings the session reported fixed (previous round's open findings, fixed at `fixedAt`) that the new round
 * still finds – each is recorded as reopened.
 */
export function reopenedFindings(taskId: string, previous: RoundFinding[], now: RoundFinding[], fixedAt: Record<string, string>): RoundFinding[] {
  const back = previous.filter((p) => now.some((n) => n.checker === p.checker && sameFinding(n.description, p.description)));
  for (const f of back) recordEvent(taskId, "finding_reopened", { ref: f.checker, detail: `${f.description.slice(0, 200)} (said fixed at ${Object.values(fixedAt).map((s) => s.slice(0, 8)).join(", ")})` });
  return back;
}

/** The "confirm each fix" block for the next checker round. */
export function fixedBlock(previous: RoundFinding[], heads: Record<string, string>): string {
  if (!previous.length) return "";
  return `## Findings the session reports FIXED (at ${Object.entries(heads).map(([r, h]) => `${r} ${h.slice(0, 8)}`).join(", ")}) – confirm each\n${previous.map((f) => `- [${f.checker} · ${f.severity}] ${f.description}`).join("\n")}\nFor each: still there → report it again as a finding (same words); gone → do not report it.`;
}

/** The judge's prompt: the ticket summary, every round with its findings, what came back, and the CI facts. */
export function judgePrompt(o: { ticket: string; rounds: { round: number; findings: RoundFinding[] }[]; reopened: RoundFinding[]; ci: string }): string {
  return [
    o.ticket,
    `## Verification rounds so far\n${o.rounds.map((r) => `### Round ${r.round}\n${r.findings.map((f) => `- [${f.checker}${f.repo ? ` · ${f.repo}` : ""} · ${f.severity}] ${f.description}${f.evidence ? ` (evidence: ${f.evidence})` : ""}`).join("\n") || "- (none)"}`).join("\n")}`,
    o.reopened.length ? `## Came back after the session said it was fixed\n${o.reopened.map((f) => `- [${f.checker}] ${f.description}`).join("\n")}` : "",
    o.ci ? `## CI facts\n${o.ci}` : "",
    `## Your job\n${judgeInstructions()}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * 3.10: fix rounds are used up – a fresh judge reads the situation instead of a fixed question. Undefined when it may not
 * or could not judge (switch off, no model, its extra rounds are used): the caller asks the user as before.
 */
export async function judgeStuck(ctx: import("./steps.js").StepCtx, o: { used: number; max: number; rounds: number; cwd: string; dirs: string[]; findings: RoundFinding[]; ci?: string }): Promise<JudgeResult | undefined> {
  const { gateOn } = await import("./askGate.js");
  if (!gateOn(ctx) || o.used >= o.max || !o.findings.length) return undefined;
  try {
    const S = await import("./steps.js");
    const r = await ctx.agent("verify-judge", `${judgePrompt({ ticket: S.ticketBlock(ctx.task), rounds: [{ round: o.rounds, findings: o.findings }], reopened: [], ci: o.ci ?? "" })}\n\nThe usual ${o.rounds} fix rounds did not solve this. Answer "fix" only when you see a concrete way that was not tried – say exactly what to change (file and place). Otherwise "wrong" (with proof) or "human".`,
      { cwd: o.cwd, dirs: o.dirs, tools: ["Read", "Grep", "Glob"], maxTurns: 30, softMaxTurns: true });
    if (!r.ok) return undefined;
    const j = cleanJudge(r.data);
    recordEvent(ctx.task.id, "judge", { ref: j.verdict, detail: j.why.slice(0, 400) });
    return j;
  } catch (e: any) { if (e?.name === "UsageLimit") throw e; return undefined; }
}

/** 3.10: a "finding" that only says the checker could not check (no tool, no time) is about the checker, not the code. */
export function couldNotCheck(description: string): boolean {
  return /\b(checker could not finish|could not (be )?(check|verif|run|execut|confirm)\w*|cannot (check|verify|run|execute|confirm)|unable to (check|verify|run|execute|confirm)|no (tool|way|means|ability) to (run|execute|check|verify)|(tests?|suite) (was|were|is|are) not (run|executed)( by me| here)?)\b/i.test(description)
    && !/\b(fails|failing|missing|wrong|incorrect|never|does not|doesn't|broken|instead of)\b/i.test(description);
}

export function cleanJudge(data: any): JudgeResult {
  const v: JudgeVerdict = ["fix", "wrong", "human"].includes(data?.verdict) ? data.verdict : "human";
  return {
    verdict: v, why: String(data?.why ?? "").trim(),
    dismissed: Array.isArray(data?.dismissed) ? data.dismissed.map(String).filter(Boolean) : [],
    question: String(data?.question ?? "").trim() || undefined,
    options: Array.isArray(data?.options) ? data.options.map(String).filter(Boolean).slice(0, 4) : undefined,
    recommendation: String(data?.recommendation ?? "").trim() || undefined,
  };
}
