import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createTask, mergeData, getTask, updateTask } from "../engine/tasks.js";
import { exactValues, visibleLayerCount, frameLayerCap, framePointerLine, framePointer } from "../knowledge/figma.js";
import { sectionFrames } from "../intake/links.js";
import { rtmGaps, cleanRtm } from "../engine/rtm.js";
import { idPhrases, queryTerms } from "../brain/index.js";
import { unescapeMarkdown, splitSections } from "../brain/docs.js";
import { recordLookup, researchNeeds } from "../knowledge/research.js";
import { contextManifest, manifestBlock } from "../knowledge/manifest.js";
import { migrationCollisions, mergeConflicts, siblingBlock, siblingReport } from "../engine/siblings.js";
import { FIGMA_TOOL, helperAgents } from "../engine/steps/claudeLead.js";

// 3.7.1 – complete context (reviewer gaps G-01…G-06, G-16, G-17, G-26, G-27, G-34, G-36). Generic fixtures only.

// ---------------------------------------------------------------- Figma

test("G-01 / G-02: a frame is read whole; a capped read says how many layers it left out", () => {
  const big = { id: "1:1", name: "Screen", type: "FRAME", children: Array.from({ length: 900 }, (_, i) => ({ id: `2:${i}`, name: `Row ${i}`, type: "TEXT", characters: "x" })) };
  assert.equal(visibleLayerCount(big), 901);
  assert.equal(frameLayerCap(), 5000);
  assert.equal(exactValues(big, {}, frameLayerCap()).length, 901, "nothing cut at the default cap");
  process.env.AIW_V37_OFF = "figmaFull";
  try { assert.equal(exactValues(big, {}, frameLayerCap()).length, 400, "the switch restores the old cap"); } finally { delete process.env.AIW_V37_OFF; }
});

test("G-01 / G-36: a section is every frame inside it (nested sections too), never the first few", async () => {
  const index = [
    { id: "10:1", name: "Review flow", page: "App", path: "App › Review flow", type: "SECTION", ancestors: [] },
    { id: "10:2", name: "List", page: "App", path: "App › Review flow › List", type: "FRAME", ancestors: ["10:1"] },
    { id: "10:3", name: "Variants", page: "App", path: "App › Review flow › Variants", type: "SECTION", ancestors: ["10:1"] },
    { id: "10:4", name: "Edit open", page: "App", path: "… › Variants › Edit open", type: "FRAME", ancestors: ["10:1", "10:3"] },
    { id: "10:5", name: "Elsewhere", page: "App", path: "App › Elsewhere", type: "FRAME", ancestors: [] },
  ];
  const frames = await sectionFrames("F", "10:1", index as any);
  assert.deepEqual(frames.map((f) => f.id), ["10:2", "10:4"]);
  const page = await sectionFrames("F", "0:1", index as any, "App");
  assert.deepEqual(page.map((f) => f.id), ["10:5"], "a page: its top-level frames");
});

test("G-27: every Figma frame of the ticket needs a design row in the ticket map", () => {
  const data = { framePointers: [framePointerLine(framePointer("Edit open", "10:4", "F")), framePointerLine(framePointer("List", "10:2", "F"))], rtmAccepted: [] };
  const rows = cleanRtm([{ id: "R1", text: "List shows original and edit (frame List)", kind: "design", criteria: ["matches List"] }]).rows;
  const gaps = rtmGaps({ rows, criteria: [], at: "", version: 1 } as any, data);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0], /Edit open.*10:4/);
});

test("G-16 / G-27: the design checker and the UI builders get the same Figma tool – only when the ticket has frames", () => {
  const subs = { "design-checker": { description: "d", prompt: "p", tools: ["Read"] }, "frontend-dev": { description: "f", prompt: "p", tools: ["Read", "Edit"] }, "backend-dev": { description: "b", prompt: "p", tools: ["Read", "Edit"] } };
  const withFrames = helperAgents(subs, "work", true);
  assert.ok(withFrames["design-checker"].tools.includes(FIGMA_TOOL));
  assert.ok(withFrames["frontend-dev"].tools.includes(FIGMA_TOOL));
  assert.ok(!withFrames["backend-dev"].tools.includes(FIGMA_TOOL));
  const none = helperAgents(subs, "work", false);
  assert.equal(none["design-checker"], undefined);
  assert.ok(!none["frontend-dev"].tools.includes(FIGMA_TOOL));
});

// ---------------------------------------------------------------- product documents, research

test("G-05: requirement ids are searchable – escapes undone, ids kept as terms", () => {
  assert.deepEqual(idPhrases("See FR-212 and BR_7; page 3 of the doc; US14"), ["fr 212", "br 7", "us 14"]);
  assert.equal(queryTerms("Implement FR-212 reviewer edits")[0], "fr 212");
  assert.equal(unescapeMarkdown("FR\\-212 a\\_b 1\\."), "FR-212 a_b 1.");
  assert.match(splitSections("# Rules\nFR\\-212 The reviewer edits the output")[0].body, /FR-212/);
});

test("G-04 / G-26: what the ticket points to must be looked up before the plan; the lookups are recorded", () => {
  const t = createTask({ projectId: "p371", source: "jira", sourceRef: "T371-1", kind: "ticket", title: "Edit the output" });
  mergeData(t.id, { ticket: { key: "T371-1", title: "Edit the output", description: "Implements FR-212.", parentKey: "T371-0", linkedIssues: [{ key: "T371-9", how: "relates to", title: "Other" }] } });
  const needs = researchNeeds(getTask(t.id)!.data, "p371");
  assert.deepEqual(needs.map((n) => n.id).sort(), ["T371-0", "T371-9"], "requirement ids only when the project has product documents");
  recordLookup(t.id, "jira_get_issue", { key: "T371-9" });
  recordLookup(t.id, "jira_get_issue", { key: "T371-9" });
  assert.deepEqual(getTask(t.id)!.data.lookups, ["jira_get_issue:t371-9"], "recorded once");
});

test("G-06: the brief ends with what it holds – full, summarised, cut or not given, and how to read the rest", () => {
  const data = { ticket: { comments: [{ author: "a", body: "x".repeat(900) }], parentKey: "E-1", linkedIssues: [{ key: "L-2", how: "blocks" }], attachments: [{ name: "flow.png" }] }, leadDocs: "…(the rest: read C:/x)" };
  const lines = contextManifest({ data }, { ticketFull: "y".repeat(12000), ticketShown: "y".repeat(9000), frames: 3, productDocs: ["BRD v2"], leadDocsCut: true });
  const text = manifestBlock(lines);
  assert.match(text, /ticket text \(12000 chars\): CUT/);
  assert.match(text, /1 ticket comment\(s\): SUMMARISED/);
  assert.match(text, /linked L-2 \(blocks\): SUMMARISED – title only – jira_get_issue\("L-2"\)/);
  assert.match(text, /1 attachment\(s\): NOT GIVEN/);
  assert.match(text, /3 Figma frame\(s\): NOT GIVEN/);
  assert.match(text, /product document "BRD v2": NOT GIVEN – prd/);
  assert.match(text, /documents linked from the ticket: CUT/);
});

// ---------------------------------------------------------------- sibling tickets

function repoWithBase(): { origin: string; base: string } {
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-sib-"));
  const sh = (...a: string[]) => execFileSync("git", a, { cwd: origin, stdio: "pipe" }).toString().trim();
  sh("init", "-q"); sh("config", "user.email", "t@t"); sh("config", "user.name", "t");
  fs.mkdirSync(path.join(origin, "db", "versions"), { recursive: true });
  fs.writeFileSync(path.join(origin, "db", "env.py"), "");
  fs.writeFileSync(path.join(origin, "db", "versions", "0141_base.py"), 'revision = "0141"\ndown_revision = None\n');
  fs.writeFileSync(path.join(origin, "service.py"), "a = 1\n");
  sh("add", "-A"); sh("commit", "-q", "-m", "base");
  return { origin, base: sh("rev-parse", "HEAD") };
}

function branch(origin: string, base: string, name: string, edit: (dir: string) => void): string {
  const dir = path.join(path.dirname(origin), `${path.basename(origin)}-${name}`);
  execFileSync("git", ["worktree", "add", "-q", "-b", name, dir, base], { cwd: origin, stdio: "pipe" });
  edit(dir);
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", name], { cwd: dir, stdio: "pipe" });
  return dir;
}

test("G-34: two open tickets adding migrations on the same parent, and editing the same lines, are found before the PR", () => {
  const { origin, base } = repoWithBase();
  const a = branch(origin, base, "ticket-a", (d) => {
    fs.writeFileSync(path.join(d, "db", "versions", "0142_a.py"), 'revision = "0142a"\ndown_revision = "0141"\n');
    fs.writeFileSync(path.join(d, "service.py"), "a = 2\n");
  });
  const b = branch(origin, base, "ticket-b", (d) => {
    fs.writeFileSync(path.join(d, "db", "versions", "0142_b.py"), 'revision = "0142b"\ndown_revision = "0141"\n');
    fs.writeFileSync(path.join(d, "service.py"), "a = 3\n");
  });
  const ta = createTask({ projectId: "sib-proj", source: "jira", sourceRef: "SIB-1", kind: "ticket", title: "A" });
  const tb = createTask({ projectId: "sib-proj", source: "jira", sourceRef: "SIB-2", kind: "ticket", title: "B" });
  updateTask(ta.id, { worktree: a, branch: "ticket-a" }); mergeData(ta.id, { baseSha: base });
  updateTask(tb.id, { worktree: b, branch: "ticket-b" }); mergeData(tb.id, { baseSha: base });
  const r = siblingReport(getTask(ta.id)!);
  assert.equal(r.siblings.length, 1);
  assert.match(r.siblings[0].why.join(" "), /changed by both/);
  const mig = migrationCollisions(getTask(ta.id)!);
  assert.equal(mig.length, 1);
  assert.match(mig[0].why, /both build on 0141/);
  const conf = mergeConflicts(getTask(ta.id)!);
  assert.deepEqual(conf[0]?.files, ["service.py"]);
  const text = siblingBlock(r);
  assert.match(text, /MIGRATION CLASH/);
  assert.match(text, /MERGE CONFLICT .* service\.py/);
  assert.match(text, /Merge order: SIB-2 → SIB-1/);
});
