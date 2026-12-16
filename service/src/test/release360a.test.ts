import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { upsertProject, normaliseProject } from "../core/config.js";
import { createTask, mergeData, getTask, updateTask } from "../engine/tasks.js";
import { ticketContext, fixSessionPrompt, helperAgents } from "../engine/steps/claudeLead.js";
import { wholeSuiteRun } from "../agents/leadHooks.js";
import * as CU from "../engine/contextUpdates.js";

// 3.6.0-A (14 Dec audit): context that never reached the Claude sessions, and updates that only landed between steps.
// The CONTRACT below lists what every lead prompt must carry; a new context item or a new session is added here.
// Generic fixtures only – no project names.

function setup(tag: string) {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), `aiw-ctx-a-${tag}-`));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), `aiw-ctx-b-${tag}-`));
  fs.writeFileSync(path.join(dirB, "CLAUDE.md"), "# second repo rules\n");
  for (const [id, dir, role] of [[`ctx-api-${tag}`, dirA, "backend-developer"], [`ctx-web-${tag}`, dirB, "frontend-developer"]] as const)
    upsertProject(normaliseProject({ id, jira: { site: "x", keys: ["CTX"] }, github: { repo: `org/${id}` }, local: { path: dir }, roles: [role], autonomy: "plan", group: `ctx-${tag}` } as any));
  const lead = createTask({ projectId: `ctx-api-${tag}`, source: "jira", sourceRef: "CTX-1", kind: "ticket", title: "Add a field" });
  updateTask(lead.id, { playbook: "dev-claude" });
  mergeData(lead.id, { ticket: { key: "CTX-1", title: "Add a field", description: "Add the field to the form.", acceptanceCriteria: "The field is saved.", comments: [] },
    directives: { only: "backend", dont_touch: "migrations" } });
  const a = createTask({ projectId: `ctx-api-${tag}`, source: "jira", sourceRef: "CTX-1@a", kind: "part", title: "Add a field" });
  const b = createTask({ projectId: `ctx-web-${tag}`, source: "jira", sourceRef: "CTX-1@b", kind: "part", title: "Add a field" });
  updateTask(a.id, { worktree: dirA, branch: "feat/CTX-1" });
  updateTask(b.id, { worktree: dirB, branch: "feat/CTX-1" });
  mergeData(a.id, { leadId: lead.id, leadCi: { ok: false, head: "abc", accepted: { tests: ["tests/test_x.py::test_old"], head: "abc", by: "you", reason: "fails on the base too" } } });
  mergeData(b.id, { leadId: lead.id });
  return { lead: getTask(lead.id)!, parts: [getTask(a.id)!, getTask(b.id)!] };
}

/** What every lead-session prompt must carry (gap number from the audit). */
const CONTRACT: { gap: string; re: RegExp }[] = [
  { gap: "ticket text", re: /Add the field to the form/ },
  { gap: "7 standing area rules", re: /Do NOT change: migrations/ },
  { gap: "9 accepted failures", re: /test_old/ },
  { gap: "13 other repository's instruction file", re: /CLAUDE\.md/ },
];

test("3.6.0-A contract: the start / build context carries every required item", async () => {
  const { lead } = setup("t1");
  const text = await ticketContext(lead);
  for (const c of CONTRACT) assert.match(text, c.re, `missing in the lead context: ${c.gap}`);
});

test("3.6.0-A contract (gap 11): the fresh fix session gets the same context plus the machine limits", async () => {
  const { lead, parts } = setup("t2");
  const text = await fixSessionPrompt(lead, parts, "# Fix the CI", "");
  for (const c of CONTRACT) assert.match(text, c.re, `missing in the fix session: ${c.gap}`);
  assert.match(text, /## This computer/);
});

test("3.6.0-A (gaps 1–4): an update is pushed into a running session, else kept once for the next start", () => {
  const { lead } = setup("t3");
  CU.setContextPusher(() => false);
  const file = CU.writeContextFile(lead.id, "ticket", CU.ticketFileText(lead.data.ticket));
  assert.ok(file && fs.readFileSync(file, "utf8").includes("## Acceptance criteria"));
  CU.pushContextUpdate(lead.id, "jira_comments", "1 new Jira comment", file);
  const first = CU.takeContextUpdates(lead.id);
  assert.equal(first.length, 1);
  assert.match(CU.contextUpdatesBlock(first), /aiw-context-update/);
  assert.equal(CU.takeContextUpdates(lead.id).length, 0, "given only once");
  const pushed: string[] = [];
  CU.setContextPusher((_id, text) => { pushed.push(text); return true; });
  CU.pushContextUpdate(lead.id, "design_changed", "frame changed");
  assert.equal(pushed.length, 1);
  assert.equal(CU.takeContextUpdates(lead.id).length, 0, "already delivered live");
  CU.setContextPusher(undefined);
});

test("3.6.0-A (gap 2): a Claude-led ticket takes a Jira edit at once – no restart", () => {
  const { lead } = setup("t4");
  const ticket = { ...lead.data.ticket, acceptanceCriteria: "The field is saved and shown." };
  assert.equal(CU.ticketEdited(lead, ticket, true, true), true);
  const after = getTask(lead.id)!;
  assert.equal(after.data.ticket.acceptanceCriteria, "The field is saved and shown.");
  assert.equal(after.step_index, lead.step_index, "the step does not move");
  assert.equal(after.data.contextUpdates.at(-1).kind, "criteria_edited");
  const other = createTask({ projectId: lead.project_id, source: "jira", sourceRef: "CTX-2", kind: "ticket", title: "x" });
  assert.equal(CU.ticketEdited(other, ticket, true), false, "the step pipeline keeps its own handling");
});

test("3.6.0-A (gap 14): the reviewer and the ci-fixer get the team's rules card", () => {
  const subs = { reviewer: { description: "r", prompt: "review", tools: ["Read"] }, "ci-fixer": { description: "c", prompt: "fix", tools: ["Read", "Bash"] }, explorer: { description: "e", prompt: "explore", tools: ["Read"] } };
  const agents = helperAgents(subs, "work" as any, false, { rulesCards: [{ repo: "api", card: "Use the service layer." }] } as any);
  assert.match(agents.reviewer.prompt, /Use the service layer/);
  assert.match(agents["ci-fixer"].prompt, /Use the service layer/);
  assert.doesNotMatch(agents.explorer.prompt, /Use the service layer/);
});

test("3.6.0-A (gap 19): the whole-suite guard knows the other common runners", () => {
  const w = (s: string) => wholeSuiteRun(s.split(" "));
  for (const c of ["make test", "tox", "nox", "python manage.py test", "mvn test", "./gradlew test", "dotnet test", "bundle exec rspec", "vendor/bin/phpunit"]) assert.ok(w(c), `not caught: ${c}`);
  for (const c of ["make lint", "tox -- tests/test_a.py", "python manage.py test app.tests.test_a", "mvn test -Dtest=FooTest", "./gradlew test --tests FooTest", "dotnet test --filter Foo", "bundle exec rspec spec/a_spec.rb", "vendor/bin/phpunit tests/ATest.php"]) assert.equal(w(c), "", `targeted run refused: ${c}`);
});
