/**
 * 3.8 (C1, C2): ask the human only when it is needed, and never twice.
 *
 * C1 – the ask ladder (skill aiw-ask): before a question reaches the user, Claude says where it already looked (at least two
 * of: ticket, linked tickets, product document, Figma, code, git history, Brain, sibling tickets), why a wrong guess would
 * cost something, and what it recommends. Code only checks those fields are there – Claude judges the content.
 * C2 – question keys: an answer already given in this ticket's scopes (decision log) or for the whole project (a project
 * answer file in the Brain) comes back to Claude without a message; the same open question is never sent twice.
 */
import fs from "node:fs";
import path from "node:path";
import { v38On, v310On } from "../core/config.js";
import { normaliseQuestions, sameOption } from "../core/questions.js";
import { paths } from "../core/paths.js";
import { getTask, mergeData } from "./tasks.js";
import { questionKey } from "../knowledge/decisions.js";
import * as Knowledge from "../brain/shared/knowledge.js";
import { recordEvent } from "./sessionEvents.js";

export interface AskQ { question: string; options: string[]; title?: string; effects?: string[]; multi?: boolean; why?: string; checked?: string[]; recommendation?: string; scope?: "ticket" | "project" }

/** The ladder's rungs – a "checked" entry counts when it names one of these. */
export const LADDER = ["ticket", "linked", "product document", "prd", "brd", "figma", "design", "code", "git", "history", "brain", "handbook", "decision", "sibling", "lesson", "test"];
export const MIN_RUNGS = 2;

/** Distinct ladder rungs a question says it climbed. */
export function rungs(checked: string[] | undefined): number {
  const hit = new Set<string>();
  for (const c of checked ?? []) { const l = c.toLowerCase(); for (const r of LADDER) if (l.includes(r)) hit.add(r === "prd" || r === "brd" ? "product document" : r === "history" ? "git" : r === "handbook" || r === "decision" || r === "lesson" ? "brain" : r === "design" ? "figma" : r); }
  return hit.size;
}

/** The refusal text for questions that did not climb the ladder, or undefined. */
export function ladderGate(qs: AskQ[]): string | undefined {
  if (!v38On("askLadder")) return undefined;
  const bad = qs.filter((q) => rungs(q.checked) < MIN_RUNGS || !q.why || (!q.recommendation && q.options.length < 2));
  if (!bad.length) return undefined;
  return `Not sent – climb the ladder first (skill aiw-ask). For each question give: checked (where you already looked – at least ${MIN_RUNGS} of ticket, linked tickets, product document, Figma, code, git history, Brain, sibling tickets), why_it_matters (what a wrong guess costs) and your recommendation (or 2–4 options, your pick first). If the answer is in one of those places, use it and do not ask; if a wrong guess is cheap and easy to undo, decide, write the assumption in the design document, and do not ask.\nMissing for:\n${bad.map((q) => `- ${q.question.slice(0, 120)}`).join("\n")}`;
}

// ------------------------------------------------------------------ project-wide answers (C2)

const answersFile = (projectId: string) => path.join(paths.projectDir(projectId), "answers.json");
interface ProjectAnswer { key: string; question: string; answer: string; by: string; at: string; ticket?: string }

export function projectAnswers(projectId: string): ProjectAnswer[] {
  try { return JSON.parse(fs.readFileSync(answersFile(projectId), "utf8")) as ProjectAnswer[]; } catch { return []; }
}
export function saveProjectAnswer(projectId: string, a: Omit<ProjectAnswer, "key">): void {
  const key = questionKey(a.question);
  if (!key) return;
  const list = projectAnswers(projectId).filter((x) => x.key !== key);
  list.push({ key, ...a });
  fs.mkdirSync(path.dirname(answersFile(projectId)), { recursive: true });
  fs.writeFileSync(answersFile(projectId), JSON.stringify(list.slice(-500), null, 2));
}

/** Split into questions still to ask and those already answered (with the answer, who and when). */
export function splitAnswered(itemId: string, qs: AskQ[]): { fresh: AskQ[]; reused: { question: string; answer: string; by: string; at: string }[] } {
  if (!v38On("questionKey")) return { fresh: qs, reused: [] };
  const t = getTask(itemId);
  const project = t?.project_id;
  const fresh: AskQ[] = []; const reused: { question: string; answer: string; by: string; at: string }[] = [];
  for (const q of qs) {
    let hit: { answer: string; by: string; at: string } | undefined;
    try { const d = Knowledge.answer(itemId, q.question); if (d) hit = { answer: d.answer, by: d.source === "user" ? "you" : String(d.source), at: d.created_at }; } catch { /* no log */ }
    if (!hit && project) { const k = questionKey(q.question); const p = projectAnswers(project).find((x) => x.key === k); if (p) hit = { answer: p.answer, by: `${p.by}${p.ticket ? ` on ${p.ticket}` : ""}`, at: p.at }; }
    if (hit) { reused.push({ question: q.question, ...hit }); recordEvent(itemId, "question_reused", { ref: questionKey(q.question), detail: q.question.slice(0, 200) }); }
    else fresh.push(withPick(q));
  }
  if (fresh.some((q) => q.scope === "project") && t) {
    const keys = new Set<string>(Array.isArray(t.data.projectScopedQs) ? t.data.projectScopedQs : []);
    for (const q of fresh) if (q.scope === "project") keys.add(questionKey(q.question));
    mergeData(itemId, { projectScopedQs: [...keys] });
  }
  return { fresh, reused };
}

/** The recommended option first (3.10: the one the recommendation names moves to the front – ⭐ never sits on another one). */
function withPick(q: AskQ): AskQ {
  if (!q.recommendation) return q;
  const at = q.options.findIndex((o) => o.toLowerCase() === q.recommendation!.toLowerCase() || (v310On("questionFormat") && sameOption(o, q.recommendation!)));
  if (at === 0) return q;
  if (at > 0) return v310On("questionFormat") ? { ...normaliseQuestions([{ ...q, recommended: at + 1 }])[0], checked: q.checked, recommendation: q.recommendation, scope: q.scope } : q;
  if (q.options.length >= 4) return q;
  return { ...q, options: [q.recommendation, ...q.options], ...(q.effects ? { effects: ["", ...q.effects] } : {}) };
}

/** A question with the same key is still waiting for the user → refusal text (never sent twice). */
export function openDuplicate(itemId: string, qs: AskQ[]): string | undefined {
  if (!v38On("questionKey")) return undefined;
  const t = getTask(itemId);
  const open = (Array.isArray(t?.data.questions) ? t!.data.questions : []).map((q: any) => questionKey(typeof q === "string" ? q : q?.question ?? ""));
  if (!open.length || t?.state !== "NEEDS_INFO") return undefined;
  const dup = qs.filter((q) => open.includes(questionKey(q.question)));
  return dup.length ? `Not sent – already waiting for the user's answer to: ${dup.map((d) => d.question.slice(0, 100)).join(" / ")}. Do not ask it again; continue with work it does not block.` : undefined;
}

/** After answers arrive: project-wide questions are saved for every later ticket of the project. */
export function rememberProjectAnswers(itemId: string): number {
  if (!v38On("questionKey")) return 0;
  const t = getTask(itemId);
  if (!t) return 0;
  const keys = new Set<string>(Array.isArray(t.data.projectScopedQs) ? t.data.projectScopedQs : []);
  if (!keys.size) return 0;
  let n = 0;
  for (const c of (t.data.clarifications ?? []) as { questions?: string[]; answer?: string; by?: string; at?: string; gate?: string }[]) {
    if (c.gate) continue;                                // 3.10: settled by the question gate, not the user's word
    for (const q of c.questions ?? []) {
      if (!keys.has(questionKey(q)) || !c.answer) continue;
      saveProjectAnswer(t.project_id, { question: q, answer: c.answer, by: c.by ?? "you", at: c.at ?? new Date().toISOString(), ticket: t.source_ref ?? t.id });
      keys.delete(questionKey(q)); n++;
    }
  }
  mergeData(itemId, { projectScopedQs: [...keys] });
  return n;
}
