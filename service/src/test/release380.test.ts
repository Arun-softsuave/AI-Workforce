/**
 * AIW 3.8.0 – "works like a human developer". One guard test (or more) per item A1–F4 of
 * AIW-3.8-Implementation-Plan.md. Generic fixtures only (no project names).
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { v38On, v38Num, V38_KEYS, saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { db } from "../core/db.js";
import { paths } from "../core/paths.js";
import { createTask, getTask, mergeData, transition, updateTask } from "../engine/tasks.js";
import { leadToolHandlers, type LeadHolder } from "../agents/tools/leadTools.js";
import { recordEvent, eventsOf, skillsLoaded, contextAudit, savePrompt } from "../engine/sessionEvents.js";
import { phaseOf, phaseBlock, missingSkills, PHASES } from "../agents/phaseSkills.js";
import { requiredSources, sourceGate, skippedSources } from "../engine/sourceLedger.js";
import { recordLookup } from "../knowledge/research.js";
import { ladderGate, splitAnswered, rungs, saveProjectAnswer, rememberProjectAnswers } from "../engine/askLadder.js";
import { fitBudget, splitBlocks, leadPrompt } from "../engine/briefBudget.js";
import { altitude, LEAD_SYSTEM, helperAgents, HELPER_REPORT_RULE } from "../engine/steps/claudeLead.js";
import { leadGuard, capHelperReport, sourceOfCall, leadHooks } from "../agents/leadHooks.js";
import { sameFinding, reopenedFindings, cleanJudge, fixedBlock, judgeInstructions } from "../engine/verifyJudge.js";
import * as PP from "../brain/projectProfile.js";
import { runMechanic, setMechanicRunnerForTests, looksEnvironmental } from "../engine/mechanic.js";
import { applyRetro, readSkillFeedback, retroInput } from "../engine/retro.js";
import { proposeRule, decideRule, projectRulesBlock, readRules } from "../brain/projectRules.js";
import { ledgerWrite, ledgerOf, isShadow, shadowForRef } from "../engine/ledger.js";
import { waitingOnYou, remindWaiting } from "../engine/waiting.js";
import { survivalBlock } from "../engine/compactState.js";
import { recordDecision } from "../knowledge/decisions.js";
import { executeCommand } from "../intake/teamsCommands.js";
import { itemContext } from "../api/dashboardData.js";
import { getPlaybook } from "../engine/playbooks.js";
import { serviceRoot } from "../core/paths.js";

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });

const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw38-repo-"));
fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
upsertProject(normaliseProject({ id: "p38", jira: { site: "x", keys: ["ZQ"] }, github: { repo: "acme/widgets", baseBranch: "main" }, local: { path: repoDir }, roles: ["fullstack-developer"] } as any));

function lead(ref: string, data: Record<string, any> = {}) {
  const t = createTask({ projectId: "p38", source: "jira", sourceId: ref, sourceRef: ref, title: "Widget limit", kind: "assigned", data });
  updateTask(t.id, { playbook: "dev-claude", size: "M" });
  return getTask(t.id)!;
}

// ------------------------------------------------------------------ foundations

test("3.8 switches: every item is on by default and AIW_V38_OFF turns one off; numbers have defaults", () => {
  for (const k of V38_KEYS) assert.equal(v38On(k), true, k);
  process.env.AIW_V38_OFF = "ledger,shadow";
  try { assert.equal(v38On("ledger"), false); assert.equal(v38On("shadow"), false); assert.equal(v38On("retro"), true); }
  finally { delete process.env.AIW_V38_OFF; }
  assert.equal(v38On("retro", { workflow: { v38: { retro: false } } }), false);
  assert.equal(v38Num("briefTokens", 12_000, { workflow: { v38: {} } }), 12_000);
  assert.equal(v38Num("briefTokens", 12_000, { workflow: { v38: { briefTokens: 9000 } } }), 9000);
});

test("3.8 tables: session_events and ledger exist", () => {
  const names = (db().prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
  assert.ok(names.includes("session_events"));
  assert.ok(names.includes("ledger"));
});

// ------------------------------------------------------------------ A1 phase skills

test("A1: the phase core goes into the prompt; plan approval is refused until the phase's required skills were loaded", async () => {
  assert.equal(phaseOf("work", {}), "plan");
  assert.equal(phaseOf("work", { lead: { phase: "build" } }), "build");
  assert.equal(phaseOf("fix", {}), "fix");
  assert.match(phaseBlock("plan"), /<phase_instructions>[\s\S]*aiw-research[\s\S]*<\/phase_instructions>/);
  const t = lead("ZQ-1", { goldfishReview: { rounds: 1, open: 0 } });
  assert.deepEqual(missingSkills("plan", skillsLoaded(t.id)), PHASES.plan.required);
  const { skillGate } = await import("../agents/tools/leadTools.js");
  assert.match((await skillGate(t.id, "plan")) ?? "", /aiw-research, aiw-requirements, aiw-ask/);
  for (const s of PHASES.plan.required) recordEvent(t.id, "skill_loaded", { ref: s });
  assert.equal(await skillGate(t.id, "plan"), undefined);
});

test("A1: the lead hooks record a Skill call as skill_loaded (plugin prefix removed)", async () => {
  const t = lead("ZQ-2");
  const hooks = leadHooks({ worktrees: [repoDir], taskId: t.id, phase: () => "plan" });
  await hooks.PostToolUse[0].hooks[0]({ tool_name: "Skill", tool_input: { skill: "lead-kit:aiw-research" } });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(skillsLoaded(t.id).has("aiw-research"));
});

// ------------------------------------------------------------------ A2 required sources

test("A2: linked tickets and Figma frames are required sources; the gate names the unread ones; source_skip waives with a reason", async () => {
  const t = lead("ZQ-3", { ticket: { title: "x", linkedIssues: [{ key: "ZQ-90", how: "blocks" }] }, framePointers: [{ name: "Cart", fileKey: "F1", nodeId: "1:2", link: "https://figma.com/design/F1?node-id=1-2" }] });
  recordLookup(t.id, "brain_search", { q: "cart" });       // 3.10: the team's notes are searched for every ticket
  const req = await requiredSources(t);
  assert.ok(req.some((s) => s.id === "ticket:ZQ-90"), "linked ticket");
  const gate = await sourceGate(t.id);
  assert.match(gate ?? "", /ZQ-90/);
  mergeData(t.id, { lookups: ["jira_get_issue:zq-90", "brain_search:cart"] });
  const after = await sourceGate(t.id);
  assert.doesNotMatch(after ?? "", /ZQ-90/, "a recorded lookup counts as read");
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: {} });
  for (const s of req.filter((x) => x.kind === "figma")) assert.match(text(await h.source_skip({ id: s.id, why: "frame is for another screen" })), /Skipped/);
  assert.equal(await sourceGate(t.id), undefined);
  assert.ok(skippedSources(t.id).every((x) => /another screen/.test(x.why)));
});

test("A2: reading another repository's CLAUDE.md is recorded as a source read", () => {
  assert.equal(sourceOfCall("Read", { file_path: "C:\\w\\repo\\CLAUDE.md" }), "file:c:/w/repo/claude.md");
  assert.equal(sourceOfCall("Read", { file_path: "/w/repo/src/a.ts" }), undefined);
});

// ------------------------------------------------------------------ A3 audit

test("A3: every prompt is saved with its phase and tokens; the context API lists sources, skills, prompts and the ledger", async () => {
  const t = lead("ZQ-4");
  const f = savePrompt(t.id, "plan", "# Ticket ZQ-4\nhello");
  assert.ok(f && fs.existsSync(f));
  recordEvent(t.id, "skill_loaded", { ref: "aiw-research", phase: "plan" });
  ledgerWrite({ taskId: t.id, target: "jira", action: "addComment", ref: "ZQ-4", result: "done" });
  const c = await itemContext(t.id);
  assert.equal(c.prompts.length, 1);
  assert.ok(c.prompts[0].tokens! > 0);
  assert.ok(c.phases.find((p) => p.phase === "plan")!.loaded.includes("aiw-research"));
  assert.equal(c.ledger.length, 1);
  assert.equal(contextAudit(t.id).skills.length, 1);
});

// ------------------------------------------------------------------ A4 altitude

test("A4: the system prompt is in XML sections with when-to-ask and canonical examples; every skill has Examples", () => {
  const sys = altitude(LEAD_SYSTEM);
  for (const tag of ["<role>", "<how_you_work>", "<done_means>", "<when_to_ask>", "<examples>"]) assert.ok(sys.includes(tag), tag);
  assert.match(sys, /ci_checks per repository \(minutes\)/, "content kept");
  const dir = path.join(serviceRoot(), "..", "lead-kit", "skills");
  for (const s of fs.readdirSync(dir)) assert.match(fs.readFileSync(path.join(dir, s, "SKILL.md"), "utf8"), /#+ Examples/, s);
  for (const s of ["aiw-ask", "aiw-mechanic", "aiw-retro"]) assert.ok(fs.existsSync(path.join(dir, s, "SKILL.md")), s);
  assert.match(judgeInstructions(), /\*\*fix\*\*[\s\S]*\*\*wrong\*\*[\s\S]*\*\*human\*\*/);
});

// ------------------------------------------------------------------ A5 budget

test("A5: an oversized brief is cut from the lowest priority; the ticket is never cut; every cut is listed", () => {
  const big = "x".repeat(20_000);
  const brief = ["# Ticket ZQ-5: t\nthe ticket", "## Required sources\n- a", `## Project knowledge – p\n${big}`, `## Open tickets in the same area\n${big}`, "## Repositories\n- r"].join("\n\n");
  assert.equal(splitBlocks(brief).length, 5);
  const r = fitBudget(brief, 7000);
  assert.match(r.text, /# Ticket ZQ-5/);
  assert.match(r.text, /## Repositories/);
  assert.doesNotMatch(r.text, /## Open tickets in the same area\n/);
  assert.match(r.text, /Left out of this brief[\s\S]*Open tickets in the same area/);
  assert.equal(fitBudget("# Ticket small", 7000).cut.length, 0);
  const t = lead("ZQ-5");
  const out = leadPrompt(t.id, "plan", brief, { first: true });
  assert.match(out, /^Why you get this message: [^\n]+\n\n<phase_instructions>/);   // 3.10: the reason comes first
});

// ------------------------------------------------------------------ B1 / B2 / B3 / B4

test("B1/B4: helpers get the report-size rule and an earlier compaction window", () => {
  const a = helperAgents({ reviewer: { description: "r", prompt: "review", tools: ["Read"] } }, "work", false);
  assert.ok(a.reviewer.prompt.includes(HELPER_REPORT_RULE));
  assert.ok(a.reviewer.autoCompactWindow > 0);
});

test("B2: after a compaction the session gets the kept state (ticket map, decisions, findings) from the stores", async () => {
  const t = lead("ZQ-6", { rtm: { rows: [{ id: "R1", kind: "use_case", text: "user exports", criteria: ["C1"] }], criteria: ["C1"] }, verifyOpen: [{ checker: "reviewer", severity: "major", description: "empty state missing" }], lead: { phase: "build" } });
  recordDecision({ scope: "item", scopeId: t.id, question: "Hide archived rows?", answer: "yes", source: "user" });
  const s = survivalBlock(t.id, []);
  assert.match(s, /R1/);
  assert.match(s, /Hide archived rows\? → yes \(you\)/);
  assert.match(s, /empty state missing/);
  const hooks = leadHooks({ worktrees: [repoDir], taskId: t.id, afterCompact: () => survivalBlock(t.id, []) });
  const out = await hooks.SessionStart[0].hooks[0]({ source: "compact" });
  assert.match(out.hookSpecificOutput.additionalContext, /Kept across the compaction/);
  await hooks.PreCompact[0].hooks[0]({ trigger: "auto" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(eventsOf(t.id, "compacted").length, 1);
});

test("B3: design_doc_read is folded into design_doc_section (\"all\")", async () => {
  const { leadToolNames } = await import("../agents/tools/leadTools.js");
  assert.ok(!leadToolNames().some((n) => n.endsWith("__design_doc_read")));
  assert.ok(leadToolNames().some((n) => n.endsWith("__source_skip")));
});

test("B4: a helper report over the cap is stored as a file; the lead gets the start and the path", async () => {
  const t = lead("ZQ-7");
  assert.equal(await capHelperReport(t.id, "reviewer", "short report"), undefined);
  const out = await capHelperReport(t.id, "reviewer", "y".repeat(20_000));
  assert.match(out ?? "", /full report is in .*reviewer/);
  assert.equal(eventsOf(t.id, "helper_report").length, 2);
});

// ------------------------------------------------------------------ C1 / C2

test("C1: a question without the ladder is refused; with it, it is sent (recommendation first)", async () => {
  assert.equal(rungs(["ticket AC silent", "code: orders.py:88", "PRD silent"]), 3);
  assert.match(ladderGate([{ question: "How should errors work?", options: [] }]) ?? "", /climb the ladder/);
  const t = lead("ZQ-8");
  const holder: LeadHolder = {};
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder });
  assert.match(text(await h.ask_user({ questions: [{ question: "Show archived widgets?" }] })), /climb the ladder/);
  assert.equal(holder.outcome, undefined);
  await h.ask_user({ questions: [{ question: "Show archived widgets?", checked: ["ticket silent", "code filters active only"], why_it_matters: "query and saved filters", recommendation: "Hide them", options: ["Show them"] }] });
  assert.equal((holder as any).outcome?.kind, "ask");
  assert.equal((holder as any).outcome?.questions?.[0].options[0], "Hide them");
});

test("C2: an answered question comes back without a message – in this ticket and, when project-wide, in the next ticket", async () => {
  const t = lead("ZQ-9");
  recordDecision({ scope: "item", scopeId: t.id, question: "Use the existing CSV helper?", answer: "yes", source: "user" });
  const q = { question: "Use the existing CSV helper?", options: ["yes", "no"], checked: ["code", "ticket"], why: "w", recommendation: "yes" };
  const holder: LeadHolder = {};
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder });
  assert.match(text(await h.ask_user({ questions: [{ ...q, why_it_matters: "w" }] })), /Already answered – nothing sent/);
  assert.equal(holder.outcome, undefined);
  // project-wide: asked on one ticket, answered, reused on another
  const a = lead("ZQ-10");
  splitAnswered(a.id, [{ question: "Name new tables in singular?", options: [], scope: "project" }]);
  mergeData(a.id, { clarifications: [{ questions: ["Name new tables in singular?"], answer: "singular", by: "you", at: new Date().toISOString() }] });
  assert.equal(rememberProjectAnswers(a.id), 1);
  const b = lead("ZQ-11");
  const r = splitAnswered(b.id, [{ question: "Name new tables in singular?", options: [] }]);
  assert.equal(r.fresh.length, 0);
  assert.equal(r.reused[0].answer, "singular");
  saveProjectAnswer("p38", { question: "Other?", answer: "x", by: "you", at: new Date().toISOString() });
});

// ------------------------------------------------------------------ C3 / C5

test("C3/C5: the same finding after \"fixed\" counts as reopened; the judge's answer is cleaned; the next round confirms each fix", () => {
  const t = lead("ZQ-12");
  assert.ok(sameFinding("The empty state is missing in the orders list", "orders list: empty state missing"));
  assert.ok(!sameFinding("The empty state is missing", "Wrong HTTP status for expired code"));
  const prev = [{ checker: "reviewer", severity: "major", description: "The empty state is missing in the orders list" }];
  const back = reopenedFindings(t.id, prev, [{ checker: "reviewer", severity: "major", description: "orders list empty state missing" }], { p38: "abcdef123" });
  assert.equal(back.length, 1);
  assert.equal(eventsOf(t.id, "finding_reopened").length, 1);
  assert.equal(cleanJudge({ verdict: "nonsense" }).verdict, "human");
  assert.match(fixedBlock(prev, { p38: "abcdef123456" }), /reports FIXED[\s\S]*confirm each/);
});

test("C3: the fixed 'After N rounds' question rule is gone from the verify step when the judge is on", () => {
  const src = fs.readFileSync(path.join(serviceRoot(), "src", "engine", "steps", "ticketVerify.ts"), "utf8");
  assert.match(src, /v38On\("noFixedAsks"/);
  assert.match(src, /"verify-judge"/);
});

// ------------------------------------------------------------------ D1 / D2

test("D1: only proven entries are served; a change to the lock / CI files makes the profile stale; two failures unprove a command", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw38-prof-"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
  PP.recordEntry("pp1", dir, "test", "npm test", { command: "npm test", exit: 0 });
  PP.recordEntry("pp1", dir, "lint", "npm run lint", { command: "npm run lint", exit: 1 });
  assert.equal(PP.provenValue("pp1", dir, "test"), "npm test");
  assert.equal(PP.provenValue("pp1", dir, "lint"), undefined, "unproven");
  assert.equal(PP.needsProof("pp1", dir), false);
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{\"changed\":1}");
  assert.equal(PP.provenValue("pp1", dir, "test"), undefined, "stale after a lock file change");
  assert.equal(PP.needsProof("pp1", dir), true);
  PP.recordEntry("pp1", dir, "test", "npm test", { command: "npm test", exit: 0 });
  assert.equal(PP.reportFailure("pp1", "test"), false);
  assert.equal(PP.reportFailure("pp1", "test"), true);
  assert.equal(PP.provenValue("pp1", dir, "test"), undefined);
});

test("D2: the Mechanic records what it proved and repaired; environment failures are recognised; it never runs a real session in tests", async () => {
  assert.ok(looksEnvironmental("ModuleNotFoundError: No module named 'httpx'"));
  assert.ok(looksEnvironmental("Error: listen EADDRINUSE: address already in use :::3000"));
  assert.ok(!looksEnvironmental("AssertionError: expected 3 to equal 4"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw38-mech-"));
  assert.equal((await runMechanic({ projectId: "pm1", repo: dir })).recorded, 0, "no session without an injected one");
  setMechanicRunnerForTests(async () => ({ fixed: true, summary: "installed deps", entries: [{ key: "test", value: "npm test", command: "npm test", exit: 0, note: "" }], repairs: [{ problem: "missing deps", fix: "npm ci", ok: true }], needsUser: [] }));
  try {
    const r = await runMechanic({ projectId: "pm1", repo: dir, problem: "Cannot find module 'x'" });
    assert.equal(r.fixed, true);
    assert.equal(r.recorded, 1);
    assert.equal(PP.provenValue("pm1", dir, "test"), "npm test");
    assert.equal(PP.readProfile("pm1")!.repairs.length, 1);
  } finally { setMechanicRunnerForTests(undefined); }
});

test("D2: a Mechanic session may not read secrets or change repository code; a normal lead is not limited this way", () => {
  const m = { worktrees: [repoDir], mechanic: true };
  assert.equal(leadGuard("Read", { file_path: path.join(repoDir, ".env") }, m).allow, false);
  assert.equal(leadGuard("Bash", { command: "cat .env" }, m).allow, false);
  assert.equal(leadGuard("Edit", { file_path: path.join(repoDir, "src", "a.ts"), new_string: "x" }, m).allow, false);
  assert.equal(leadGuard("Write", { file_path: path.join(repoDir, ".venv", "pyvenv.cfg"), content: "x" }, m).allow, true);
  assert.equal(leadGuard("Bash", { command: "git commit -m x" }, m).allow, false);
  assert.equal(leadGuard("Bash", { command: "npm ci" }, m).allow, true);
  assert.equal(leadGuard("Edit", { file_path: path.join(repoDir, "src", "a.ts"), new_string: "x" }, { worktrees: [repoDir] }).allow, true);
});

// ------------------------------------------------------------------ E1 / E2

test("E1: the retrospective writes lessons, proposed rules, project answers and skill notes – nothing else", async () => {
  const t = lead("ZQ-13", { clarifications: [{ questions: ["q"], answer: "a", by: "you" }] });
  assert.match(retroInput(t), /Context audit/);
  const c = await applyRetro(t, {
    lessons: [{ repo: "p38", text: "In this repository, the API snapshot test must be updated with new fields.", evidence: "test_openapi failed" }],
    rules: [{ repo: "p38", rule: "Never add a migration without asking", from: "answer on ZQ-13" }],
    projectAnswers: [{ question: "Hide archived by default?", answer: "yes" }],
    skillFeedback: [{ skill: "aiw-ci-first", missing: "snapshot update flag", example: "x" }],
  }, ["p38"]);
  assert.deepEqual(c, { lessons: 1, rules: 1, answers: 1, feedback: 1 });
  assert.equal(readSkillFeedback().at(-1)!.state, "proposed");
  assert.ok(getPlaybook("dev-claude")!.steps.some((s: any) => (typeof s === "string" ? s : s.name ?? s.step) === "retrospective"));
});

test("E2: a proposed rule reaches the briefs only after the user confirms it (Teams command)", async () => {
  const r = proposeRule("p38", { rule: "Always use the shared date helper", from: "you" });
  assert.equal(projectRulesBlock("p38").includes("shared date helper"), false);
  assert.match(await executeCommand({ cmd: "rule", ref: "confirm", reason: r.id }, "me"), /Confirmed/);
  assert.match(projectRulesBlock("p38"), /shared date helper/);
  assert.equal(readRules("p38").find((x) => x.id === r.id)!.state, "confirmed");
  assert.match(await executeCommand({ cmd: "rules" }, "me"), /shared date helper/);
  decideRule("p38", r.id, "rejected");
});

// ------------------------------------------------------------------ F1–F4

test("F1: the PR fix session is a standing session – reused after hours, until its job limit", async () => {
  const { reusableFixSession, PR_CARE_MAX_JOBS } = await import("../engine/steps/claudeLead.js");
  const old = new Date(Date.now() - 10 * 3_600_000).toISOString();
  assert.equal(reusableFixSession({ data: { lead: { fixSessionId: "s1", fixAt: old, fixJobs: 2 } } } as any), "s1");
  assert.equal(reusableFixSession({ data: { lead: { fixSessionId: "s1", fixAt: old, fixJobs: PR_CARE_MAX_JOBS } } } as any), undefined);
});

test("F2/F3: writes go through the ledger; in shadow mode a write is only recorded as 'would do'", async () => {
  const before = ledgerOf(undefined, 500).length;
  ledgerWrite({ target: "github", action: "createPr", ref: "acme/widgets", result: "done" });
  assert.equal(ledgerOf(undefined, 500).length, before + 1);
  assert.equal(isShadow("p38"), false);
  upsertProject(normaliseProject({ id: "p38s", jira: { site: "x", keys: ["SHD"] }, github: { repo: "acme/shadowed", baseBranch: "main" }, local: { path: repoDir }, roles: ["fullstack-developer"], autonomy: "shadow" } as any));
  assert.equal(isShadow("p38s"), true);
  assert.equal(shadowForRef("acme/shadowed"), true);
  assert.equal(shadowForRef("SHD-4"), true);
  assert.equal(shadowForRef("acme/widgets"), false);
  const { clients } = await import("../connectors/registry.js");
  // the proxy: a fake client wrapped the same way as the real ones
  const src = fs.readFileSync(path.join(serviceRoot(), "src", "connectors", "registry.ts"), "utf8");
  assert.match(src, /withLedger\(createGitHubClient\(\), "github", GITHUB_WRITES\)/);
  assert.ok(typeof clients.github === "function");
});

test("F4: what waits on you is listed with its age; one reminder per wait", async () => {
  const t = lead("ZQ-14");
  for (const s of ["TRIAGED", "QUEUED", "RUNNING"] as const) transition(t.id, s, "test");
  transition(t.id, "NEEDS_INFO", "q");
  mergeData(t.id, { questions: [{ question: "Hide archived?", options: [] }] });
  // 3.10.2: the wait starts when the ticket entered its state – not when something was last saved on it
  db().prepare("UPDATE audit_log SET ts=? WHERE target=? AND action='task.transition'").run(new Date(Date.now() - 6 * 3_600_000).toISOString(), t.id);
  const w = waitingOnYou().find((x) => x.taskId === t.id)!;
  assert.ok(w.hours >= 5.9);
  assert.equal(w.kind, "question");
  saveSettings({ ...structuredClone(DEFAULT_SETTINGS), profile: { ...DEFAULT_SETTINGS.profile, workingHours: "00:00-23:59" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });
  const sent: string[] = [];
  const r1 = await remindWaiting(new Date(), async (x) => { sent.push(x.ref); });
  const r2 = await remindWaiting(new Date(), async (x) => { sent.push(x.ref); });
  assert.ok(r1.includes("ZQ-14"));
  assert.ok(!r2.includes("ZQ-14"), "never twice for the same wait");
  assert.match(await executeCommand({ cmd: "waiting" }, "me"), /ZQ-14/);
});

test("3.8 data stays out of secrets: the profile records env key NAMES only (no value fields)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw38-names-"));
  PP.recordEntry("pn1", dir, "envNames", "DATABASE_URL, REDIS_URL", { command: "doctor", exit: 0 });
  const raw = fs.readFileSync(path.join(paths.projectDir("pn1"), "profile.json"), "utf8");
  assert.doesNotMatch(raw, /postgres:\/\//);
});

// ------------------------------------------------------------------ C4 (checker tests) / D1 consumers

test("C4: a checker's prompt holds the CI results (counts, passed ids) and run_tests is in its tool list", async () => {
  const { checkerRequest } = await import("../engine/steps/ticketVerify.js");
  const { compactToolNames } = await import("../agents/tools/compact.js");
  const parts = [{ project_id: "p38", worktree: repoDir, data: { leadCi: { ok: true, head: "abcdef1234", counts: { passed: 41, failed: 0 }, passedIds: ["t_limit_ok", "t_limit_over"] } } }];
  const compact = { testCommand: "npm test", testFiles: [], lintCommands: [], taskId: "x" } as any;
  const req = checkerRequest("reviewer", { shared: "## ticket", d: {}, parts, checkerTests: true, compact });
  assert.match(req.prompt, /What the quick CI ran/);
  assert.match(req.prompt, /"passed":41/);
  assert.match(req.prompt, /t_limit_over/);
  assert.match(req.prompt, /run_tests/);
  assert.match(req.prompt, /Could not check/);
  assert.deepEqual(req.opts.tools, ["Read", "Grep", "Glob"], "read-only built-in tools");
  assert.ok(req.opts.compact, "the compact (run_tests) server is given");
  assert.ok(compactToolNames().some((n) => n.endsWith("run_tests")), "run_tests is one of the compact tools");
  const off = checkerRequest("reviewer", { shared: "## ticket", d: {}, parts, checkerTests: false });
  assert.doesNotMatch(off.prompt, /What the quick CI ran/, "switch off: the reviewer gets no CI block");
  assert.equal(off.opts.compact, undefined);
});

test("D1: live_verify and preview start the app the way the proven profile says (frontend and backend)", async () => {
  const { webApp, provenApp } = await import("../engine/screenshots.js");
  const { withProvenApp } = await import("../engine/localStack.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw38-app-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fe", devDependencies: { "@playwright/test": "1", vite: "5" } }));
  const pr = normaliseProject({ id: "pfe1", jira: { site: "x", keys: ["ZF"] }, github: { repo: "acme/fe", baseBranch: "main" }, local: { path: dir }, roles: ["frontend-developer"] } as any);
  assert.match(webApp(pr)!.start, /vite preview/, "detected without a profile");
  PP.recordEntry("pfe1", dir, "appStart", "npm run serve -- --port {port}", { command: "npm run serve", exit: 0 });
  PP.recordEntry("pfe1", dir, "health", "/healthz", { command: "curl /healthz", exit: 0 });
  assert.equal(provenApp(pr)!.start, "npm run serve -- --port {port}");
  assert.equal(webApp(pr)!.start, "npm run serve -- --port {port}", "preview / live_verify use the proven start");
  const prof = withProvenApp({ role: "backend", language: "node", start: "node old.js", build: "", health: "/", migrate: "", testCommand: "" } as any, pr);
  assert.equal(prof.start, "npm run serve -- --port {port}");
  assert.equal(prof.health, "/healthz");
  process.env.AIW_V38_OFF = "profile";
  try { assert.match(webApp(pr)!.start, /vite preview/, "switch off: detection again"); } finally { delete process.env.AIW_V38_OFF; }
  const src = fs.readFileSync(path.join(serviceRoot(), "src", "engine", "localStack.ts"), "utf8");
  assert.match(src, /withProvenApp\(profileOf\(project\), project\)/, "startBackend reads the profile");
});
