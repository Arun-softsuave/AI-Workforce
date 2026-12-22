/**
 * 3.8 (D1, D2): the Project Mechanic – a Claude session (skill aiw-mechanic) that makes a project's tests and app run on
 * this computer, PROVES each command by running it, and records the result in the proven profile (brain/projectProfile).
 * It also repairs environment failures during a ticket (missing package, service down, port busy, Docker not running,
 * disk, path too long) instead of turning them into questions.
 *
 * Limits are enforced by hooks (agents/leadHooks secretGuard): it never reads or edits secret files, never changes the
 * repository's code, never commits. It asks the user only for what only a person can do (a new key, an admin install,
 * a sign-in) – through the normal question path, in the short ladder format.
 */
import fs from "node:fs";
import path from "node:path";
import type { AgentDef } from "../agents/catalog.js";
import { serviceRoot, paths } from "../core/paths.js";
import { v38On, getProject } from "../core/config.js";
import { logger } from "../core/log.js";
import { recordEvent } from "./sessionEvents.js";
import * as PP from "../brain/projectProfile.js";

const str = { type: "string" };
/** For the agent registry (runs through the SDK directly – see runMechanic – so hooks can bound it). */
export const MECHANIC_AGENT: AgentDef = {
  tier: "medium",
  system: "You are the Project Mechanic. Follow the instructions in the prompt exactly.",
  schema: {
    type: "object", additionalProperties: false,
    properties: {
      fixed: { type: "boolean" }, summary: str,
      entries: { type: "array", items: { type: "object", additionalProperties: false, properties: { key: str, value: str, command: str, exit: { type: "number" }, note: str }, required: ["key", "value", "command", "exit", "note"] } },
      repairs: { type: "array", items: { type: "object", additionalProperties: false, properties: { problem: str, fix: str, ok: { type: "boolean" } }, required: ["problem", "fix", "ok"] } },
      needsUser: { type: "array", items: { type: "object", additionalProperties: false, properties: { question: str, why: str, options: { type: "array", items: str } }, required: ["question", "why", "options"] } },
    },
    required: ["fixed", "summary", "entries", "repairs", "needsUser"],
  },
  tools: ["Read", "Grep", "Glob", "Bash"],
  maxTurns: 60,
  effort: "medium",
};

export interface MechanicResult { fixed: boolean; summary: string; needsUser: { question: string; why: string; options: string[] }[]; recorded: number }

function skillText(): string {
  const f = path.join(process.env.AIW_LEAD_KIT ?? path.join(serviceRoot(), "..", "lead-kit"), "skills", "aiw-mechanic", "SKILL.md");
  try { return fs.readFileSync(f, "utf8").replace(/^---[\s\S]*?---\s*/, ""); } catch { return "Make the project's tests run here. Prove each command by running it. Never read secret values or change the repository's code."; }
}

/**
 * Is this failure text an ENVIRONMENT problem (Mechanic) rather than a code problem (the ticket's session)? A cheap first
 * filter only – the Mechanic (Claude) decides what it really is and may answer "not environment".
 */
export function looksEnvironmental(text: string): boolean {
  return /(ModuleNotFoundError|No module named|Cannot find module|command not found|is not recognized as an internal|ENOENT|ECONNREFUSED|EADDRINUSE|address already in use|ENOSPC|no space left|The command line is too long|ENAMETOOLONG|docker(\.exe)?: |Cannot connect to the Docker daemon|error during connect|could not connect to server|Connection refused|password authentication failed|role .* does not exist|database .* does not exist|npm ERR! code E|ERR_PNPM|uv: error|pip: error|No matching distribution|Python \d+\.\d+ .*required|engine "node" is incompatible|Unsupported engine|playwright install|Executable doesn't exist)/i.test(String(text ?? ""));
}

export function mechanicPrompt(o: { project: string; repo: string; problem?: string; profile: string; hints: string }): string {
  return [
    `# Project ${o.project}\nRepository folder: ${o.repo}`,
    o.problem ? `## The failure to repair\n${o.problem}` : "## Job\nLearn and PROVE how this project runs here: install, the test command (whole and for one file), lint / format / typecheck, the JUnit report option, the services the tests need and how they start, the env key NAMES needed, the app start command, port and health URL.",
    o.profile || "## Proven profile\n(none yet)",
    o.hints ? `## What the plugin already detected (hints – verify, do not trust blindly)\n${o.hints}` : "",
    `## How to work\n${skillText()}`,
    "## Answer\nentries: every command you PROVED (key one of install, test, testTargeted, lint, format, typecheck, appStart, health, junit, services, envNames, login; the exact command; its exit code). repairs: what you changed in the environment. needsUser: only what a person must do (a key value, an admin install, a sign-in) – one short question each with why and 2-3 options.",
  ].filter(Boolean).join("\n\n");
}

/** Hints from the existing detection (test profile, doctor) – no secrets. */
async function hints(projectId: string, repo: string): Promise<string> {
  const out: string[] = [];
  try {
    const pr = getProject(projectId);
    if (pr?.local?.testCommand) out.push(`- configured test command: ${pr.local.testCommand}`);
    if (pr?.conventions?.checks?.length) out.push(`- team checks: ${pr.conventions.checks.join("; ")}`);
  } catch { /* none */ }
  try {
    const D = await import("./envDoctor.js");
    const r = await D.checkEnvironment(repo, { project: getProject(projectId) } as any);
    for (const c of r.checks.slice(0, 20)) out.push(`- doctor ${c.ok ? "✓" : c.warn ? "!" : "✗"} ${c.name}: ${c.detail}${c.fix ? ` (fix: ${c.fix})` : ""}`);
  } catch { /* none */ }
  return out.join("\n");
}

/** Test hook: replaces the Claude session. */
let runOverride: ((prompt: string, repo: string) => Promise<any>) | undefined;
export function setMechanicRunnerForTests(f: typeof runOverride): void { runOverride = f; }

/**
 * Run the Mechanic for one project (and optionally one failure). Records proven entries and repairs in the profile.
 * Never throws: a failed run returns fixed:false with the reason.
 */
export async function runMechanic(o: { taskId?: string; projectId: string; repo: string; problem?: string }): Promise<MechanicResult> {
  if (!v38On("mechanic")) return { fixed: false, summary: "the Mechanic is switched off (workflow.v38.mechanic)", needsUser: [], recorded: 0 };
  const prompt = mechanicPrompt({ project: o.projectId, repo: o.repo, problem: o.problem, profile: PP.profileBlock(o.projectId), hints: await hints(o.projectId, o.repo) });
  // tests never start a real Claude session (AIW_NO_MECHANIC=1) unless they inject one
  if (!runOverride && process.env.AIW_NO_MECHANIC === "1") return { fixed: false, summary: "the Mechanic does not run in tests", needsUser: [], recorded: 0 };
  let data: any;
  try { data = runOverride ? await runOverride(prompt, o.repo) : await runSession(prompt, o.repo); }
  catch (e: any) { logger.warn("mechanic failed", { project: o.projectId, error: e?.message }); return { fixed: false, summary: `the Mechanic could not run: ${String(e?.message ?? e).slice(0, 200)}`, needsUser: [], recorded: 0 }; }
  let recorded = 0;
  for (const e of Array.isArray(data?.entries) ? data.entries : []) {
    if (!PP.PROFILE_KEYS.includes(e?.key)) continue;
    PP.recordEntry(o.projectId, o.repo, e.key, String(e.value ?? ""), { command: String(e.command ?? e.value ?? ""), exit: Number(e.exit ?? 1) }, e.note ? String(e.note) : undefined);
    recorded++;
  }
  for (const r of Array.isArray(data?.repairs) ? data.repairs : []) PP.recordRepair(o.projectId, { problem: String(r?.problem ?? ""), fix: String(r?.fix ?? ""), ok: !!r?.ok });
  const needsUser = (Array.isArray(data?.needsUser) ? data.needsUser : []).map((n: any) => ({ question: String(n?.question ?? ""), why: String(n?.why ?? ""), options: Array.isArray(n?.options) ? n.options.map(String).slice(0, 3) : [] })).filter((n: any) => n.question);
  if (o.taskId) recordEvent(o.taskId, "mechanic", { ref: o.projectId, detail: String(data?.summary ?? "").slice(0, 400) });
  return { fixed: !!data?.fixed, summary: String(data?.summary ?? ""), needsUser, recorded };
}

/** The Claude session, bounded by the Mechanic hooks (no secrets, no code changes). */
async function runSession(prompt: string, repo: string): Promise<any> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const { spawnAgentProcess } = await import("../agents/spawn.js");
  const { agentEnv, modelFor, agentWatchdog, parseJsonLoose } = await import("../agents/runner.js");
  const LH = await import("../agents/leadHooks.js");
  const { loadSettings } = await import("../core/config.js");
  const ctrl = new AbortController();
  const watch = agentWatchdog(ctrl);
  const hooks = LH.leadHooks({ worktrees: [repo, paths.home()], wholeSuiteGuard: false, mechanic: true });
  let text = "";
  try {
    const q = query({
      prompt: `${prompt}\n\nEnd with ONLY a JSON object: {"fixed":bool,"summary":str,"entries":[{"key","value","command","exit","note"}],"repairs":[{"problem","fix","ok"}],"needsUser":[{"question","why","options"}]}`,
      options: { model: modelFor("medium"), cwd: repo, allowedTools: ["Read", "Grep", "Glob", "Bash", "Write", "Edit"], hooks, permissionMode: "dontAsk", maxTurns: 60,
        settingSources: [], abortController: ctrl, env: agentEnv(loadSettings().models.provider), spawnClaudeCodeProcess: spawnAgentProcess } as any,
    });
    for await (const m of q as AsyncIterable<any>) { watch.alive(); if (m?.type === "result") text = String(m.result ?? ""); }
  } finally { watch.stop?.(); }
  return parseJsonLoose(text);
}

/**
 * D2: route one failure. Environment-like → the Mechanic repairs it; the answer says whether to retry, and what (if
 * anything) only the user can do. Code-like → undefined (the ticket's session handles it as before).
 */
export async function repairIfEnvironmental(o: { taskId?: string; projectId: string; repo: string; failure: string }): Promise<MechanicResult | undefined> {
  if (!v38On("mechanic") || !looksEnvironmental(o.failure)) return undefined;
  return runMechanic({ taskId: o.taskId, projectId: o.projectId, repo: o.repo, problem: o.failure.slice(0, 6000) });
}
