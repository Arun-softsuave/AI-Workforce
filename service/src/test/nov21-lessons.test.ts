import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { paths } from "../core/paths.js";
import { createTask, getTask, transition, mergeData, type Task } from "../engine/tasks.js";
import { MockRunner, type AgentRequest, type AgentResult, type Runner } from "../agents/runner.js";
import { STEPS, bringInLatestBase, type StepCtx } from "../engine/steps.js";
import { buildStepCtx } from "../engine/stepRun.js";
import * as G from "../git/git.js";
import { readDoc, addFact } from "../brain/handbook.js";
import { buildContextPack } from "../brain/brain.js";
import {
  recordLesson, verifyLessons, listLessons, lessonsBlock, MAX_LESSONS, lessonsFromIntegration, lessonFromAcceptedResults,
  lessonFromScreenshots, lessonsFromEnvironment, lessonsFromFlaky, noteReviewFindings,
} from "../brain/lessons.js";
import { ciFixLessons } from "../engine/prFix.js";
import { classifySignIn } from "../engine/cloudKeys.js";
import { resumeEnvironmentBlockedTasks } from "../engine/envResume.js";
import { main } from "../cli/main.js";

// 21 Nov: what each run learned goes into the project's Brain automatically (Handbook "lessons" file), is counted
// instead of repeated, verified only when proven, and reaches the agents of the next ticket in that repository.

const S = (): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings;
  s.notifications = { ...s.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" };
  return s;
};
saveSettings(S());

let n = 0;
function project() {
  const id = `les-${++n}`;
  const { repo } = makeRepo(id);
  upsertProject(normaliseProject({ id, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: repo, testCommand: "node -e \"process.exit(0)\"" }, roles: ["backend-developer"] } as any));
  return { id, repo, p: getProject(id)! };
}
const lessonsFile = (repo: string) => path.join(paths.knowledgeDir(repo), "lessons.md");

/** A task with its own worktree on the project (for the steps driven below). */
function taskOn(id: string, repo: string, ref: string) {
  const t = createTask({ projectId: id, source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: "change", kind: "assigned", state: "RUNNING" as any,
    data: { ticket: { key: ref, title: "Change the refund rule" }, plan: { summary: "x", steps: ["Change refund.ts"], files: [] } } });
  const base = G.resolveBase(repo, "main");
  const branch = `feat/${ref.toLowerCase()}`;
  const wt = G.createWorktree(repo, id, t.id, branch, base.ref, [], { installPackages: false });
  const task: Task = { ...getTask(t.id)!, worktree: wt, branch, data: { ...getTask(t.id)!.data, baseSha: base.sha, baseRef: base.ref } };
  const ctxFor = (runner: Runner, settings = loadSettings()): StepCtx => buildStepCtx({ task, project: getProject(id)!, settings, runner,
    save: (c, patch) => ({ ...c.task, data: { ...c.task.data, ...patch } }) });
  return { task, wt, ctxFor };
}

/** A runner whose calls for some agents are scripted (the rest answer like MockRunner). */
class Scripted implements Runner {
  calls: AgentRequest[] = [];
  private mock = new MockRunner();
  constructor(private answer: (req: AgentRequest) => Partial<AgentResult> | undefined) {}
  async run(req: AgentRequest): Promise<AgentResult> {
    this.calls.push(req);
    const over = this.answer(req);
    if (!over) return this.mock.run(req);
    return { ok: true, text: "{}", data: {}, tokensIn: 10, tokensOut: 10, costUsd: 0, model: "m", ...over };
  }
}

test("recordLesson writes a lesson with its marker into the Handbook's lessons file, counts a repeat instead of adding it, and caps the file", () => {
  const { id, repo } = project();
  const a = recordLesson(id, { kind: "ci", text: "In this repo, CI check \"lint\" fails when the formatter was not run.", evidence: "src/a.ts: error", source: "KAN-1" })!;
  assert.ok(a);
  const raw = fs.readFileSync(lessonsFile(repo), "utf8");
  assert.match(raw, /^# Lessons from earlier work/m);
  assert.equal(sh(repo, "status", "--porcelain"), "", "the lessons file stays out of the repository's git status (local exclude)");
  assert.doesNotMatch(fs.existsSync(path.join(repo, ".gitignore")) ? fs.readFileSync(path.join(repo, ".gitignore"), "utf8") : "", /lessons/, "never the team's .gitignore");
  assert.match(raw, /- In this repo, CI check "lint" fails when the formatter was not run\. \*\(unverified\)\* <!-- aiw:\{.*"kind":"ci".*"seen":1.*\} -->/);
  // the same lesson again (other wording of spaces / case): counted, not duplicated
  const b = recordLesson(id, { kind: "ci", text: "In this repo, CI check \"LINT\"   fails when the formatter was not run", source: "KAN-2" })!;
  assert.equal(b.id, a.id);
  assert.equal(b.seen, 2);
  assert.deepEqual(b.refs, ["KAN-1", "KAN-2"]);
  assert.equal(readDoc(repo, "lessons").facts.length, 1);
  assert.match(fs.readFileSync(lessonsFile(repo), "utf8"), /"seen":2/);
  // a re-run of the same ticket is not counted again
  assert.equal(recordLesson(id, { kind: "ci", text: "In this repo, CI check \"lint\" fails when the formatter was not run.", source: "KAN-2" })!.seen, 2);
  // another fact written into the same file by an older writer keeps the lesson markers
  addFact(repo, "lessons", "In this repo, a hand-written note.", "person");
  assert.equal(listLessons(id).find((l) => l.id === a.id)!.seen, 2);
  // the cap: verified lessons are never dropped, the oldest unverified ones go first
  const { id: id2, repo: repo2 } = project();
  for (let i = 0; i < 3; i++) recordLesson(id2, { kind: "flaky_test", text: `In this repo, verified lesson ${i}.`, source: "KAN-9", verified: true });
  for (let i = 0; i < MAX_LESSONS + 5; i++) recordLesson(id2, { kind: "conflict", text: `In this repo, lesson number ${i}.`, source: `KAN-${i}` });
  const all = readDoc(repo2, "lessons").facts;
  assert.equal(all.length, MAX_LESSONS);
  assert.equal(all.filter((f) => f.status === "verified").length, 3, "verified lessons stay");
  assert.ok(!all.some((f) => /lesson number [0-7]\.$/.test(f.text)), "the 8 oldest unverified ones were dropped");
  assert.ok(all.some((f) => /lesson number 8\.$/.test(f.text)));
});

test("a lesson never keeps secrets, e-mail addresses, settings values or code blocks – text and evidence are cut short", () => {
  const { id, repo } = project();
  const l = recordLesson(id, {
    kind: "environment",
    text: `In this repo, the tests need DATABASE_URL=postgres://u:pw@localhost/db set ${"x".repeat(400)}`,
    evidence: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 by dev.person@example.com API_KEY=s3cr3tvalue ```const k = 'AKIAABCDEFGHIJKLMNOP'```",
    source: "KAN-3",
  })!;
  assert.ok(l.text.length <= 300);
  assert.ok((l.evidence ?? "").length <= 200);
  const raw = fs.readFileSync(lessonsFile(repo), "utf8");
  assert.doesNotMatch(raw, /ghp_abcdefghij|dev\.person@example\.com|s3cr3tvalue|AKIAABCDEFGHIJKLMNOP|postgres:\/\/u:pw|```/);
  assert.match(raw, /\[email hidden\]/);
  assert.match(raw, /API_KEY=\[hidden\]/);
});

test("verifyLessons marks a ticket's lessons verified when proven; a later unverified duplicate does not downgrade it", () => {
  const { id } = project();
  recordLesson(id, { kind: "integration", text: "In this repo, the backend accepts action approve, the frontend sends accept.", source: "KAN-4" });
  recordLesson(id, { kind: "ci", text: "In this repo, the type check fails on implicit any.", source: "KAN-5" });
  assert.equal(verifyLessons(id, { source: "KAN-4", kinds: ["ci"] }), 0, "kinds filter");
  assert.equal(verifyLessons(id, { source: "KAN-4" }), 1);
  const again = recordLesson(id, { kind: "integration", text: "In this repo, the backend accepts action approve, the frontend sends accept.", source: "KAN-6" })!;
  assert.equal(again.status, "verified");
  assert.equal(again.seen, 2);
  // proof by a ref other than the first source (the PR of a later ticket)
  recordLesson(id, { kind: "ci", text: "In this repo, the type check fails on implicit any.", source: "PR acme/x#3" });
  assert.equal(verifyLessons(id, { source: "PR acme/x#3" }), 1);
  assert.ok(listLessons(id).every((l) => l.status === "verified"));
});

test("each event records its lesson: integration mismatch, CI fix, accepted results, a classified screenshot failure, environment, flaky test", async () => {
  const { id: be, repo: beRepo } = project();
  const { id: fe, repo: feRepo } = project();
  // (1) the cross-repository check – into the repository the issue names; minor ones are not lessons
  lessonsFromIntegration([be, fe], [
    { repo: fe, severity: "major", description: "The backend accepts action \"approve\" but the frontend sends \"accept\"", fix: "send approve" },
    { repo: be, severity: "minor", description: "naming" },
  ], "KAN-10");
  assert.equal(listLessons(fe).length, 1);
  assert.match(listLessons(fe)[0].text, /frontend sends "accept" – keep names and shapes identical to the contract/);
  assert.equal(listLessons(be).length, 0);
  // (2) the CI fix round: the project's own command and an agent's fix; CI green on the PR verifies both
  const ctx = { project: getProject(be)!, task: { id: "t1", source_ref: "KAN-11", data: { fix: { repo: `acme/${be}`, num: 7 } } } } as unknown as StepCtx;
  const items = [
    { n: 1, kind: "check", id: "c1", check: "lint", word: "lint", author: "ci", body: "Run ruff\nsrc/a.py:3:1: E501 error line too long", ciClass: "auto", fixCommand: "ruff format", autoFixed: true },
    { n: 2, kind: "check", id: "c2", check: "unit-tests", word: "tests", author: "ci", body: "FAILED tests/test_refund.py::test_limit - AssertionError" },
    { n: 3, kind: "thread", id: "x", author: "dev", body: "rename this" },
  ] as any[];
  const plan = [{ n: 1, action: "auto", instruction: "ran `ruff format`" }, { n: 2, action: "fix", instruction: "Return the capped amount in refund_limit" }, { n: 3, action: "fix", instruction: "renamed" }];
  assert.equal(ciFixLessons(ctx, items, plan), 2);
  const ci = listLessons(be).filter((l) => l.kind === "ci");
  assert.ok(ci.some((l) => /CI check "lint" fails when `ruff format` was not run/.test(l.text)));
  assert.ok(ci.some((l) => /CI check "unit-tests" \(tests\) failed after the PR; what fixed it: Return the capped amount/.test(l.text) && /AssertionError/.test(l.evidence ?? "")));
  assert.ok(ci.every((l) => l.status === "unverified"));
  assert.equal(verifyLessons(be, { source: [`PR acme/${be}#7`, "KAN-11"], kinds: ["ci"] }), 2, "CI green on the PR proves them");
  // (3) accepted recorded results: verified at once (the job passes on them)
  const acc = lessonFromAcceptedResults(be, { check: "regression", command: "python -m replay --accept", source: "KAN-12" })!;
  assert.equal(acc.status, "verified");
  assert.match(acc.text, /CI check "regression" compares against recorded results; a behaviour change needs `python -m replay --accept`/);
  // (5) screenshots: the classifier's cause becomes a lesson; an unknown cause is not one
  const c = classifySignIn({ status: 503, backendLog: "ERROR ThrottlingException: Rate exceeded" });
  const shot = lessonFromScreenshots(fe, { cause: c.cause, evidence: c.evidence, source: "KAN-13" })!;
  assert.match(shot.text, /screenshots of the live app failed because the sign-in service throttled/);
  assert.equal(lessonFromScreenshots(fe, { cause: "unknown", source: "KAN-13" }), undefined);
  assert.equal(verifyLessons(fe, { source: "KAN-13", kinds: ["screenshots"] }), 1);
  // (6) environment: recorded while blocked, verified when the environment check passes again and the task resumes
  let t = createTask({ projectId: be, source: "jira", sourceId: "id-KAN-14", sourceRef: "KAN-14", title: "Ticket KAN-14", kind: "assigned", state: "TRIAGED", data: {} });
  t = transition(t.id, "QUEUED", "test"); t = transition(t.id, "RUNNING", "test"); t = transition(t.id, "PAUSED", "Blocked: environment");
  mergeData(t.id, { blocked: { reason: "environment", report: "Tests can't run", at: new Date().toISOString() } });
  assert.equal(lessonsFromEnvironment(be, { checks: [{ name: "database", detail: "No database answers on port 5432", fix: "start the database service" }], source: "KAN-14" }), 1);
  const env = () => listLessons(be).find((l) => l.kind === "environment")!;
  assert.match(env().text, /the tests need a working database on this computer \(it was missing: No database answers on port 5432\) – fix: start the database service/);
  assert.equal(env().status, "unverified");
  assert.equal(await resumeEnvironmentBlockedTasks(async () => ({ ok: true, checks: [], summary: "ok", checkedAt: "" })), 1);
  assert.equal(env().status, "verified");
  // (7) a flaky test file – counted per file
  lessonsFromFlaky(be, { files: ["tests/test_refund.py"], source: "KAN-15" });
  lessonsFromFlaky(be, { files: ["tests/test_refund.py"], source: "KAN-16" });
  const flaky = listLessons(be).filter((l) => l.kind === "flaky_test");
  assert.equal(flaky.length, 1);
  assert.equal(flaky[0].seen, 2);
  assert.match(flaky[0].text, /tests\/test_refund\.py failed once and passed on a re-run \(flaky\)/);
  assert.ok(fs.existsSync(lessonsFile(beRepo)) && fs.existsSync(lessonsFile(feRepo)));
});

test("a conflict resolved before the PR records which files conflicted (bringInLatestBase → the coding agent resolves it)", async () => {
  const { id, repo } = project();
  const { task, wt, ctxFor } = taskOn(id, repo, "KAN-20");
  // this work and the base both change the same line
  const file = path.join("src", "services", "refund.ts");
  fs.writeFileSync(path.join(wt, file), fs.readFileSync(path.join(wt, file), "utf8").replace("payment_intent: paymentId", "payment_intent: paymentId, reason: 'ours'"));
  sh(wt, "add", "-A"); sh(wt, "commit", "-q", "-m", "our change");
  fs.writeFileSync(path.join(repo, file), fs.readFileSync(path.join(repo, file), "utf8").replace("payment_intent: paymentId", "payment_intent: paymentId, metadata: {}"));
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "base change"); sh(repo, "push", "-q", "origin", "main");
  const runner = new Scripted((req) => {
    if (req.agent !== "implementer" || !req.cwd) return undefined;
    const f = path.join(req.cwd, file);
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/<<<<<<<[^\n]*\r?\n([\s\S]*?)=======\r?\n[\s\S]*?>>>>>>>[^\n]*(\r?\n|$)/g, "$1"));
    return { data: { summary: "resolved" } };
  });
  const ctx = ctxFor(runner);
  const r = await bringInLatestBase(ctx, wt);
  assert.equal(r.ok, true, JSON.stringify(r));
  const l = listLessons(id).find((x) => x.kind === "conflict");
  assert.ok(l, "the conflicted file is a lesson");
  assert.match(l!.text, /src\/services\/refund\.ts has conflicted with the latest main/);
  assert.deepEqual(l!.refs, [task.source_ref]);
});

test("a review finding becomes a lesson only when it comes back on a 2nd ticket – driven through the reviews step; reviewers then read it", async () => {
  const { id, repo } = project();
  const finding = { pass: false, issues: [{ severity: "major", file: "src/api/users.ts", description: "No input validation on the email field" }, { severity: "minor", file: "src/a.ts", description: "missing tests" }], questions: [] };
  const settings = loadSettings();
  settings.limits.reviewRounds = 0;                     // one review round: the findings are left for the approver
  const run = async (ref: string) => {
    const { wt, ctxFor } = taskOn(id, repo, ref);
    fs.appendFileSync(path.join(wt, "src", "app.ts"), "// change\n");
    sh(wt, "add", "-A"); sh(wt, "commit", "-q", "-m", "change");
    const runner = new Scripted((req) => req.agent.startsWith("reviewer") ? { data: finding } : undefined);
    const res = await STEPS.reviews(ctxFor(runner, settings));
    assert.equal(res.status, "ok");
    return runner.calls.filter((c) => c.agent.startsWith("reviewer"));
  };
  await run("KAN-30");
  assert.equal(listLessons(id).length, 0, "once is not a pattern");
  noteReviewFindings(getProject(id)!, "KAN-30", { code: finding });   // the same ticket again (a re-run) does not count twice
  assert.equal(listLessons(id).length, 0);
  await run("KAN-31");
  const l = listLessons(id);
  assert.equal(l.length, 1, "minor findings are not counted");
  assert.equal(l[0].kind, "review");
  assert.equal(l[0].seen, 2);
  assert.match(l[0].text, /reviews keep finding input validation problems in src\/api/);
  const calls = await run("KAN-32");
  assert.equal(listLessons(id)[0].seen, 3);
  assert.ok(calls.every((c) => c.prompt.includes("## Lessons from earlier work in this repo")), "reviewers read the lessons");
});

test("the context pack carries 'Lessons from earlier work' – verified first, then the most seen, within 1500 characters", () => {
  const { id } = project();
  recordLesson(id, { kind: "flaky_test", text: "In this repo, an unverified lesson seen once.", source: "KAN-40" });
  for (let i = 0; i < 3; i++) recordLesson(id, { kind: "conflict", text: "In this repo, an unverified lesson seen three times.", source: `KAN-4${i}` });
  recordLesson(id, { kind: "ci", text: "In this repo, a verified lesson.", source: "KAN-45", verified: true });
  for (let i = 0; i < 40; i++) recordLesson(id, { kind: "review", text: `In this repo, filler lesson ${i} ${"y".repeat(150)}.`, source: "KAN-46" });
  const pack = buildContextPack(id, "change the refund rule").text;
  const at = pack.indexOf("## Lessons from earlier work in this repo");
  assert.ok(at >= 0, pack);
  const block = pack.slice(at).split(/\n## /)[0];
  assert.ok(block.length <= 1500);
  const v = block.indexOf("a verified lesson."), three = block.indexOf("seen three times"), once = block.indexOf("seen once");
  assert.ok(v > 0 && three > v, "verified first, then the most seen");
  assert.ok(once === -1 || once > three);
  assert.match(block, /seen three times\. \(unverified\) \(seen 3×\)/);
  assert.equal(lessonsBlock(project().id), "", "no lessons – no block");
});

test("aiw lessons <project> lists the lessons with status, seen count and date", async () => {
  const { id } = project();
  recordLesson(id, { kind: "ci", text: "In this repo, a verified CLI lesson.", source: "KAN-50", verified: true });
  const lines: string[] = [];
  const log = console.log;
  console.log = (...x: unknown[]) => { lines.push(x.join(" ")); };
  try { assert.equal(await main(["lessons", id]), 0); assert.equal(await main(["lessons", "no-such-project"]), 1); }
  finally { console.log = log; }
  const out = lines.join("\n");
  assert.match(out, /\[verified\] seen 1× · last \d{4}-\d{2}-\d{2} · ci\n {2}In this repo, a verified CLI lesson\./);
});
