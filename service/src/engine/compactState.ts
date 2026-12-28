/**
 * 3.8 (B2): what must survive a compaction of a long lead session, rebuilt from the stores (not from the model's summary)
 * and given back right after it: the ticket map, decisions with who made them, open checker findings, accepted failures,
 * the current step, files changed, the last test result, and where the full records are.
 */
import fs from "node:fs";
import { getTask, type Task } from "./tasks.js";
import * as G from "../git/git.js";
import { truncate } from "../core/util.js";

export function survivalBlock(leadId: string, parts: Task[]): string {
  const lead = getTask(leadId);
  if (!lead) return "";
  const d = lead.data;
  const out: string[] = ["# Kept across the compaction (from the plugin's records – trust these over your memory)"];
  // 3.9 (T7): the owner's Teams instructions and links, with whether each was read
  { const kept = inputsKeptBlock(leadId); if (kept) out.push(kept); }
  try { const R = require_rtm(); if (d.rtm?.rows?.length) out.push(`## Ticket map\n${truncate(R(d.rtm, d), 3000)}`); } catch { /* none */ }
  try {
    const decisions = decisionsOf(leadId);
    if (decisions.length) out.push(`## Decisions\n${decisions.slice(0, 15).map((x) => `- ${x.question} → ${x.answer} (${x.source === "user" ? "you" : x.source})`).join("\n")}`);
  } catch { /* none */ }
  const open = (d.verifyOpen ?? []) as { checker?: string; severity?: string; description?: string }[];
  if (open.length) out.push(`## Open checker findings\n${open.slice(0, 12).map((f) => `- [${f.checker ?? ""} · ${f.severity ?? ""}] ${f.description ?? ""}`).join("\n")}`);
  const step = d.lead?.livePhase ?? d.lead?.phase;
  if (step) out.push(`## Where you are\nPhase: ${step}${d.activity?.line ? ` – last: ${d.activity.line}` : ""}`);
  for (const p0 of parts) {
    const p = getTask(p0.id) ?? p0;
    const bits: string[] = [];
    try { if (p.worktree && fs.existsSync(p.worktree) && p.data.baseSha) { const files = G.changedFiles(p.worktree, p.data.baseSha); if (files.length) bits.push(`changed: ${files.slice(0, 30).join(", ")}${files.length > 30 ? ", …" : ""}`); } } catch { /* none */ }
    const lc = p.data.leadCi;
    if (lc?.head) bits.push(`last ci_checks at ${String(lc.head).slice(0, 8)}: ${lc.ok ? "passed" : "FAILED"}${lc.accepted ? ` (accepted by ${lc.accepted.by}: ${lc.accepted.reason})` : ""}`);
    if (bits.length) out.push(`## ${p.project_id}\n${bits.map((b) => `- ${b}`).join("\n")}`);
  }
  out.push("Full records: design_doc_outline / design_doc_section, the handoff note, ci_checks_result. Re-read the design document section for your current step before you continue.");
  return out.join("\n\n");
}

// small sync accessors (the modules are already loaded by the lead)
import { rtmBlock } from "./rtm.js";
import { decisionsFor } from "../knowledge/decisions.js";
import { inputsKeptBlock } from "./userInputs.js";
function require_rtm() { return rtmBlock; }
function decisionsOf(id: string) { return decisionsFor(id); }
