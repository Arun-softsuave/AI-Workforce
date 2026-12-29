import { makeRepo } from "./helpers.js";
import fs from "node:fs";
import path from "node:path";
import { webDir } from "../api/web.js";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { db, setMeta } from "../core/db.js";
import { DEFAULT_SETTINGS, saveSettings, upsertProject, normaliseProject } from "../core/config.js";
import { createTask, getTask, mergeData, transition, listTasks, type Task } from "../engine/tasks.js";
import { clients } from "../connectors/registry.js";
import { handledOutside, outsideOf, releaseOutside } from "../engine/outside.js";
import { applyOutside, builtBeforeStart, checkOutside, look, markDoneOutside, outsideBlock, outsideList, outsideMessage, repoPrs, setOutsideJudgeForTests, type Judgement } from "../engine/outsideWork.js";
import { remindWaiting, waitingOnYou } from "../engine/waiting.js";
import { answerTask, resumeTask, startAwaiting, triageTask, decideAndApply } from "../engine/engine.js";
import { requestApproval } from "../approvals/approvals.js";
import { pendingItems } from "../conductor/tools.js";
import { needsYou, board, overview } from "../api/dashboardData.js";
import { actionsFor, runDashboardAction } from "../api/actions.js";

// 3.10.2: a ticket built outside the plugin is noticed (Jira + GitHub), shown as such, never asked about or built again

const s0 = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as any;
s0.notifications = { ...s0.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" };
s0.profile = { ...s0.profile, workingHours: "00:00-23:59" };
saveSettings(s0);
const { repo } = makeRepo("o-web");
upsertProject(normaliseProject({ id: "o-web", jira: { site: "x.atlassian.net", keys: ["OUT"] }, github: { repo: "acme/o-web", baseBranch: "main" }, local: { path: repo }, roles: ["frontend-developer"] } as any));
db().prepare("INSERT OR REPLACE INTO connections (provider, account, status, meta, updated_at) VALUES ('jira', 'me', 'connected', '{}', datetime()), ('github', 'me', 'connected', '{}', datetime())").run();

const R = "acme/o-web";
let prs: any[] = [], jiraNow: Record<string, any> = {}, asked: string[] = [], mentions: any[] = [], githubDown = false;
const pr = (number: number, title: string, state: "open" | "merged" | "closed", head = `b${number}`, updated = "2026-01-10T00:00:00Z") => ({ repo: R, number, title, url: `https://github.com/${R}/pull/${number}`, state, head, base: "main", author: "someone", updated });
const gh: any = {
  prIndex: async () => { if (githubDown) throw new Error("GitHub 502"); return prs; },
  getPr: async (_r: string, n: number) => ({ number: n, body: `body of ${n}`, base: "main", files: [{ path: "a.ts", additions: 1, deletions: 0 }] }),
  searchByKey: async () => ({ prs: mentions, commits: [] }), findOpenPr: async () => undefined,
};
const jira: any = { search: async (q: string) => Object.entries(jiraNow).filter(([k]) => q.includes(k)).map(([key, v]) => ({ key, ...v })), getIssue: async (k: string) => ({ key: k, ...(jiraNow[k] ?? { status: "To Do", statusCategory: "new" }) }) };
const verdict = (j: Partial<Judgement>) => setOutsideJudgeForTests(async (p) => { asked.push(p); return { work: prs.concat(mentions).map((x) => `${x.repo}#${x.number}`), covered: "all", left: [], why: "It does what the ticket asks.", ...j }; });
let n = 100;
const mk = (state: string, data: any = {}): Task => {
  const ref = `OUT-${++n}`;
  let t = createTask({ projectId: "o-web", source: "jira", sourceId: ref, sourceRef: ref, title: `Ticket ${ref}`, kind: "assigned", data: { ticket: { key: ref, title: ref, status: "In Progress" }, ...data } });
  const path: Record<string, string[]> = { AWAITING_START: ["AWAITING_START"], NEEDS_INFO: ["NEEDS_INFO"], PAUSED: ["QUEUED", "PAUSED"], RUNNING: ["QUEUED", "RUNNING"], AWAITING_APPROVAL: ["QUEUED", "RUNNING", "AWAITING_APPROVAL"], PR_OPEN: ["QUEUED", "RUNNING", "PR_OPEN"], DETECTED: [] };
  for (const s of path[state]) t = transition(t.id, s as any);
  jiraNow[ref] = { status: "In Progress", statusCategory: "indeterminate" };
  return getTask(t.id)!;
};
const now = (t: Task) => getTask(t.id)!;
const st = (t: Task) => outsideOf(now(t))?.status;
const sent = (like: string) => (db().prepare("SELECT COUNT(*) n FROM notifications WHERE channel='inbox' AND title LIKE ?").get(like) as any).n as number;

beforeEach(() => {
  db().exec("DELETE FROM approvals; DELETE FROM notifications; DELETE FROM steps; DELETE FROM jobs; DELETE FROM tasks; DELETE FROM meta WHERE key LIKE 'outside.%'");
  prs = []; jiraNow = {}; asked = []; mentions = []; githubDown = false; delete process.env.AIW_V310_OFF;
  (clients as any).github = () => gh; (clients as any).jira = () => jira;
});
afterEach(() => { setOutsideJudgeForTests(undefined); delete process.env.AIW_V310_OFF; });

test("3.10.2: one reminder per question – the note that it was sent does not start a new wait", async () => {
  const t = mk("NEEDS_INFO", { questions: [{ question: "Which one?", options: ["A", "B"] }] });
  const at = (h: number) => new Date(Date.now() + h * 3_600_000);
  const got: string[] = [];
  const send = async (w: any) => { got.push(w.ref); };
  for (const h of [1, 5, 9, 13, 30, 100]) { await remindWaiting(at(h), send); mergeData(t.id, { touched: h }); }
  assert.deepEqual(got, [t.source_ref]);
  // a NEW question is a new wait
  transition(t.id, "QUEUED"); transition(t.id, "RUNNING"); transition(t.id, "NEEDS_INFO");
  db().prepare("UPDATE audit_log SET ts=? WHERE id=(SELECT MAX(id) FROM audit_log WHERE target=? AND action='task.transition')").run(at(101).toISOString(), t.id);
  await remindWaiting(at(103), send); assert.equal(got.length, 1);
  await remindWaiting(at(106), send); await remindWaiting(at(111), send); assert.equal(got.length, 2);
});

test("3.10.2: an open PR on ANY branch by ANYONE parks the ticket: no question, reminder, answer, approval or board card", async () => {
  const t = mk("NEEDS_INFO", { questions: [{ question: "Fix or accept?", options: ["Fix", "Accept"] }] });
  prs = [pr(350, `feat: gate ${t.source_ref}`, "open", "someone/other-branch"), pr(351, `see ${t.source_ref}9`, "open")];
  await checkOutside();
  assert.equal(st(t), "in_review"); assert.equal(asked.length, 0, "no model call for an open PR");
  assert.equal(outsideOf(now(t))!.prs.length, 1, "OUT-1019 is not OUT-101");
  assert.equal(now(t).state, "NEEDS_INFO", "its own state is kept");
  assert.equal(needsYou().length, 0); assert.equal(waitingOnYou().length, 0); assert.equal(pendingItems().questions.length, 0);
  assert.ok(!board().stages.some((s) => s.items.some((c) => c.id === t.id)));
  assert.equal(overview().outside.length, 1); assert.equal(overview().top.inProgress, 0);
  const a = await answerTask(t.source_ref!, "1", "me"); assert.equal(a.ok, false); assert.match(a.message, /outside AIW/);
  assert.equal(now(t).data.questions.length, 1);
  await checkOutside(); assert.equal(sent("%outside AI Workforce%"), 1, "told once");
  assert.deepEqual(actionsFor(now(t)).map((x) => x.label), ["Continue in AIW"]);
});

test("3.10.2: a pending approval of a parked ticket cannot raise a second PR", async () => {
  const t = mk("AWAITING_APPROVAL"); const a = requestApproval(t.id, "create_pr", {});
  prs = [pr(7, `${t.source_ref} done by hand`, "open")]; await checkOutside();
  assert.equal(pendingItems().approvals.length, 0);
  for (const ref of [a.id, t.source_ref!]) { const r = await decideAndApply(ref, "approved", "me", "cli"); assert.equal(r.ok, false); assert.match(r.message, /outside AIW/); }
  assert.equal(now(t).state, "AWAITING_APPROVAL");
});

test("3.10.2: PRs on this ticket's own branch while it asks 'raise the PRs?' are left to the linking question", async () => {
  const t = mk("AWAITING_APPROVAL", { branchName: "feat/own" }); requestApproval(t.id, "create_pr", {});
  prs = [pr(8, `${t.source_ref} own`, "open", "feat/own")]; await checkOutside();
  assert.equal(st(t), undefined);
});

test("3.10.2: all PRs merged while Jira still says In Progress – the model judges once; covered = completed", async () => {
  const t = mk("AWAITING_START"); prs = [pr(1, `${t.source_ref} api`, "merged"), pr(2, "x", "merged", `feat/${t.source_ref!.toLowerCase()}-web`)];
  verdict({}); await checkOutside(); await checkOutside(); await checkOutside();
  assert.equal(st(t), "done"); assert.equal(asked.length, 1, "unchanged evidence costs nothing");
  assert.match(asked[0], /body of 2[\s\S]*body of 1/);
  assert.equal(startAwaiting("all"), 0); assert.equal(startAwaiting(t.source_ref!), 0); assert.equal(now(t).state, "AWAITING_START");
});

test("3.10.2: merged but something is missing – it stays in your list with what is left, and the planner is told", async () => {
  const t = mk("AWAITING_START"); prs = [pr(3, `${t.source_ref} api`, "merged")];
  verdict({ covered: "part", left: ["the admin screen"] }); await checkOutside();
  assert.equal(st(t), "left"); assert.equal(handledOutside(now(t)), false);
  const n0 = needsYou()[0]; assert.match(n0.title, /rest/); assert.match(n0.detail, /admin screen/);
  assert.match(outsideBlock(now(t)), /#3 \(merged\)[\s\S]*the admin screen/);
  assert.equal(startAwaiting(t.source_ref!), 1);
});

test("3.10.2: a PR that only mentions the ticket is not its work; no model answer = no conclusion", async () => {
  const a = mk("AWAITING_START"); prs = [pr(4, `follow-up of ${a.source_ref}`, "merged")];
  verdict({ work: [], covered: "none" }); await checkOutside(); await checkOutside(); assert.equal(st(a), "none");
  assert.equal(asked.length, 1, "not judged again"); assert.equal(handledOutside(now(a)), false); assert.match(needsYou()[0].title, /^Start "/); assert.equal(sent("%outside%"), 0);
  prs.push(pr(5, `${a.source_ref} again`, "merged")); setOutsideJudgeForTests(async () => undefined); await checkOutside(); assert.equal(st(a), undefined, "looked at again next time");
});

test("3.10.2: Jira 'In Review' without a named PR: PRs that mention it are read first, then ONE question", async () => {
  const t = mk("AWAITING_START"); jiraNow[t.source_ref!] = { status: "In Review", statusCategory: "indeterminate" };
  verdict({}); await checkOutside(); await checkOutside();
  assert.equal(st(t), "unclear"); assert.equal(asked.length, 0); assert.equal(sent("%outside AI Workforce%"), 1);
  assert.match(needsYou()[0].title, /somewhere else/); assert.equal(needsYou()[0].options[0].label, "Yes, done outside");
  const r = await runDashboardAction({ id: t.id, action: "done_outside", who: "me" }); assert.equal(r.ok, true, r.message);
  assert.equal(st(t), "done"); await checkOutside(); assert.equal(st(t), "done", "your word is kept"); assert.equal(needsYou().length, 0);
  // the same case with a merged PR that mentions the key in its text
  const u = mk("AWAITING_START"); jiraNow[u.source_ref!] = { status: "In Review", statusCategory: "indeterminate" };
  prs = [pr(9, "pack engine", "merged")]; mentions = [{ repo: R, number: 9, title: "pack engine", state: "merged" }];
  await checkOutside(); assert.equal(st(u), "done");
});

test("3.10.2: Jira done is enough; a PR closed without merging brings the ticket back; some merged, some open = partly", async () => {
  const a = mk("PAUSED"), b = mk("PAUSED"), c = mk("PAUSED");
  jiraNow[a.source_ref!] = { status: "Released", statusCategory: "done" };
  prs = [pr(20, `${b.source_ref}`, "open"), pr(21, `${c.source_ref} one`, "merged"), pr(22, `${c.source_ref} two`, "open")];
  await checkOutside(); assert.deepEqual([st(a), st(b), st(c)], ["done", "in_review", "partly"]);
  assert.equal(outsideList().length, 3); assert.equal(sent("%3 tickets%"), 1, "one message for all");
  prs[0] = pr(20, `${b.source_ref}`, "closed"); await checkOutside();
  assert.equal(outsideOf(now(b)), undefined); assert.equal(handledOutside(now(b)), false); assert.ok(needsYou().some((x) => x.taskId === b.id));
});

test("3.10.2: 'continue here' puts it back as it was and is respected until Jira closes the ticket", async () => {
  const t = mk("NEEDS_INFO", { questions: [{ question: "Q?", options: ["A"] }] }); prs = [pr(30, `${t.source_ref}`, "open")];
  await checkOutside(); resumeTask(t.source_ref!);
  assert.equal(now(t).state, "NEEDS_INFO"); assert.equal(needsYou().length, 1); assert.equal(now(t).data.questions.length, 1);
  prs = [pr(30, `${t.source_ref}`, "open"), pr(31, `${t.source_ref} more`, "open")]; await checkOutside(); assert.equal(handledOutside(now(t)), false);
  jiraNow[t.source_ref!] = { status: "Done", statusCategory: "done" }; await checkOutside(); assert.equal(handledOutside(now(t)), true);
  releaseOutside(t.id, "me"); await checkOutside(); assert.equal(handledOutside(now(t)), false, "said again after Jira closed it");
  // a paused one really continues
  const p = mk("PAUSED"); prs.push(pr(32, `${p.source_ref}`, "open")); await checkOutside(); assert.equal(handledOutside(now(p)), true);
  assert.equal(resumeTask(p.source_ref!)!.state, "QUEUED");
});

test("3.10.2: checked again just before a ticket starts: built meanwhile = not planned; GitHub down = it starts", async () => {
  const t = mk("DETECTED", { userStarted: true }); prs = [pr(40, `${t.source_ref}`, "open")];
  const r = await triageTask(t); assert.equal(r.state, "AWAITING_START"); assert.equal(handledOutside(now(t)), true); assert.equal(sent("%outside AI Workforce%"), 1);
  const u = mk("DETECTED", { userStarted: true }); githubDown = true; assert.equal(await builtBeforeStart(u), false);
});

test("3.10.2: work running here is never stopped – a PR by someone else is told once", async () => {
  const t = mk("RUNNING", { branchName: "feat/mine" }); prs = [pr(50, `${t.source_ref}`, "open"), pr(51, `${t.source_ref}`, "open", "feat/mine")];
  await checkOutside(); await checkOutside();
  assert.equal(now(t).state, "RUNNING"); assert.equal(handledOutside(now(t)), false); assert.equal(sent("%outside AI Workforce%"), 1);
  assert.equal(markDoneOutside(t.id, "me"), undefined);
});

test("3.10.2: its own PRs merged long ago but left at 'PR open' = completed; a fresh merge is left to the PR watcher", async () => {
  const t = mk("PR_OPEN", { prs: [{ repo: R, number: 60 }] }); prs = [pr(60, "own", "merged", "x", new Date().toISOString())];
  await checkOutside(); assert.equal(st(t), undefined);
  prs = [pr(60, "own", "merged", "x", "2026-01-01T00:00:00Z")]; await checkOutside(); assert.equal(st(t), "done");
});

test("3.10.2: GitHub cannot be read = nothing is concluded or changed; the switch turns it all off", async () => {
  const t = mk("PAUSED"); prs = [pr(70, `${t.source_ref}`, "open")]; await checkOutside(); assert.equal(st(t), "in_review");
  githubDown = true; await checkOutside().catch(() => {}); assert.equal(st(t), "in_review");
  process.env.AIW_V310_OFF = "outsideWork"; assert.equal(handledOutside(now(t)), false); assert.equal(needsYou().length, 1);
});

test("3.10.2: only changed PRs are read after the first time", async () => {
  const seen: (string | undefined)[] = []; const g: any = { prIndex: async (_r: string, since?: string) => { seen.push(since); return since ? [pr(2, "b", "merged", "b2", "2026-02-02T00:00:00Z")] : [pr(1, "a", "open"), pr(2, "b", "open")]; } };
  await repoPrs(g, "acme/idx"); const l = await repoPrs(g, "acme/idx");
  assert.deepEqual(seen, [undefined, "2026-01-10T00:00:00Z"]); assert.deepEqual(l.map((p) => [p.number, p.state]), [[2, "merged"], [1, "open"]]);
});

test("3.10.2: the Teams message stays short however many tickets there are", () => {
  const c = (i: number, status: any, left?: string[]) => ({ id: `${i}`, ref: `OUT-${i}`, title: "t", status, why: "long ".repeat(80), left });
  const m = outsideMessage([...Array.from({ length: 12 }, (_, i) => c(i, i % 2 ? "done" : "in_review")), c(20, "left", ["the admin screen ".repeat(20), "b", "c"]), c(21, "unclear")])!;
  assert.ok(m.body.length < 800, String(m.body.length)); assert.match(m.body, /OUT-20: .*\(\+2 more\)/); assert.match(m.body, /"OUT-21 was done outside"/);
  assert.equal(outsideMessage([{ ...c(1, "done"), quiet: true }]), undefined);
});

test("3.10.2: a PR closed without merging is not shown as waiting", () => {
  const t = mk("PR_OPEN", { pr: { number: 1 } }); transition(t.id, "CLOSED");
  assert.equal(board().stages.find((s) => s.items.some((c) => c.id === t.id))?.key, "done");
});

test("3.10.2: tickets handled outside are listed on both pages that show the board", () => {
  const js = fs.readFileSync(path.join(webDir(), "app.js"), "utf8");
  assert.match(js, /boardHtml\(\) \+ '<\/section>' \+ outsideHtml\(\)/); assert.match(js, /boardHtml\(true\) \+ outsideHtml\(\)/);
});
