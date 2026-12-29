/**
 * 2.3 – token-saving ideas adopted from the Navex harness: numbered rules stated once, section reading (outline + one
 * section) for the design document / product documents / Handbook, the code_path graph tool, one session per phase
 * with a handoff note, fewer continuations, only the helpers a ticket needs, small models for small jobs.
 */
import "./helpers.js";
// Runs with every 3.8 item on (skill / source gates and the standing PR-care session also have tests in release380.test.ts);
// only the switched-off PR-care rule is pinned, inside its own test.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AIW_RULES, rulesText, RULES_SHORT, cite } from "../agents/rules.js";
import { outline, outlineText, section } from "../knowledge/outline.js";
import { writeHandoff, readHandoff, latestHandoff, handoffBlock, clearHandoff, handoffPath, HANDOFF_MAX_CHARS, HANDOFF_FILE_MAX_CHARS } from "../knowledge/handoff.js";
import { leadToolHandlers, leadToolNames, handoffGate, goldfishTier, LEAD_TOOLS_RULE, type LeadHolder } from "../agents/tools/leadTools.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { AGENTS } from "../agents/catalog.js";
import { NO_ATTRIBUTION_RULE, attributionHits } from "../core/attribution.js";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask, getTask, mergeData, updateTask } from "../engine/tasks.js";
import { createDoc } from "../knowledge/designDoc.js";
import { addFact } from "../brain/handbook.js";
import { setRunner, type AgentRequest, type AgentResult } from "../agents/runner.js";
import {
  LEAD_SYSTEM, LEAD_CONTINUATIONS, LEAD_BASH_MAX_OUTPUT, leadSystemPrompt, perPhaseSessions, helperAgents, handbookBlock, stackLine, sizeRule,
  reusableFixSession, fixSessionPrompt, buildSessionPrompt, FIX_SESSION_REUSE_MS,
} from "../engine/steps/claudeLead.js";
import { docOutline, docSection, handbookSection, BROKER_TOOLS } from "../knowledge/broker.js";
import { lookupToolNames, CODE_GRAPH_RULE } from "../agents/lookup.js";

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "inbox", fallback: [], quietHours: "off" } });

const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw23-repo-"));
upsertProject(normaliseProject({ id: "p23", jira: { projectKey: "N" }, github: { repo: "acme/shop", baseBranch: "dev" }, local: { path: repoDir }, roles: ["fullstack-developer"] } as any));

function lead(ref: string, size = "M", data: Record<string, any> = {}) {
  const t = createTask({ projectId: "p23", source: "jira", sourceId: ref, sourceRef: ref, title: "Order notes", kind: "assigned", data });
  updateTask(t.id, { playbook: "dev-claude", size });
  const p = createTask({ projectId: "p23", source: "jira", sourceId: `${ref}@p23`, sourceRef: `${ref}@p23`, title: "Order notes", kind: "part", data: { leadId: t.id } });
  updateTask(p.id, { worktree: repoDir, parent_id: t.id, branch: `feat/${ref}/notes` } as any);
  return { lead: getTask(t.id)!, part: getTask(p.id)! };
}

// ------------------------------------------------------------------ 1. numbered rules, stated once

test("rules: R1–R8 are numbered, each appears exactly once in the lead's system prompt", () => {
  const sys = leadSystemPrompt(LEAD_TOOLS_RULE, "work");
  for (const [id, body] of Object.entries(AIW_RULES)) {
    assert.equal(sys.split(`- ${id}. `).length - 1, 1, `${id} listed once`);
    assert.equal(sys.split(body).length - 1, 1, `${id} text once`);
  }
  assert.match(rulesText(), /^# AIW rules/);
  assert.match(cite("R3"), /^R3: Never weaken/);
  // the authorship and untrusted rules are folded in (no second copy appended)
  assert.ok(!sys.includes(NO_ATTRIBUTION_RULE));
  assert.match(sys, /Co-Authored-By/);
  assert.match(sys, /<untrusted>/);
});

test("rules: every helper carries the short rules line and the authorship rule word for word; none repeats the long ones", () => {
  const agents = helperAgents(LEAD_SUBAGENTS, "work", true);
  for (const [name, a] of Object.entries(agents)) {
    assert.ok(a.prompt.includes(RULES_SHORT), `${name} has the rules line`);
    assert.ok(a.prompt.includes(NO_ATTRIBUTION_RULE), `${name} has the authorship rule`);
    assert.deepEqual(attributionHits(LEAD_SUBAGENTS[name].prompt), [], `${name} own prompt has no attribution words`);
  }
  for (const [name, a] of Object.entries(LEAD_SUBAGENTS)) {
    assert.ok(!/never read or print secrets|Never run git push/.test(a.prompt), `${name}: the old repeated rule sentences are gone`);
  }
});

// ------------------------------------------------------------------ 2/3. read by section

const DOC = [
  "# Product spec", "Intro line.", "## Orders", "Orders text.", "### Notes on orders", "A note may be 500 characters.",
  "```", "## not a heading inside a fence", "```", "## Payments", "Pay text.",
].join("\n");

test("outline: headings with their size (fenced code is not a heading); section returns the part with its sub-sections", () => {
  const o = outline(DOC);
  assert.deepEqual(o.map((e) => [e.heading, e.level]), [["Product spec", 1], ["Orders", 2], ["Notes on orders", 3], ["Payments", 2]]);
  assert.ok(o.every((e) => e.approxTokens >= 1));
  assert.match(outlineText(DOC, "Spec"), /- Orders \(~\d+ tokens\)/);
  const s = section(DOC, "orders")!;
  assert.match(s, /^## Orders/);
  assert.match(s, /500 characters/, "nested section included");
  assert.match(s, /not a heading inside a fence/, "fence kept with its section");
  assert.doesNotMatch(s, /Pay text/, "stops at the next heading of the same level");
  assert.match(section(DOC, "Notes")!, /^### Notes on orders/, "prefix match");
  assert.equal(section(DOC, "Shipping"), undefined);
});

test("design document: outline lists filled sections with sizes; a section is read alone (short names work)", async () => {
  const { lead: t } = lead("N-1");
  createDoc(t.id, { title: "Order notes", sections: { "Problem and goal": "Buyers add a note.", "Approach": "Add a notes column and show it.", "Tests": "notes over 500 chars rejected" } });
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: {} });
  const o = text(await h.design_doc_outline({}));
  assert.match(o, /Approach \(~\d+ tokens\)/);
  assert.match(o, /Empty: .*Contract/);
  assert.doesNotMatch(o, /notes column/, "the outline is not the content");
  const s = text(await h.design_doc_section({ section: "approach" }));
  assert.match(s, /^## Approach\n\nAdd a notes column/);
  assert.doesNotMatch(s, /Buyers add a note/, "only that section");
  assert.match(text(await h.design_doc_section({ section: "contract" })), /Contract is empty/);
  assert.match(LEAD_TOOLS_RULE, /design_doc_outline/);
  for (const n of ["design_doc_outline", "design_doc_section", "handoff_note"]) assert.ok(leadToolNames().some((x) => x.endsWith(`__${n}`)), n);
});

test("product documents: doc_outline lists documents, then one document's headings; doc_section reads one heading", async () => {
  const dir = path.join(repoDir, ".ai-workforce", "knowledge", "docs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "prd.md"), `<!-- aiw-doc: {"title":"Shop PRD"} -->\n${DOC}`);
  fs.writeFileSync(path.join(dir, "brd.md"), `<!-- aiw-doc: {"title":"Shop BRD"} -->\n# BRD\n## Goals\nSell more.`);
  const { lead: t } = lead("N-2");
  const ctx = { itemId: t.id, projectId: "p23" };
  const list = await docOutline({}, ctx);
  assert.equal(list.isError, undefined);
  assert.match(list.text, /Shop PRD \(~\d+ tokens\)/);
  assert.match(list.text, /Shop BRD/);
  const one = await docOutline({ doc: "prd" }, ctx);
  assert.match(one.text, /- Orders \(~\d+ tokens\)/);
  assert.doesNotMatch(one.text, /Orders text/);
  const sec = await docSection({ doc: "Shop PRD", heading: "Payments" }, ctx);
  assert.match(sec.text, /Pay text/);
  assert.doesNotMatch(sec.text, /Orders text/);
  assert.match(sec.text, /<untrusted/, "fenced as data");
  assert.equal((await docSection({ doc: "prd", heading: "Shipping" }, ctx)).isError, true);
});

test("Handbook: the first prompt carries an outline (count + first facts); handbook_section gives one kind in full", async () => {
  for (let i = 1; i <= 7; i++) addFact(repoDir, "architecture", `Architecture fact number ${i} about the order service.`, "test", i === 7 ? "verified" : "unverified");
  addFact(repoDir, "glossary", "SKU means stock keeping unit.", "test", "verified");
  const { activeFacts } = await import("../brain/handbook.js");
  const block = handbookBlock(repoDir, activeFacts as any);
  assert.match(block, /\*\*Architecture\*\* \(7 facts\)/);
  assert.match(block, /number 7/, "verified facts first");
  assert.match(block, /… 4 more: handbook_section kind "architecture"/);
  assert.ok(block.length <= 1700, `outline stays small (${block.length})`);
  const { lead: t } = lead("N-3");
  const full = await handbookSection({ kind: "architecture" }, { itemId: t.id, projectId: "p23" });
  for (let i = 1; i <= 7; i++) assert.match(full.text, new RegExp(`number ${i} `));
  assert.equal((await handbookSection({ kind: "nonsense" }, { itemId: t.id, projectId: "p23" })).isError, true);
  for (const n of ["doc_outline", "doc_section", "handbook_section"]) assert.ok(BROKER_TOOLS.some((b) => b.name === n), n);
  assert.ok(lookupToolNames({ itemId: t.id, projectId: "p23" }).includes("mcp__lookup__doc_outline"));
});

test("stack line and size rule", () => {
  assert.equal(stackLine({ languages: { python: 90, typescript: 10 }, frameworks: ["FastAPI"], testCommand: "pytest" }), "Stack: languages python, typescript · frameworks FastAPI · tests: pytest.");
  assert.equal(stackLine(undefined), "");
  assert.match(sizeRule("S"), /no explorer and no planner/);
  assert.equal(sizeRule("M"), "");
});

// ------------------------------------------------------------------ 4. code graph

test("code graph: code_path is a tool next to code_affected, and the rule asks 'what else must change'", async () => {
  const { LOOKUP_TOOLS } = await import("../agents/lookup.js");
  const names = LOOKUP_TOOLS.map((t) => t.name);
  assert.ok(names.includes("code_path") && names.includes("code_affected"));
  assert.match(CODE_GRAPH_RULE, /code_path/);
  assert.match(CODE_GRAPH_RULE, /WHAT ELSE must change/);
  assert.match(LEAD_SYSTEM, /code_affected \/ code_path/);
});

// ------------------------------------------------------------------ 5. handoff note and one session per phase

test("handoff: newest first, one entry per phase, capped, cleared", () => {
  const id = "handoff-item-1";
  writeHandoff(id, "plan", "- Chose a notes column over a JSON field (simpler queries).", "2026-11-25T10:00:00.000Z");
  writeHandoff(id, "build", "x".repeat(HANDOFF_MAX_CHARS + 500), "2026-11-25T12:00:00.000Z");
  writeHandoff(id, "plan", "- Rejected a separate notes table: one note per order.", "2026-11-25T13:00:00.000Z");
  const all = readHandoff(id);
  assert.deepEqual(all.map((e) => e.phase), ["plan", "build"], "newest first, the older plan entry replaced");
  assert.match(all[0].text, /separate notes table/);
  assert.ok(all[1].text.length <= HANDOFF_MAX_CHARS, "an entry is capped");
  assert.ok(fs.readFileSync(handoffPath(id), "utf8").length <= HANDOFF_FILE_MAX_CHARS + 200);
  assert.equal(latestHandoff(id, "build")?.phase, "build");
  assert.match(handoffBlock(id), /## Handoff from the earlier phase/);
  assert.throws(() => writeHandoff(id, "fix", "  "));
  assert.equal(clearHandoff(id), true);
  assert.deepEqual(readHandoff(id), []);
  assert.equal(handoffBlock(id), "");
});

test("handoff gate: with one session per phase the plan and the finish wait for the phase's note; the tool records it", async () => {
  process.env.AIW_NO_GOLDFISH_GATE = "1";
  try {
    const { lead: t } = lead("N-4");
    const holder: LeadHolder = {};
    const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder, requireHandoff: true, requireRtm: true });
    assert.match(handoffGate(t.id, "plan") ?? "", /write the handoff note first/);
    assert.match(text(await h.request_plan_approval({ summary: "s", plan: "1. Add a notes column" })), /Not recorded: write the handoff note first/);
    assert.equal(holder.outcome, undefined);
    assert.match(text(await h.handoff_note({ text: "- Chose a column. Rejected JSON (no index)." })), /plan phase saved/);
    // 3.7: the plan also needs a complete ticket map
    assert.match(text(await h.request_plan_approval({ summary: "s", plan: "1. Add a notes column" })), /ticket map is not complete/);
    await h.requirements_map({ rows: [{ id: "R1", text: "Orders keep a note", kind: "data", criteria: ["A note is saved with the order"] }] });
    // 3.8 (A1): the phase's required skills are loaded before the plan / finish
    const { recordEvent } = await import("../engine/sessionEvents.js");
    const { PHASES } = await import("../agents/phaseSkills.js");
    for (const s of [...PHASES.plan.required, ...PHASES.build.required]) recordEvent(t.id, "skill_loaded", { ref: s });
    (await import("../knowledge/research.js")).recordLookup(t.id, "brain_search", { q: "notes" });   // 3.10: the team's notes are searched first
    assert.match(text(await h.request_plan_approval({ summary: "s", plan: "1. Add a notes column" })), /Plan sent for approval/);
    // build phase: finish waits for the build note
    mergeData(t.id, { lead: { phase: "build" } });
    const h2 = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: {}, requireHandoff: true, requireRtm: true });
    assert.match(text(await h2.finish({ summary: "done", criteria: [] })), /Not recorded/);
    await h2.handoff_note({ text: "- PR fixes: the 500-char limit is enforced in the schema and the DB." });
    assert.equal(latestHandoff(t.id, "build")?.phase, "build", "the phase comes from the ticket");
    // 3.7: every criterion of the map needs evidence
    assert.match(text(await h2.finish({ summary: "done", criteria: [] })), /A note is saved with the order/);
    assert.match(text(await h2.finish({ summary: "done", criteria: [{ criterion: "A note is saved with the order", evidence: "tests/test_notes.py::test_saved passed" }] })), /Recorded/);
    // without the switch (single session, fix turns, tests of other behaviour) nothing is gated
    const free: LeadHolder = {};
    const { lead: u } = lead("N-5");
    assert.match(text(await leadToolHandlers({ taskId: u.id, itemId: u.id, holder: free }).finish({ summary: "x" })), /Recorded/);
    assert.match(text(await leadToolHandlers({ taskId: u.id, itemId: u.id, holder: {} }).handoff_note({ text: "token ghp_abcdefghijklmnop" })), /secret/);
  } finally { delete process.env.AIW_NO_GOLDFISH_GATE; }
});

test("sessions: per-phase is the default; 'single' switches it off", () => {
  assert.equal(perPhaseSessions({ workflow: {} }), true);
  assert.equal(perPhaseSessions({ workflow: { leadSessions: "per-phase" } }), true);
  assert.equal(perPhaseSessions({ workflow: { leadSessions: "single" } }), false);
});

test("build session: starts fresh from the handoff, the plan sections and the project knowledge – not the plan conversation", async () => {
  const { lead: t, part } = lead("N-6");
  createDoc(t.id, { title: "Order notes", sections: { "Problem and goal": "Buyers add a note.", "Approach": "BUILD-THIS-APPROACH", "Alternatives rejected": "REJECTED-ALT", "Open questions": "OPEN-Q" } });
  writeHandoff(t.id, "plan", "HANDOFF-FROM-PLAN");
  const p = await buildSessionPrompt(t, [part], "You are resumed. Start from what you know.\n\n## Your plan is APPROVED\nBuild it now.");
  assert.match(p, /FRESH session for the BUILD phase/);
  assert.match(p, /HANDOFF-FROM-PLAN/);
  assert.match(p, /BUILD-THIS-APPROACH/);
  assert.match(p, /Your plan is APPROVED/);
  assert.doesNotMatch(p, /You are resumed/, "not a resume");
  assert.doesNotMatch(p, /REJECTED-ALT|OPEN-Q/, "only the sections the build needs");
  assert.match(p, /feat\/N-6\/notes/, "its folders and branch");
});

test("fix session: a new fix job starts fresh from the handoff and the fix sections; its follow-up rounds resume it", async () => {
  const { lead: t, part } = lead("N-7");
  createDoc(t.id, { title: "Order notes", sections: { "Approach": "FIX-NEEDS-APPROACH", "Inputs from you": "INPUT-LINE", "Open questions": "OPEN-Q" } });
  writeHandoff(t.id, "build", "HANDOFF-FOR-FIXES");
  const p = await fixSessionPrompt(t, [part], "## Work on your pull request\nFix the lint error.", "## What you already know about the code\nNOTE");
  assert.match(p, /^## Work on your pull request/);
  assert.match(p, /HANDOFF-FOR-FIXES/);
  assert.match(p, /FIX-NEEDS-APPROACH/);
  assert.doesNotMatch(p, /OPEN-Q/);
  assert.match(p, /NOTE/);
  const now = Date.parse("2026-11-25T12:00:00Z");
  assert.equal(reusableFixSession({ data: { lead: { fixSessionId: "fx-1", fixAt: "2026-11-25T11:30:00Z" } } } as any, now), "fx-1", "same job: resumed");
  const later = { data: { lead: { fixSessionId: "fx-1", fixAt: new Date(now - FIX_SESSION_REUSE_MS - 1000).toISOString() } } } as any;
  // 3.8 (F1): by default the PR-care session is a standing one – reused for a later job too
  assert.equal(reusableFixSession(later, now), "fx-1", "a later job: standing session (3.8 prCare)");
  // pinned on purpose: with prCare switched off the 3.7 rule (a later job starts fresh) must still hold
  process.env.AIW_V38_OFF = "prCare";
  try { assert.equal(reusableFixSession(later, now), undefined, "a later job: fresh (prCare off)"); } finally { delete process.env.AIW_V38_OFF; }
  assert.equal(reusableFixSession({ data: { lead: {} } } as any, now), undefined);
});

// ------------------------------------------------------------------ 6. fewer continuations, smaller shell output

test("continuations and shell output are smaller", () => {
  assert.equal(LEAD_CONTINUATIONS, 6);
  assert.equal(LEAD_BASH_MAX_OUTPUT, "8000");
});

// ------------------------------------------------------------------ 8/9. small models, only the helpers a ticket needs

test("helpers: the design-checker only with Figma frames; chat turns get the read-only helpers (which may load skills)", () => {
  assert.ok(!("design-checker" in helperAgents(LEAD_SUBAGENTS, "work", false)));
  assert.ok("design-checker" in helperAgents(LEAD_SUBAGENTS, "work", true));
  const chat = Object.keys(helperAgents(LEAD_SUBAGENTS, "chat", true)).sort();
  assert.deepEqual(chat, ["explorer", "memory-keeper", "planner"]);
  for (const n of ["explorer", "planner", "memory-keeper", "reviewer", "qa-verifier", "design-checker"]) assert.ok(LEAD_SUBAGENTS[n].tools?.includes("Skill"), `${n} can load a lead-kit skill`);
});

test("models: planner and ci-fixer on sonnet; builders and reviewer keep the lead's model; report-writer and goldfish on medium (2.4: quality first)", () => {
  assert.equal(LEAD_SUBAGENTS.planner.model, "sonnet");
  assert.equal(LEAD_SUBAGENTS["ci-fixer"].model, "sonnet");
  for (const n of ["backend-dev", "frontend-dev", "reviewer"]) assert.equal(LEAD_SUBAGENTS[n].model, undefined, `${n} inherits`);
  assert.equal(AGENTS["report-writer"].tier, "medium");
  assert.equal(goldfishTier("S"), "medium");
  assert.equal(goldfishTier("M"), "medium");
  assert.equal(goldfishTier("L"), "medium");
  // the checklists live in the lead-kit skills, pointed to by name
  assert.match(LEAD_SUBAGENTS.reviewer.prompt, /skill aiw-quality-checks/);
  assert.match(LEAD_SUBAGENTS["backend-dev"].prompt, /skill aiw-quality-checks/);
  assert.match(LEAD_SUBAGENTS["frontend-dev"].prompt, /skill aiw-design-check/);
});

test("goldfish: a size-S ticket gets one round (its profile), on the medium tier (2.4)", async () => {
  const { lead: t } = lead("N-8", "S");
  createDoc(t.id, { title: "Small", sections: { "Approach": "Change one label.", "Tests": "label test" } });
  const reqs: AgentRequest[] = [];
  setRunner({ run: async (req): Promise<AgentResult> => { reqs.push(req); return { ok: true, data: { ready: true, understanding: "Change a label.", questions: [] }, text: "", tokensIn: 1, tokensOut: 1, costUsd: 0 } as any; } });
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder: {} });
  assert.match(text(await h.goldfish_review({})), /round 1/);
  assert.equal(reqs[0].tier, "medium");
  assert.match(text(await h.goldfish_review({})), /Round limit reached \(1\)/);
});

test("prompt size: the lead's system prompt stays compact and the helpers shrank", () => {
  const sys = leadSystemPrompt(LEAD_TOOLS_RULE, "work");
  // 3.3.3: + the one-fix-round rule for ci_checks (step 7) – 5,598 before it; 3.5: quick-check wording + CI impact – 5,694
  assert.ok(sys.length < 5700, `system prompt ${sys.length}`);
  const helpers = Object.values(LEAD_SUBAGENTS).reduce((n, a) => n + a.prompt.length, 0);
  assert.ok(helpers < 19500, `helper prompts ${helpers} (2.2: about 20,300)`);
});
