import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "../core/db.js";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, transition, type Task } from "../engine/tasks.js";
import { MockRunner, type AgentRequest, type AgentResult, type Runner } from "../agents/runner.js";
import { STEPS, type StepCtx } from "../engine/steps.js";
import { buildStepCtx } from "../engine/stepRun.js";
import * as G from "../git/git.js";
import { failureSignature, sameInARow, historyBlock, implementTurns } from "../engine/attempts.js";
import { createJob, getJob, onJobEnd } from "../kernel/mailbox.js";
import { wakeWaitersOf } from "../engine/wake.js";
import { setAreas } from "../engine/overlap.js";
import { decide, type SchedulerSnapshot, type SchedItem } from "../kernel/scheduler.js";
import { DEFAULT_LIMITS, type Job } from "../kernel/types.js";
import { slotPlan } from "../kernel/slots.js";
import { withBrowserLock, isBrowserCommand } from "../engine/localStack.js";
import { ensureLockedNodeModules, nodeEnvFor } from "../engine/nodeEnv.js";
import { registerRunningCounter, undrain, isDraining } from "../kernel/drain.js";
import { startApiServer } from "../api/server.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 21 Nov (Phase B): measured on 3 real tickets (~60 heavy runs, ~13 h) – restarts threw away running steps, an agent
// out of turns restarted its whole step, the same failure was retried 3 times the same way, everything re-ran after
// every change, and overlap waits polled every 10 minutes. These are the behaviours that replace that.

const S = (): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings;
  s.notifications = { ...s.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" };
  return s;
};
saveSettings(S());

let n = 0;
/** A project on a fresh repository with the given test command, and a task with its own worktree on it. */
function setup(testCommand: string, o: { loops?: number } = {}) {
  const id = `b-${++n}`;
  const { repo } = makeRepo(id);
  upsertProject(normaliseProject({ id, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: repo, testCommand }, roles: ["backend-developer"] } as any));
  const t = createTask({ projectId: id, source: "jira", sourceId: `id-${id}`, sourceRef: `KAN-${7000 + n}`, title: "change", kind: "assigned", state: "RUNNING" as any,
    data: { ticket: { key: `KAN-${7000 + n}`, title: "Change the refund rule" }, plan: { summary: "x", steps: ["Change refund.ts", "Add a test"], files: [] } } });
  const base = G.resolveBase(repo, "main");
  const wt = G.createWorktree(repo, id, t.id, `feat/${id}`, base.ref, [], { installPackages: false });
  const settings = loadSettings();
  if (o.loops) settings.limits.implementLoops = o.loops;
  const task: Task = { ...getTask(t.id)!, worktree: wt, branch: `feat/${id}`, data: { ...getTask(t.id)!.data, baseSha: base.sha, baseRef: base.ref } };
  const ctxFor = (runner: Runner, data: Record<string, any> = {}): StepCtx => buildStepCtx({ task: { ...task, data: { ...task.data, ...data } }, project: getProject(id)!, settings, runner,
    save: (c, patch) => ({ ...c.task, data: { ...c.task.data, ...patch } }) });
  return { id, repo, wt, task, ctxFor };
}

/** A runner whose implementer calls are scripted (the rest answer like MockRunner). */
class Scripted implements Runner {
  calls: AgentRequest[] = [];
  private mock = new MockRunner();
  constructor(private impl: (req: AgentRequest, n: number) => Partial<AgentResult> | undefined) {}
  async run(req: AgentRequest): Promise<AgentResult> {
    if (req.agent !== "implementer") return this.mock.run(req);
    this.calls.push(req);
    if (req.cwd) fs.appendFileSync(path.join(req.cwd, "CHANGE.md"), `attempt ${this.calls.length}\n`);
    const over = this.impl(req, this.calls.length) ?? {};
    return { ok: true, text: "{}", data: { summary: `attempt ${this.calls.length}`, commitSubject: `change ${this.calls.length}`, questions: [] }, tokensIn: 10, tokensOut: 10, costUsd: 0, model: "m", ...over };
  }
}

// ------------------------------------------------------------------ B2: failure signatures

test("B2: a failure signature ignores paths, line numbers, times and ids – a different failing test is a different signature", () => {
  const a = "FAILED tests/test_refund.py::test_limit - AssertionError: expected 100 got 120 at C:\\Users\\x\\wt\\a\\app\\refund.py:42 (12:01:03) id 3f9a2b7c1d";
  const b = "FAILED tests/test_refund.py::test_limit - AssertionError: expected 100 got 120 at /home/y/other/app/refund.py:57 (09:15:44) id 88aa77bb66";
  const c = "FAILED tests/test_refund.py::test_other - AssertionError: expected 100 got 120";
  assert.equal(failureSignature(a).sig, failureSignature(b).sig);
  assert.notEqual(failureSignature(a).sig, failureSignature(c).sig);
  // CI checks by name
  const ci1 = 'CI check "Lint" fails – `npm run lint` (this exact command runs on the PR):\nsrc/a.ts:3:1 error Missing semicolon';
  const ci2 = 'CI check "Lint" fails – `npm run lint` (this exact command runs on the PR):\nsrc/a.ts:9:4 error Missing semicolon';
  assert.equal(failureSignature(ci1).sig, failureSignature(ci2).sig);
  assert.match(failureSignature(ci1).summary, /ci:lint/);
  // history: the newest attempts in a row with one signature; the prompt keeps every attempt, within its size
  const s = failureSignature(a).sig;
  assert.equal(sameInARow([{ n: 1, failureSig: "x", failure: "" }, { n: 2, failureSig: s, failure: "" }, { n: 3, failureSig: s, failure: "" }], s), 2);
  const h = historyBlock([1, 2, 3].map((i) => ({ n: i, failureSig: s, failure: "x".repeat(1000), diffStat: `${i} file changed` })), 2500);
  assert.match(h, /## What was tried so far/);
  assert.ok(h.length <= 2500 && /Attempt 3/.test(h) && /older attempt/.test(h), "oldest cut first");
  assert.deepEqual([implementTurns("S"), implementTurns("M"), implementTurns("L"), implementTurns(undefined)], [100, 150, 200, 100]);
});

// ------------------------------------------------------------------ B1 + B2: implement_test

test("B1: implement_test re-entered after a restart continues at the saved attempt, with the history of the earlier ones", async () => {
  const s = setup('node -e "process.exit(0)"');
  const runner = new Scripted(() => undefined);
  const ctx = s.ctxFor(runner, { implementState: { attempt: 2, lastFailure: "Tests fail: test_limit expected 100", attempts: [
    { n: 1, failureSig: "a1", failure: "tests/test_refund.py::test_a :: assertionerror", diffStat: "1 file changed" },
    { n: 2, failureSig: "a2", failure: "tests/test_refund.py::test_b :: assertionerror", diffStat: "2 files changed" }] } });
  const r = await STEPS.implement_test(ctx);
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(runner.calls.length, 1, "one attempt – the 3rd – not three from the start");
  assert.equal(ctx.task.data.implementAttempt, 3);
  assert.match(runner.calls[0].prompt, /## What was tried so far/);
  assert.match(runner.calls[0].prompt, /### Attempt 1[\s\S]*### Attempt 2/);
  assert.match(runner.calls[0].prompt, /## Previous attempt failed – fix this[\s\S]*test_limit expected 100/);
  assert.equal(ctx.task.data.implementState, null, "a finished step leaves no checkpoint behind");
});

test("B1: an implementer that runs out of turns does not crash the step – its work is committed and the next attempt continues", async () => {
  const s = setup('node -e "process.exit(0)"');
  const runner = new Scripted((_req, i) => (i === 1 ? { ok: false, error: "error_max_turns", data: undefined, text: "Reached maximum number of turns (150)" } : undefined));
  const ctx = s.ctxFor(runner);
  const r = await STEPS.implement_test(ctx);
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(runner.calls.length, 2);
  assert.equal(runner.calls[0].maxTurns, 100, "S/unknown size: 100 turns");
  assert.match(runner.calls[1].prompt, /ran out of turns before finishing – continue where you stopped/i);
  assert.match(runner.calls[1].prompt, /CHANGE\.md/, "the diff stat of what it changed");
  assert.match(runner.calls[1].prompt, /Change refund\.ts/, "what is still left: the plan's steps");
  assert.match(sh(s.wt, "log", "--format=%s", "-3"), /work in progress/);
});

test("B2: the same failure twice escalates to the strongest model; a third time stops early instead of using every loop", async () => {
  const s = setup(`node -e "console.log('FAILED tests/test_refund.py::test_limit - AssertionError: expected 100 got ' + Date.now()); process.exit(1)"`, { loops: 6 });
  const runner = new Scripted(() => undefined);
  const ctx = s.ctxFor(runner);
  const r = await STEPS.implement_test(ctx);
  assert.equal(r.status, "pause");
  assert.match((r as any).reason, /^Stuck:/);
  assert.match((r as any).reason, /the same failure 3 times in a row/);
  assert.equal(runner.calls.length, 3, "stopped after 3 of 6 loops");
  assert.notEqual(runner.calls[0].tier, "large");
  assert.notEqual(runner.calls[1].tier, "large");
  assert.equal(runner.calls[2].tier, "large");
  assert.equal(runner.calls[2].effort, "high");
  // a resume starts fresh: the history is kept for the prompt but no longer counts as "the same failure"
  assert.equal(ctx.task.data.implementState.attempt, 0);
  assert.ok(ctx.task.data.implementState.attempts.every((a: any) => !a.failureSig));
});

// ------------------------------------------------------------------ B4: results cache

test("B4: a command that passed on exactly this code is reused; uncommitted changes or a failure always run again", async () => {
  const { repo } = makeRepo("b4-cache");
  const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiw-b4-")), "count.txt");
  const cmd = `node -e "require('fs').appendFileSync(process.argv[1],'x')" "${counter}"`;
  const count = () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0);
  const a = await G.runCommand(cmd, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  const b = await G.runCommand(cmd, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  assert.equal(a.code, 0); assert.equal(b.code, 0);
  assert.equal(count(), 1, "the second run was not started");
  assert.match(b.output, /^\(reused: passed on this exact code at /);
  // another label or other variables are another key
  await G.runCommand(cmd, repo, 60_000, { FOO: "1" }, { cacheKey: "ci:Unit" });
  assert.equal(count(), 2);
  // uncommitted changes: never cached
  fs.writeFileSync(path.join(repo, "scratch.txt"), "x");
  await G.runCommand(cmd, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  await G.runCommand(cmd, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  assert.equal(count(), 4);
  fs.rmSync(path.join(repo, "scratch.txt"));
  // a new commit is new code
  fs.writeFileSync(path.join(repo, "b.txt"), "y"); sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "b");
  await G.runCommand(cmd, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  assert.equal(count(), 5);
  // only passes are stored
  const failing = `node -e "require('fs').appendFileSync(process.argv[1],'x'); process.exit(1)" "${counter}"`;
  await G.runCommand(failing, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  const f2 = await G.runCommand(failing, repo, 60_000, {}, { cacheKey: "ci:Unit" });
  assert.equal(count(), 7);
  assert.notEqual(f2.code, 0);
  // nothing secret is stored: only a hash key and a time
  const rows = db().prepare("SELECT key, value FROM meta WHERE key LIKE 'cmdpass:%'").all() as any[];
  assert.ok(rows.length >= 2);
  assert.ok(rows.every((x) => /^cmdpass:[0-9a-f]{64}$/.test(x.key) && Object.keys(JSON.parse(x.value)).join() === "at"));
});

// ------------------------------------------------------------------ B5: overlap wait + wake

test("B5: an overlap wait says it once, remembers what it waits on, and is woken when that item moves", async (t) => {
  // 2.7: waiting for another ticket on the same files is the "open-pr" stacking mode (the default builds from the base)
  saveSettings({ ...S(), workflow: { ...S().workflow, stacking: "open-pr" } });
  t.after(() => saveSettings(S()));
  const s = setup('node -e "process.exit(0)"');
  const first = createTask({ projectId: s.id, source: "jira", sourceId: `id-first-${s.id}`, sourceRef: `KAN-${8000 + n}`, title: "first", kind: "assigned", state: "RUNNING" as any, data: {} });
  setAreas(first.id, ["src/services/**"]);
  const runner = new Scripted(() => undefined);
  const ctx = s.ctxFor(runner, { plan: { summary: "x", files: ["src/services/refund.ts"] } });
  const r1 = await STEPS.implement_test(ctx);
  const r2 = await STEPS.implement_test(ctx);
  assert.equal(r1.status, "later");
  assert.equal((r1 as any).waitsOn, first.id);
  assert.ok(new Date((r1 as any).retryAt).getTime() - Date.now() > 50 * 60_000, "the poll is only a fallback (60 min)");
  assert.equal(r2.status, "later");
  assert.equal(ctx.task.data.waitsOnItem, first.id);
  assert.equal(runner.calls.length, 0, "nothing was built");
  const notes = db().prepare("SELECT channel, COUNT(*) AS c FROM notifications WHERE task_id=? AND title LIKE '%waits for%' GROUP BY channel").all(s.task.id) as any[];
  assert.ok(notes.length >= 1 && notes.every((x) => x.c === 1), `one message per distinct wait, not per poll: ${JSON.stringify(notes)}`);

  // the waiting job (v2) and the waiting item (v1) are put back at once when the other item opens its PR
  const later = new Date(Date.now() + 60 * 60_000).toISOString();
  const job = createJob({ itemId: s.task.id, type: "build", recipe: "dev-feature", data: { retryAt: later, waitsOnItem: first.id, laterReason: (r1 as any).reason } } as any);
  db().prepare("UPDATE tasks SET state='QUEUED', data=json_set(data,'$.retryAt',?,'$.waitsOnItem',?) WHERE id=?").run(later, first.id, s.task.id);
  transition(first.id, "PR_OPEN" as any, "test: PR raised");
  assert.equal(getJob(job.id)!.data.retryAt ?? null, null);
  assert.equal(getTask(s.task.id)!.data.retryAt ?? null, null);
  // a build job of the item ending wakes it too; nothing else is touched
  const other = createJob({ itemId: s.task.id, type: "build", recipe: "dev-feature", data: { retryAt: later, waitsOnItem: "someone-else" } } as any);
  assert.equal(wakeWaitersOf(first.id), 0);
  const fJob = createJob({ itemId: first.id, type: "build", recipe: "dev-feature", data: {} } as any);
  db().prepare("UPDATE jobs SET data=json_set(data,'$.retryAt',?) WHERE id=?").run(later, job.id);
  onJobEnd(fJob.id, "done");
  assert.equal(getJob(job.id)!.data.retryAt ?? null, null);
  assert.equal(getJob(other.id)!.data.retryAt, later);
});

// ------------------------------------------------------------------ B6: memory-aware heavy work

test("B6: with little free memory no second build starts (one may still run); slots drop to 1", () => {
  const job = (id: string, item: string, type = "build"): Job => ({ id, item_id: item, type, recipe: "dev", state: "queued", step_index: 0, attempts: 0, priority: 3, trigger_event: null, data: {},
    error: null, agent: null, activity: null, progress: null, activity_at: null, created_at: `2026-11-21T10:00:0${id.slice(-1)}.000Z`, updated_at: "x" } as any);
  const item = (id: string, project: string): SchedItem => ({ id, project_id: project, state: "QUEUED", priority: 3, due: null, areas: [], source_ref: id } as any);
  const snap = (freeGb: number): SchedulerSnapshot => ({ queued: [job("j1", "A", "build"), job("j2", "B", "build"), job("j3", "C", "review")], active: [], edges: [], now: new Date(),
    items: { A: item("A", "repo-a"), B: item("B", "repo-b"), C: item("C", "repo-c") }, freeGb });
  const limits = { ...DEFAULT_LIMITS, slots: 5, minFreeGbForHeavy: 2.5 };
  const low = decide(limits, snap(1.2));
  assert.deepEqual(low.start.map((j) => j.id), ["j1", "j3"], "one build and the non-build job start");
  const why = low.waiting.find((w) => w.jobId === "j2")!;
  assert.equal(why.code, "memory");
  assert.match(why.reason, /low memory \(1\.2 GB free, a build needs 2\.5 GB\)/);
  assert.deepEqual(decide(limits, snap(8)).start.map((j) => j.id), ["j1", "j2", "j3"]);
  assert.deepEqual(decide({ ...limits, minFreeGbForHeavy: 0 }, snap(1.2)).start.map((j) => j.id), ["j1", "j2", "j3"], "0 turns the hold off");
  assert.equal(slotPlan(S(), Date.now(), { freeGb: 0.3, cpus: 8 }).slots, 1);
  assert.equal(slotPlan(S(), Date.now(), { freeGb: 4, cpus: 1 }).slots, 2, "never fewer than 2 when memory is fine");
});

test("B6: only one browser run at a time on this computer", async () => {
  let now = 0, max = 0;
  const run = async () => { now++; max = Math.max(max, now); await new Promise((r) => setTimeout(r, 120)); now--; return "done"; };
  const out = await Promise.all([withBrowserLock(run, { pollMs: 10 }), withBrowserLock(run, { pollMs: 10 }), withBrowserLock(run, { pollMs: 10 })]);
  assert.deepEqual(out, ["done", "done", "done"]);
  assert.equal(max, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-b6-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { "test:e2e": "playwright test", lint: "eslint ." } }));
  assert.equal(isBrowserCommand(dir, "npm run test:e2e"), true);
  assert.equal(isBrowserCommand(dir, "npx playwright test"), true);
  assert.equal(isBrowserCommand(dir, "npm run lint"), false);
});

// ------------------------------------------------------------------ B7: Node packages from the lockfile

test("B7: Node packages are installed once per lockfile and shared; a changed lockfile gets its own; the link never shows in git", async () => {
  const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiw-b7-")), "installs.txt");
  const install = `node -e "require('fs').mkdirSync('node_modules/left-pad',{recursive:true}); require('fs').appendFileSync(process.argv[1],'x')" "${counter}"`;
  const installs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0);
  const folder = (lock: string) => {
    const { repo } = makeRepo("b7-node");
    fs.writeFileSync(path.join(repo, "package-lock.json"), lock);
    sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "lockfile");
    return repo;
  };
  const lockA = JSON.stringify({ name: "b7-node", lockfileVersion: 3, packages: { "": { name: "b7-node" } } });
  const one = folder(lockA), two = folder(lockA);
  assert.equal(nodeEnvFor(one)!.key, nodeEnvFor(two)!.key);
  assert.equal(await ensureLockedNodeModules(one, { installCommand: install }), "env");
  assert.equal(await ensureLockedNodeModules(two, { installCommand: install }), "env");
  assert.equal(installs(), 1, "installed once, shared by both folders");
  assert.ok(fs.existsSync(path.join(one, "node_modules", "left-pad")) && fs.existsSync(path.join(two, "node_modules", "left-pad")));
  assert.ok(fs.lstatSync(path.join(one, "node_modules")).isSymbolicLink());
  assert.equal(sh(one, "status", "--porcelain"), "", "the link is not a change of the folder");
  // a rebase changed the lockfile: a new environment, the link moves
  fs.writeFileSync(path.join(two, "package-lock.json"), JSON.stringify({ name: "b7-node", lockfileVersion: 3, packages: { "": { name: "b7-node", version: "2.0.0" } } }));
  assert.notEqual(nodeEnvFor(two)!.key, nodeEnvFor(one)!.key);
  assert.equal(await ensureLockedNodeModules(two, { installCommand: install }), "env");
  assert.equal(installs(), 2);
  assert.notEqual(fs.realpathSync(path.join(two, "node_modules")), fs.realpathSync(path.join(one, "node_modules")));
  // a failing install leaves the folder to install its own (today's behaviour)
  const three = folder(JSON.stringify({ name: "b7-node", lockfileVersion: 3, packages: { "": { name: "x3" } } }));
  assert.equal(await ensureLockedNodeModules(three, { installCommand: 'node -e "process.exit(3)"' }), "none");
  assert.ok(!fs.existsSync(path.join(three, "node_modules")));
});

test("B7: a bundled web app (Next.js, Vite…) keeps its own install – never the shared link; its own install is redone when the lockfile changes", async () => {
  const { usesBundler, ensureOwnPackagesAsync } = await import("../engine/nodeEnv.js");
  assert.equal(usesBundler(JSON.stringify({ dependencies: { next: "15.0.0", react: "19" } })), true);
  assert.equal(usesBundler(JSON.stringify({ devDependencies: { vite: "5" } })), true);
  assert.equal(usesBundler(JSON.stringify({ dependencies: { express: "4" } })), false);
  const { repo } = makeRepo("b7-web");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "b7-web", version: "1.0.0", dependencies: { next: "15.0.0" } }));
  fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ name: "b7-web", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "b7-web", version: "1.0.0" } } }));
  assert.equal(nodeEnvFor(repo), undefined, "no shared, linked environment for a bundled app");
  // an own install made from this lockfile is kept…
  fs.mkdirSync(path.join(repo, "node_modules", "kept"), { recursive: true });
  assert.equal(await ensureOwnPackagesAsync(repo), "own");
  assert.ok(fs.existsSync(path.join(repo, "node_modules", "kept")), "first sight: taken as current, not reinstalled");
  // …until a rebase changes the lockfile: then it is installed again (npm ci replaces node_modules)
  fs.writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ name: "b7-web", version: "1.0.1", lockfileVersion: 3, requires: true, packages: { "": { name: "b7-web", version: "1.0.1" } } }));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "b7-web", version: "1.0.1" }));
  assert.equal(await ensureOwnPackagesAsync(repo), "own");
  assert.ok(!fs.existsSync(path.join(repo, "node_modules", "kept")), "reinstalled from the new lockfile");
});

// ------------------------------------------------------------------ B1: drain

test("B1: POST /api/drain stops new work and answers once no step is running", async () => {
  let steps = 1;
  registerRunningCounter(() => steps);
  const { server, port } = await startApiServer(0, "tok-b1");
  try {
    setTimeout(() => { steps = 0; }, 300);
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/api/drain`, { method: "POST", headers: { "X-AIW-Token": "tok-b1", "Content-Type": "application/json" }, body: JSON.stringify({ timeoutMs: 10_000 }) });
    const body = await res.json() as any;
    assert.equal(body.idle, true);
    assert.equal(body.running, 0);
    assert.ok(Date.now() - t0 >= 250, "it waited for the running step");
    assert.equal(isDraining(), true, "nothing new starts until the restart");
    // a step that does not end in time: the answer comes at the limit and says how many still run
    steps = 2;
    const late = await (await fetch(`http://127.0.0.1:${port}/api/drain`, { method: "POST", headers: { "X-AIW-Token": "tok-b1", "Content-Type": "application/json" }, body: JSON.stringify({ timeoutMs: 200 }) })).json() as any;
    assert.equal(late.idle, false);
    assert.equal(late.running, 2);
    const refused = await fetch(`http://127.0.0.1:${port}/api/drain`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(refused.status, 401, "like every other route: the session token is needed");
  } finally { steps = 0; undrain(); server.close(); }
});
