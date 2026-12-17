import { makeRepo, sh, testHome } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, updateTask, type Task } from "../engine/tasks.js";
import { MockRunner, setRunner } from "../agents/runner.js";
import { AGENTS } from "../agents/catalog.js";
import { STEPS } from "../engine/steps.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { getPlaybook } from "../engine/playbooks.js";
import type { Route } from "../engine/contractScan.js";
import { parseProbeLines } from "../engine/viewports.js";
import type { Screenshots } from "../engine/screenshots.js";
import {
  backendPairing, parseLiveLog, judgeChecks, routeProblem, apiMatcher, liveChecksFor, liveEvidence, liveVerifyStep, LIVE_HELPER,
  type BackendSurface,
} from "../engine/steps/liveVerify.js";
import { designCheck, responsiveOf, responsiveDifferences, acceptanceTexts } from "../engine/steps/design_check.js";
import { sampleRepo } from "./sampleApp.js";

// 1.3 F3: the frontend change is verified live against the backend it really meets (both branches), the verdict is
// read from the helper's log lines by code, and the design check runs a responsive pass even with no Figma frame.

const S = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), profile: { ...DEFAULT_SETTINGS.profile, name: "Owner" }, models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);
saveSettings(S());

const add = (id: string, dir: string, over: Record<string, any> = {}) => {
  upsertProject(normaliseProject({ id, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: dir }, roles: ["developer"], ...over }));
  return getProject(id)!;
};
const web = makeRepo("f3-web").repo;
fs.writeFileSync(path.join(web, "package.json"), JSON.stringify({ name: "f3-web", scripts: { dev: "vite" }, devDependencies: { "@playwright/test": "1.0.0" } }));
sh(web, "add", "-A"); sh(web, "commit", "-q", "-m", "web");
const api = sampleRepo("backend", "f3-api").repo;
const fe = add("f3-web", web, { group: "f3", roles: ["frontend-developer"] });
const be = add("f3-api", api, { group: "f3", roles: ["backend-developer"] });
const lone = add("f3-lone", makeRepo("f3-lone").repo, { roles: ["frontend-developer"] });

let n = 0;
const ticket = (projectId: string, data: Record<string, any> = {}, over: Partial<Task> = {}): Task => {
  const key = `F3-${++n}`;
  const t = createTask({ projectId, source: "jira", sourceId: `id-${key}-${projectId}`, sourceRef: `${key}@${projectId}`, title: "Edit a fact with a reason", kind: "assigned", state: "RUNNING" as any, data: { ticket: { key }, ...data } });
  if (Object.keys(over).length) updateTask(t.id, over as any);
  return getTask(t.id)!;
};

// ------------------------------------------------------------------ the backend pairing, in its order

test("backendPairing: the backendOf-matched part first, then a related ticket, then this ticket's PR, then the base branch", async () => {
  const head = sh(api, "rev-parse", "HEAD");
  // a two-repository ticket: its backend part (never "the first other part" – an unrelated repository part is ignored)
  const lead = ticket("f3-web", {}, { playbook: "dev-lead" } as any);
  const other = createTask({ projectId: "f3-lone", source: "jira", sourceRef: "x@lone", kind: "part", data: { leadId: lead.id } });
  updateTask(other.id, { worktree: web });
  const bePart = createTask({ projectId: "f3-api", source: "jira", sourceRef: "x@api", kind: "part", data: { leadId: lead.id, baseSha: head } });
  updateTask(bePart.id, { worktree: api, branch: "feature/x" });
  const fePart = createTask({ projectId: "f3-web", source: "jira", sourceRef: "x@web", kind: "part", data: { leadId: lead.id } });
  const none = { related: () => [], ticketPrs: async () => [], baseSha: () => "base000" };
  const p1 = await backendPairing(getTask(fePart.id)!, fe, none);
  assert.equal(p1?.how, "part");
  assert.equal(p1?.backend.id, "f3-api");
  assert.equal(p1?.sha, head);

  // one-repository frontend ticket: the related ticket in the backend repository (its folder, else its PR head)
  const single = ticket("f3-web");
  const hit = { id: "r1", ref: "F3-99@f3-api", key: "F3-99", projectId: "f3-api", state: "PR_OPEN", owner: "me", why: ["same epic"] };
  const p2 = await backendPairing(single, fe, { ...none, related: () => [{ ...hit, worktree: api }] });
  assert.deepEqual([p2?.how, p2?.sha], ["related", head]);
  const p3 = await backendPairing(single, fe, { ...none, related: () => [{ ...hit, pr: { number: 12 } }], prHead: (_b, num) => `pr-head-${num}` });
  assert.deepEqual([p3?.how, p3?.sha], ["related", "pr-head-12"]);
  assert.match(p3!.note, /F3-99@f3-api.*PR #12/);
  // a related ticket in ANOTHER repository does not count
  const p4 = await backendPairing(single, fe, { ...none, related: () => [{ ...hit, projectId: "f3-lone", worktree: web }] });
  assert.equal(p4?.how, "base");

  // this ticket's own PR in the backend repository
  const p5 = await backendPairing(single, fe, { ...none, ticketPrs: async () => [{ project: be, repo: "acme/f3-api", num: 7 }], prHead: (_b, num) => `own-pr-${num}` });
  assert.deepEqual([p5?.how, p5?.sha], ["ticket_pr", "own-pr-7"]);
  // else the base branch
  const p6 = await backendPairing(single, fe, none);
  assert.deepEqual([p6?.how, p6?.sha], ["base", "base000"]);
  // no backend paired with the frontend: nothing
  assert.equal(await backendPairing(ticket("f3-lone"), lone, none), undefined);
});

// ------------------------------------------------------------------ the verdict from the log lines

const route = (method: string, p: string, line: number): Route => ({ method, path: p, file: "app/api/items.py", line, endLine: line + 8, framework: "fastapi", fields: [], fieldsKnown: false } as Route);
const PATCH = route("PATCH", "/items/{item_id}/facts/{field}", 10);
const ACTION = route("POST", "/items/{item_id}/correct", 40);
const GET_HISTORY = route("GET", "/items/{item_id}/history", 70);
const beSurface = (changed: Route[] = [ACTION]): BackendSurface => ({ label: "f3-api", routes: [PATCH, ACTION, GET_HISTORY], prefixes: ["/api"], changed });
const API = "http://127.0.0.1:58001/api";

test("live log: NET / READBACK / PAGEERROR lines are read per check; saves are checked against the backend's routes and its change", () => {
  const out = [
    "Running 4 tests using 1 worker",
    "NET GET http://127.0.0.1:58001/api/me 200",                                          // before any check: ignored
    "LIVE BEGIN C1",
    "NET PATCH http://127.0.0.1:58001/api/items/3/facts/budget 200",
    "READBACK ok 200 /api/items/3/history {\"expected\":\"qa-demo-reason\",\"answer\":\"...\"}",
    "LIVE PASS C1",
    "[chromium] › live.spec.ts:20:1 › C2 saves through the action",
    "LIVE BEGIN C2",
    "NET POST http://127.0.0.1:58001/api/items/3/correct 201",
    "NET GET http://localhost:3000/_next/data/x.json 200",
    "READBACK ok 200 /api/items/3/history {\"expected\":\"qa-demo-reason\"}",
    "LIVE PASS C2",
    "LIVE BEGIN C3",
    "NET PUT http://127.0.0.1:58001/api/widgets/9 200",
    "NET GET http://127.0.0.1:58001/api/items/3 500",
    "PAGEERROR TypeError: x is undefined",
    "LIVE FAIL C3 expect(locator).toBeVisible() failed",
    "LIVE BEGIN C4",
    "LIVE ALLOW C4 422",
    "NET POST http://127.0.0.1:58001/api/items/3/correct 422",
    "LIVE PASS C4",
  ].join("\n");
  const logs = parseLiveLog(out);
  assert.deepEqual(Object.keys(logs), ["C1", "C2", "C3", "C4"]);
  assert.deepEqual(logs.C1.net, [{ method: "PATCH", url: "http://127.0.0.1:58001/api/items/3/facts/budget", status: 200 }]);
  assert.equal(logs.C3.fail, "expect(locator).toBeVisible() failed");
  assert.deepEqual(logs.C4.allow, [422]);
  const wanted = ["edit a fact with a reason", "correct an assumption", "show the widget", "reject an empty reason"].map((criterion, i) => ({ id: `C${i + 1}`, criterion, path: `path ${i + 1}` }));
  wanted.push({ id: "C5", criterion: "never ran", path: "" });
  const checks = judgeChecks(logs, wanted, beSurface(), apiMatcher(API));
  // C1: saved through PATCH, but the backend's new logic is on the action route
  assert.equal(checks[0].ok, false);
  assert.match(checks[0].detail, /PATCH \/api\/items\/3\/facts\/budget is handled by PATCH \/items\/\{item_id\}\/facts\/\{field\} \(f3-api:app\/api\/items\.py:10\), but the backend change is on POST \/items\/\{item_id\}\/correct \(f3-api:app\/api\/items\.py:40\)/);
  // C2: the changed route, read back → passed, with its network evidence
  assert.equal(checks[1].ok, true, checks[1].detail);
  assert.match(checks[1].detail, /passed – POST \/api\/items\/3\/correct 201; read back \/api\/items\/3\/history/);
  assert.deepEqual(checks[1].net, [{ method: "POST", url: "/api/items/3/correct", status: 201 }], "API requests only");
  assert.equal(checks[1].readBack?.ok, true);
  // C3: no route for the save, an unexpected 500, a browser error and the failed step – all quoted
  assert.equal(checks[2].ok, false);
  assert.match(checks[2].detail, /PUT \/api\/widgets\/9 matches no route of f3-api/);
  assert.match(checks[2].detail, /GET \/api\/items\/3 500 \(not expected\)/);
  assert.match(checks[2].detail, /browser error: TypeError/);
  assert.match(checks[2].detail, /the browser steps failed: expect/);
  // C4: an error answer the check expects is fine
  assert.equal(checks[3].ok, true, checks[3].detail);
  // C5: never ran
  assert.match(checks[4].detail, /did not run/);
  // without a backend change, PATCH is a valid save; an unknown backend makes no route claim
  assert.equal(routeProblem({ method: "PATCH", url: `${API}/items/3/facts/budget`, status: 200 }, beSurface([])), undefined);
  assert.equal(routeProblem({ method: "PUT", url: `${API}/widgets/9`, status: 200 }, { label: "x", routes: [], prefixes: [], changed: [] }), undefined);
  assert.match(routeProblem({ method: "DELETE", url: `${API}/items/3/correct`, status: 200 }, beSurface([]))!, /the backend has only POST \/items\/\{item_id\}\/correct/);
});

test("live log: a read-back that does not show the change, or a save with no read-back, is not ok", () => {
  const rb = parseLiveLog([
    "LIVE BEGIN C1",
    "NET POST http://127.0.0.1:58001/api/items/3/correct 200",
    "READBACK fail 200 /api/items/3/history {\"expected\":\"qa-demo-reason\",\"answer\":\"[]\"}",
    "LIVE PASS C1",
    "LIVE BEGIN C2",
    "NET POST http://127.0.0.1:58001/api/items/3/correct 200",
    "LIVE PASS C2",
  ].join("\n"));
  const [a, b] = judgeChecks(rb, [{ id: "C1", criterion: "history row written", path: "p" }, { id: "C2", criterion: "saved", path: "p" }], beSurface(), apiMatcher(API));
  assert.equal(a.ok, false);
  assert.match(a.detail, /read-back \/api\/items\/3\/history does not show the change \(200: \{"expected":"qa-demo-reason","answer":"\[\]"\}\)/);
  assert.equal(a.readBack?.ok, false);
  assert.equal(b.ok, false);
  assert.match(b.detail, /saved \(POST \/api\/items\/3\/correct 200\) but nothing was read back/);
  // as evidence for the criteria: live, not ok
  const ev = liveEvidence({ ran: true, ok: false, checks: [a, b], at: "" });
  assert.deepEqual(ev.map((e) => [e.criterion, e.evidence.kind, e.evidence.ok]), [["history row written", "live", false], ["saved", "live", false]]);
});

test("the live helper logs what the code reads, and the checks come from the plan's criteriaMap (else the criteria)", () => {
  for (const s of ['"NET " + q.method()', '"READBACK " + (ok ? "ok" : "fail")', '"PAGEERROR "', '"LIVE BEGIN " + id', '"LIVE PASS " + id', '"LIVE FAIL " + id', '"LIVE ALLOW " + id']) assert.ok(LIVE_HELPER.includes(s), s);
  assert.doesNotMatch(LIVE_HELPER, /\$\{/, "plain string building – nothing is interpolated when the file is written");
  const mapped = liveChecksFor({ data: { plan: { criteriaMap: [{ criterion: "edit with a reason", tests: ["t1"], live: "open item → Edit → type reason → Save", edgeCases: [] }, { criterion: "money is exact", tests: ["t2"], live: null, edgeCases: [] }] } } });
  assert.deepEqual(mapped, [{ id: "C1", criterion: "edit with a reason", path: "open item → Edit → type reason → Save" }]);
  const derived = liveChecksFor({ data: { requirements: { acceptanceCriteria: ["a", "b"] } } });
  assert.deepEqual(derived.map((c) => [c.id, c.path]), [["C1", ""], ["C2", ""]]);
  assert.ok(AGENTS["e2e-verifier"], "the agent is registered");
  assert.ok(typeof (STEPS as any).live_verify === "function", "the step is registered");
  for (const pb of ["dev-feature", "dev-small-change", "dev-lead"]) {
    const steps = getPlaybook(pb).steps.map((s) => s.name);
    assert.ok(steps.includes("live_verify"), pb);
    assert.ok(steps.indexOf("live_verify") < steps.indexOf("request_approval"), `${pb}: before the PR approval`);
  }
});

// ------------------------------------------------------------------ the live stack cannot start

test("a live stack that cannot start: liveVerify.ok=false with the classified cause, no check, criteria not proven by it", async () => {
  const runner = new MockRunner();
  setRunner(runner);
  const t = ticket("f3-web", { plan: { criteriaMap: [{ criterion: "edit with a reason", tests: [], live: "open → Edit → Save", edgeCases: [] }] } }, { worktree: web } as any);
  const ctx = buildStepCtx({ task: t, project: fe, settings: loadSettings(), runner, params: {} });
  const r = await liveVerifyStep(ctx, {
    isWebApp: () => true,
    pairing: async () => ({ backend: be, sha: "abc1234def", how: "base", note: "f3-api base branch (main)" }),
    stack: async () => ({ reason: "no login for the live local app: the sign-in was refused", cause: "throttled", evidence: "TooManyRequestsException: Rate exceeded" }),
  });
  assert.equal(r.status, "ok");
  assert.match((r as any).note, /live check not run – .*criteria stay unverified/);
  const lv = getTask(t.id)!.data.liveVerify;
  assert.equal(lv.ran, false);
  assert.equal(lv.ok, false);
  assert.match(lv.cause, /could not start with f3-api base branch \(main\): no login.*throttling.*TooManyRequestsException/);
  assert.deepEqual(lv.pairing, { frontendSha: sh(web, "rev-parse", "HEAD"), backendProject: "f3-api", backendSha: "abc1234def", how: "base" });
  assert.deepEqual(lv.checks, []);
  assert.deepEqual(liveEvidence(lv), [], "nothing counts as live evidence");
  assert.equal(runner.calls.length, 0, "no agent ran");
  // not a web app → skipped (ok, nothing to verify live); no criterion → skipped
  const s1 = await liveVerifyStep(buildStepCtx({ task: ticket("f3-web", {}, { worktree: web } as any), project: fe, settings: loadSettings(), runner, params: {} }), { isWebApp: () => false });
  assert.match((s1 as any).note, /skipped – no web app/);
  const s2 = await liveVerifyStep(buildStepCtx({ task: ticket("f3-web", {}, { worktree: web } as any), project: fe, settings: loadSettings(), runner, params: {} }), { isWebApp: () => true });
  assert.match((s2 as any).note, /skipped – no acceptance criterion/);
});

// ------------------------------------------------------------------ responsive

const PROBES = [
  "CONTROLS desktop [\"Edit\",\"Save\",\"Search\"]",
  "CONTROLS tablet [\"Save\",\"Search\"]",
  "  CONTROLS phone [\"Save\",\"Search\"]",
  "OVERFLOW phone table.facts",
].join("\n");

test("responsive: a desktop control missing on tablet / phone and sideways overflow are blockers, quoting widths and breakpoints", () => {
  const dir = fs.mkdtempSync(path.join(testHome, "bp-"));
  fs.writeFileSync(path.join(dir, "tailwind.config.js"), "module.exports = { theme: { screens: { md: '768px', xl: '1280px' } } };\n");
  const r = responsiveOf(parseProbeLines(PROBES), { dir });
  assert.equal(r.ran, true);
  const missing = r.issues.filter((i) => i.kind === "missing_control");
  assert.deepEqual(missing.map((i) => i.view), ["tablet", "phone"]);
  assert.match(missing[0].detail, /"Edit" is on desktop \(1440px\) but not on tablet \(820px\) – hidden below a breakpoint \(xl 1280px in tailwind\.config\.js\)/);
  const over = r.issues.find((i) => i.kind === "overflow")!;
  assert.match(over.detail, /table\.facts is clipped or scrolls sideways on phone \(390px\)/);
  const diffs = responsiveDifferences(r);
  assert.equal(diffs.length, 3);
  assert.ok(diffs.every((d) => d.severity === "blocker" && d.area.startsWith("Responsive › ")));
  // a gap YOU accepted covers the missing Edit on small screens: no longer a blocker (still listed, marked accepted).
  // 3.7 (G-17): the lead's own plan risks no longer do (release370b.test.ts)
  const accept = acceptanceTexts({ gaps: [{ text: "The Edit button stays desktop-only below xl for now", accepted: true }] });
  const r2 = responsiveOf(parseProbeLines(PROBES), { dir, accept });
  assert.deepEqual(r2.issues.filter((i) => i.accepted).map((i) => i.view), ["tablet", "phone"]);
  assert.equal(responsiveDifferences(r2).length, 1, "only the overflow is left");
  // an accepted gap does the same; an unrelated risk does not
  assert.equal(responsiveDifferences(responsiveOf(parseProbeLines(PROBES), { accept: acceptanceTexts({ gaps: [{ text: "Edit is hidden on mobile", accepted: true }] }) })).length, 1);
  assert.equal(responsiveDifferences(responsiveOf(parseProbeLines(PROBES), { accept: acceptanceTexts({ plan: { risks: ["Database migration"] } }) })).length, 3);
  // no probe lines: not run
  assert.deepEqual(responsiveOf(undefined), { ran: false, issues: [] });
});

const shotsWith = (probes?: string): Screenshots => {
  const dir = fs.mkdtempSync(path.join(testHome, "shots-"));
  const files = Object.fromEntries(["desktop", "tablet", "mobile"].map((v) => { const f = path.join(dir, `items-${v}.png`); fs.writeFileSync(f, "PNG"); return [v, f]; }));
  return { taken: true, pages: [{ name: "items", route: "/items", state: "filled", desktop: files.desktop, mobile: files.mobile, ...({ tablet: files.tablet } as any) }], problems: [], dir, at: new Date().toISOString(), ...(probes ? { probes: parseProbeLines(probes) } : {}) };
};

test("design check with no Figma frame runs the responsive pass: blockers go to fix rounds and the same gate; clean probes pass with no tokens", async () => {
  const wt = makeRepo("f3-web-wt").repo;
  // clean: every control on every width, nothing overflows → passes, no model call
  let runner = new MockRunner();
  setRunner(runner);
  const clean = ticket("f3-web", {}, { worktree: wt } as any);
  const ok = await designCheck(buildStepCtx({ task: clean, project: fe, settings: loadSettings(), runner, params: {} }),
    { capture: async () => shotsWith("CONTROLS desktop [\"Save\"]\nCONTROLS tablet [\"Save\"]\nCONTROLS phone [\"Save\"]"), isFrontend: () => true });
  assert.equal(ok.status, "ok");
  assert.match((ok as any).note, /no Figma frame in the design document – responsive check passed/);
  assert.equal(runner.calls.length, 0);
  assert.deepEqual(getTask(clean.id)!.data.responsive, { ran: true, issues: [] });

  // blockers: the implementer gets them (fix rounds), then the design gate waits with "fix design / accept design"
  runner = new MockRunner();
  setRunner(runner);
  const bad = ticket("f3-web", {}, { worktree: wt } as any);
  const r = await designCheck(buildStepCtx({ task: bad, project: fe, settings: loadSettings(), runner, params: {} }), { capture: async () => shotsWith(PROBES), isFrontend: () => true });
  const fixes = runner.calls.filter((c) => c.agent === "implementer");
  assert.ok(fixes.length >= 1, "fix rounds ran");
  assert.match(fixes[0].prompt, /Make the layout work at every screen width/);
  assert.match(fixes[0].prompt, /Edit\\?" is on desktop \(1440px\) but not on tablet/);
  assert.equal(runner.calls.filter((c) => c.agent === "design-check").length, 0, "no Figma comparison");
  assert.equal(r.status, "pause");
  assert.match((r as any).reason, /still differ at tablet or phone width \(responsive check\)/);
  assert.match((r as any).reason, /fix design .*accept design/);
  const d = getTask(bad.id)!.data;
  assert.equal(d.responsive.ran, true);
  assert.equal(d.responsive.issues.length, 3);
  assert.ok(d.designGate.blockers.some((b: string) => /^Responsive › tablet/.test(b)));

  // pictures without probe lines (an older capture): skipped as before, no tokens
  runner = new MockRunner();
  setRunner(runner);
  const old = ticket("f3-web", {}, { worktree: wt } as any);
  const s = await designCheck(buildStepCtx({ task: old, project: fe, settings: loadSettings(), runner, params: {} }), { capture: async () => shotsWith(), isFrontend: () => true });
  assert.match((s as any).note, /skipped – no Figma frame in the design document \(responsive check: the pictures carry no layout probes\)/);
  assert.equal(runner.calls.length, 0);
});
