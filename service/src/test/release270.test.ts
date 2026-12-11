import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, getProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { setSenders } from "../notify/router.js";
import { createTask, getTask, type Task } from "../engine/tasks.js";
import "../engine/steps.js";
import { STEPS, makeAgentCaller, stackingMode, baseConflictsMode, fixRoundsFor, greenOrFix, mergeBaseAfterApproval, cloudCredentialsMissing, environmentFailure, type StepCtx } from "../engine/steps.js";
import { setAreas } from "../engine/overlap.js";
import { lockRegenFor, mustStayWithYou } from "../engine/steps/rebase.js";
import { onlyOursSinceApproval, onlyAcceptedSinceApproval } from "../engine/personCheck.js";
import type { Runner } from "../agents/runner.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 2.7 (30 Nov, KAN-90): every ticket starts from the latest base; tests run again only when something failed or changed;
// every conflict with the base is resolved before the PR question; the base is merged once more right before the push.

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings;
  patch(s); return s;
};
saveSettings(S());
const sent: { title: string; body: string }[] = [];
setSenders({ desktop: { send: async (n: any) => { sent.push({ title: n.title, body: n.body }); return undefined; } } } as any);
let n = 0;
const task = (project: string, data: Record<string, any> = {}, state = "RUNNING"): Task => {
  const ref = `KAN-27${++n}`;
  return createTask({ projectId: project, source: "jira", sourceId: `r270-${ref}`, sourceRef: ref, title: ref, kind: "assigned", state: state as any, data: { ticket: { key: ref, title: ref }, ...data } });
};
const ctxOf = (t: Task, runner?: Runner, settings = S()): StepCtx => {
  const ctx = { task: t, project: getProject(t.project_id)!, settings, runner: runner as any, params: {}, usage: { tokensIn: 0, tokensOut: 0, cost: 0, agents: [] },
    save: (p: any) => { ctx.task = { ...ctx.task, data: { ...ctx.task.data, ...p } }; db().prepare("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(ctx.task.data), ctx.task.id); return ctx.task; } } as any as StepCtx;
  ctx.agent = makeAgentCaller(() => ctx);
  return ctx;
};
const ok = { ok: true, text: "{}", data: {}, tokensIn: 1, tokensOut: 1, costUsd: 0, model: "m" } as any;

/** A repo whose feature branch and main both change src/limits.ts in six far-apart places (a BIG conflict). */
function bigConflictRepo(name: string) {
  const { repo, origin } = makeRepo(name);
  upsertProject(normaliseProject({ id: name, local: { path: repo }, github: { repo: `acme/${name}`, baseBranch: "main" }, roles: ["backend-developer"] } as any));
  const lines = (v: string) => Array.from({ length: 6 }, (_, i) => `export const L${i} = ${v};\n${Array.from({ length: 8 }, (__, k) => `// keep ${i}.${k}\n`).join("")}`).join("");
  fs.writeFileSync(path.join(repo, "src", "limits.ts"), lines("1"));
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "limits"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", `feat/${name}`);
  fs.writeFileSync(path.join(repo, "src", "limits.ts"), lines("5"));
  sh(repo, "commit", "-q", "-am", "raise the limits");
  const moveMain = (v: string) => {
    const other = fs.mkdtempSync(path.join(path.dirname(repo), `${name}-other-`));
    sh(path.dirname(other), "clone", "-q", origin, path.basename(other));
    fs.writeFileSync(path.join(other, "src", "limits.ts"), lines(v));
    sh(other, "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "-am", "main change"); sh(other, "push", "-q", "origin", "HEAD:main");
  };
  let calls = 0;
  const runner: Runner = { async run(r: any) {
    if (r.agent === "implementer") { calls++; fs.writeFileSync(path.join(r.cwd, "src", "limits.ts"), lines("5")); }
    return ok;
  } };
  return { repo, origin, base, moveMain, runner, calls: () => calls };
}

test("2.7: the defaults – build from the base, resolve every conflict, up to 5 fix rounds; the old modes stay available", () => {
  assert.equal(stackingMode(S()), "never");
  assert.equal(stackingMode(S((s) => { s.workflow.stacking = "open-pr"; })), "open-pr");
  assert.equal(baseConflictsMode(S()), "resolve");
  assert.equal(baseConflictsMode(S((s) => { s.workflow.baseConflicts = "ask"; })), "ask");
  assert.equal(fixRoundsFor(S()), 5);
  assert.equal(fixRoundsFor(S((s) => { s.limits.fixRounds = 3; })), 3);
  assert.equal(fixRoundsFor(S((s) => { s.limits.fixRounds = 99; })), 10, "capped so it never loops");
});

test("2.7: a ticket that changes the same files as another open PR is built from the base – noted, never stacked, never waiting", async () => {
  const { repo } = makeRepo("ovl270");
  upsertProject(normaliseProject({ id: "ovl270", local: { path: repo }, github: { repo: "acme/ovl270", baseBranch: "main" }, roles: ["fullstack-developer"] } as any));
  const first = task("ovl270", { pr: { number: 140, url: "u" } }, "PR_OPEN");
  db().prepare("UPDATE tasks SET branch = ? WHERE id = ?").run("feat/KAN-first", first.id);
  sh(repo, "branch", "feat/KAN-first");
  setAreas(first.id, ["src/payments/**"]);
  const base = sh(repo, "rev-parse", "HEAD");
  const second = task("ovl270", { baseSha: base, plan: { summary: "x", files: ["src/payments/refund.ts"] } });
  const ctx = ctxOf({ ...getTask(second.id)!, worktree: repo } as any);
  const { overlapCheckFor } = await import("../engine/steps.js");
  sent.length = 0;
  const r = await overlapCheckFor(ctx, repo);
  assert.equal(r, undefined, "no wait");
  assert.equal(ctx.task.data.stackBase, undefined, "not stacked");
  assert.equal(sh(repo, "rev-parse", "HEAD"), base, "the worktree stays on the base");
  assert.ok(sent.some((m) => /change the same area/.test(m.title)), "you are told once");
  assert.equal(ctx.task.data.overlapChecked, true);
});

test("2.7: a BIG conflict with the base is resolved before the PR question – no pause; a second final check on the same code runs nothing", async () => {
  const r = bigConflictRepo("big270");
  r.moveMain("2");
  const t = task("big270", { baseSha: r.base, testsUnavailable: { reason: "test" } });
  const ctx = ctxOf({ ...getTask(t.id)!, worktree: r.repo, branch: "feat/big270" } as any, r.runner);
  const first = await STEPS.prepublish(ctx);
  assert.equal(first.status, "ok", JSON.stringify(first));
  assert.equal(r.calls(), 1, "the coding agent resolved it");
  assert.deepEqual(ctx.task.data.baseConflictResolved, ["src/limits.ts"]);
  assert.equal(sh(r.repo, "status", "--porcelain"), "", "committed");
  assert.match(sh(r.repo, "log", "-1", "--format=%P"), / /, "merged (two parents), not rebased – the commits that passed stay");
  // the same code and the same base again (a restart / resume): nothing runs again
  const again = await STEPS.prepublish(ctxOf(getTask(t.id) ? { ...ctx.task } as any : ctx.task, r.runner));
  assert.equal(again.status, "ok");
  assert.match(String((again as any).note), /not run again/);
  assert.equal(r.calls(), 1);
});

test("2.7: lock files are re-locked by their package manager; binaries and recorded results still stay with you", () => {
  assert.equal(lockRegenFor("web/package-lock.json")?.tool, "npm");
  assert.equal(lockRegenFor("pnpm-lock.yaml")?.tool, "pnpm");
  assert.equal(lockRegenFor("uv.lock")?.tool, "uv");
  assert.equal(lockRegenFor("poetry.lock")?.tool, "poetry");
  assert.equal(lockRegenFor("yarn.lock"), undefined, "no safe re-lock without installing – stays yours");
  assert.equal(lockRegenFor("src/app.ts"), undefined);
  assert.match(mustStayWithYou("logo.png")!, /binary/);
  assert.match(mustStayWithYou("tests/__snapshots__/a.snap")!, /recorded/);
});

test("2.7: this computer's missing or expired cloud credentials are an environment problem, never a change to fix", () => {
  assert.match(environmentFailure("botocore.exceptions.NoCredentialsError: Unable to locate credentials")!, /cloud credentials/);
  assert.match(environmentFailure("An error occurred (ExpiredTokenException) when calling the GetItem operation")!, /cloud credentials/);
  assert.match(cloudCredentialsMissing("ok\nThe SSO session associated with this profile has expired or is otherwise invalid\n"), /SSO session/);
  assert.equal(cloudCredentialsMissing("AssertionError: expected 3 to equal 4"), "");
  assert.equal(environmentFailure("AssertionError: expected 3 to equal 4"), undefined);
});

test("2.7: after a fix only the failed CI job is re-checked first; the same failure after the strongest model's try stops (no endless rounds)", async () => {
  const { repo } = makeRepo("gof270");
  upsertProject(normaliseProject({ id: "gof270", local: { path: repo }, github: { repo: "acme/gof270", baseBranch: "main" }, roles: ["backend-developer"] } as any));
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), [
    "name: CI", "on: [pull_request]", "jobs:", "  unit:", "    name: Unit tests", "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4",
    "      - run: npm test", "",
  ].join("\n"));
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")); pkg.scripts.test = "node check.js";
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, 2));
  fs.writeFileSync(path.join(repo, "check.js"), "const fs=require('fs');if(!fs.existsSync('fixed.txt')){console.error('FAIL: fixed.txt is missing');process.exit(1)}\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", "feat/gof270");
  fs.writeFileSync(path.join(repo, "src", "x.ts"), "export const x = 1;\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  // never fixes: the same failure every round → it stops after the strongest model's try, not after 5 rounds
  let fixes = 0;
  const never: Runner = { async run(r: any) { if (r.agent === "implementer") { fixes++; fs.appendFileSync(path.join(r.cwd, "src", "x.ts"), `// try ${fixes}\n`); } return ok; } };
  const t = task("gof270", { baseSha: base, testsUnavailable: { reason: "test" } });
  const ctx = ctxOf({ ...getTask(t.id)!, worktree: repo, branch: "feat/gof270" } as any, never);
  const g = await greenOrFix(ctx, repo, "release 2.7 check", 5, true);
  assert.equal(g.ok, false);
  assert.equal(fixes, 2, "round 1, then the strongest model once – the same failure again stops");
  const quick = db().prepare("SELECT details FROM audit_log WHERE action = 'build.quick_recheck' AND target = ?").all(t.id) as { details: string }[];
  assert.ok(quick.length >= 1, "after a fix only the failed job ran first");
  assert.ok(quick.every((q) => JSON.parse(q.details).job === "Unit tests"));
  // fixed on the second try: green, with the full run once at the end
  let tries = 0;
  const fixer: Runner = { async run(r: any) { if (r.agent === "implementer" && ++tries === 2) fs.writeFileSync(path.join(r.cwd, "fixed.txt"), "ok\n"); else if (r.agent === "implementer") fs.appendFileSync(path.join(r.cwd, "src", "x.ts"), "// again\n"); return ok; } };
  const t2 = task("gof270", { baseSha: base, testsUnavailable: { reason: "test" } });
  const ctx2 = ctxOf({ ...getTask(t2.id)!, worktree: repo, branch: "feat/gof270" } as any, fixer);
  const g2 = await greenOrFix(ctx2, repo, "release 2.7 check two", 5, true);
  assert.equal(g2.ok, true, JSON.stringify(g2));
  assert.equal(tries, 2);
});

test("2.7: after your approval the moved base is merged in (conflicts resolved, told) and the binding accepts exactly that merge", async () => {
  const r = bigConflictRepo("after270");
  const t = task("after270", { baseSha: r.base, testsUnavailable: { reason: "test" } });
  const approved = sh(r.repo, "rev-parse", "HEAD");
  r.moveMain("3");   // dev moves after the approval
  const ctx = ctxOf({ ...getTask(t.id)!, worktree: r.repo, branch: "feat/after270" } as any, r.runner);
  const res = await mergeBaseAfterApproval(ctx, r.repo, approved);
  assert.equal(res.merged, true, JSON.stringify(res));
  assert.deepEqual(res.resolved, ["src/limits.ts"]);
  const now = getTask(t.id)!;
  assert.equal(now.data.baseAfterApproval.from, approved);
  assert.equal(onlyOursSinceApproval(now, approved, r.repo), true, "the plugin's own merge for this approval is not 'changed after approval'");
  assert.equal(onlyAcceptedSinceApproval(now, approved, r.repo), false);
  // any other commit after it is still a change after the approval
  fs.writeFileSync(path.join(r.repo, "src", "extra.ts"), "export const e = 1;\n");
  sh(r.repo, "add", "-A"); sh(r.repo, "commit", "-q", "-m", "something else");
  assert.equal(onlyOursSinceApproval(getTask(t.id)!, approved, r.repo), false);
  // "ask" mode: nothing is merged after the approval (the old behaviour)
  const t2 = task("after270", { baseSha: r.base });
  const askRes = await mergeBaseAfterApproval(ctxOf({ ...getTask(t2.id)!, worktree: r.repo } as any, r.runner, S((s) => { s.workflow.baseConflicts = "ask"; })), r.repo, approved);
  assert.equal(askRes.merged, false);
});
