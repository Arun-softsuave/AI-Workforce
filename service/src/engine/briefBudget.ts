/**
 * 3.8 (A1, A3, A5): every prompt a lead session gets passes here once – the phase's short instructions go on top, the
 * brief is held to a token budget (lower-priority blocks are cut first, each cut is LISTED with the tool that reads the
 * rest – nothing is cut silently), and the final text is saved for the context audit.
 */
import { v38On, v38Num, v310On } from "../core/config.js";
import { composeMessage } from "./contextBuilder.js";
import { phaseBlock, type Phase } from "../agents/phaseSkills.js";
import { estTokens, savePrompt } from "./sessionEvents.js";

/** Lower number = kept longer. Blocks are matched by their heading. */
const PRIORITY: { re: RegExp; p: number; how?: string }[] = [
  { re: /^# Ticket|^## Your instructions from Teams|^## (The )?ticket|^## Acceptance|^## The user's answers|^## Feedback|^## Your plan is APPROVED|^## Messages from the user|^<phase_instructions>/i, p: 0 },
  { re: /^## Required sources|^## Repositories|^## Your first job|^## Failures the user accepted|^## Area rules|^## Project rules you gave|^## Changes/i, p: 1 },
  { re: /^## Design document|^## Handoff|^## Figma frames|^## Links|^## Documents linked/i, p: 2, how: "design_doc_section / figma / doc_section" },
  { re: /^## This computer|^## Instruction files|^## CI |^## What .*CI|^## Context manifest|^## How this project runs/i, p: 3, how: "ci_checks_result / Read" },
  { re: /^## Project knowledge|^## Code graph|^## Where to start/i, p: 4, how: "handbook_section / code_query / code_note" },
  { re: /^## Open tickets|^## Sibling|^## What other tickets|^## Lessons|^## Earlier needs|^## Questions triage/i, p: 5, how: "history / jira_get_issue / handbook_section(lessons)" },
];

export interface Block { text: string; heading: string; p: number; how?: string; i: number }

/** Split a prompt into blocks at top-level headings (#, ##) and <phase_instructions>. */
export function splitBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let cur: string[] = [];
  const push = () => {
    if (!cur.length) return;
    const t = cur.join("\n").trim();
    if (t) {
      const heading = t.split("\n")[0].slice(0, 100);
      const rule = PRIORITY.find((r) => r.re.test(heading));
      blocks.push({ text: t, heading, p: rule?.p ?? 2, how: rule?.how, i: blocks.length });
    }
    cur = [];
  };
  let inFence = false;
  for (const l of lines) {
    if (/^```/.test(l)) inFence = !inFence;
    if (!inFence && (/^#{1,2} /.test(l) || /^<phase_instructions>/.test(l))) push();
    cur.push(l);
  }
  push();
  return blocks;
}

/**
 * Hold a prompt to `budget` tokens: drop whole blocks from the lowest priority (and, within one, the latest) until it
 * fits; priority 0 and 1 are never dropped. Returns the text and the list of cut headings.
 */
export function fitBudget(text: string, budget: number): { text: string; cut: { heading: string; how?: string; tokens: number }[] } {
  if (estTokens(text) <= budget) return { text, cut: [] };
  const blocks = splitBlocks(text);
  const keep = new Set(blocks.map((b) => b.i));
  let total = blocks.reduce((n, b) => n + estTokens(b.text), 0);
  const order = [...blocks].filter((b) => b.p >= 2).sort((a, b) => b.p - a.p || b.i - a.i);
  const cut: { heading: string; how?: string; tokens: number }[] = [];
  for (const b of order) {
    if (total <= budget) break;
    keep.delete(b.i); total -= estTokens(b.text);
    cut.push({ heading: b.heading.replace(/^#+\s*/, ""), how: b.how, tokens: estTokens(b.text) });
  }
  const body = blocks.filter((b) => keep.has(b.i)).map((b) => b.text).join("\n\n");
  const note = cut.length ? `\n\n## Left out of this brief to keep it focused (read on demand)\n${cut.map((c) => `- ${c.heading} (~${c.tokens} tokens)${c.how ? ` → ${c.how}` : ""}`).join("\n")}` : "";
  return { text: body + note, cut };
}

/** The prompt a lead session really gets: phase instructions + budget, saved for the audit. */
export function leadPrompt(taskId: string, phase: Phase, text: string, o: { first: boolean; sessionId?: string }): string {
  if (v310On("builder")) return composeMessage(taskId, phase, text, o);
  let out = text;
  const pb = phaseBlock(phase);
  if (pb && !out.includes("<phase_instructions>")) out = `${pb}\n\n${out}`;
  if (o.first && v38On("budget")) out = fitBudget(out, v38Num("briefTokens", 12_000)).text;
  savePrompt(taskId, phase, out, o.sessionId);
  return out;
}
