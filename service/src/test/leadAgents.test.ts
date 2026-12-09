import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { attributionHits } from "../core/attribution.js";
import { serviceRoot } from "../core/paths.js";

const EXPECTED = ["explorer", "planner", "backend-dev", "frontend-dev", "reviewer", "qa-verifier", "design-checker", "ci-fixer", "memory-keeper"];
const READ_ONLY = ["explorer", "planner", "memory-keeper"];
const WRITES = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];

test("lead helpers: every expected helper exists with a description and a focused prompt", () => {
  for (const name of EXPECTED) {
    const a = LEAD_SUBAGENTS[name];
    assert.ok(a, `${name} is defined`);
    assert.ok(a.description.trim().length > 20, `${name} has a description`);
    assert.ok(a.prompt.trim().length > 100, `${name} has a prompt`);
    assert.ok(a.prompt.split("\n").length <= 60, `${name} prompt stays focused (≤ 60 lines)`);
    assert.match(a.prompt, /Ticket Lead/, `${name} knows it reports to the lead`);
    if (a.model) assert.ok(["sonnet", "haiku", "opus", "inherit"].includes(a.model), `${name} model is an SDK alias`);
  }
});

test("lead helpers: read-only helpers cannot edit, write or run commands", () => {
  for (const name of READ_ONLY) {
    const tools = LEAD_SUBAGENTS[name].tools;
    assert.ok(tools && tools.length, `${name} has an explicit tool list`);
    for (const t of WRITES) assert.ok(!tools!.includes(t), `${name} must not have ${t}`);
  }
  // reviewer / design-checker / qa-verifier: read + Bash (git diff, tests, screenshots), never Edit / Write
  for (const name of ["reviewer", "design-checker", "qa-verifier"]) {
    const tools = LEAD_SUBAGENTS[name].tools ?? [];
    assert.ok(tools.includes("Bash") && tools.includes("Read"));
    assert.ok(!tools.includes("Edit") && !tools.includes("Write"));
  }
});

test("lead helpers: prompts carry no attribution words (not even the model's name)", () => {
  for (const [name, a] of Object.entries(LEAD_SUBAGENTS)) {
    assert.deepEqual(attributionHits(a.prompt), [], `${name} prompt`);
    assert.deepEqual(attributionHits(a.description), [], `${name} description`);
  }
});

test("lead helpers: the hard-won rules are carried over", () => {
  const p = (n: string) => LEAD_SUBAGENTS[n].prompt;
  assert.match(p("reviewer"), /Silent no-op/);
  assert.match(p("reviewer"), /float/);
  assert.match(p("reviewer"), /Unused path/);
  assert.match(p("reviewer"), /concurren/i);
  assert.match(p("planner"), /produces it and which consumes it/);
  assert.match(p("planner"), /One route per behaviour/);
  assert.match(p("backend-dev"), /reproduces it/);
  assert.match(p("frontend-dev"), /exact Figma values/);
  assert.match(p("qa-verifier"), /Never cite a test that did not run/);
  assert.match(p("design-checker"), /blocker = an element of the design is missing/);
  assert.match(p("ci-fixer"), /never fake it/);
  assert.match(p("memory-keeper"), /RETURN the text/);
  assert.equal(LEAD_SUBAGENTS["memory-keeper"].model, "haiku");
  assert.equal(LEAD_SUBAGENTS.explorer.model, "sonnet");
});

test("lead-kit plugin: plugin.json and every skill has name + description frontmatter", () => {
  const kit = path.join(serviceRoot(), "..", "lead-kit");
  const manifest = JSON.parse(fs.readFileSync(path.join(kit, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.name, "aiw-lead-kit");
  for (const skill of ["aiw-quality-checks", "aiw-criteria-evidence", "aiw-design-check", "aiw-ci-first"]) {
    const text = fs.readFileSync(path.join(kit, "skills", skill, "SKILL.md"), "utf8");
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    assert.ok(fm, `${skill} has frontmatter`);
    assert.match(fm![1], new RegExp(`^name: ${skill}$`, "m"));
    assert.match(fm![1], /^description: .{20,}/m);
    assert.deepEqual(attributionHits(text), [], `${skill} has no attribution words`);
  }
});
