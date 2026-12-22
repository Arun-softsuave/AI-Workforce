/**
 * 3.8 (A1): what each phase of a ticket must do – a SHORT core in the prompt (not whole skills: they cost attention) and
 * the skills that hold the detail. The skills must really be loaded: the phase's gate tools (plan approval, handoff,
 * finish) refuse until the session's Skill calls show them (session_events, recorded by the lead hooks).
 * Generic: nothing here names a project, a stack or a person.
 */
import { v38On } from "../core/config.js";
import type { LeadMode } from "../engine/steps/claudeLead.js";

export type Phase = "plan" | "build" | "fix" | "chat";

export interface PhaseSpec { core: string; required: string[] }

export const PHASES: Record<Phase, PhaseSpec> = {
  plan: {
    required: ["aiw-research", "aiw-requirements", "aiw-ask"],
    core: [
      "Phase: UNDERSTAND AND PLAN. In order:",
      "1. Load skill aiw-research. Read every source named under \"Required sources\" (lookup tools); a source you cannot use: source_skip with why.",
      "2. Load skill aiw-requirements. Build the ticket map (requirements_map): every line of the ticket → a criterion that proves it.",
      "3. Write the design document; run goldfish_review.",
      "4. Load skill aiw-ask. Climb its ladder before any question; ask_user only for what is still unknown AND costly to guess. Otherwise decide, and write the assumption down.",
      "5. handoff_note, then request_plan_approval. No code before approval.",
    ].join("\n"),
  },
  build: {
    required: ["aiw-ci-first", "aiw-criteria-evidence", "aiw-verify"],
    core: [
      "Phase: BUILD AND PROVE. In order:",
      "1. Load skill aiw-ci-first before the first edit: the CI rules decide how you write the code.",
      "2. Build from the approved plan (helpers get exact files and lines). Commit in the team's format.",
      "3. Load skill aiw-criteria-evidence: each criterion gets a test or check that RAN.",
      "4. Load skill aiw-verify: reviewer on every diff; fix every finding; ci_checks per repository, fix all it lists in one round.",
      "5. An environment problem (install, service, port, disk) is not a question for the user: report it in one line – the Mechanic repairs it.",
      "6. handoff_note, then finish with each criterion and its evidence.",
    ].join("\n"),
  },
  fix: {
    required: ["aiw-ci-first"],
    core: [
      "Phase: FIX ON AN OPEN PULL REQUEST.",
      "1. Load skill aiw-ci-first. Fix exactly what is described; run the tests of what you changed.",
      "2. A finding you fixed: say which commit fixed it – the next check confirms each.",
      "3. finish with what changed and the evidence.",
    ].join("\n"),
  },
  chat: { required: [], core: "" },
};

/** The phase a lead turn is in: a work turn before plan approval plans, after it builds. */
export function phaseOf(mode: LeadMode, data: Record<string, any> | undefined): Phase {
  if (mode === "chat") return "chat";
  if (mode === "fix") return "fix";
  return planApproved(data) ? "build" : "plan";
}

/** Plan approved? (the approval records the plan state on the lead) */
export function planApproved(data: Record<string, any> | undefined): boolean {
  const d = data ?? {};
  return d.lead?.phase === "build" || d.lead?.livePhase === "build";
}

/** The <phase_instructions> block for a prompt ("" when the switch is off or the phase has none). */
export function phaseBlock(phase: Phase): string {
  if (!v38On("phaseSkills")) return "";
  const p = PHASES[phase];
  if (!p.core) return "";
  return `<phase_instructions>\n${p.core}\n${p.required.length ? `Required skills for this phase (load each with the Skill tool – the phase cannot end without them): ${p.required.join(", ")}.` : ""}\n</phase_instructions>`;
}

/** The required skills of the phase not loaded yet (names as in the lead kit). */
export function missingSkills(phase: Phase, loaded: Set<string>): string[] {
  if (!v38On("phaseSkills")) return [];
  return PHASES[phase].required.filter((s) => !loaded.has(s));
}

/** The refusal text when skills are missing, or undefined. */
export function skillGateText(phase: Phase, missing: string[]): string | undefined {
  if (!missing.length) return undefined;
  return `Not yet: this ${phase} phase needs ${missing.length === 1 ? "the skill" : "the skills"} ${missing.join(", ")} – load ${missing.length === 1 ? "it" : "each"} with the Skill tool and follow ${missing.length === 1 ? "it" : "them"} (they say how this step is done well), then call this again.`;
}
