import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, getProject, DEFAULT_SETTINGS, judgmentOn, type Settings } from "../core/config.js";
import { paths, ensureDir } from "../core/paths.js";
import { db } from "../core/db.js";
import { setSenders } from "../notify/router.js";
import { createTask, getTask, type Task } from "../engine/tasks.js";
import "../engine/steps.js";
import { isFrontendProject, readFailure, greenOrFix, makeAgentCaller, type StepCtx } from "../engine/steps.js";
import { ensureRepoFacts, readRepoFacts, workflowHash } from "../brain/repoFacts.js";
import { detectCiPipeline } from "../brain/ciPipeline.js";
import { scanMoney } from "../git/numericScan.js";
import { normalisePlan } from "../engine/steps/scope.js";
import { toolPrefs } from "../conductor/tools.js";
import { readSignInFailure } from "../engine/localStack.js";
import type { Runner } from "../agents/runner.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 3.0 (30 Nov): Claude makes the judgment calls the code used to guess (repo facts, failures it couldn't place, when to
// stop fixing, a batch's order); the code keeps the guarantees and stays the fallback.

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings;
  patch(s); return s;
};
saveSettings(S());
setSenders({ desktop: { send: async () => undefined } } as any);
const ok = (data: any) => ({ ok: true, text: JSON.stringify(data), data, tokensIn: 1, tokensOut: 1, costUsd: 0, model: "m" } as any);
let n = 0;
const ctxOf = (project: string, wt: string, runner: Runner, settings = S(), data: Record<string, any> = {}): StepCtx => {
  const t: Task = createTask({ projectId: project, source: "jira", sourceId: `r300-${++n}`, sourceRef: `KAN-30${n}`, title: "x", kind: "assigned", state: "RUNNING" as any, data: { testsUnavailable: { reason: "test" }, ...data } });
  const ctx = { task: { ...getTask(t.id)!, worktree: wt }, project: getProject(project)!, settings, runner: runner as any, params: {}, usage: { tokensIn: 0, tokensOut: 0, cost: 0, agents: [] },
    save: (p: any) => { ctx.task = { ...ctx.task, data: { ...ctx.task.data, ...p } }; db().prepare("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(ctx.task.data), ctx.task.id); return ctx.task; } } as any as StepCtx;
  ctx.agent = makeAgentCaller(() => ctx);
  return ctx;
};
const writeWorkflow = (repo: string, run: string) => {
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), ["name: CI", "on: [pull_request]", "jobs:", "  unit:", "    name: Unit tests", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4", `      - run: ${run}`, ""].join("\n"));
};

test("3.0: every judgment is on by default and can be turned back to the old code", () => {
  for (const k of ["repoFacts", "failureReader", "progressRounds", "plannerOrder"] as const) {
    assert.equal(judgmentOn(k, S()), true, k);
    assert.equal(judgmentOn(k, S((s) => { s.judgment = { [k]: false } as any; })), false, k);
  }
});

test("3.0: frontend or not follows the role Claude decided from the files – a backend named 'app-api' is not a frontend", () => {
  const save = (id: string, p: any) => { ensureDir(paths.projectDir(id)); fs.writeFileSync(path.join(paths.projectDir(id), "test-profile.json"), JSON.stringify({ start: "", version: 3, source: "detected", at: new Date().toISOString(), ...p })); };
  save("app-api", { role: "backend", decidedBy: "model" });
  assert.equal(isFrontendProject({ id: "app-api", roles: ["backend-developer"] }), false, "the decided role wins over the name");
  assert.equal(isFrontendProject({ id: "app-api", roles: ["frontend-developer"] }), true, "an explicit frontend role still wins");
  save("app-guess", { role: "backend" });   // only the built-in guess was kept (no model decision)
  assert.equal(isFrontendProject({ id: "app-guess", roles: [] }), true, "no model decision → the old name rule");
  assert.equal(isFrontendProject({ id: "plain-svc", roles: [], qa: { profile: { role: "frontend" } } } as any), true, "a projects.yaml override wins");
  saveSettings(S((s) => { s.judgment = { repoFacts: false }; }));
  try { assert.equal(isFrontendProject({ id: "app-api", roles: ["backend-developer"] }), true, "off → the old name rule"); }
  finally { saveSettings(S()); }
});

test("3.0: CI job facts decided once replace the word rules only while the workflows are the ones Claude read", async () => {
  const { repo } = makeRepo("facts300");
  upsertProject(normaliseProject({ id: "facts300", local: { path: repo }, github: { repo: "acme/facts300", baseBranch: "main" }, roles: ["backend-developer"] } as any));
  writeWorkflow(repo, "npm test");
  assert.deepEqual(detectCiPipeline(repo)!.jobs[0].kinds, ["test"], "the word rules first");
  const facts = await ensureRepoFacts(getProject("facts300")!, async () => ok({ ciJobs: [{ name: "Unit tests", kinds: ["eval"], fixable: "human", needsService: false, why: "runs the model eval" }], money: { storage: "float", evidence: "app/models.py:9" } }));
  assert.equal(facts?.workflowHash, workflowHash(repo));
  assert.equal(readRepoFacts("facts300")?.money?.storage, "float");
  const job = detectCiPipeline(repo)!.jobs[0];
  assert.deepEqual(job.kinds, ["eval"]);
  assert.equal(job.fixable, "human");
  assert.deepEqual(detectCiPipeline(repo, { raw: true })!.jobs[0].kinds, ["test"], "the raw parse keeps the rules");
  // the workflows changed (a branch edits its CI): the facts no longer apply – the word rules decide again
  writeWorkflow(repo, "npm run lint");
  assert.notEqual(detectCiPipeline(repo)!.jobs[0].fixable, "human");
  // asked again only when the workflows changed
  let calls = 0;
  await ensureRepoFacts(getProject("facts300")!, async () => { calls++; return ok({ ciJobs: [], money: { storage: "none", evidence: "" } }); });
  await ensureRepoFacts(getProject("facts300")!, async () => { calls++; return ok({ ciJobs: [], money: { storage: "none", evidence: "" } }); });
  assert.equal(calls, 1);
});

test("3.0: money as a float is a blocker only when the repository really keeps money exactly (as Claude read it)", async () => {
  const diff = "diff --git a/app/m.py b/app/m.py\n--- a/app/m.py\n+++ b/app/m.py\n@@ -1 +1,2 @@\n+    price: float = 0.0\n";
  const { repo } = makeRepo("money300");
  upsertProject(normaliseProject({ id: "money300", local: { path: repo }, github: { repo: "acme/money300", baseBranch: "main" }, roles: ["backend-developer"] } as any));
  writeWorkflow(repo, "npm test");
  for (const [storage, sev] of [["float", "minor"], ["exact", "major"], ["none", "minor"]] as const) {
    await ensureRepoFacts(getProject("money300")!, async () => ok({ ciJobs: [], money: { storage, evidence: "app/models.py:3" } }), { force: true });
    const m = scanMoney(diff, repo);
    assert.ok(m.findings.length, storage);
    assert.ok(m.findings.every((f) => f.severity === sev), `${storage} → ${sev}`);
  }
});

test("3.0: a failure the code can't place is read before a fix round – only a sure verdict counts; off, unsure or an error keeps the old path", async () => {
  const { repo } = makeRepo("read300");
  upsertProject(normaliseProject({ id: "read300", local: { path: repo }, github: { repo: "acme/read300", baseBranch: "main" }, roles: ["backend-developer"] } as any));
  const answer = (v: any): Runner => ({ async run(r: any) { if (r.agent === "failure-reader") { if (v instanceof Error) throw v; return ok(v); } return ok({}); } });
  const fail = "Error: connect ECONNREFUSED 127.0.0.1:3310 (clamd)";
  const sure = await readFailure(ctxOf("read300", repo, answer({ verdict: "environment", confidence: "high", evidence: "ECONNREFUSED 127.0.0.1:3310", why: "no scanner here" })), repo, fail, "test");
  assert.equal(sure?.verdict, "environment");
  assert.equal(await readFailure(ctxOf("read300", repo, answer({ verdict: "environment", confidence: "medium", evidence: "x", why: "" })), repo, fail + " 2", "test"), undefined, "not sure enough");
  assert.equal(await readFailure(ctxOf("read300", repo, answer({ verdict: "unsure", confidence: "high", evidence: "x", why: "" })), repo, fail + " 3", "test"), undefined);
  assert.equal(await readFailure(ctxOf("read300", repo, answer({ verdict: "environment", confidence: "high", evidence: "", why: "" })), repo, fail + " 4", "test"), undefined, "no quoted evidence");
  assert.equal(await readFailure(ctxOf("read300", repo, answer(new Error("model down"))), repo, fail + " 5", "test"), undefined, "an error → old path");
  let asked = 0;
  const counting: Runner = { async run(r: any) { if (r.agent === "failure-reader") asked++; return ok({ verdict: "environment", confidence: "high", evidence: "e", why: "" }); } };
  assert.equal(await readFailure(ctxOf("read300", repo, counting, S((s) => { s.judgment = { failureReader: false }; })), repo, fail + " 6", "test"), undefined);
  assert.equal(asked, 0, "off → no model call");
});

test("3.0: a CI job that fails only because this computer lacks a service is read as environment – no fix round, named as not run here", async () => {
  const { repo } = makeRepo("ci300");
  upsertProject(normaliseProject({ id: "ci300", local: { path: repo }, github: { repo: "acme/ci300", baseBranch: "main" }, roles: ["backend-developer"] } as any));
  writeWorkflow(repo, "npm test");
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")); pkg.scripts.test = "node scan.js";
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, 2));
  fs.writeFileSync(path.join(repo, "scan.js"), "console.error('cannot reach the virus scanner at 127.0.0.1:3310');process.exit(1)\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", "feat/ci300");
  fs.writeFileSync(path.join(repo, "src", "y.ts"), "export const y = 1;\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  let fixes = 0;
  const runner: Runner = { async run(r: any) {
    if (r.agent === "failure-reader") return ok({ verdict: "environment", confidence: "high", evidence: "cannot reach the virus scanner at 127.0.0.1:3310", why: "the scanner service is not running on this computer" });
    if (r.agent === "implementer") fixes++;
    return ok({});
  } };
  const g = await greenOrFix(ctxOf("ci300", repo, runner, S(), { baseSha: base }), repo, "release 3.0 check", 5, true);
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(fixes, 0, "no fix round for this computer's environment");
  assert.ok((g as any).notRun?.some((x: string) => /read as this computer's environment/.test(x)));
});

test("3.0: a sign-in failure nobody recognises keeps the old message when no model is there (mock)", async () => {
  assert.equal(await readSignInFailure("no login", "weird 418"), "");
});

test("3.0: a batch's order follows the scope planner when it answered; the ticket text only fills the gaps", () => {
  const sc = { kind: "batch", issues: [
    { key: "KAN-1", title: "Profile page", description: "" },
    { key: "KAN-2", title: "Avatar upload", description: "uses KAN-1 profile endpoint" },
    { key: "KAN-3", title: "Settings", description: "uses KAN-2" },
  ] } as any;
  const out = { tickets: [{ key: "KAN-1", repo: "r", areas: [], size: "S", dependsOn: [{ key: "KAN-2", why: "the profile shows the avatar" }], contracts: [] }, { key: "KAN-2", repo: "r", areas: [], size: "S", dependsOn: [], contracts: [] }, { key: "KAN-3", repo: "r", areas: [], size: "S", dependsOn: [], contracts: [] }] };
  const opts = { repos: ["r"], defaultRepo: () => "r", stack: false, by: "planner" as const };
  const dep = (p: any) => p.edges.filter((e: any) => e.type === "depends_on").map((e: any) => `${e.from}>${e.to}`).sort();
  assert.deepEqual(dep(normalisePlan(out, sc, { ...opts, plannerFirst: true })), ["KAN-1>KAN-2", "KAN-3>KAN-2"], "the planner's link wins; KAN-3's text link fills a gap");
  assert.deepEqual(dep(normalisePlan(out, sc, { ...opts, plannerFirst: false })), ["KAN-2>KAN-1", "KAN-3>KAN-2"], "off → the text first (old)");
  assert.deepEqual(dep(normalisePlan({}, sc, { ...opts, by: "code", plannerFirst: true })), ["KAN-2>KAN-1", "KAN-3>KAN-2"], "no planner answer → the text");
});

test("3.0: rounds past the usual limit go on only while findings drop; an open-PR conflict is resolved but its push still asks", () => {
  const src = fs.readFileSync(new URL("../../src/engine/steps.ts", import.meta.url), "utf8");
  assert.match(src, /const maxRounds = progress \? Math\.max\(rounds, fixRoundsFor\(ctx\.settings\)\) : rounds;/);
  assert.match(src, /if \(round >= rounds && !\(blocking < lastBlocking\)\) break;/);
  assert.match(src, /const noProgress = rounds >= 2 && \(!judgmentOn\("progressRounds", ctx\.settings\) \|\| rounds >= fixRoundsFor\(ctx\.settings\) \|\| !\(blocking\.length \+ failingTests\.length < lastCount\)\);/);
  const rb = fs.readFileSync(new URL("../../src/engine/steps/rebase.ts", import.meta.url), "utf8");
  assert.match(rb, /if \(ctx\.settings\.workflow\?\.prConflicts !== "ask"\) return true;/);
  assert.match(rb, /bigger ones \(resolved on your order\) ALWAYS, even under "no approvals"[\s\S]{0,120}r\.big \|\|/, "a resolved bigger conflict always asks before the push");
});

test("3.0: the Operator can be switched on or off from Teams", () => {
  const r = toolPrefs({ key: "operator.enabled", value: "false" } as any, { who: "Sneha", original: "turn the operator off" } as any);
  assert.ok(r.ok, r.reply);
});
