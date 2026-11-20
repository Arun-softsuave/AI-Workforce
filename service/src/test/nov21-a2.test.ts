import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { db } from "../core/db.js";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, transition, updateTask, type Task } from "../engine/tasks.js";
import { MockRunner } from "../agents/runner.js";
import { STEPS } from "../engine/steps.js";
import { buildStepCtx, pause, waitOf } from "../engine/stepRun.js";
import { resumeTask } from "../engine/engine.js";
import { resumeWhenCleared, waitsForOf, followParent } from "../engine/autoResume.js";
import { environmentBlocked } from "../engine/envResume.js";
import { createItem, getItem, addEdge } from "../kernel/items.js";
import { reactionFor } from "../kernel/reactions.js";
import type { KernelEvent } from "../kernel/types.js";

// 21 Nov (A2): a lead stayed paused for hours with "the frontend part is paused: Stuck: project checks failed" although
// both parts were ready by then – the part had been resumed by hand and passed, and nothing resumed the lead. Every
// pause now says what it waits for, and it comes back by itself once that is done. Stacked PRs follow their parent.

const S = (): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings;
  s.notifications = { ...s.notifications, primary: "teams-personal" };
  return s;
};
saveSettings(S());
const { repo: backRepo } = makeRepo("a2-back");
const { repo: frontRepo } = makeRepo("a2-front");
upsertProject(normaliseProject({ id: "a2-backend", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/a2-backend", baseBranch: "main" }, local: { path: backRepo }, roles: ["backend-developer"] }));
upsertProject(normaliseProject({ id: "a2-frontend", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/a2-frontend", baseBranch: "main" }, local: { path: frontRepo }, roles: ["frontend-developer"] }));

let n = 0;
const ticket = (o: { state?: string; kind?: string; projectId?: string; data?: Record<string, any>; playbook?: string } = {}): Task => {
  const ref = `KAN-${2100 + ++n}`;
  const t = createTask({ projectId: o.projectId ?? "a2-backend", source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: ref, kind: o.kind ?? "assigned",
    state: (o.state ?? "QUEUED") as any, data: { ticket: { key: ref, title: ref }, ...(o.data ?? {}) } });
  if (o.playbook) updateTask(t.id, { playbook: o.playbook });
  return getTask(t.id)!;
};
/** A lead on two repositories with one part each. */
const leadWithParts = (back: string, front: string) => {
  const lead = ticket({ state: "RUNNING", playbook: "dev-lead", data: { targets: ["a2-backend", "a2-frontend"], order: "parallel" } });
  const part = (projectId: string, state: string) => {
    const p = createTask({ projectId, source: "jira", sourceId: `${lead.id}#${projectId}`, sourceRef: `${lead.source_ref}@${projectId}`, title: lead.title ?? undefined,
      kind: "part", state: state as any, data: { leadId: lead.id, targets: ["a2-backend", "a2-frontend"] } });
    updateTask(p.id, { playbook: "dev-part" });
    return getTask(p.id)!;
  };
  return { lead, back: part("a2-backend", back), front: part("a2-frontend", front) };
};
const notes = (taskId: string) => (db().prepare("SELECT title FROM notifications WHERE channel='inbox' AND task_id=? AND idem_key LIKE '%auto-resume%'").all(taskId) as any[]).map((r) => r.title as string);
const ctxFor = (t: Task) => buildStepCtx({ task: t, project: getProject(t.project_id)!, settings: loadSettings(), runner: new MockRunner() });

test("A2 (a): a lead paused because its part was stuck resumes by itself once the part is ready again – one note", async () => {
  const { lead, back, front } = leadWithParts("PART_READY", "RUNNING");
  // the frontend part gets stuck on the project checks: it pauses for you
  await pause(front, "Stuck: Project checks failed\nTried: 3 rounds.", { waitsFor: "user" });
  assert.equal(waitsForOf(getTask(front.id)!), "user");
  // the lead sees it while supervising its parts and pauses – waiting for its parts, not for you
  const r = await STEPS.run_parts(ctxFor(getTask(lead.id)!));
  assert.equal(r.status, "pause");
  assert.match((r as any).reason, /The a2-frontend part is paused: Stuck: Project checks failed/);
  await pause(getTask(lead.id)!, (r as any).reason, waitOf(r));
  const paused = getTask(lead.id)!;
  assert.equal(paused.state, "PAUSED");
  assert.equal(paused.data.blocked.waitsFor, "part_ready");
  assert.deepEqual(paused.data.blocked.ids, [front.id]);

  // nothing to do while the part is still paused
  assert.deepEqual(resumeWhenCleared("parts"), []);
  assert.equal(getTask(lead.id)!.state, "PAUSED");

  // you resume only the part; it runs and passes – the lead was not touched by hand
  resumeTask(front.id);
  assert.equal(getTask(front.id)!.data.blocked, null, "the part's own pause marker goes with the resume");
  transition(front.id, "RUNNING", "test: building");
  assert.deepEqual(resumeWhenCleared("parts"), [], "running is not ready yet");
  transition(front.id, "PART_READY", "test: green");

  const resumed = resumeWhenCleared("parts");
  assert.deepEqual(resumed.map((t) => t.id), [lead.id]);
  const after = getTask(lead.id)!;
  assert.equal(after.state, "QUEUED", "the lead continues by itself");
  assert.equal(after.data.blocked, null);
  assert.equal(getTask(back.id)!.state, "PART_READY", "a ready part is left alone");
  assert.deepEqual(notes(lead.id).length, 1);
  assert.match(notes(lead.id)[0], new RegExp(`${lead.source_ref}: a2-backend \\+ a2-frontend are ready now – continuing`));

  // a second look changes nothing and says nothing again
  resumeWhenCleared("tick");
  assert.equal(notes(lead.id).length, 1);
  // once running, superviseParts sees both parts ready and goes on
  const ok = await STEPS.run_parts(ctxFor(getTask(lead.id)!));
  assert.equal(ok.status, "ok");
});

test("A2 (b): a pause that waits for you is never resumed by itself", async () => {
  const { lead } = leadWithParts("PART_READY", "PART_READY");
  await pause(lead, "Stuck: the integration check failed\nTried: 2 rounds.", { waitsFor: "user" });
  const t = ticket({ state: "RUNNING" });
  await pause(t, "Can't push to feat/x: protected branch");
  assert.equal(getTask(t.id)!.data.blocked.waitsFor, "user", "no tag → you");
  const later = Date.now() + 30 * 86_400_000;
  assert.deepEqual(resumeWhenCleared("tick", later), []);
  assert.deepEqual(resumeWhenCleared("parts", later), []);
  assert.equal(getTask(lead.id)!.state, "PAUSED", "its parts are ready, but it waits for you");
  assert.equal(getTask(t.id)!.state, "PAUSED");
  assert.equal(notes(lead.id).length + notes(t.id).length, 0);
});

test("A2 (c): rows paused before the tag existed count as waiting for you; their old markers still map", async () => {
  // a lead paused the old way: state and message only, both parts green
  const { lead } = leadWithParts("PART_READY", "PART_READY");
  transition(lead.id, "PAUSED", "old pause", { error: "The a2-frontend part is paused: Stuck: x" });
  assert.equal(waitsForOf(getTask(lead.id)!), "user");
  assert.deepEqual(resumeWhenCleared("tick"), []);
  assert.equal(getTask(lead.id)!.state, "PAUSED");
  // an old "Blocked: environment" row is still the environment re-check's
  const env = ticket({ state: "PAUSED", data: { blocked: { reason: "environment", report: "No virtual environment" } } });
  assert.equal(waitsForOf(env), "env");
  assert.ok(environmentBlocked().some((t) => t.id === env.id));
  // a new environment pause carries the tag and keeps the step's own marker (report) for the re-check
  const fresh = ticket({ state: "RUNNING" });
  db().prepare("UPDATE tasks SET data=json_set(data,'$.blocked',json(?)) WHERE id=?").run(JSON.stringify({ reason: "environment", report: "pytest missing", at: "2026-11-21T08:00:00.000Z" }), fresh.id);
  await pause(getTask(fresh.id)!, "Blocked: environment. pytest missing", { waitsFor: "env" });
  const b = getTask(fresh.id)!.data.blocked;
  assert.deepEqual([b.reason, b.waitsFor, b.report, b.at], ["environment", "env", "pytest missing", "2026-11-21T08:00:00.000Z"]);
  assert.ok(environmentBlocked().some((t) => t.id === fresh.id));
  // a login marker left from earlier is not the reason for a later "stuck" pause
  const stale = ticket({ state: "RUNNING", data: { blocked: { reason: "qa-login", why: "no login" } } });
  await pause(stale, "Stuck: tests failed", { waitsFor: "user" });
  assert.deepEqual([getTask(stale.id)!.data.blocked.reason, getTask(stale.id)!.data.blocked.waitsFor], ["user", "user"]);
});

test("A2 (d): 'paused until …' resumes once the time has passed (and not before)", async () => {
  const t = ticket({ state: "RUNNING" });
  const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
  await pause(t, "paused by you until 14:00", { waitsFor: "retry_at", until });
  assert.equal(getTask(t.id)!.data.blocked.until, until);
  assert.deepEqual(resumeWhenCleared("tick"), [], "not yet");
  assert.deepEqual(resumeWhenCleared("parts", Date.now() + 3 * 3_600_000), [], "the parts look only wakes leads");
  const r = resumeWhenCleared("tick", Date.now() + 3 * 3_600_000);
  assert.deepEqual(r.map((x) => x.id), [t.id]);
  assert.equal(getTask(t.id)!.state, "QUEUED");
  assert.equal(notes(t.id).length, 1);
  assert.match(notes(t.id)[0], /the pause time is over – continuing/);
  // the J7 rows ("pause until Monday" before the tag): pausedUntil alone still counts
  const old = ticket({ state: "PAUSED", data: { pausedByUser: true, pausedUntil: new Date(Date.now() - 60_000).toISOString() } });
  assert.equal(waitsForOf(old), "retry_at");
  resumeWhenCleared("tick");
  assert.equal(getTask(old.id)!.state, "QUEUED");
  assert.equal(getTask(old.id)!.data.pausedUntil, null);
});

test("A2 (d2): the Teams pause command records what the pause waits for", async () => {
  const { runTool } = await import("../conductor/tools.js");
  const t = ticket({ state: "QUEUED" });
  const ctx = { who: "Dev", original: "pause", confirmed: true, channel: "dashboard" } as any;
  await runTool({ tool: "control", args: { action: "pause", ref: t.source_ref } } as any, ctx);
  assert.equal(getTask(t.id)!.data.blocked.waitsFor, "user");
  const u = ticket({ state: "QUEUED" });
  await runTool({ tool: "control", args: { action: "pause", ref: u.source_ref, until: "for 2 hours" } } as any, ctx);
  const b = getTask(u.id)!.data.blocked;
  assert.equal(b.waitsFor, "retry_at");
  assert.ok(new Date(b.until).getTime() > Date.now());
});

test("A2 (e): a stacked PR gets a rebase queued when its parent's branch moves – once per parent commit", async () => {
  const pr = (key: string, num: number, state = "PR_OPEN") => createItem({ projectId: "a2-frontend", source: "jira", sourceId: `id-${key}`, sourceRef: key, title: key, kind: "assigned",
    state: state as any, playbook: "dev-feature", data: { ticket: { key, title: key }, pr: { number: num, repo: "acme/a2-frontend", url: `https://github.com/acme/a2-frontend/pull/${num}` } } });
  const parent = pr("KAN-2190", 90);
  const child = pr("KAN-2191", 91);
  const done = pr("KAN-2192", 92, "DONE");
  const building = createItem({ projectId: "a2-frontend", source: "jira", sourceId: "id-KAN-2193", sourceRef: "KAN-2193", title: "b", kind: "assigned", state: "RUNNING", playbook: "dev-feature", data: {} });
  for (const x of [child, done, building]) addEdge(x.id, parent.id, "stacks_on");
  const events = () => db().prepare("SELECT * FROM events WHERE type='new_base' AND item_id=?").all(child.id) as any[];

  assert.deepEqual(await followParent(parent.id, "a".repeat(40)), [child.id], "only the open stacked PR follows");
  assert.deepEqual(await followParent(parent.id, "a".repeat(40)), [], "the same parent commit never queues twice");
  assert.equal(events().length, 1);
  assert.deepEqual(await followParent(parent.id, "b".repeat(40)), [child.id], "a new parent commit does");
  assert.equal(events().length, 2);
  for (const id of [done.id, building.id]) assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE item_id=?").get(id) as any).n, 0);

  // the existing reaction turns it into a rebase job of the stacked PR
  const raw = events()[0];
  const ev = { ...raw, payload: JSON.parse(raw.payload) } as KernelEvent;
  assert.equal(ev.payload.ours, true);
  assert.equal(reactionFor(ev, getItem(child.id), loadSettings())?.job, "rebase");
});
