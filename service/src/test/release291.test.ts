import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { db } from "../core/db.js";
import { newId, nowIso } from "../core/util.js";
import { liveLine } from "../engine/steps.js";
import { getActivity } from "../live/activity.js";
import { decide, type SchedItem, type SchedulerSnapshot } from "../kernel/scheduler.js";
import { DEFAULT_LIMITS, type Job } from "../kernel/types.js";

// 2.9.1 (30 Nov): the dashboard shows what is really happening – the service's own steps write a live line, a published
// repository stays "PR open", and a taken-over item still closes when its PR merges.

const addItem = (ref: string, data: Record<string, any> = {}): string => {
  const id = newId("t"); const now = nowIso();
  db().prepare(`INSERT INTO tasks (id, project_id, source, source_ref, title, kind, state, priority, areas, due, data, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, "repo-a", "jira", ref, ref, "ticket", "RUNNING", 3, "[]", null, JSON.stringify(data), now, now);
  return id;
};

test("2.9.1: a step the service runs itself writes a live line on its repository's card and on its ticket's", () => {
  const lead = addItem("KAN-2910");
  const part = addItem("KAN-2910@web", { leadId: lead });
  liveLine({ task: { id: part, data: { leadId: lead } } as any, project: { id: "web" } as any }, "checks", 'CI job "Unit tests" (2 of 5)', 20, true);
  assert.match(String(getActivity(part)!.line), /CI job "Unit tests" \(2 of 5\)/);
  assert.match(String(getActivity(lead)!.line), /^web: CI job "Unit tests"/);
  assert.equal(getActivity(part)!.progress, 20);
});

test("2.9.1: a taken-over item's close job still runs (the PR merged); every other job waits for you", () => {
  const it: SchedItem = { id: "i1", project_id: "repo-a", state: "PR_OPEN", priority: 3, due: null, areas: [], source_ref: "KAN-2911", data: { takenOver: { by: "you" } } } as any;
  const mk = (id: string, type: string): Job => ({ id, item_id: "i1", type, recipe: type, state: "queued", step_index: 0, attempts: 0, priority: 3, trigger_event: null, data: {}, error: null, agent: null, activity: null, progress: null, activity_at: null, created_at: "2026-11-30T10:00:00.000Z", updated_at: "2026-11-30T10:00:00.000Z" } as any);
  const snap: SchedulerSnapshot = { queued: [mk("close1", "close"), mk("fix1", "ci_fix")], active: [], edges: [], now: new Date("2026-11-30T12:00:00Z"), items: { i1: it } } as any;
  const d = decide({ ...DEFAULT_LIMITS }, snap);
  assert.ok(d.start.some((j: Job) => j.id === "close1"), "the close job runs");
  assert.equal(d.waiting.find((w: any) => w.jobId === "fix1")?.reason, "you took it over");
});

test("2.9.1: a published repository stays 'PR open' on the v2 engine (no DONE, then reopened)", () => {
  const src = fs.readFileSync(new URL("../../src/engine/steps.ts", import.meta.url), "utf8");
  const pub = src.slice(src.indexOf("async publish_parts(ctx)"), src.indexOf("async requirements_interview(ctx)"));
  assert.match(pub, /transition\(part\.id, engineVersion\(\) === "v2" \? "PR_OPEN" : "DONE"/);
});
