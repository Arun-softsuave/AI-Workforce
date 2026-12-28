/**
 * 3.8 (E1): the retrospective – after a ticket, a FRESH Claude session (skill aiw-retro) reads what happened (design
 * document, handoff notes, the context audit, questions and answers, checker rounds and judge verdicts, Mechanic repairs,
 * CI results, review comments) and writes back only through data:
 *  - lessons (Brain, unverified – the team confirms),
 *  - project rules it saw the user give ("always …", "never …") as PROPOSED rules (E2) – the user confirms once,
 *  - answers that hold for the whole project (reused, never asked again – C2),
 *  - skill feedback: an instruction that was missing or unclear – stored for the user to accept; skills are never
 *    rewritten automatically.
 * The old fixed lesson functions (brain/lessons.ts) stay as the fallback when the switch is off.
 */
import fs from "node:fs";
import path from "node:path";
import type { AgentDef } from "../agents/catalog.js";
import type { StepCtx, StepResult } from "./steps.js";
import { serviceRoot, paths } from "../core/paths.js";
import { v38On, v39On } from "../core/config.js";
import { contextAudit, eventsOf } from "./sessionEvents.js";
import { saveProjectAnswer } from "./askLadder.js";
import { proposeRule } from "../brain/projectRules.js";

const str = { type: "string" };
const arr = (props: Record<string, unknown>) => ({ type: "array", items: { type: "object", additionalProperties: false, properties: props, required: Object.keys(props) } });
export const RETRO_AGENT: AgentDef = {
  tier: "large",
  system: "You run the retrospective of one finished ticket. Follow the instructions in the prompt exactly.",
  schema: {
    type: "object", additionalProperties: false,
    properties: {
      summary: str,
      lessons: arr({ repo: str, text: str, evidence: str }),
      rules: arr({ repo: str, rule: str, from: str }),
      projectAnswers: arr({ question: str, answer: str }),
      skillFeedback: arr({ skill: str, missing: str, example: str }),
      // 3.9 Shared Brain (M8): what the TEAM decided or stated during the ticket (shared with every teammate's AIW)
      teamFacts: arr({ claim: str, subject: str, kind: { type: "string", enum: ["decision", "requirement", "answer", "owner", "date", "fact"] } }),
    },
    required: ["summary", "lessons", "rules", "projectAnswers", "skillFeedback", "teamFacts"],
  },
  tools: ["Read", "Grep", "Glob"],
  maxTurns: 30,
  effort: "medium",
};

function skillText(): string {
  const f = path.join(process.env.AIW_LEAD_KIT ?? path.join(serviceRoot(), "..", "lead-kit"), "skills", "aiw-retro", "SKILL.md");
  try { return fs.readFileSync(f, "utf8").replace(/^---[\s\S]*?---\s*/, ""); } catch { return "Find what worked, what failed and why, and what the next ticket should do differently. Only durable, generic lessons."; }
}

/** What the retro reads – facts the plugin recorded, no opinions. */
export function retroInput(task: { id: string; source_ref?: string | null; title?: string | null; data: Record<string, any> }): string {
  const d = task.data;
  const a = contextAudit(task.id);
  const asked = (d.clarifications ?? []).map((c: any) => `- ${(c.questions ?? []).join(" / ")} → ${c.answer} (${c.by ?? "?"})`).join("\n");
  const rounds = (d.verifyHistory ?? []).map((r: any) => `- round ${r.round}: ${(r.findings ?? []).length} finding(s)`).join("\n");
  const judge = eventsOf(task.id, "judge").map((e) => `- judge: ${e.ref} – ${e.detail}`).join("\n");
  const mech = eventsOf(task.id, "mechanic").map((e) => `- mechanic (${e.ref}): ${e.detail}`).join("\n");
  const reused = eventsOf(task.id, "question_reused").length;
  return [
    `# Ticket ${task.source_ref ?? task.id}: ${task.title ?? ""}`,
    `## Context audit\n- prompts sent: ${a.prompts.length} (${a.prompts.reduce((n, p) => n + (p.tokens ?? 0), 0)} tokens)\n- skills loaded: ${[...new Set(a.skills.map((s) => s.skill))].join(", ") || "none"}\n- sources read: ${a.sourcesRead.length}; skipped: ${a.sourcesSkipped.map((s) => `${s.ref} (${s.why})`).join("; ") || "none"}\n- compactions: ${a.compactions}; findings reopened after "fixed": ${a.reopened}; questions answered from earlier answers: ${reused}`,
    asked ? `## Questions and answers\n${asked}` : "## Questions and answers\n(none)",
    rounds || judge ? `## Verification\n${[rounds, judge].filter(Boolean).join("\n")}` : "",
    mech ? `## Environment repairs\n${mech}` : "",
    (d.feedback ?? []).length ? `## The user's feedback\n${(d.feedback as string[]).map((f) => `- ${f}`).join("\n")}` : "",
    d.leadFinish?.gaps?.length ? `## Gaps at finish\n${d.leadFinish.gaps.map((g: string) => `- ${g}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

const feedbackFile = () => path.join(paths.home(), "brain", "skill-feedback.json");
export interface SkillFeedback { at: string; ticket: string; skill: string; missing: string; example: string; state: "proposed" | "accepted" | "rejected" }
export function readSkillFeedback(): SkillFeedback[] { try { return JSON.parse(fs.readFileSync(feedbackFile(), "utf8")); } catch { return []; } }
function addSkillFeedback(items: SkillFeedback[]): void {
  if (!items.length) return;
  fs.mkdirSync(path.dirname(feedbackFile()), { recursive: true });
  fs.writeFileSync(feedbackFile(), JSON.stringify([...readSkillFeedback(), ...items].slice(-300), null, 2));
}

/** Store the retro's answer. Returns counts. Exported for tests. */
export async function applyRetro(task: { id: string; project_id: string; source_ref?: string | null }, data: any, repos: string[]): Promise<{ lessons: number; rules: number; answers: number; feedback: number; teamFacts?: number }> {
  const ref = task.source_ref ?? task.id;
  const pick = (r: string) => (repos.includes(r) ? r : repos[0]);
  let lessons = 0, rules = 0, answers = 0;
  const { recordLesson } = await import("../brain/lessons.js");
  for (const l of Array.isArray(data?.lessons) ? data.lessons.slice(0, 8) : []) {
    if (!String(l?.text ?? "").trim()) continue;
    if (recordLesson(pick(String(l.repo ?? "")), { kind: "review", text: String(l.text), evidence: String(l.evidence ?? ""), source: ref })) lessons++;
  }
  for (const r of Array.isArray(data?.rules) ? data.rules.slice(0, 5) : []) {
    if (!String(r?.rule ?? "").trim()) continue;
    proposeRule(pick(String(r.repo ?? "")), { rule: String(r.rule), from: String(r.from ?? ref), ticket: ref }); rules++;
  }
  for (const a of Array.isArray(data?.projectAnswers) ? data.projectAnswers.slice(0, 10) : []) {
    if (!String(a?.question ?? "").trim() || !String(a?.answer ?? "").trim()) continue;
    saveProjectAnswer(task.project_id, { question: String(a.question), answer: String(a.answer), by: "you (found by the retrospective)", at: new Date().toISOString(), ticket: ref }); answers++;
  }
  const fb = (Array.isArray(data?.skillFeedback) ? data.skillFeedback.slice(0, 5) : []).filter((f: any) => String(f?.skill ?? "").trim() && String(f?.missing ?? "").trim())
    .map((f: any): SkillFeedback => ({ at: new Date().toISOString(), ticket: ref, skill: String(f.skill), missing: String(f.missing), example: String(f.example ?? ""), state: "proposed" }));
  addSkillFeedback(fb);
  const team = await shareRetro(task, data, repos, ref);
  return { lessons, rules, answers, feedback: fb.length, ...(team ? { teamFacts: team } : {}) };
}

/**
 * 3.9 Shared Brain (M8): team facts → the shared brain (source "ticket", saved automatically; the outbox keeps them
 * when the server is down); code facts (the lessons and rules just stored in the Handbook) → the git layer of each
 * repository that agreed to share (M9) – written now, committed with the next ticket's PR branch.
 */
async function shareRetro(task: { id: string; project_id: string }, data: any, repos: string[], ref: string): Promise<number> {
  if (!v39On("brainTickets")) return 0;
  let n = 0;
  const facts = (Array.isArray(data?.teamFacts) ? data.teamFacts.slice(0, 10) : []).filter((f: any) => String(f?.claim ?? "").trim());
  if (facts.length) {
    try {
      const { saveTeamNotes } = await import("../brain/shared/index.js");
      const r = await saveTeamNotes(task.project_id, facts.map((f: any) => ({ project: task.project_id, kind: String(f.kind || "fact"), claim: String(f.claim), subject: String(f.subject ?? ""), source: "ticket", source_ref: `ticket:${ref}`, said_by: "retrospective" })));
      n = r.saved ? (r.result?.results ?? []).filter((x) => x.action === "created" || x.action === "replaced" || x.action === "open").length : r.queued ? facts.length : 0;
    } catch { /* never blocks the ticket */ }
  }
  // 3.9.1: code facts are NOT written here – a write without a folder landed in the team clone's working tree. The PR
  // branch commit (gitLayerOnPrBranch) writes .claude/aiw/*.md inside the ticket's own worktree from the Handbook.
  void repos;
  return n;
}

export async function retrospective(ctx: StepCtx): Promise<StepResult> {
  if (!v38On("retro", ctx.settings)) return { status: "ok", note: "retrospective switched off (workflow.v38.retro)" };
  if (ctx.task.data.retroDone) return { status: "ok", note: "retrospective already done" };
  const { partsOf } = await import("./tasks.js");
  const parts = partsOf(ctx.task.id).filter((p) => p.worktree);
  const repos = [...new Set([ctx.task.project_id, ...parts.map((p) => p.project_id)])];
  let design = "";
  try { const S = await import("./steps.js"); design = S.designDocFor(ctx.task, "integration_check"); } catch { /* none */ }
  const prompt = `${retroInput(ctx.task)}\n\n${design}\n\n## Repositories\n${repos.join(", ")}\n\n## How to work\n${skillText()}`;
  const r = await ctx.agent("retrospective", prompt, { ...(parts[0]?.worktree ? { cwd: parts[0].worktree, dirs: parts.slice(1).map((p) => p.worktree!) } : {}), tools: ["Read", "Grep", "Glob"], maxTurns: 30, softMaxTurns: true });
  if (!r.ok) { ctx.save({ retroDone: { at: new Date().toISOString(), error: String((r as any).error ?? "did not finish") } }); return { status: "ok", note: "the retrospective could not run – nothing learned this time" }; }
  const counts = await applyRetro(ctx.task, r.data, repos);
  ctx.save({ retroDone: { at: new Date().toISOString(), summary: String(r.data?.summary ?? "").slice(0, 600), ...counts } });
  return { status: "ok", note: `retrospective: ${counts.lessons} lesson(s), ${counts.rules} proposed rule(s), ${counts.answers} project answer(s), ${counts.feedback} skill note(s)` };
}

export const RETRO_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = { retrospective };
