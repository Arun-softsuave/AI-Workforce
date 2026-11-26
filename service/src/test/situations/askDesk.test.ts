/**
 * 2.2 Phase A – Teams answers any question: ticket keys as people type them, the router, and the Ask desk's tools.
 * The exact message from 23 Nov ("what is the status of the two tickets?kan 79 and kan 80") must reach BOTH tickets.
 */
import "../helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../../core/config.js";
import { createTask, mergeData, transition, updateTask, getTask } from "../../engine/tasks.js";
import { keysIn, looseKeysIn } from "../../conductor/find.js";
import { isAskQuestion, codeAnswer } from "../../chat/askDesk.js";
import { ticketsOverview, reviewFindings, sessionActivity, ticketsFor } from "../../chat/askTools.js";
import { askDeskRoute } from "../../intake/teamsIntent.js";
import { recordActivity } from "../../live/activity.js";

saveSettings({ ...structuredClone(DEFAULT_SETTINGS) });
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "askdesk-"));
upsertProject(normaliseProject({ id: "shop", jira: { projectKey: "KAN", keys: ["KAN"] }, github: { repo: "acme/shop", baseBranch: "main" }, local: { path: repo }, roles: ["fullstack-developer"] } as any));

const mk = (key: string, title: string, to: string[] = []) => {
  const t = createTask({ projectId: "shop", source: "jira", sourceId: key, sourceRef: key, title, kind: "assigned", data: {} });
  for (const s of to) transition(t.id, s as any, "test");
  return getTask(t.id)!;
};
const k79 = mk("KAN-79", "Readiness verdict", ["TRIAGED", "QUEUED", "RUNNING"]);
const k80 = mk("KAN-80", "Reproducible results", ["TRIAGED", "QUEUED", "RUNNING"]);
mergeData(k79.id, { lead: { livePhase: "build", livePct: 60, turns: 4 } });
mergeData(k80.id, { pr: { number: 112, url: "https://github.com/acme/shop/pull/112" }, reviews: { code: { pass: false, issues: [{ description: "money kept as float in refund()" }] } } });

const MSG = "what is the status of the two tickets?kan 79 and kan 80";

test("A1: keys as people type them – only for tickets that exist", () => {
  assert.deepEqual(keysIn(MSG), ["KAN-79", "KAN-80"]);
  assert.deepEqual(keysIn("status of kan79, 80"), ["KAN-79", "KAN-80"]);
  assert.deepEqual(keysIn("KAN-79 please"), ["KAN-79"], "the usual form is unchanged");
  assert.deepEqual(keysIn("port 80 is busy"), [], "a number is not a ticket");
  assert.deepEqual(keysIn("kan 5 minutes later"), [], "an unknown ticket is not invented");
  assert.deepEqual(looseKeysIn("#80 ?"), ["KAN-80"], "#80 with one configured project");
});

test("A2: questions about state, or about 0 / 2+ tickets, go to the Ask desk; commands and change requests do not", () => {
  assert.deepEqual(askDeskRoute(MSG)?.keys, ["KAN-79", "KAN-80"]);
  assert.ok(askDeskRoute("why did CI fail on KAN-79?"), "CI question about one ticket");
  assert.ok(askDeskRoute("which tickets are blocked?"), "no ticket named");
  assert.equal(askDeskRoute("start KAN-79"), undefined, "a command");
  assert.equal(askDeskRoute("approve"), undefined, "a decision");
  assert.equal(isAskQuestion("can you also handle the empty state on KAN-79?", ["KAN-79"]), false, "a change for one ticket goes to its session");
  assert.equal(isAskQuestion("why did you put the limit on the PATCH route in KAN-79?", ["KAN-79"]), false, "a design question for one ticket goes to its session");
});

test("A3: the desk's tools read live state for every ticket named – none is left out", async () => {
  const both = await ticketsOverview(["KAN-79", "KAN-80"]);
  assert.match(both, /\*\*KAN-79\*\* – Readiness verdict/);
  assert.match(both, /\*\*KAN-80\*\* – Reproducible results/);
  assert.match(both, /Claude session \(last self-report[^)]*\):\*\* phase build, about 60%/);
  assert.match(both, /PR:\*\* acme\/shop #112/);
  assert.equal(ticketsFor("running").length >= 2, true);
  assert.match(reviewFindings("KAN-80"), /money kept as float/);
  recordActivity(k79.id, "lead", "claude_lead", "Writing the readiness tests", 55, 1000, { force: true });
  assert.match(await sessionActivity("KAN-79"), /Writing the readiness tests/);
  // without a model the answer is built by code from the same tools – never empty, never one ticket only
  const offline = await codeAnswer(MSG, ["KAN-79", "KAN-80"]);
  assert.match(offline, /KAN-79/); assert.match(offline, /KAN-80/);
});
