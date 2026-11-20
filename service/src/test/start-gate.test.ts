import { makeRepo } from "./helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../core/db.js";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, loadSettings } from "../core/config.js";
import { clients } from "../connectors/registry.js";
import type { JiraClient } from "../connectors/jira.js";
import type { WorkItem } from "../connectors/types.js";
import { setRunner, MockRunner } from "../agents/runner.js";
import { setSenders, inbox } from "../notify/router.js";
import { pollJira, fullSyncJql } from "../intake/intake.js";
import { setEngineRole, tick, startAwaiting, waitsForStart } from "../engine/engine.js";
import { getTask, createTask } from "../engine/tasks.js";
import { boardCard, needsYou } from "../api/dashboardData.js";

// Every open Jira ticket assigned to you shows on the dashboard (any status, however old) and waits for your Start.

let issues: WorkItem[] = [];
const queries: string[] = [];
let clock = 0;
const issue = (key: string, o: Partial<WorkItem> = {}): WorkItem => ({
  provider: "jira", id: `id-${key}`, key, projectKey: "KAN", title: `Ticket ${key}`, description: "Build the thing. It must do X and be tested.",
  status: "In Progress", statusCategory: "indeterminate", assignee: "me", priority: "High", labels: [], url: `https://acme.atlassian.net/browse/${key}`,
  updated: new Date(Date.UTC(2026, 9, 1, 9, 0, clock++)).toISOString(), comments: [], ...o,
});
const fakeJira: JiraClient = {
  site: "https://acme.atlassian.net",
  myself: async () => ({ accountId: "me", displayName: "Me" }),
  // the "recent changes" query sees nothing (the tickets are weeks old); only the full sync of assigned tickets finds them
  search: async (jql: string) => { queries.push(jql); return /assignee = currentUser\(\) AND statusCategory != Done/.test(jql) ? issues : []; },
  getIssue: async (k) => issues.find((i) => i.key === k),
  addComment: async () => {},
} as JiraClient;

const { repo } = makeRepo("start-gate");
clients.jira = () => fakeJira;
setSenders({ desktop: { send: async () => undefined } });
saveSettings({
  ...structuredClone(DEFAULT_SETTINGS),
  profile: { name: "Tester", workingHours: "00:00-23:59", roles: ["fullstack-developer"] },
  models: { ...DEFAULT_SETTINGS.models, provider: "mock" },
  limits: { ...DEFAULT_SETTINGS.limits, burstThreshold: 3 },
  notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" },
  workflow: { ...DEFAULT_SETTINGS.workflow, startTickets: "always" },
});
upsertProject(normaliseProject({
  id: "kan-app", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/kan", baseBranch: "main" },
  local: { path: repo, testCommand: "node -e \"process.exit(0)\"" }, roles: ["fullstack-developer"], autonomy: "plan",
}));
db().prepare("INSERT INTO connections (provider, account, status, meta, updated_at) VALUES ('jira','me','connected','{}', datetime())").run();
setEngineRole("daemon");
const runner = new MockRunner();
setRunner(runner);

test("the full sync asks Jira for every not-done ticket assigned to you", () => {
  assert.equal(fullSyncJql(["KAN"]), "project in (KAN) AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC");
  assert.match(fullSyncJql(["KAN", "OPS"], "labels = web"), /^project in \(KAN,OPS\) AND .* AND \(labels = web\) ORDER BY/);
  assert.equal(loadSettings().workflow.startTickets, "always");
});

test("old tickets in any status show up and wait for Start – no AI triage, one batched message", async () => {
  issues = [issue("KAN-58"), issue("KAN-54"), issue("KAN-47", { status: "Blocked" }), issue("KAN-73", { status: "Idea", statusCategory: "new" })];
  const r = await pollJira();
  assert.equal(r.tasks.length, 4, "found although none changed in the last 24 h");
  assert.ok(queries.some((q) => /updated >= /.test(q)) && queries.some((q) => /statusCategory != Done/.test(q)));
  assert.ok(inbox().some((i) => i.kind === "burst" && /4 tickets assigned to you are waiting for your start/.test(i.title)));
  const calls = runner.calls.length;
  await tick();
  for (const k of ["KAN-58", "KAN-54", "KAN-47", "KAN-73"]) assert.equal(getTask(k)!.state, "AWAITING_START", k);
  assert.equal(runner.calls.length, calls, "waiting tickets cost no tokens (not even triage)");
  assert.equal(getTask("KAN-47")!.tokens_used, 0);
  // the dashboard shows the Jira status and a Start button
  assert.equal(boardCard(getTask("KAN-47")!).jiraStatus, "Blocked");
  assert.equal(boardCard(getTask("KAN-47")!).stage, "waiting");
  const need = needsYou().find((n) => n.ref === "KAN-47")!;
  assert.equal(need.kind, "start");
  assert.match(need.detail, /Jira: Blocked\. Nothing starts until you press Start/);
  assert.ok(need.options.some((o) => o.label === "Start"));
  // a second sync creates nothing new
  db().prepare("DELETE FROM meta WHERE key LIKE 'jira.fullSync.%'").run();
  assert.equal((await pollJira()).tasks.length, 0);
});

test("Start triages the ticket and it goes straight on – it is not asked about again", async () => {
  assert.equal(startAwaiting("KAN-58"), 1);
  const t = getTask("KAN-58")!;
  assert.equal(t.state, "DETECTED");
  assert.equal(t.data.userStarted, true);
  await tick();
  const after = getTask("KAN-58")!;
  assert.ok(after.playbook, "triaged after Start");
  assert.notEqual(after.state, "AWAITING_START", "never asks for Start a second time (size L included)");
  assert.ok(runner.calls.some((c) => c.agent === "triage"));
  assert.equal(getTask("KAN-54")!.state, "AWAITING_START", "the others keep waiting");
});

test("Jira status changes are shown; a ticket done or reassigned before Start just leaves the list", async () => {
  const k54 = getTask("KAN-54")!.id, k73 = getTask("KAN-73")!.id;
  issues = [issue("KAN-54", { status: "In Review" }), issue("KAN-73", { assignee: "someone-else" })];
  db().prepare("DELETE FROM meta WHERE key LIKE 'jira.fullSync.%'").run();
  // the reassigned ticket is no longer in "assigned to me": the recent-changes query sees it
  fakeJira.search = async (jql: string) => { queries.push(jql); return /statusCategory != Done/.test(jql) ? issues.filter((i) => i.assignee === "me") : issues; };
  await pollJira();
  assert.equal(getTask(k54)!.data.ticket.status, "In Review");
  assert.equal(boardCard(getTask(k54)!).jiraStatus, "In Review");
  assert.equal(getTask(k54)!.state, "AWAITING_START");
  assert.equal(getTask(k73)!.state, "CANCELLED", "reassigned before Start: nothing to pause");
  issues = [issue("KAN-54", { status: "Done", statusCategory: "done" })];
  await pollJira();
  assert.equal(getTask(k54)!.state, "CANCELLED");
});

test("tickets you started yourself, re-triage and the old setting never wait", () => {
  const base = { projectId: "kan-app", source: "jira", sourceRef: "KAN-90", title: "x", priority: 2, data: { ticket: { key: "KAN-90" } } };
  const manual = createTask({ ...base, kind: "assigned", data: { ...base.data, manual: true } });
  assert.equal(waitsForStart(manual), false, "aiw run / 'run KAN-x' is your start");
  const fresh = createTask({ ...base, sourceRef: "KAN-91", kind: "assigned" });
  assert.equal(waitsForStart(fresh), true);
  assert.equal(waitsForStart({ ...fresh, playbook: "dev-feature" }), false, "already triaged once (answer, restart)");
  assert.equal(waitsForStart(fresh, { ...loadSettings(), workflow: { ...loadSettings().workflow, startTickets: "large" } }), false);
  assert.equal(waitsForStart({ ...fresh, source: "request" }), false, "work you asked for in Teams starts at once");
});
