import { makeRepo, sh, waitFor } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { db } from "../core/db.js";
import { saveSettings, loadSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { createTask, getTask, updateTask, mergeData, type Task } from "../engine/tasks.js";
import { MockRunner, setRunner, type AgentRequest, type AgentResult, type Runner } from "../agents/runner.js";
import { STEPS, BudgetPause } from "../engine/steps.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { latestApproval, requestApproval, decide as decideApproval } from "../approvals/approvals.js";
import { clients } from "../connectors/registry.js";
import type { GitHubClient } from "../connectors/github.js";
import { setSenders } from "../notify/router.js";
import { setEngineRole, tick } from "../engine/engine.js";
import { emit } from "../kernel/events.js";
import { createItem, getItem } from "../kernel/items.js";
import { rowToJob } from "../kernel/mailbox.js";
import type { Job } from "../kernel/types.js";
import { decide, destructiveChanges, isAutoMode } from "../policy/gate.js";
import { effective } from "../policy/directives.js";
import { handleChatMessage } from "../intake/teamsIntent.js";
import { toolPrefs } from "../conductor/tools.js";
import { ask } from "../knowledge/askDesk.js";
import { startApiServer } from "../api/server.js";

// 21 Nov (Phase D): auto mode. When it is on the plugin decides plans, PRs, conflict pushes and fixes itself and only
// stops for credentials, already-built tickets, budget and destructive changes. Behaviour tests: the gates proceed with
// an approval row approved by "policy:auto_mode" and one Teams note with "undo"; normal mode is unchanged; the switch in
// Teams, the Conductor's prefs tool and the dashboard; "undo KAN-x"; the ask-desk.

// ---------------------------------------------------------------- a repository with a PR branch, one fake GitHub
const { repo, origin } = makeRepo("dshop");
process.env.AIW_GIT_PUSH_URL = origin;
sh(repo, "checkout", "-q", "-b", "feat/KAN-9/refund");
fs.writeFileSync(path.join(repo, "src", "services", "refund.ts"), "export async function refund(id: string, amount: number) { return { id, amount }; }\n");
sh(repo, "commit", "-q", "-am", "KAN-9 refund amount"); sh(repo, "push", "-q", "origin", "feat/KAN-9/refund");
sh(repo, "checkout", "-q", "main");
const remoteHead = (branch: string) => sh(repo, "ls-remote", origin, `refs/heads/${branch}`).split(/\s+/)[0];

const fakeGitHub: GitHubClient & Record<string, any> = {
  user: async () => ({ login: "sneha" }), repo: async () => ({ defaultBranch: "main", private: true }),
  findOpenPr: async () => undefined, createPr: async () => ({ number: 1, url: "x" }), updatePr: async () => ({ number: 1, url: "x" }),
  failedRuns: async () => [], failedJobLog: async () => "", gitAuthHeader: () => "AUTHORIZATION: basic dGVzdA==", recentPrBases: async () => [], prActivity: async () => [],
  prForReview: async (_r: string, n: number) => ({ number: n, title: "KAN-9: refund", body: "", url: `https://github.com/acme/dshop/pull/${n}`, author: "sneha", state: "open", draft: false, merged: false,
    headRef: "feat/KAN-9/refund", headSha: remoteHead("feat/KAN-9/refund"), baseRef: "main", baseSha: remoteHead("main"), files: [], checks: [], comments: [] }),
  prChecks: async () => [], checkFailure: async () => "", reviewThreads: async () => [], prConversation: async () => [],
};
clients.github = () => fakeGitHub as GitHubClient;

const sent: { kind: string; ref?: string; title: string; body: string }[] = [];
setSenders({ desktop: { send: async (n) => { sent.push({ kind: n.kind, ref: n.taskRef, title: n.title, body: n.body }); return undefined; } } });

class Swappable implements Runner {
  mock: Runner = new MockRunner();
  async run(req: AgentRequest): Promise<AgentResult> { return this.mock.run(req); }
}
const runner = new Swappable();
setRunner(runner);

function settings(patch: (s: Settings) => void = () => {}): Settings {
  const s: Settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    profile: { name: "Sneha", workingHours: "00:00-23:59", roles: ["fullstack-developer"] },
    models: { ...DEFAULT_SETTINGS.models, provider: "mock" },
    notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" },
    workflow: { ...DEFAULT_SETTINGS.workflow, qaAfterFix: false },
    team: { me: { github: "sneha" }, members: [] },
    engine: { version: "v2" },
  } as Settings;
  patch(s);
  return s;
}
const setMode = (mode: "auto" | "normal") => saveSettings(settings((s) => { s.workflow.mode = mode; }));
saveSettings(settings());
upsertProject(normaliseProject({ id: "dshop", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/dshop", baseBranch: "main" },
  local: { path: repo, testCommand: "node -e \"process.exit(0)\"" }, roles: ["fullstack-developer"], autonomy: "prepare" }));
setEngineRole("daemon");

const jobsOf = (itemId: string): Job[] => (db().prepare("SELECT * FROM jobs WHERE item_id=? ORDER BY created_at, rowid").all(itemId) as any[]).map(rowToJob);
async function settleJob(itemId: string, type: string, states = ["done", "failed", "cancelled", "waiting"]): Promise<Job> {
  return waitFor(() => { void tick(); const j = jobsOf(itemId).filter((x) => x.type === type).at(-1); return j && states.includes(j.state) ? j : undefined; }, 90_000, 100);
}
const approvalRow = (id: string) => db().prepare("SELECT * FROM approvals WHERE id=?").get(id) as any;
const notesFor = (ref: string) => sent.filter((m) => m.title.includes(ref) && /undo/.test(m.title));

let n = 0;
/** A ticket mid-flow (not picked up by the scheduler: the tests drive its steps). */
const ticket = (data: Record<string, any> = {}): Task => {
  const ref = `KAN-${4100 + ++n}`;
  const t = createTask({ projectId: "dshop", source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: `Refund ${ref}`, kind: "assigned", state: "RUNNING",
    data: { ticket: { key: ref, title: `Refund ${ref}`, description: "Support can refund part of a payment." }, ...data } });
  updateTask(t.id, { playbook: "dev-feature" });
  return getTask(t.id)!;
};
const ctxFor = (t: Task, r: Runner = new MockRunner()) => buildStepCtx({ task: getTask(t.id)!, project: getProject(t.project_id)!, settings: loadSettings(), runner: r });
const PLAN = { summary: "Add a partial refund", steps: ["Add the amount"], files: ["src/services/refund.ts"], tests: ["refund test"], risks: [] };
/** The scheduler never runs a test ticket after its test. */
const park = (t: Task) => db().prepare("UPDATE tasks SET state='DONE' WHERE id=?").run(t.id);

// ================================================================ the decision function (pure rules)

test("decide(): normal mode is today's behaviour; auto mode decides – but credentials, already built, budget, destructive, start, merge stay yours", () => {
  setMode("normal");
  assert.equal(decide("plan", undefined).proceed, false, "normal: plans wait (planApproval always)");
  assert.equal(decide("plan", undefined).auto, false);
  assert.equal(decide("rebase_push", undefined).proceed, false);
  assert.equal(decide("big_conflict", undefined).proceed, false, "normal: bigger conflicts only on your order");
  setMode("auto");
  assert.ok(isAutoMode(undefined));
  for (const k of ["plan", "pr", "ci_fix", "comment_fix", "rebase_push", "big_conflict", "confirm_requirements", "replan", "scope_creep", "design_blockers"] as const) {
    const d = decide(k, undefined);
    assert.equal(d.proceed, true, k); assert.equal(d.auto, true, k);
  }
  for (const k of ["credentials", "confirm_existing", "budget", "destructive", "merge"] as const) assert.equal(decide(k, undefined).proceed, false, `${k} always asks`);
  assert.equal(decide("start", undefined).auto, false, "Start is never an auto decision");
  assert.equal(decide("design_frame", undefined, { confidence: 0.69 }).proceed, false);
  assert.equal(decide("design_frame", undefined, { confidence: 0.7 }).proceed, true);
  assert.equal(decide("question", undefined, { questionKind: "product", confidence: 0.2 }).proceed, false, "an unsure product decision still asks");
  assert.equal(decide("question", undefined, { questionKind: "fact", confidence: 0.2 }).proceed, true);
  // hard rails on top: a protected path or someone else's branch still asks; a deny refuses
  assert.equal(decide("pr", undefined, { rail: { verdict: "ask", reason: "Touches protected paths", by: "protected" } }).proceed, false);
  assert.equal(decide("ci_fix", undefined, { owner: "eric" }).proceed, false);
  assert.equal(decide("pr", undefined, { rail: { verdict: "deny", reason: "secrets", by: "rail" } }).proceed, false);
  setMode("normal");
});

test("destructive migrations are found in the diff (generic SQL and ORM drops), other files and safe statements are not", () => {
  const diff = (file: string, ...lines: string[]) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
  assert.equal(destructiveChanges(diff("db/migrations/002.sql", "DROP TABLE users;")).length, 1);
  assert.equal(destructiveChanges(diff("migrations/003.sql", "ALTER TABLE orders DROP COLUMN note;")).length, 2, "DROP COLUMN and ALTER … DROP");
  assert.equal(destructiveChanges(diff("db/migrate/004.sql", "TRUNCATE TABLE logs;")).length, 1);
  assert.equal(destructiveChanges(diff("db/migrate/005.sql", "DELETE FROM sessions;")).length, 1, "DELETE without WHERE");
  assert.equal(destructiveChanges(diff("db/migrate/006.sql", "DELETE FROM sessions WHERE expired = 1;")).length, 0);
  assert.equal(destructiveChanges(diff("alembic/versions/7_x.py", "    op.drop_table('payments')")).length, 1);
  assert.equal(destructiveChanges(diff("app/migrations/0008_x.py", "        migrations.RemoveField(model_name='a', name='b'),")).length, 1);
  assert.equal(destructiveChanges(diff("database/migrations/2024_x.php", "Schema::dropIfExists('users');")).length, 1);
  assert.equal(destructiveChanges(diff("src/app.ts", "const sql = 'DROP TABLE x';")).length, 0, "not a migration file");
  assert.equal(destructiveChanges(diff("db/migrations/009.sql", "CREATE TABLE refunds (id int);")).length, 0);
  // removed lines are not "added": restoring a table is fine
  assert.equal(destructiveChanges("diff --git a/db/x.sql b/db/x.sql\n+++ b/db/x.sql\n-DROP TABLE users;\n").length, 0);
});

// ================================================================ conflicts on the PR (engine v2, a fake GitHub remote)

test("auto mode: a bigger conflict is resolved by the agent, tested, and pushed without waiting (approval by policy:auto_mode, note with undo)", async () => {
  setMode("auto");
  await tick();                    // the kernel's one-time migration runs first (it marks events from before it as handled)
  const it = createItem({ projectId: "dshop", source: "jira", sourceId: "id-KAN-9", sourceRef: "KAN-9", title: "Ticket KAN-9", kind: "assigned", state: "PR_OPEN", playbook: "dev-feature",
    data: { ticket: { key: "KAN-9", title: "Ticket KAN-9", description: "refund" }, pr: { number: 7, url: "https://github.com/acme/dshop/pull/7", repo: "acme/dshop" }, implementation: { summary: "built" } } });
  const ap0 = requestApproval(it.id, "create_pr", {});
  decideApproval(ap0.id, "approved", "Sneha", "claude-code");
  // four files changed on both sides: too big for the agent in normal mode
  for (const side of ["main", "feat/KAN-9/refund"]) {
    const tmp = fs.mkdtempSync(path.join(path.dirname(repo), "cf-"));
    sh(tmp, "clone", "-q", origin, "c");
    const c = path.join(tmp, "c");
    sh(c, "config", "user.email", "x@example.com"); sh(c, "config", "user.name", "X");
    sh(c, "checkout", "-q", side);
    for (const f of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(c, `${f}.txt`), `${side} ${f}\n`);
    sh(c, "add", "-A"); sh(c, "commit", "-q", "-m", `${side} files`); sh(c, "push", "-q", "origin", side);
  }
  const head0 = remoteHead("feat/KAN-9/refund");
  let resolved = 0;
  runner.mock = new MockRunner({ implementer: (req) => {
    for (const f of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(req.cwd!, `${f}.txt`), `both sides ${f}\n`);
    resolved++;
    return { summary: "resolved", filesChanged: [], testsAdded: [], notes: "" };
  } });
  emit({ type: "pr_conflict", idemKey: "d:conflict:1", itemId: it.id, payload: { ours: true, repo: "acme/dshop", num: 7 } });
  const job = await settleJob(it.id, "rebase", ["done", "failed", "cancelled"]);
  assert.equal(job.state, "done", job.error ?? "");
  assert.equal(resolved, 1, "auto mode resolves the bigger conflict without your order");
  const head1 = remoteHead("feat/KAN-9/refund");
  assert.notEqual(head1, head0, "pushed without waiting");
  assert.equal(sh(repo, "merge-base", "--is-ancestor", head0, head1), "", "a normal push on top (never forced)");
  const ap = latestApproval(it.id, "push_rebase")!;
  assert.equal(ap.state, "approved");
  assert.equal(ap.approver, "policy:auto_mode", "the approval row shows auto mode");
  assert.equal(ap.channel, "policy");
  const note = notesFor("KAN-9").at(-1);
  assert.ok(note, "one short Teams note");
  assert.match(note!.title, /🤖 KAN-9: resolved 4 conflicted files with main and pushing PR #7 because .+ – reply 'undo KAN-9' to take it back/);
  assert.equal(getTask(it.id)!.data.conflict?.state, "resolved");
  assert.ok((getTask(it.id)!.data.autoDecisions ?? []).some((d: any) => d.kind === "big_conflict"));
  // an undo after the push says exactly what was done – nothing is forced
  const undo = await handleChatMessage("undo KAN-9", "Sneha");
  assert.match(undo, /already .*pushed/);
  assert.match(undo, /never force-push/);
  runner.mock = new MockRunner();
  db().prepare("UPDATE jobs SET state='done' WHERE item_id=? AND state IN ('queued','waiting')").run(it.id);
  park(getItem(it.id) as any);
  setMode("normal");
});

// ================================================================ the dashboard switch

test("POST /api/mode switches auto mode and is echoed in Teams; pause / resume are echoed too", async () => {
  setMode("normal");
  const token = "d-token";
  const { server, port } = await startApiServer(0, token);
  try {
    const call = (p: string, body: any) => fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "Content-Type": "application/json", "X-AIW-Token": token }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() as any }));
    const on = await call("/api/mode", { mode: "auto" });
    assert.equal(on.status, 200);
    assert.equal(on.body.ok, true);
    assert.equal(loadSettings().workflow.mode, "auto");
    assert.match(on.body.message, /credentials, already-built tickets, budget and anything destructive/);
    assert.ok(sent.some((m) => /From the dashboard: auto mode on/.test(m.title)), "echoed to Teams");
    const { overview } = await import("../api/dashboardData.js");
    assert.equal(overview().service.mode, "auto", "the dashboard header shows it");
    const off = await call("/api/mode", { mode: "normal" });
    assert.equal(off.body.ok, true);
    assert.equal(loadSettings().workflow.mode, "normal");
    assert.ok(sent.some((m) => /From the dashboard: auto mode off/.test(m.title)));
    assert.equal((await call("/api/mode", { mode: "chaos" })).status, 400);
    const unauth = await fetch(`http://127.0.0.1:${port}/api/mode`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "auto" }) });
    assert.equal(unauth.status, 401, "same token rule as every other route");
    assert.equal(loadSettings().workflow.mode, "normal");
    await call("/api/pause", {});
    assert.ok(sent.some((m) => /From the dashboard: new work paused/.test(m.title)));
    await call("/api/resume", {});
    assert.ok(sent.some((m) => /From the dashboard: new work resumed/.test(m.title)));
  } finally { server.close(); }
});

// ================================================================ the gates on a ticket

test("auto mode: plan_gate goes on with an approval row by policy:auto_mode and one note with undo; normal mode still waits", async () => {
  setMode("normal");
  const a = ticket({ plan: PLAN, planAt: new Date().toISOString() });
  const r0 = await STEPS.plan_gate(ctxFor(a));
  assert.equal(r0.status, "await_approval", "normal mode is unchanged");
  park(a);

  setMode("auto");
  const t = ticket({ plan: PLAN, planAt: new Date().toISOString() });
  const r = await STEPS.plan_gate(ctxFor(t));
  assert.equal(r.status, "ok");
  const ap = latestApproval(t.id, "implement_plan")!;
  assert.equal(ap.state, "approved");
  assert.equal(ap.approver, "policy:auto_mode");
  const notes = notesFor(t.source_ref!);
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, new RegExp(`🤖 ${t.source_ref}: went ahead with the plan because .+ – reply 'undo ${t.source_ref}' to take it back`));
  assert.ok(sent.some((m) => m.title.includes(`${t.source_ref} – plan (auto mode, starting now)`)), "the plan is still sent");
  // a re-run asks nothing and notes nothing new
  assert.equal((await STEPS.plan_gate(ctxFor(t))).status, "ok");
  assert.equal(notesFor(t.source_ref!).length, 1, "deduped");
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='auto.decided' AND target=?").get(t.id) as any).n, 1, "an audit row");

  // "undo KAN-x" before anything went out: the approval is asked again and the ticket waits for it
  const reply = await handleChatMessage(`undo ${t.source_ref}`, "Sneha");
  assert.match(reply, /taken back – nothing went out/);
  const again = latestApproval(t.id, "implement_plan")!;
  assert.notEqual(again.id, ap.id);
  assert.equal(again.state, "pending");
  assert.equal(approvalRow(ap.id).state, "superseded");
  assert.equal(getTask(t.id)!.state, "AWAITING_APPROVAL");
  assert.ok(sent.some((m) => m.kind === "approval_needed" && m.title.includes(`${t.source_ref}: taken back`)));
  // auto mode no longer decides the plan for this ticket
  assert.equal(decide("plan", t.id).proceed, false);
  park(t);
  setMode("normal");
});

test("auto mode: request_approval raises the PR by policy:auto_mode; a destructive migration still asks; normal mode waits", async () => {
  const { repo: r2 } = makeRepo("dshop-pr");
  upsertProject(normaliseProject({ id: "dshop-pr", jira: { site: "acme.atlassian.net", keys: ["PRX"] }, github: { repo: "acme/dshop-pr", baseBranch: "main" }, local: { path: r2 }, roles: ["backend-developer"] }));
  const build = (file: string, text: string): Task => {
    sh(r2, "checkout", "-q", "main");
    const branch = `feat/${++n}`;
    sh(r2, "checkout", "-q", "-b", branch);
    const base = sh(r2, "rev-parse", "HEAD");
    fs.mkdirSync(path.dirname(path.join(r2, file)), { recursive: true });
    fs.writeFileSync(path.join(r2, file), text);
    sh(r2, "add", "-A"); sh(r2, "commit", "-q", "-m", `change ${n}`);
    const t = createTask({ projectId: "dshop-pr", source: "jira", sourceId: `id-PRX-${n}`, sourceRef: `PRX-${n}`, title: `PRX-${n}`, kind: "assigned", state: "RUNNING",
      data: { ticket: { key: `PRX-${n}`, title: `PRX-${n}` }, baseSha: base, plan: PLAN, tests: { ran: true, passed: true } } });
    updateTask(t.id, { playbook: "dev-feature", worktree: r2, branch } as any);
    return getTask(t.id)!;
  };
  setMode("normal");
  const a = build("src/services/limit.ts", "export const limit = 10;\n");
  assert.equal((await STEPS.request_approval(ctxFor(a))).status, "await_approval", "normal mode is unchanged");
  park(a);

  setMode("auto");
  const t = build("src/services/limit2.ts", "export const limit2 = 20;\n");
  const r = await STEPS.request_approval(ctxFor(t));
  assert.equal(r.status, "ok");
  const ap = latestApproval(t.id, "create_pr")!;
  assert.equal(ap.approver, "policy:auto_mode");
  assert.equal(ap.state, "approved");
  assert.equal(notesFor(t.source_ref!).length, 1);
  assert.match(notesFor(t.source_ref!)[0].title, /raising the PR because it is built, tested and reviewed/);
  // after the PR exists, undo only says what was done
  mergeData(t.id, { pr: { number: 12, url: "https://github.com/acme/dshop-pr/pull/12" } });
  assert.match(await handleChatMessage(`undo ${t.source_ref}`, "Sneha"), /already raising the PR – the PR is already raised \(PR #12\)[\s\S]*never close or merge it myself/);
  park(t);

  // a migration that drops a table: auto mode asks, and says why
  const x = build("db/migrations/002_drop.sql", "DROP TABLE legacy_refunds;\n");
  const rx = await STEPS.request_approval(ctxFor(x));
  assert.equal(rx.status, "await_approval", "destructive changes always ask");
  assert.equal(latestApproval(x.id, "create_pr")!.state, "pending");
  const ask = sent.filter((m) => m.kind === "approval_needed" && m.title.includes(x.source_ref!)).at(-1);
  assert.match(ask!.body, /Auto mode asks you because the change deletes data[\s\S]*DROP TABLE/);
  park(x);
  setMode("normal");
});

test("auto mode: 'already built?' still asks, and a budget stop still stops", async () => {
  setMode("auto");
  const t = ticket({ ticket: { key: "KAN-4199", title: "Refunds", description: "Refunds\n\nAcceptance criteria:\n- A payment can be refunded through the API\n" } });
  const r = new MockRunner({ "existing-work": () => ({ summary: "built", criteria: [
    { criterion: "A payment can be refunded through the API", status: "done", evidence: [{ file: "src/app.ts", line: 3, why: "the refund route" }] }], similar: [] }) });
  const res = await STEPS.existing_work(ctxFor(t, r));
  assert.equal(res.status, "await_approval");
  const a = latestApproval(t.id)!;
  assert.equal(a.action, "confirm_existing");
  assert.equal(a.state, "pending", "never decided by auto mode");
  park(t);

  // budget: with budget stops on, an exhausted ticket pauses in auto mode too
  saveSettings(settings((s) => { s.workflow.mode = "auto"; s.workflow.stopForBudget = true; }));
  upsertProject({ ...getProject("dshop")!, budget: { perTaskTokens: { S: 10, M: 10, L: 10 }, dailyTokens: 1_000_000_000 } });
  const b = ticket();
  db().prepare("UPDATE tasks SET tokens_used=1000, size='S' WHERE id=?").run(b.id);
  await assert.rejects(ctxFor(b).agent("planner", "plan it"), (e: any) => e instanceof BudgetPause);
  upsertProject({ ...getProject("dshop")!, budget: undefined as any });
  park(b);
  setMode("normal");
});

// ================================================================ the switch in Teams and the Conductor

test("Teams: 'auto mode on/off', 'turn on auto mode', 'auto mode on for KAN-x' and 'auto mode status'", async () => {
  setMode("normal");
  const on = await handleChatMessage("auto mode on", "Sneha");
  assert.match(on, /Auto mode is on/);
  assert.match(on, /credentials, already-built tickets, budget and anything destructive/);
  assert.match(on, /Start stays yours/);
  assert.equal(loadSettings().workflow.mode, "auto");
  assert.match(await handleChatMessage("auto mode status", "Sneha"), /Auto mode is on/);
  assert.match(await handleChatMessage("auto mode off", "Sneha"), /Auto mode is off/);
  assert.equal(loadSettings().workflow.mode, "normal");
  await handleChatMessage("turn on auto mode", "Sneha");
  assert.equal(loadSettings().workflow.mode, "auto");
  await handleChatMessage("Auto mode off.", "Sneha");
  assert.equal(loadSettings().workflow.mode, "normal");

  const t = ticket();
  const one = await handleChatMessage(`auto mode on for ${t.source_ref}`, "Sneha");
  assert.match(one, new RegExp(`Auto mode on for ${t.source_ref}`));
  assert.equal(effective(t.id, "auto_mode").value, true, "an item directive");
  assert.equal(isAutoMode(t.id), true);
  assert.equal(loadSettings().workflow.mode, "normal", "everything else stays normal");
  assert.equal(isAutoMode(undefined), false);
  assert.match(await handleChatMessage("auto mode status", "Sneha"), new RegExp(`Per ticket: ${t.source_ref} on`));
  await handleChatMessage(`auto mode off for ${t.source_ref}`, "Sneha");
  assert.equal(isAutoMode(t.id), false);
  park(t);

  // the Conductor's prefs tool does the same
  const p = toolPrefs({ key: "auto mode", value: "on" } as any, { who: "Sneha", original: "auto mode on" } as any);
  assert.equal(loadSettings().workflow.mode, "auto");
  assert.match(p.reply ?? "", /auto mode/);
  toolPrefs({ key: "workflow.mode", value: "normal" } as any, { who: "Sneha", original: "" } as any);
  assert.equal(loadSettings().workflow.mode, "normal");
});

// ================================================================ the ask-desk

test("ask-desk in auto mode: a low-confidence fact takes the recommendation; an unsure product decision is still queued for you", async () => {
  const knowledge = (kind: string) => new MockRunner({ knowledge: () => ({ answer: "", confidence: "low", kind, evidence: [], options: ["Use cents", "Use decimals"], recommended: "Use cents" }) });
  setMode("normal");
  const t0 = ticket();
  const n0 = await ask("Are refund amounts stored in cents?", { itemId: t0.id, projectId: "dshop" }, { runner: knowledge("fact") });
  assert.equal(n0.route, "ask_user", "normal mode: still asked");
  park(t0);

  setMode("auto");
  const t = ticket();
  const f = await ask("Are refund amounts stored in cents or decimals?", { itemId: t.id, projectId: "dshop" }, { runner: knowledge("fact") });
  assert.equal(f.route, "assumption");
  assert.equal(f.answer, "Use cents");
  assert.ok((getTask(t.id)!.data.autoDecisions ?? []).some((d: any) => d.kind === "question"), "recorded");
  const p = await ask("Should partial refunds email the customer?", { itemId: t.id, projectId: "dshop" }, { runner: knowledge("product") });
  assert.equal(p.route, "ask_user", "a product decision it is unsure about still comes to you");
  assert.ok(p.queued);
  park(t);
  setMode("normal");
});

test("the 'picked up' message and the Conductor's prefs say the mode", async () => {
  const { modeLine } = await import("../policy/autoMode.js");
  setMode("normal");
  const t = ticket();
  assert.equal(modeLine(t), "");
  setMode("auto");
  assert.match(modeLine(t), /^Auto mode: on – I decide plans, PRs, conflicts and fixes myself/);
  park(t);
  setMode("normal");
});
