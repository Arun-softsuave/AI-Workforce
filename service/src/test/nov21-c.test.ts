import { makeRepo, sh, testHome } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { db } from "../core/db.js";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, transition, updateTask, mergeData, type Task } from "../engine/tasks.js";
import { MockRunner, setRunner } from "../agents/runner.js";
import { STEPS } from "../engine/steps.js";
import { buildStepCtx, pause, waitOf } from "../engine/stepRun.js";
import { getPlaybook } from "../engine/playbooks.js";
import { latestApproval } from "../approvals/approvals.js";
import { clients } from "../connectors/registry.js";
import { scoreFrames, significantWords, framesNamedFor, figmaFrameIndex, type FigmaFrameRef } from "../connectors/docs.js";
import { judgeExistingWork, existingVerdict, existingWorkBlock } from "../engine/steps/existingWork.js";
import { findDesignFrames, chooseFrame, FRAME_QUESTION, NO_FRAME_OPTION } from "../engine/figmaMatch.js";
import { framePointer, framePointerLine, parseFramePointers, itemFramePointers, forgetVersions, type FetchLike } from "../knowledge/figma.js";
import { designCheck } from "../engine/steps/design_check.js";
import { readDoc } from "../knowledge/designDoc.js";
import { checkDesign } from "../engine/ready.js";
import { handleChatMessage } from "../intake/teamsIntent.js";
import { main } from "../cli/main.js";
import type { Screenshots } from "../engine/screenshots.js";

// 21 Nov (Phase C): on three real tickets work that already existed was planned and built again, and the design check
// was skipped on all 7 parts (no project design file, no Figma links, frames found only by the ticket key, no frame
// pointer written). Behaviour tests: the existing-work check before planning, frame matching and pointers, the design
// check as a gate, and the project's design file.

const S = (): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings;
  s.notifications = { ...s.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" };
  return s;
};
saveSettings(S());
const { repo: apiRepo } = makeRepo("c-api");
const { repo: webRepo } = makeRepo("c-web");
upsertProject(normaliseProject({ id: "c-api", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/c-api", baseBranch: "main" }, local: { path: apiRepo }, roles: ["backend-developer"] }));
upsertProject(normaliseProject({ id: "c-web", jira: { site: "x.atlassian.net", keys: ["WEB"] }, github: { repo: "acme/c-web", baseBranch: "main" }, local: { path: webRepo }, roles: ["frontend-developer"] }));
const connect = (provider: string) => db().prepare("INSERT OR REPLACE INTO connections (provider, account, status, meta, updated_at) VALUES (?, 'me', 'connected', '{}', datetime())").run(provider);

let n = 0;
const ticket = (o: { project?: string; description?: string; title?: string; playbook?: string; data?: Record<string, any> } = {}): Task => {
  const ref = `${o.project === "c-web" ? "WEB" : "KAN"}-${3100 + ++n}`;
  const t = createTask({ projectId: o.project ?? "c-api", source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: o.title ?? ref, kind: "assigned", state: "RUNNING",
    data: { ticket: { key: ref, title: o.title ?? ref, description: o.description ?? "" }, ...(o.data ?? {}) } });
  updateTask(t.id, { playbook: o.playbook ?? "dev-feature" });
  return getTask(t.id)!;
};
const ctxFor = (t: Task, runner: MockRunner) => buildStepCtx({ task: getTask(t.id)!, project: getProject(t.project_id)!, settings: loadSettings(), runner });
const REFUND = "Refunds\n\nAcceptance criteria:\n- A payment can be refunded through the API\n- The refund is logged with its reason\n";

// ------------------------------------------------------------------ C1: the existing-work check

test("C1: evidence-less or made-up claims are dropped (downgraded to missing); the verdict is worked out in code", () => {
  const exists = (f: string) => ["src/app.ts", "src/services/refund.ts"].includes(f);
  const j = judgeExistingWork({ criteria: [
    { criterion: "Refund endpoint", status: "done", evidence: [{ file: "src/app.ts", line: 3, why: "POST /payments/:id/refund" }] },
    { criterion: "Logged", status: "done", evidence: [] },                                              // no evidence
    { criterion: "Emails", status: "partly", evidence: [{ file: "src/mail.ts", line: 4, why: "made up" }] }, // file not there
    { criterion: "Limits", status: "done", evidence: [{ file: "src/services/refund.ts", line: 0, why: "no line" }] },
  ], similar: [{ name: "refund()", file: "src/services/refund.ts", why: "does the refund" }, { name: "ghost", file: "src/nothing.ts", why: "" }] }, exists);
  assert.deepEqual(j.criteria.map((c) => c.status), ["done", "missing", "missing", "missing"]);
  assert.equal(j.dropped, 3);
  assert.equal(j.verdict, "partly");
  assert.deepEqual(j.similar.map((s) => s.name), ["refund()"]);
  assert.equal(existingVerdict(["done", "done"]), "done");
  assert.equal(existingVerdict(["missing", "missing"]), "missing");
  assert.equal(existingVerdict([]), "missing");
});

test("C1: everything already built → it waits for you with the evidence and three replies; nothing is planned or built", async () => {
  const t = ticket({ description: REFUND });
  // the work was merged before: a commit that names the key is strong evidence
  fs.appendFileSync(path.join(apiRepo, "src", "services", "refund.ts"), "// logs the reason\n");
  sh(apiRepo, "commit", "-qam", `${t.source_ref}: log refund reasons`);
  sh(apiRepo, "push", "-q", "origin", "main");
  const runner = new MockRunner({ "existing-work": () => ({ summary: "built", criteria: [
    { criterion: "A payment can be refunded through the API", status: "done", evidence: [{ file: "src/app.ts", line: 3, why: "the refund route" }] },
    { criterion: "The refund is logged with its reason", status: "done", evidence: [{ file: "src/services/refund.ts", line: 5, why: "logs the reason" }] },
  ], similar: [] }) });
  const r = await STEPS.existing_work(ctxFor(t, runner));
  assert.equal(r.status, "await_approval");
  const a = latestApproval(t.id)!;
  assert.equal(a.action, "confirm_existing");
  assert.equal(a.state, "pending", "never decided for you");
  const call = runner.calls.find((c) => c.agent === "existing-work")!;
  assert.match(call.prompt, /merged work is strong evidence/);
  assert.match(call.prompt, new RegExp(`${t.source_ref}: log refund reasons|commit\\(s\\) naming ${t.source_ref}`));
  assert.equal(call.cwd, apiRepo, "the clean checkout on the base branch is read as it is (read-only tools)");
  assert.deepEqual(call.tools, ["Read", "Grep", "Glob"]);
  assert.equal(runner.calls.filter((c) => /planner|implementer|analyst/.test(c.agent)).length, 0, "no plan, no build");
  const note = db().prepare("SELECT title, body FROM notifications WHERE task_id=? AND kind='approval_needed' ORDER BY created_at DESC LIMIT 1").get(t.id) as any;
  assert.match(note.title, /already built/);
  assert.match(note.body, /src\/app\.ts:3/);
  assert.match(note.body, /src\/services\/refund\.ts:5/);
  assert.match(note.body, /close it/);
  assert.match(note.body, /add tests only/);
  assert.match(note.body, /build anyway/);
  // a re-run while it waits asks nothing new and costs nothing
  const again = await STEPS.existing_work(ctxFor(getTask(t.id)!, runner));
  assert.deepEqual(again, { status: "await_approval", approvalId: a.id });
  assert.equal(runner.calls.filter((c) => c.agent === "existing-work").length, 1);
});

test("C1: partly built → the requirements are the remaining criteria and the planners are told to plan ONLY those", async () => {
  const t = ticket({ description: REFUND });
  const runner = new MockRunner({ "existing-work": () => ({ summary: "half", criteria: [
    { criterion: "A payment can be refunded through the API", status: "done", evidence: [{ file: "src/app.ts", line: 3, why: "the refund route" }] },
    { criterion: "The refund is logged with its reason", status: "missing", evidence: [] },
  ], similar: [{ name: "refund()", file: "src/services/refund.ts", why: "calls the payment provider" }] }) });
  const r = await STEPS.existing_work(ctxFor(t, runner));
  assert.equal(r.status, "ok");
  assert.match((r as any).note, /1 of 2 criteria left/);
  let d = getTask(t.id)!.data;
  assert.equal(d.existingWork.verdict, "partly");
  assert.deepEqual(d.requirements.acceptanceCriteria, ["The refund is logged with its reason"]);
  // the context pack (and so the planner) says what is done and to plan only the rest, and what to reuse
  await STEPS.context_pack(ctxFor(getTask(t.id)!, runner));
  d = getTask(t.id)!.data;
  assert.match(d.contextPack, /Already done \(evidence from the code\)[\s\S]*src\/app\.ts:3/);
  assert.match(d.contextPack, /Plan ONLY the remaining criteria\n- The refund is logged with its reason/);
  assert.match(d.contextPack, /Reuse or extend these existing pieces \(or say why not\)\n- refund\(\)/);
  // the analyst's own criteria are narrowed the same way
  await STEPS.analyse(ctxFor(getTask(t.id)!, runner));
  assert.deepEqual(getTask(t.id)!.data.requirements.acceptanceCriteria, ["The refund is logged with its reason"]);
  await STEPS.plan(ctxFor(getTask(t.id)!, runner));
  assert.match(runner.calls.filter((c) => c.agent === "planner").at(-1)!.prompt, /Plan ONLY the remaining criteria/);
  // the code reviewer gets the reuse list through the design document's decisions
  assert.match(readDoc(t.id)!.sections["Decisions"], /Existing code to reuse or extend[\s\S]*refund\(\) \(src\/services\/refund\.ts\)/);
});

test("C1: not built yet → it goes on, with one line in the design document; items with a PR or adopting a branch are skipped without a model call", async () => {
  const t = ticket({ description: REFUND });
  const runner = new MockRunner();
  const r = await STEPS.existing_work(ctxFor(t, runner));
  assert.equal(r.status, "ok");
  assert.match(readDoc(t.id)!.sections["Decisions"], /Is this ticket already built\? → No/);
  assert.equal(getTask(t.id)!.data.existingWork.verdict, "missing");
  const withPr = ticket({ data: { pr: { repo: "acme/c-api", number: 7, url: "https://github.com/acme/c-api/pull/7" } } });
  const adopt = ticket({ data: { adopt: { branch: "feat/x" } } });
  const r2 = new MockRunner();
  assert.match((await STEPS.existing_work(ctxFor(withPr, r2)) as any).note, /already has a PR/);
  assert.match((await STEPS.existing_work(ctxFor(adopt, r2)) as any).note, /finishing a branch/);
  assert.equal(r2.calls.length, 0);
});

/** An "already built?" question waiting for a reply (the step ran and the item waits for approval). */
async function waitingExisting(): Promise<Task> {
  const t = ticket({ description: REFUND });
  const runner = new MockRunner({ "existing-work": () => ({ summary: "built", criteria: [
    { criterion: "A payment can be refunded through the API", status: "done", evidence: [{ file: "src/app.ts", line: 3, why: "route" }] },
  ], similar: [] }) });
  const r = await STEPS.existing_work(ctxFor(t, runner));
  assert.equal(r.status, "await_approval");
  transition(t.id, "AWAITING_APPROVAL", "test: asked");
  return getTask(t.id)!;
}

test("C1: \"close it\" posts the evidence on the Jira ticket, moves it to Done and ends the item – nothing is built", async () => {
  const posted: { key: string; text: string }[] = [];
  const moved: string[] = [];
  const realJira = clients.jira;
  clients.jira = () => ({ addComment: async (key: string, text: string) => { posted.push({ key, text }); }, moveTo: async (_k: string, status: string) => { moved.push(status); return { moved: true, status }; } }) as any;
  try {
    const t = await waitingExisting();
    const reply = await handleChatMessage(`close it ${t.source_ref}`, "owner");
    assert.match(reply, /Closing/);
    assert.equal(latestApproval(t.id)!.state, "approved");
    assert.equal(getTask(t.id)!.state, "QUEUED");
    const runner = new MockRunner();
    const r = await STEPS.existing_work(ctxFor(getTask(t.id)!, runner));
    assert.equal(r.status, "done");
    assert.equal(posted[0].key, t.source_ref);
    assert.match(posted[0].text, /src\/app\.ts:3/);
    assert.deepEqual(moved, ["Done"]);
    assert.equal(runner.calls.length, 0);
  } finally { clients.jira = realJira; }
});

test("C1: a bare \"approve\" never closes the ticket – it asks once more which of the three you meant", async () => {
  const posted: string[] = [];
  const realJira = clients.jira;
  clients.jira = () => ({ addComment: async (key: string) => { posted.push(key); }, moveTo: async () => { posted.push("moved"); return { moved: true, status: "Done" }; } }) as any;
  try {
    const t = await waitingExisting();
    const first = latestApproval(t.id)!;
    // the dashboard's / Teams' plain Approve (no choice given)
    const { decideAndApply } = await import("../engine/engine.js");
    const res = await decideAndApply(t.source_ref!, "approved", "owner", "dashboard");
    assert.ok(res.ok, res.message);
    assert.doesNotMatch(res.message, /Closing/);
    assert.match(res.message, /pick 1, 2 or 3/);
    assert.equal(latestApproval(t.id)!.state, "approved");
    const runner = new MockRunner();
    const r = await STEPS.existing_work(ctxFor(getTask(t.id)!, runner));
    assert.equal(r.status, "await_approval");
    const again = latestApproval(t.id)!;
    assert.notEqual(again.id, first.id);
    assert.equal(again.state, "pending");
    assert.equal(again.action, "confirm_existing");
    assert.deepEqual(posted, [], "nothing posted or moved in Jira");
    assert.equal(runner.calls.length, 0);
  } finally { clients.jira = realJira; }
});

test("C1: \"add tests only\" continues with tests that prove the existing behaviour; \"build anyway\" continues as usual", async () => {
  const a = await waitingExisting();
  assert.match(await handleChatMessage(`add tests only ${a.source_ref}`, "owner"), /only tests/);
  const runner = new MockRunner();
  assert.equal((await STEPS.existing_work(ctxFor(getTask(a.id)!, runner))).status, "ok");
  const ra = getTask(a.id)!.data;
  assert.equal(ra.existingWork.choice, "tests");
  assert.match(ra.requirements.requirements[0], /^Add tests proving the existing behaviour for: A payment can be refunded/);
  assert.match(existingWorkBlock(getTask(a.id)!), /add tests ONLY/);

  const b = await waitingExisting();
  // numbered reply with the key: 3 = build anyway
  assert.match(await handleChatMessage(`${b.source_ref} 3`, "owner"), /anyway/);
  assert.equal((await STEPS.existing_work(ctxFor(getTask(b.id)!, runner))).status, "ok");
  assert.equal(getTask(b.id)!.data.existingWork.choice, "build");
  assert.equal(runner.calls.length, 0, "the decision is applied without another model call");
});

test("C1: the playbooks check existing work first", () => {
  for (const id of ["dev-lead", "dev-feature", "dev-small-change"]) assert.equal(getPlaybook(id).steps[0].name, "existing_work", id);
  assert.notEqual(getPlaybook("dev-part").steps[0].name, "existing_work", "a part relies on its lead's check");
});

// ------------------------------------------------------------------ C2: frames, pointers, the gate

const FILE = "FileKeyAbc123";
/** A design file: a page with a section of chat frames, an archived page, and an unrelated frame. */
function fakeFile(): (url: string) => Promise<any> {
  return async (url: string) => {
    if (/\/nodes\?/.test(url)) return { nodes: { "5:1": { document: { id: "5:1", type: "SECTION", name: "Messages", children: [
      { id: "5:2", type: "FRAME", name: "Reply chips – quick replies" },
      { id: "5:3", type: "FRAME", name: "Message list" },
    ] } } } };
    return { document: { children: [
      { name: "App", children: [{ id: "5:1", type: "SECTION", name: "Messages" }, { id: "6:1", type: "FRAME", name: "Settings – profile" }] },
      { name: "Archive", children: [{ id: "9:9", type: "FRAME", name: "Reply chips old" }] },
    ] } };
  };
}

test("C2: frames are scored by the words their names share with the ticket; the key still wins; archived pages are ignored", async () => {
  const index = await figmaFrameIndex(FILE, fakeFile());
  assert.deepEqual(index.map((x) => x.id).sort(), ["5:1", "5:2", "5:3", "6:1"]);
  const best = scoreFrames(index, "Show quick reply chips under each message");
  assert.equal(best[0].id, "5:2");
  assert.ok(best[0].shared.includes("chip") && best[0].shared.includes("reply"));
  assert.ok(!best.some((x) => x.id === "6:1"), "a frame that shares nothing is not a candidate");
  assert.ok(!significantWords("Add the new UI to the page").size, "filler and short words do not count");
  const keyed: FigmaFrameRef[] = [...index, { id: "7:1", name: "KAN-77 · Reply chips", page: "App", path: "App › KAN-77 · Reply chips", type: "FRAME", ancestors: [] }];
  assert.deepEqual(framesNamedFor(keyed, "KAN-77").map((x) => x.id), ["7:1"]);
  assert.deepEqual(framesNamedFor(keyed, "KAN-7"), [], "a whole key only");
});

test("C2: a confident match writes a parseable frame pointer, and the design check no longer skips for a missing frame", async () => {
  connect("figma");
  upsertProject({ ...getProject("c-web")!, figma: { fileKeys: [FILE] } });
  const t = ticket({ project: "c-web", title: "Quick reply chips", description: "Show quick reply chips under each message." });
  const runner = new MockRunner({ "design-matcher": () => ({ nodeId: "5:2", confidence: 0.86, why: "the chips frame" }) });
  const r = await findDesignFrames(ctxFor(t, runner), [getProject("c-web")!], { http: fakeFile() });
  assert.equal(r, undefined);
  const d = getTask(t.id)!.data;
  assert.equal(d.framePointers.length, 1);
  const parsed = parseFramePointers(d.framePointers[0]);
  assert.equal(parsed[0].nodeId, "5:2");
  assert.equal(parsed[0].fileKey, FILE);
  assert.equal(itemFramePointers(getTask(t.id)!).length, 1);
  const call = runner.calls.find((c) => c.agent === "design-matcher")!;
  assert.equal(call.tier, "small");
  assert.match(call.prompt, /5:2 \| App › Messages › Reply chips/);
  const dc = await designCheck(ctxFor(getTask(t.id)!, runner), { isFrontend: () => false });
  assert.doesNotMatch((dc as any).note, /no Figma frame/);
  assert.match((dc as any).note, /not a web frontend/);
});

test("C2: an unsure match asks ONE question with the candidate frames and a no-frame option; the answer saves the pointer", async () => {
  connect("figma");
  upsertProject({ ...getProject("c-web")!, figma: { fileKeys: [FILE] } });
  const t = ticket({ project: "c-web", title: "Reply chips", description: "Show reply chips under the message." });
  const runner = new MockRunner({ "design-matcher": () => ({ nodeId: "5:2", confidence: 0.4, why: "maybe" }) });
  const r = await findDesignFrames(ctxFor(t, runner), [getProject("c-web")!], { http: fakeFile() });
  assert.equal(r?.status, "need_info");
  const q = (r as any).questions;
  assert.equal(q.length, 1);
  assert.equal(q[0].question, FRAME_QUESTION);
  assert.match(q[0].options[0], /Reply chips – quick replies – https:\/\/www\.figma\.com\/design\/FileKeyAbc123\/\?node-id=5-2/);
  assert.equal(q[0].options.at(-1), NO_FRAME_OPTION);
  assert.ok(q[0].options.length >= 3 && q[0].options.length <= 4);
  assert.equal(getTask(t.id)!.data.framePointers, undefined, "nothing is written while unsure");
  // you pick the first frame: the step runs again and saves it
  mergeData(t.id, { clarifications: [{ questions: [FRAME_QUESTION], answer: `${FRAME_QUESTION} → ${q[0].options[0]}`, by: "owner" }] });
  const again = await findDesignFrames(ctxFor(getTask(t.id)!, runner), [getProject("c-web")!], { http: fakeFile() });
  assert.equal(again, undefined);
  assert.equal(itemFramePointers(getTask(t.id)!)[0].nodeId, "5:2");
  // chooseFrame is the single decision point (auto mode later): confident → pointer, unsure → ask
  const cands = [{ name: "A", page: "P", path: "P › A", nodeId: "1:2", fileKey: FILE, link: "x" }];
  assert.ok("pointer" in chooseFrame(cands, { nodeId: "1:2", confidence: 0.7 }));
  assert.ok("ask" in chooseFrame(cands, { nodeId: "1:2", confidence: 0.69 }));
});

// ---- the design check as a gate (fake Figma and screenshots, as in the W5 tests)

function fakeFigmaDeps() {
  const res = (body: any, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => new TextEncoder().encode("PNG").buffer });
  const doc = { id: "1:2", name: "Chat / Reply chips", type: "FRAME", absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 48 }, children: [] };
  const fetch: FetchLike = async (url) => {
    if (url.startsWith("https://img.example/")) return res("PNG");
    const u = new URL(url);
    if (/\/variables\/local$/.test(u.pathname)) return res({}, 403);
    if (/^\/v1\/images\//.test(u.pathname)) return res({ images: { [u.searchParams.get("ids")!]: "https://img.example/1.png" } });
    if (/\/nodes$/.test(u.pathname)) return res({ nodes: { [u.searchParams.get("ids")!]: { document: doc } } });
    if (/^\/v1\/files\/[^/]+$/.test(u.pathname)) return res({ name: "App", version: "100" });
    return res({}, 404);
  };
  return { fetch, token: () => "figd_test", cacheDir: path.join(testHome, `figma-${Math.random().toString(36).slice(2)}`) };
}
function fakeShots(): Screenshots {
  const dir = fs.mkdtempSync(path.join(testHome, "shots-"));
  const desktop = path.join(dir, "chat-desktop.png"), mobile = path.join(dir, "chat-mobile.png");
  fs.writeFileSync(desktop, "PNG"); fs.writeFileSync(mobile, "PNG");
  return { taken: true, pages: [{ name: "chat", route: "/chat", state: "filled", desktop, mobile }], problems: [], dir, at: new Date().toISOString() };
}

test("C2: a blocker left after the fix rounds pauses for you; \"accept design\" goes on (listed for the PR), \"fix design\" runs again", async () => {
  forgetVersions();
  const t = ticket({ project: "c-web", data: { framePointers: [framePointerLine(framePointer("Chat / Reply chips", "1:2", FILE))] } });
  const wt = path.join(path.dirname(webRepo), `wt-${t.source_ref}`);
  sh(webRepo, "worktree", "add", "-q", "-b", `feat/${t.source_ref}`, wt);
  updateTask(t.id, { worktree: wt, branch: `feat/${t.source_ref}` });
  mergeData(t.id, { baseSha: sh(webRepo, "rev-parse", "HEAD") });
  const runner = new MockRunner({ "design-check": () => ({ differences: [{ area: "Reply chips", expected: "3 chips", actual: "no chips", severity: "blocker" }], summary: "" }) });
  setRunner(runner);
  const deps = { figma: fakeFigmaDeps(), capture: async () => fakeShots(), isFrontend: () => true };
  const r = await designCheck(ctxFor(getTask(t.id)!, runner), deps);
  assert.equal(r.status, "pause");
  assert.equal((r as any).waitsFor, "user");
  assert.match((r as any).reason, /Reply chips: expected 3 chips, the app shows no chips/);
  assert.match((r as any).reason, new RegExp(`fix design ${t.source_ref}[\\s\\S]*accept design ${t.source_ref}`));
  assert.equal(runner.calls.filter((c) => c.agent === "implementer").length, 2, "the fix rounds ran first");
  await pause(getTask(t.id)!, (r as any).reason, waitOf(r));
  assert.equal(getTask(t.id)!.state, "PAUSED");

  // "fix design": resumed for another check with fresh fix rounds
  assert.match(await handleChatMessage(`fix design ${t.source_ref}`, "owner"), /another design fix round/);
  assert.equal(getTask(t.id)!.state, "QUEUED");
  const again = await designCheck(ctxFor(getTask(t.id)!, runner), deps);
  assert.equal(again.status, "pause");
  assert.equal(runner.calls.filter((c) => c.agent === "implementer").length, 4);
  await pause(getTask(t.id)!, (again as any).reason, waitOf(again));

  // "accept design": goes on; the difference stays listed for the approver / PR
  assert.match(await handleChatMessage(`accept design ${t.source_ref}`, "owner"), /listed in the PR/);
  const checks = runner.calls.length;
  const ok = await designCheck(ctxFor(getTask(t.id)!, runner), deps);
  assert.equal(ok.status, "ok");
  assert.match((ok as any).note, /accepted by owner/);
  assert.equal(runner.calls.length, checks, "no new check after you accepted");
  assert.ok(getTask(t.id)!.data.unresolvedIssues.some((x: any) => x.reviewer === "design" && x.severity === "blocker"));
});

// ---- the project's design file

test("C2: `aiw project set --figma` stores de-duplicated file keys; Teams \"design file for <project> is <link>\" too", async () => {
  upsertProject({ ...getProject("c-web")!, figma: undefined });
  const log = console.log; console.log = () => {};
  try {
    assert.equal(await main(["project", "set", "c-web", "--figma", "https://www.figma.com/design/AbCdEfGhIj12/App?node-id=1-2,AbCdEfGhIj12,ZyXwVuTsRq98"]), 0);
    assert.deepEqual(getProject("c-web")!.figma?.fileKeys, ["AbCdEfGhIj12", "ZyXwVuTsRq98"]);
    assert.equal(await main(["project", "set", "c-web", "--figma", "AbCdEfGhIj12"]), 0);
    assert.deepEqual(getProject("c-web")!.figma?.fileKeys, ["AbCdEfGhIj12", "ZyXwVuTsRq98"], "kept once");
    assert.equal(await main(["project", "set", "c-web", "--figma", "not a link"]), 1);
  } finally { console.log = log; }
  const reply = await handleChatMessage("design file for c-web is https://www.figma.com/file/QwErTyUiOp34/Old", "owner");
  assert.match(reply, /Design file set for c-web/);
  assert.deepEqual(getProject("c-web")!.figma?.fileKeys, ["AbCdEfGhIj12", "ZyXwVuTsRq98", "QwErTyUiOp34"]);
});

test("C2: the ready check warns for a frontend without a design file while Figma is connected", async () => {
  connect("figma");
  upsertProject({ ...getProject("c-web")!, figma: undefined });
  const warn = await checkDesign(getProject("c-web")!);
  assert.equal(warn[0].state, "warn");
  assert.equal(warn[0].fix, "aiw project set c-web --figma <figma file link>");
  upsertProject({ ...getProject("c-web")!, figma: { fileKeys: [FILE] } });
  assert.equal((await checkDesign(getProject("c-web")!))[0].state, "ok");
  assert.deepEqual(await checkDesign(getProject("c-api")!), [], "not a frontend");
});
