/**
 * 3.2 (Step 5) – a Claude usage limit hit inside ANY step pauses the item until the reset (waitsFor retry_at) and is not
 * retried at once. KAN-127, 1 Dec 19:17: the final check's fix round got "You've hit your 5-hour limit", recorded as
 * "implementer agent failed: success" and retried within two minutes.
 */
import "./helpers.js";
import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { db } from "../core/db.js";
import { upsertProject, normaliseProject } from "../core/config.js";
import { createTask, getTask, transition, updateTask } from "../engine/tasks.js";
import { STEPS } from "../engine/steps.js";
import { UsageLimit } from "../engine/machine.js";
import { rowToJob } from "../kernel/mailbox.js";
import { runJob, ensureJobs } from "../kernel/runner.js";

const { repo } = makeRepo("limit-repo");
upsertProject(normaliseProject({ id: "lim", jira: { projectKey: "LM" }, github: { repo: "acme/lim", baseBranch: "main" }, local: { path: repo }, roles: ["fullstack-developer"] } as any));

test("a usage limit inside a step pauses the item until the reset (retry_at) instead of a crash retry", async () => {
  const t = createTask({ projectId: "lim", source: "jira", sourceId: "LM-1", sourceRef: "LM-1", title: "x", kind: "assigned", data: { ticket: { key: "LM-1" } } });
  updateTask(t.id, { playbook: "dev-claude-bench", size: "M" });
  transition(t.id, "TRIAGED", "test");
  transition(t.id, "QUEUED", "test");
  const original = (STEPS as any).claude_setup;
  (STEPS as any).claude_setup = async () => { throw new UsageLimit("You've hit your 5-hour limit · resets 8:50pm (Asia/Kolkata)", new Date()); };
  try {
    ensureJobs();
    const j = (db().prepare("SELECT * FROM jobs WHERE item_id=? ORDER BY created_at DESC").all(t.id) as any[]).map(rowToJob)[0];
    assert.ok(j, "the item has a job");
    const after = await runJob(j.id);
    const item = getTask(t.id)!;
    assert.equal(item.state, "PAUSED");
    assert.equal(item.data.blocked?.waitsFor, "retry_at");
    assert.ok(item.data.blocked?.until && new Date(item.data.blocked.until).getTime() > Date.now(), "waits until the reset");
    assert.match(String(item.error ?? ""), /usage limit reached/);
    assert.doesNotMatch(String(item.error ?? ""), /agent failed: success/);
    assert.equal(after.attempts ?? 0, 0, "not counted as a crash");
  } finally {
    (STEPS as any).claude_setup = original;
  }
});
