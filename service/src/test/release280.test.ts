import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { saveSettings, upsertProject, normaliseProject, getProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { setSenders } from "../notify/router.js";
import { createTask, getTask, transition, type Task } from "../engine/tasks.js";
import "../engine/steps.js";
import { STEPS, makeAgentCaller, resultMessage, type StepCtx } from "../engine/steps.js";
import { getPlaybook } from "../engine/playbooks.js";
import { screenshotsModeOf } from "../engine/screenshots.js";
import { deliverTicketReport } from "../report/ticketReport.js";
import { setSsoProbe, ssoSignedInAgain, resumeWhenCleared, _resetSsoChecks, SSO_RECHECK_MS } from "../engine/autoResume.js";
import type { Runner } from "../agents/runner.js";

// 2.8 (30 Nov): the screenshots and the PDF report come BEFORE the "raise the PR?" question and go out with it (the PR
// and the report after it reuse them); the sign-in follows your reply (SSO noticed by itself, keys, or test data) and a
// failed screenshot refresh is never silent.

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings;
  patch(s); return s;
};
saveSettings(S());
const sent: { title: string; body: string; kind?: string }[] = [];
setSenders({ desktop: { send: async (n: any) => { sent.push({ title: n.title, body: n.body, kind: n.kind }); return undefined; } } } as any);
const { repo } = makeRepo("r280");
upsertProject(normaliseProject({ id: "r280", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/r280", baseBranch: "main" }, local: { path: repo }, roles: ["backend-developer"] } as any));
let n = 0;
const task = (data: Record<string, any> = {}, state = "RUNNING", playbook?: string): Task => {
  const ref = `KAN-28${++n}`;
  const t = createTask({ projectId: "r280", source: "jira", sourceId: `r280-${ref}`, sourceRef: ref, title: ref, kind: "assigned", state: state as any, data: { ticket: { key: ref, title: ref }, ...data } });
  db().prepare("UPDATE tasks SET worktree = ?, playbook = ? WHERE id = ?").run(repo, playbook ?? "dev-feature", t.id);
  return getTask(t.id)!;
};
let writerCalls = 0;
const runner: Runner = { async run(r: any) {
  if (r.agent === "report-writer") writerCalls++;
  return { ok: true, text: "{}", data: r.agent === "report-writer" ? { summary: "Refund limits", asked: "x", outcome: "y", changes: [], flow: { nodes: [], edges: [] }, followUps: [] } : {}, tokensIn: 1, tokensOut: 1, costUsd: 0, model: "m" } as any;
} };
const ctxOf = (t: Task, settings = S()): StepCtx => {
  const ctx = { task: t, project: getProject(t.project_id)!, settings, runner: runner as any, params: {}, usage: { tokensIn: 0, tokensOut: 0, cost: 0, agents: [] },
    save: (p: any) => { ctx.task = { ...ctx.task, data: { ...ctx.task.data, ...p } }; db().prepare("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(ctx.task.data), ctx.task.id); return ctx.task; } } as any as StepCtx;
  ctx.agent = makeAgentCaller(() => ctx);
  return ctx;
};

test("2.8: every dev playbook takes the screenshots and the report right before the PR question", () => {
  for (const pb of ["dev-claude", "dev-lead", "dev-feature", "dev-small-change"]) {
    const names = getPlaybook(pb).steps.map((s) => s.name);
    assert.equal(names[names.indexOf("request_approval") - 1], "preview", pb);
  }
});

test("2.8: preview makes the report quietly before the question (it goes out WITH it), and the question shows it", async () => {
  sent.length = 0;
  const t = task({ finalChecks: { passed: true, head: "x", checks: ["CI Lint", "CI Tests"] } });
  const ctx = ctxOf(t);
  const r = await STEPS.preview(ctx);
  assert.equal(r.status, "ok", JSON.stringify(r));
  const d = getTask(t.id)!.data;
  assert.ok(d.ticketReport?.file && fs.existsSync(d.ticketReport.file), "the report file exists");
  assert.equal(sent.filter((m) => /report/.test(m.title)).length, 0, "no separate report message before the question");
  const msg = resultMessage(getTask(t.id)!);
  assert.match(msg, /📄 Report/);
  assert.match(msg, /Lint\/format\/type checks:\*\* ✅ passed in the final check \(2 checks/, "never 'none detected' when the final check ran them");
});

test("2.8: after the PR the report is re-rendered with the PR links – the writer is not called again", async () => {
  writerCalls = 0;
  const t = task();
  const ctx = ctxOf(t);
  await deliverTicketReport(ctx, "first", { quiet: true });
  assert.equal(writerCalls, 1);
  ctx.save({ pr: { number: 12, url: "https://github.com/acme/r280/pull/12" } });
  sent.length = 0;
  await deliverTicketReport(ctx, "after-pr");
  assert.equal(writerCalls, 1, "PR links alone never call the writer");
  assert.ok(sent.some((m) => /report/.test(m.title)), "the report after the PR is posted");
  assert.match(fs.readFileSync(getTask(t.id)!.data.ticketReport.file.replace(/\.pdf$/, ".html"), "utf8"), /PR #12/);
  // what the writer reads changed → it is called again
  ctx.save({ plan: { summary: "a different plan" } });
  await deliverTicketReport(ctx, "changed", { quiet: true });
  assert.equal(writerCalls, 2);
});

test("2.8: the old order stays available – preview does nothing with previewBeforeApproval: false", async () => {
  const t = task();
  const r = await STEPS.preview(ctxOf(t, S((s) => { s.workflow.previewBeforeApproval = false; })));
  assert.equal(r.status, "ok");
  assert.match(String((r as any).note), /after your approval/);
  assert.equal(getTask(t.id)!.data.ticketReport, undefined);
});

test("2.8: the screenshot mode – live by default, your choice on the ticket or its lead, and 'skip screenshots' still means none", () => {
  assert.equal(screenshotsModeOf(task()), "live");
  assert.equal(screenshotsModeOf(task({ screenshotsMode: "test_data" })), "test_data");
  assert.equal(screenshotsModeOf(task({ screenshotsWaived: { by: "you", at: "now" } })), "skip");
  const lead = task({ screenshotsMode: "test_data" }, "RUNNING", "dev-claude");
  assert.equal(screenshotsModeOf(task({ leadId: lead.id })), "test_data", "a repository follows its ticket");
  assert.equal(screenshotsModeOf(task({ leadId: lead.id, screenshotsMode: "live" })), "live", "its own choice wins");
});

test("2.8: a pause for an expired AWS SSO sign-in continues by itself once 'aws sso login' was run – checked every few minutes", () => {
  _resetSsoChecks();
  let signedIn = false, probes = 0;
  setSsoProbe(() => { probes++; return signedIn; });
  const t = task({ blocked: { reason: "qa-login", why: "sso expired", ssoProfile: "nue-dev", at: new Date().toISOString() } }, "RUNNING");
  transition(t.id, "PAUSED", "waiting for the sign-in");
  const t0 = Date.now();
  assert.equal(ssoSignedInAgain(getTask(t.id)!, t0), undefined);
  assert.equal(ssoSignedInAgain(getTask(t.id)!, t0 + 1000), undefined, "not asked again within the window");
  assert.equal(probes, 1);
  signedIn = true;
  const resumed = resumeWhenCleared("tick", t0 + SSO_RECHECK_MS + 1);
  assert.ok(resumed.some((r) => r.id === t.id), "resumed by itself");
  assert.equal(getTask(t.id)!.state, "QUEUED");
  assert.ok(sent.some((m) => /AWS sign-in \(nue-dev\) works again/.test(m.title)));
  setSsoProbe(() => false);
});

test("2.8: a failed screenshot refresh on an open PR is never silent – it asks for the sign-in or says why", () => {
  const src = fs.readFileSync(new URL("../../src/engine/screenshots.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf('audit("service", "screenshots.refresh_failed"'), src.indexOf('audit("service", "screenshots.pr_updated"'));
  assert.match(block, /askForLogin\(ctx\.project, login, ref/);
  assert.match(block, /could not be refreshed/);
  assert.match(block, /use test data for the screenshots/);
});

void sh;
