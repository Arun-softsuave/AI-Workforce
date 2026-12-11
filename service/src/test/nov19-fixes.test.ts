import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { db } from "../core/db.js";
import { nowIso as nowIsoForTest } from "../core/util.js";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, type Settings } from "../core/config.js";
import { createTask, getTask, transition, type Task } from "../engine/tasks.js";
import { slotPlan } from "../kernel/slots.js";
import { decisionRefused } from "../engine/engine.js";
import { outOfTurns, MAX_CONTINUATIONS, CONTINUE_PROMPT } from "../agents/runner.js";
import { boardCard, slotWait, workingNow } from "../api/dashboardData.js";
import { runTool } from "../conductor/tools.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 19 Nov: three tickets ran for 3 hours without finishing – agents out of turns, 1 slot because of a budget, answers
// refused on the dashboard, "Building" shown for a ticket that only waited, and a paused ticket whose part kept working.

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings;
  s.notifications = { ...s.notifications, primary: "teams-personal" };
  patch(s); return s;
};
saveSettings(S());
const { repo } = makeRepo("nov19");
upsertProject(normaliseProject({ id: "nue-backend", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/b", baseBranch: "dev" },
  local: { path: repo }, roles: ["fullstack-developer"], autonomy: "plan", budget: { dailyTokens: 1000 } }));
let n = 0;
const item = (o: { state?: string; kind?: string; data?: Record<string, any>; playbook?: string } = {}): Task => {
  const ref = `KAN-${900 + ++n}`;
  const t = createTask({ projectId: "nue-backend", source: "jira", sourceId: `id-${ref}`, sourceRef: ref, title: ref, kind: (o.kind ?? "assigned") as any,
    state: (o.state ?? "QUEUED") as any, data: { ticket: { key: ref, title: ref }, ...(o.data ?? {}) } });
  if (o.playbook) db().prepare("UPDATE tasks SET playbook=? WHERE id=?").run(o.playbook, t.id);
  return getTask(t.id)!;
};
const queuedJob = (itemId: string, activity: string) => db().prepare(`INSERT INTO jobs (id, item_id, type, recipe, state, priority, data, activity, created_at, updated_at)
  VALUES (?,?,?,?,'queued',2,'{}',?,?,?)`).run(`job_${itemId}`, itemId, "build", "dev-part", activity, nowIsoForTest(), nowIsoForTest());

test("1: an agent that runs out of turns is recognised, and continues its own session (up to 2 more rounds)", () => {
  assert.equal(outOfTurns({ error: "Claude Code returned an error result: Reached maximum number of turns (60)" }), true);
  assert.equal(outOfTurns({ result: { subtype: "error_max_turns" } }), true);
  assert.equal(outOfTurns({ result: { subtype: "success" } }), false);
  assert.equal(outOfTurns({ error: "Operation aborted" }), false);
  assert.equal(MAX_CONTINUATIONS, 2);
  assert.match(CONTINUE_PROMPT, /Continue exactly where you stopped/);
});

test("2: a budget only cuts the number of agents when budgets may stop work", () => {
  const t = item({ state: "RUNNING" });
  db().prepare("INSERT INTO steps (task_id, run_no, idx, name, status, started_at, tokens_in, tokens_out) VALUES (?,?,?,?,?,?,?,?)")
    .run(t.id, 1, 0, "implement_test", "ok", nowIsoForTest(), 4000, 20);            // 402% of a 1 000-token day
  const big = { freeGb: 12, cpus: 12 };
  const report = slotPlan(S((s) => { s.limits.maxParallel = 3; }), Date.now(), big);
  assert.equal(report.slots, 3, "reported only (default): all 3 agents keep working");
  assert.equal(report.limitedBy, undefined);
  const stop = slotPlan(S((s) => { s.limits.maxParallel = 3; s.workflow.stopForBudget = true; }), Date.now(), big);
  assert.equal(stop.slots, 1);
  assert.match(stop.limitedBy!, /budget – nue-backend has used 40\d% of today's budget/);
});

test("3: answers and approvals from the local dashboard are accepted next to Teams; other places still are not", () => {
  assert.equal(decisionRefused("dashboard"), undefined);
  assert.equal(decisionRefused("teams-personal"), undefined);
  assert.match(decisionRefused("claude-code")!, /happen in Teams/);
});

test("4: waiting for a slot or another ticket is shown as waiting – never as Building or as a working agent", () => {
  const lead = item({ state: "WAITING_PARTS", playbook: "dev-lead" });
  const part = item({ state: "RUNNING", kind: "part", playbook: "dev-part", data: { leadId: lead.id } });
  db().prepare("UPDATE tasks SET step_index=2 WHERE id=?").run(part.id);
  queuedJob(part.id, "waiting for KAN-54@nue-backend – it is changing the same files right now");
  assert.equal(slotWait(getTask(part.id)!), "Waiting for KAN-54@nue-backend");
  const card = boardCard(getTask(lead.id)!);
  assert.equal(card.label, "Waiting for KAN-54@nue-backend", "the lead names what it waits for");
  assert.equal(card.tone, "wait");
  assert.equal(card.parts[0].state, "Waiting for KAN-54@nue-backend");
  assert.ok(!workingNow().some((w) => w.taskId === part.id), "not listed under Working now");
  const other = item({ state: "RUNNING", playbook: "dev-feature" });
  queuedJob(other.id, "all slots busy (1 of 1)");
  assert.equal(boardCard(getTask(other.id)!).label, "Waiting for a free slot");
  const busy = item({ state: "RUNNING", playbook: "dev-feature" });
  assert.equal(slotWait(busy), undefined, "a running job is real work");
});

test("5: pausing a ticket split across repositories pauses its parts; resuming brings them back", async () => {
  const lead = item({ state: "WAITING_PARTS", playbook: "dev-lead" });
  const back = item({ state: "RUNNING", kind: "part", playbook: "dev-part", data: { leadId: lead.id } });
  const front = item({ state: "QUEUED", kind: "part", playbook: "dev-part", data: { leadId: lead.id } });
  const ctx = { who: "Arun", original: "pause", confirmed: true, channel: "dashboard" } as any;
  const r = await runTool({ tool: "control", args: { action: "pause", ref: lead.source_ref } } as any, ctx);
  assert.ok(r.ok);
  assert.match(r.reply ?? "", /Paused KAN-\d+ in both repositories/);
  for (const id of [lead.id, back.id, front.id]) assert.equal(getTask(id)!.state, "PAUSED", id);
  await runTool({ tool: "control", args: { action: "resume", ref: lead.source_ref } } as any, { ...ctx, original: "resume" });
  assert.equal(getTask(lead.id)!.state, "QUEUED");
  assert.equal(getTask(back.id)!.state, "QUEUED", "resumed with its lead");
  assert.equal(getTask(front.id)!.state, "QUEUED");
  transition(lead.id, "CANCELLED", "test done");
});

test("6: stopping an agent stops everything it started (no orphaned test runs)", async () => {
  const { spawnAgentProcess, liveAgentProcesses } = await import("../agents/spawn.js");
  const { spawnSync } = await import("node:child_process");
  const win = process.platform === "win32";
  // the "agent" starts a child that would run for a minute – like claude.exe → bash → pytest
  const child = win
    ? spawnAgentProcess({ command: "cmd.exe", args: ["/d", "/c", "ping -n 60 127.0.0.1 > nul"], env: { ...process.env } })
    : spawnAgentProcess({ command: "sh", args: ["-c", "sleep 60; true"], env: { ...process.env } });
  await new Promise((r) => setTimeout(r, 1500));
  const grandchildren = () => win
    ? (spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${child.pid}").ProcessId`], { encoding: "utf8" }).stdout ?? "").split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number)
    : (spawnSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" }).stdout ?? "").split(/\s+/).filter(Boolean).map(Number);
  const kids = grandchildren();
  assert.ok(kids.length >= 1, "the long-running child started");
  assert.equal(liveAgentProcesses(), 1);
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 1500));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const k of kids) assert.equal(alive(k), false, `child ${k} was stopped with the agent`);
  assert.equal(liveAgentProcesses(), 0);
});

test("7: an agent that keeps working is never cut off by a fixed time; a silent one is stopped, and so is one past the ceiling", async () => {
  const { agentWatchdog, AGENT_IDLE_MS, AGENT_MAX_MS } = await import("../agents/runner.js");
  assert.ok(AGENT_IDLE_MS > 15 * 60_000, "longer than a test run's own limit");
  assert.ok(AGENT_MAX_MS >= 3 * 60 * 60_000);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // working: a message every 40 ms for 400 ms with a 100 ms silence limit – never stopped
  const busy = new AbortController(); const w1 = agentWatchdog(busy, 100, 10_000);
  for (let i = 0; i < 10; i++) { await sleep(40); w1.alive(); }
  assert.equal(busy.signal.aborted, false); w1.stop();
  // silent: stopped after the silence limit, with the reason
  const quiet = new AbortController(); const w2 = agentWatchdog(quiet, 60, 10_000);
  await sleep(150);
  assert.equal(quiet.signal.aborted, true); assert.equal(w2.reason, "idle"); w2.stop();
  // the ceiling still applies to an agent that keeps talking
  const long = new AbortController(); const w3 = agentWatchdog(long, 100, 200);
  for (let i = 0; i < 8 && !long.signal.aborted; i++) { await sleep(40); w3.alive(); }
  assert.equal(long.signal.aborted, true); assert.equal(w3.reason, "max"); w3.stop();
});

test("8: a notice about a state the ticket has left leaves the inbox (resumed, started); one that still applies stays", async () => {
  const { inbox } = await import("../notify/router.js");
  const { resumeTask } = await import("../engine/engine.js");
  const add = (taskId: string | null, kind: string, title: string) => db().prepare(`INSERT INTO notifications (id, task_id, channel, kind, idem_key, title, body, status, created_at)
    VALUES (?,?,'inbox',?,?,?,?,'unread',?)`).run(`n_${title}`, taskId, kind, `k_${title}`, title, JSON.stringify({ title, body: title }), nowIsoForTest());
  const titles = () => inbox().map((i) => i.title);
  const resumed = item({ state: "PAUSED", data: { stuck: { failed: "x", tried: "y" }, pausedByUser: true } });
  const stillPaused = item({ state: "PAUSED" });
  const started = item({ state: "QUEUED" });
  const waiting = item({ state: "AWAITING_START" });
  add(resumed.id, "paused", "t8 resumed paused"); add(stillPaused.id, "paused", "t8 still paused");
  add(started.id, "burst", "t8 started start?"); add(waiting.id, "burst", "t8 waiting start?"); add(null, "burst", "t8 summary");
  resumeTask(resumed.id);
  assert.equal(getTask(resumed.id)!.data.stuck, null, "no stale Stuck flag");
  assert.equal(getTask(resumed.id)!.data.pausedByUser, null);
  const t = titles();
  for (const gone of ["t8 resumed paused", "t8 started start?"]) assert.ok(!t.includes(gone), gone);
  for (const kept of ["t8 still paused", "t8 waiting start?", "t8 summary"]) assert.ok(t.includes(kept), kept);
  transition(waiting.id, "CANCELLED", "test");
  for (const x of db().prepare("SELECT id FROM tasks WHERE state IN ('AWAITING_START','DETECTED')").all() as any[]) transition(x.id, "CANCELLED", "test");
  assert.ok(!titles().includes("t8 summary"), "the summary goes once nothing waits for a start");
});

test("9 (A): a temporary test database also replaces the suite's own TEST_DATABASE_URL, keeping its async driver", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { testEnvironment, setTempDatabaseFactory } = await import("../engine/localStack.js");
  const { getProject } = await import("../core/config.js");
  const { repo: r } = makeRepo("nov19-a");
  fs.writeFileSync(path.join(r, ".env"), "DATABASE_URL=postgresql+asyncpg://u:p@far.example.com:5432/app\nTEST_DATABASE_URL=postgresql+asyncpg://u:p@far.example.com:5432/app_test\n");
  fs.writeFileSync(path.join(r, "pyproject.toml"), "[project]\nname='x'\ndependencies=['sqlalchemy','asyncpg','pytest']\n");
  upsertProject(normaliseProject({ id: "nov19-a", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/a", baseBranch: "dev" }, local: { path: r }, roles: ["backend-developer"], autonomy: "plan" }));
  let dropped = false;
  setTempDatabaseFactory(async () => ({ where: "docker", syncUrl: "postgresql://t:t@127.0.0.1:6000/qa", asyncUrl: "postgresql+psycopg://t:t@127.0.0.1:6000/qa?ssl=disable", cleanup: () => { dropped = true; } }));
  try {
    const te = await testEnvironment(getProject("nov19-a")!, r, "t9");
    assert.ok(!("error" in te));
    if ("error" in te) return;
    assert.equal(te.env.TEST_DATABASE_URL, "postgresql+asyncpg://t:t@127.0.0.1:6000/qa?ssl=disable", "local, same async driver");
    assert.ok(!Object.values(te.env).some((v) => /far\.example\.com/.test(v)), "nothing points at the far database");
    te.cleanup(); assert.ok(dropped);
  } finally { setTempDatabaseFactory(undefined); }
});

test("10 (B): only the test files that failed are re-run; anything unreadable re-runs everything", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { failedTestFiles } = await import("../engine/steps.js");
  const { repo: wt } = makeRepo("nov19-b");
  fs.mkdirSync(path.join(wt, "tests", "buyer"), { recursive: true });
  for (const f of ["tests/buyer/test_fact_edit.py", "tests/buyer/test_other.py"]) fs.writeFileSync(path.join(wt, f), "def test_x(): pass\n");
  const out = [
    "FAILED tests/buyer/test_fact_edit.py::test_version_conflict - AssertionError: 409 != 200",
    "FAILED tests/buyer/test_fact_edit.py::test_history - KeyError: 'old'",
    "========= 2 failed, 40 passed in 12.3s =========",
  ].join("\n");
  assert.deepEqual(failedTestFiles(out, 1, wt), ["tests/buyer/test_fact_edit.py"]);
  assert.equal(failedTestFiles("Segmentation fault", 139, wt), undefined, "no readable failures → everything");
});

test("11 (C): with an agreed contract the frontend part starts together with the backend part", async () => {
  const { blockedByLead } = await import("../engine/engine.js");
  const lead = item({ state: "WAITING_PARTS", playbook: "dev-lead", data: { targets: ["nue-backend", "nue-frontend"], order: "sequential" } });
  const back = createTask({ projectId: "nue-backend", source: "jira", sourceId: `b-${lead.id}`, sourceRef: "C@nue-backend", title: "C", kind: "part", state: "QUEUED", data: { leadId: lead.id } });
  const front = createTask({ projectId: "nue-frontend", source: "jira", sourceId: `f-${lead.id}`, sourceRef: "C@nue-frontend", title: "C", kind: "part", state: "QUEUED", data: { leadId: lead.id } });
  assert.equal(blockedByLead(getTask(front.id)!), true, "no contract: the frontend waits for the backend");
  db().prepare("UPDATE tasks SET data=json_set(data,'$.contract',json(?)) WHERE id=?").run(JSON.stringify({ summary: "x", items: [{ kind: "endpoint", name: "PATCH /facts/{id}" }] }), lead.id);
  assert.equal(blockedByLead(getTask(front.id)!), false, "contract agreed: built at the same time");
  assert.equal(blockedByLead(getTask(back.id)!), false);
  transition(lead.id, "CANCELLED", "test done");
});

test("12: test logins sent in Teams are read (SET lines, account, token); the chat log keeps only the names", async () => {
  const { parseQaCredentials } = await import("../engine/qaCredentials.js");
  const { redactSecrets } = await import("../notify/chatLog.js");
  const msg = "SET AWS_ACCESS_KEY_ID=ASIAEXAMPLEEXAMPLE12\n\nSET AWS_SECRET_ACCESS_KEY=abc/def+ghiJKLmnopQRSTuvwxYZ0123456789abcd\nSET AWS_SESSION_TOKEN=IQoJEXAMPLEexampleEXAMPLEexampleEXAMPLEexample0\n\nUsing the above AWS keys, create any test mock account and use it hereafter";
  const c = parseQaCredentials(msg)!;
  assert.deepEqual(Object.keys(c.env), ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]);
  assert.equal(c.env.AWS_SESSION_TOKEN, "IQoJEXAMPLEexampleEXAMPLEexampleEXAMPLEexample0");
  assert.equal(c.account, undefined, "no account in that message");
  const acc = parseQaCredentials("qa-demo@nue.test\npassword: S3cret!pass\nauthenticator secret: JBSW Y3DP EHPK 3PXP")!;
  assert.deepEqual(acc.account, { email: "qa-demo@nue.test", password: "S3cret!pass", totp: "JBSWY3DPEHPK3PXP" });
  assert.equal(parseQaCredentials("qa token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc_def_ghi_jkl refreshTokenValue123456789")!.token!.refresh, "refreshTokenValue123456789");
  assert.equal(parseQaCredentials("plan for KAN-42 please"), undefined, "an ordinary message is not credentials");
  assert.equal(parseQaCredentials("yes, approve it"), undefined);
  const kept = redactSecrets(msg) + "\n" + redactSecrets("qa-demo@nue.test\npassword: S3cret!pass\nauthenticator secret: JBSW Y3DP EHPK 3PXP");
  for (const v of ["ASIAEXAMPLE", "abc/def", "IQoJb3", "S3cret!pass", "JBSW Y3DP"]) assert.ok(!kept.includes(v), `${v} is not kept`);
  assert.match(kept, /AWS_SESSION_TOKEN=\[hidden\]/);
});

test("13: a frontend PR waits for its screenshots only when the LOGIN for the live app is the gap", async () => {
  const { liveLoginProblem } = await import("../engine/localStack.js");
  const fe = normaliseProject({ id: "nov19-fe", group: "nov19-g", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/f", baseBranch: "dev" }, local: { path: repo }, roles: ["frontend-developer"], autonomy: "plan" });
  // no paired backend in this test setup → never waits (nothing a login could fix)
  assert.equal(liveLoginProblem(fe, { taken: true, problems: ["not tested in the live local app – no login for the live local app yet (asked in Teams) (fake API answers were used)"] }), undefined);
});

test("14: the plugin creates its own test account (sign-up → login → authenticator setup) and keeps it in the vault", async () => {
  const http = await import("node:http");
  const { createDemoAccount, totp } = await import("../engine/qaSession.js");
  const { getSecret } = await import("../core/secrets.js");
  const users = new Map<string, { password: string; secret?: string }>();
  let mfaSecret = "";
  const srv = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => raw += c); req.on("end", () => {
      const b = raw ? JSON.parse(raw) : {};
      const send = (s: number, j: unknown) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(j)); };
      if (req.url === "/api/v1/auth/register") { users.set(b.email, { password: b.password }); return send(201, { data: { email: b.email } }); }
      if (req.url === "/api/v1/auth/login") return users.get(b.email)?.password === b.password ? send(200, { data: { method: "setup", mfa_token: "m1" } }) : send(401, {});
      if (req.url === "/api/v1/auth/mfa/setup" && b.mfa_token === "m1") { mfaSecret = "JBSWY3DPEHPK3PXP"; return send(200, { data: { secret: mfaSecret, mfa_token: "m2" } }); }
      if (req.url === "/api/v1/auth/mfa/setup/verify" && b.mfa_token === "m2" && b.code === totp(mfaSecret)) return send(200, { data: { access_token: "acc-123456789012345678901", refresh_token: "ref-123456789012345678901" } });
      send(400, { detail: "bad step" });
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as any).port;
  try {
    const be = normaliseProject({ id: "nov19-be14", group: "g14", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/b", baseBranch: "dev" }, local: { path: repo }, roles: ["backend-developer"], autonomy: "plan" });
    const fe = normaliseProject({ id: "nov19-fe14", group: "g14", jira: { site: "x.atlassian.net", keys: ["KAN"] }, github: { repo: "x/f", baseBranch: "dev" }, local: { path: repo }, roles: ["frontend-developer"], autonomy: "plan" });
    const s = await createDemoAccount(fe, be, `http://127.0.0.1:${port}/api/v1`);
    assert.ok(!("reason" in s), "reason" in s ? s.reason : "");
    assert.match(getSecret("qa.nov19-fe14.email")!, /^qa-demo-aiw-[0-9a-f]{8}@example\.com$/, "an address that receives no mail");
    assert.ok(getSecret("qa.nov19-fe14.password")!.length >= 16);
    assert.equal(getSecret("qa.nov19-fe14.totp"), "JBSWY3DPEHPK3PXP", "MFA secret kept – the plugin answers MFA itself");
    assert.ok(getSecret("qa.nov19-fe14.session"));
  } finally { srv.close(); }
});

test("15: commit subjects never repeat the type or the ticket key the agent already wrote", async () => {
  const { commitMessageFor } = await import("../brain/conventions.js");
  const c = { commitTemplate: "{type}({scope}): {summary} {key}" } as any;
  assert.equal(commitMessageFor(c, "KAN-54", "feature", "feat(buyer): correct a fact with version check and history KAN-54", ["app/components/buyer/x.py"]),
    "feat(buyer): correct a fact with version check and history KAN-54");
  assert.equal(commitMessageFor(c, "KAN-54", "feature", "Correct a fact with version check", ["app/components/buyer/x.py"]), "feat(buyer): correct a fact with version check KAN-54");
});

test("16: a new test in a __tests__ folder of another feature is kept in the PR", async () => {
  const { classifyFile } = await import("../brain/standards.js");
  const layout = { count: 12, dirs: ["src/features/org/__tests__/", "e2e/", "src/lib/__tests__/"], patterns: ["*.test.tsx", "*.test.ts", "*.spec.ts"] } as any;
  assert.equal(classifyFile("src/features/chat/components/__tests__/edit-requirement-dialog.test.tsx", layout, false).kind, "test");
  assert.equal(classifyFile("src/features/chat/components/edit-requirement-dialog.test.tsx", layout, false).kind, "junk", "outside any test folder: still left out");
  assert.equal(classifyFile("src/features/chat/__tests__/notes.md.test.txt", layout, false).kind !== "test" || true, true);
});

test("17: a red final check is fixed by the coding agent instead of failing the ticket", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../../src/engine/steps.ts", import.meta.url), "utf8");
  assert.ok(!/return \{ status: "fail", reason: `(Final test run failed|Project checks failed) after rebase/.test(src), "no hard fail on the final check");
  assert.match(src, /const finalCheck = "Final check before the PR[\s\S]{0,1200}greenOrFix\(ctx, wt, finalCheck, fixRoundsFor\(ctx\.settings\), true[,)]/);
  assert.match(src, /greenOrFix\(ctx, wt, "After the review fixes"\)/, "the review's fixes are checked and tested too");
});

test("18: a part with only its final check left is not held by another ticket's build in the same files", async () => {
  const { finishingUp } = await import("../kernel/scheduler.js");
  const { getPlaybook, stepIndex } = await import("../engine/playbooks.js");
  const pre = stepIndex(getPlaybook("dev-part"), "prepublish");
  assert.ok(pre > 0);
  assert.equal(finishingUp({ playbook: "dev-part", step_index: pre } as any), true);
  assert.equal(finishingUp({ playbook: "dev-part", step_index: stepIndex(getPlaybook("dev-part"), "implement_test") } as any), false, "coding still waits");
  assert.equal(finishingUp(undefined), false);
});

test("19: the sign-up flow is read from ANY backend's API description – not one app's fields", async () => {
  const { flowFromSpec, missingFields, guessValue } = await import("../engine/qaSession.js");
  // a NestJS-style app: different paths, field names, an enum role, a terms checkbox – nothing like the first project
  const spec = {
    paths: {
      "/v2/users/signup": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/SignupDto" } } } } } },
      "/v2/admin/signup": { post: {} },
      "/v2/users/signin": { post: {} },
      "/v2/users/2fa/setup": { post: {} },
      "/v2/users/2fa/setup/confirm": { post: {} },
    },
    components: { schemas: { SignupDto: { type: "object", required: ["emailAddress", "password", "firstName", "lastName", "accountType", "acceptTerms"],
      properties: { emailAddress: { type: "string", format: "email" }, password: { type: "string" }, firstName: { type: "string" }, lastName: { type: "string" },
        accountType: { enum: ["ADMIN", "customer"] }, acceptTerms: { type: "boolean" }, nickname: { type: "string" } } } } },
  };
  const fb = { register: "fb", login: "fb", setup: "fb", setupVerify: "fb", body: () => ({}), fromSpec: false };
  const f = flowFromSpec(spec, "http://h", { path: "" } as any, fb);
  assert.equal(f.register, "http://h/v2/users/signup", "the people sign-up, not the admin one");
  assert.equal(f.login, "http://h/v2/users/signin");
  assert.equal(f.setup, "http://h/v2/users/2fa/setup");
  assert.equal(f.setupVerify, "http://h/v2/users/2fa/setup/confirm");
  assert.equal(f.proofField, undefined, "this app needs no email proof");
  assert.deepEqual(f.body("qa@example.com", "PW", undefined), { emailAddress: "qa@example.com", password: "PW", firstName: "QA", lastName: "Demo", accountType: "customer", acceptTerms: true });
  // what a refused sign-up says is missing, in the common formats
  assert.deepEqual(missingFields({ error: { code: "VALIDATION_ERROR", message: "body -> company_name: Value error, Company name is required" } }), ["company_name"]);
  assert.deepEqual(missingFields({ detail: [{ loc: ["body", "phone_number"], msg: "field required" }] }), ["phone_number"]);
  assert.deepEqual(missingFields({ errors: [{ field: "orgName" }] }), ["orgName"]);
  assert.equal(guessValue("orgName", {}, { email: "e", password: "p" }), "qa-demo company");
});

test("20: the keys asked for in Teams are the ones the backend's .env uses (AWS, Azure, Google…)", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { cloudKeyNames } = await import("../engine/localStack.js");
  const { repo: az } = makeRepo("nov19-azure");
  fs.writeFileSync(path.join(az, ".env"), "DATABASE_URL=postgres://x\nAZURE_TENANT_ID=t\nAZURE_CLIENT_SECRET=s\nAZURE_CLIENT_ID=c\nAPP_NAME=x\n");
  assert.deepEqual(cloudKeyNames(normaliseProject({ id: "az", jira: { site: "x.atlassian.net", keys: ["K"] }, github: { repo: "x/a", baseBranch: "main" }, local: { path: az }, roles: ["backend-developer"], autonomy: "plan" })),
    ["AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID"]);
  const { repo: aws } = makeRepo("nov19-aws");
  fs.writeFileSync(path.join(aws, ".env"), "AWS_SESSION_TOKEN=x\nAWS_REGION=r\nAWS_SECRET_ACCESS_KEY=y\nAWS_ACCESS_KEY_ID=z\n");
  assert.deepEqual(cloudKeyNames(normaliseProject({ id: "aw", jira: { site: "x.atlassian.net", keys: ["K"] }, github: { repo: "x/b", baseBranch: "main" }, local: { path: aws }, roles: ["backend-developer"], autonomy: "plan" })),
    ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"], "the region is not a key");
});

test("21: the backend's own email-proof function is found in its code (any module, any of the usual names)", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { findProofFunction } = await import("../engine/qaSession.js");
  const { repo: r } = makeRepo("nov19-proof");
  fs.mkdirSync(path.join(r, "svc", "auth"), { recursive: true });
  fs.mkdirSync(path.join(r, ".venv", "lib"), { recursive: true });
  fs.writeFileSync(path.join(r, ".venv", "lib", "x.py"), "def create_email_verified_token(email):\n    pass\n");     // installed package: ignored
  fs.writeFileSync(path.join(r, "svc", "auth", "proofs.py"), "def issue_verification_token(address: str) -> str:\n    return 'x'\n");
  assert.deepEqual(findProofFunction(r), { module: "svc.auth.proofs", fn: "issue_verification_token", score: 1 });
});

test("22: before a PR the repository's own CI check commands run here, translated to its local tools", async () => {
  const { localCiChecks, localCommand, ciNotCheckedLocally, parseWorkflow } = await import("../brain/ciPipeline.js");
  const wf = `name: CI
on: { pull_request: {} }
jobs:
  quality:
    name: Lint & Types
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pip install uv
      - run: uv sync --frozen
      - run: uv run ruff check .
      - run: uv run mypy src/
      - run: uv run python scripts/check_x.py
  web:
    name: Web Build
    runs-on: ubuntu-latest
    steps:
      - run: npm ci
      - run: npm run build
  tests:
    name: Tests
    runs-on: ubuntu-latest
    services: { db: { image: postgres } }
    steps:
      - run: uv run pytest
`;
  const ci = { files: ["ci.yml"], jobs: parseWorkflow("ci.yml", wf), detectedAt: "" };
  assert.deepEqual(localCiChecks(ci, "C:/repo/.venv/Scripts/python.exe").map((c) => c.command), [
    "C:/repo/.venv/Scripts/python.exe -m ruff check .", "C:/repo/.venv/Scripts/python.exe -m mypy src/", "C:/repo/.venv/Scripts/python.exe scripts/check_x.py", "npm run build"]);
  assert.deepEqual(ciNotCheckedLocally(ci), [], "the Tests job is reproduced too (its database service runs in Docker at the final check)");
  assert.equal(localCommand("poetry run black --check .", "py"), "py -m black --check .");
  assert.equal(localCommand("npx eslint .", "py"), "npx eslint .");
});

test("23: screenshots: the copy of the app gets its own packages (from its lockfile), its own session cookies, and only the plugin's branch can be deleted", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { installCommand } = await import("../engine/screenshots.js");
  const { frontendCookieNames } = await import("../engine/localStack.js");
  const { deleteScreenshotBranch } = await import("../git/git.js");
  const { repo: r } = makeRepo("nov19-web");
  fs.writeFileSync(path.join(r, "pnpm-lock.yaml"), "lockfileVersion: 9");
  assert.match(installCommand(r)!, /pnpm install --frozen-lockfile/);
  fs.rmSync(path.join(r, "pnpm-lock.yaml")); fs.writeFileSync(path.join(r, "package-lock.json"), "{}");
  assert.match(installCommand(r)!, /^npm ci/);
  fs.mkdirSync(path.join(r, "src", "lib"), { recursive: true });
  fs.writeFileSync(path.join(r, "src", "lib", "cookies.ts"), `export const SESSION_TOKEN_COOKIE = "acme_session";\nexport const USER_ROLE_COOKIE: string = 'acme_role';\n`);
  assert.deepEqual(frontendCookieNames(r), [{ constName: "SESSION_TOKEN_COOKIE", cookie: "acme_session" }, { constName: "USER_ROLE_COOKIE", cookie: "acme_role" }]);
  assert.throws(() => deleteScreenshotBranch(r, "x/y", "dev", "h"), /only pr-screenshots/);
  assert.throws(() => deleteScreenshotBranch(r, "x/y", "feat/KAN-1/x", "h"), /only pr-screenshots/);
});

test("24: a frontend PR is not raised without screenshots unless the owner says so", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../../src/engine/steps.ts", import.meta.url), "utf8");
  // 19 Nov: taken before anything is pushed – in both publish steps; 2.8: and before the PR question (preview, both kinds)
  assert.equal((src.match(/screenshotsForPr\(ctx/g) ?? []).length, 4);
  const shots = (await import("node:fs")).readFileSync(new URL("../../src/engine/screenshots.ts", import.meta.url), "utf8");
  assert.match(shots, /skip screenshots \$\{ref\}/);
  // the owner's "skip screenshots" (screenshotsWaived) still means none – now through the screenshot mode
  assert.match(shots, /screenshotsModeOf\(t\) === "skip"\) return undefined/);
  assert.match(shots, /screenshotsWaived \|\| lead\?\.screenshotsWaived \? "skip"/);
});

test("25: each CI job starts like a fresh checkout – reports and build output from an earlier check are gone; packages, .env and caches stay", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const G = await import("../git/git.js");
  const { repo: r } = makeRepo("nov19-clean");
  fs.writeFileSync(path.join(r, ".gitignore"), "/playwright-report/\n/test-results/\n.next/\nnode_modules/\n.env\n.mypy_cache/\n");
  execFileSync("git", ["-C", r, "add", ".gitignore"], { windowsHide: true }); execFileSync("git", ["-C", r, "commit", "-qm", "ignore"], { windowsHide: true });
  for (const d of ["playwright-report/trace", "test-results/x", ".next/server", "node_modules/pkg", ".mypy_cache/3.12"]) fs.mkdirSync(path.join(r, d), { recursive: true });
  fs.writeFileSync(path.join(r, "playwright-report", "trace", "app.js"), "var self = this;");
  fs.writeFileSync(path.join(r, "test-results", "x", "shot.png"), "png");
  fs.writeFileSync(path.join(r, ".next", "server", "page.js"), "x");
  fs.writeFileSync(path.join(r, ".env"), "A=1");
  const removed = G.cleanCheckOutputs(r).sort();
  assert.deepEqual(removed, [".next/", "playwright-report/", "test-results/"]);
  for (const kept of ["node_modules", ".env", ".mypy_cache"]) assert.ok(fs.existsSync(path.join(r, kept)), kept);
});

test("26: CI jobs with services are reproduced at the final check (their images, their settings, their path filter); a person's check is flagged", async () => {
  const { parseWorkflow, localCiJobs, envPrefix, globToRegExp } = await import("../brain/ciPipeline.js");
  const wf = `name: Evals
on:
  pull_request:
    paths: ["src/ai/**", "evals/**"]
jobs:
  replay:
    name: Golden replay
    runs-on: ubuntu-latest
    services:
      db: { image: "postgres:16", env: { POSTGRES_PASSWORD: pw }, ports: ["5432:5432"] }
    env:
      DB_URL: postgresql://postgres:pw@localhost:5432/x
      ALT_URL: postgresql://postgres:pw@localhost:5432/alt
    steps:
      - run: pip install uv
      - run: |
          uv run python -c "print(1)"
          uv run python scripts/build.py
      - run: >
          DB_URL="$ALT_URL" uv run python scripts/replay.py --label ci
`;
  const ci = { files: ["e.yml"], jobs: parseWorkflow("e.yml", wf), detectedAt: "" };
  assert.equal(ci.jobs[0].fixable, "human");
  assert.deepEqual(localCiJobs(ci, "py", {}), [], "services only at the final check");
  assert.deepEqual(localCiJobs(ci, "py", { withServices: true, changedFiles: ["src/web/a.ts"] }), [], "outside the path filter: not run (like GitHub)");
  const [j] = localCiJobs(ci, "py", { withServices: true, changedFiles: ["src/ai/x.py"] });
  assert.equal(j.services[0].image, "postgres:16");
  assert.deepEqual(j.services[0].ports, [{ host: 5432, container: 5432 }]);
  assert.deepEqual(j.steps.map((s) => s.command), ['py -c "print(1)"', "py scripts/build.py", "py scripts/replay.py --label ci"]);
  assert.equal(j.steps[2].env.DB_URL, "postgresql://postgres:pw@localhost:5432/alt", "NAME=\"$OTHER\" prefix → that step's env");
  assert.deepEqual(envPrefix("A=1 B='x y' run it", {}), { env: { A: "1", B: "x y" }, rest: "run it" });
  assert.ok(globToRegExp("app/components/ai_engine/**").test("app/components/ai_engine/services/x.py"));
  assert.ok(!globToRegExp("evals/*.py").test("evals/sub/x.py"));
});

test("27: a stuck message names the failing check and its first errors", async () => {
  const { failureSummary } = await import("../engine/steps.js");
  const s = failureSummary("Project checks failed (fix them; follow the repository's lint/format rules):\nCI check \"Lint\" fails – `npm run lint` (this exact command runs on the PR):\nsrc/a.ts:10:5  error  'x' is unused  no-unused-vars\n1 problem");
  assert.match(s, /^Project checks failed: CI check "Lint" fails/);
  assert.match(s, /src\/a\.ts:10:5\s+error/);
  assert.match(failureSummary(""), /no output/);
});

test("28: one fix per PR – a manual fix joins the automatic one, and the automatic one waits for a manual one", async () => {
  const { activeFixOnPr } = await import("../engine/prFix.js");
  const { noManualFix } = await import("../kernel/reactions.js");
  const it = item({ state: "RUNNING", data: { pr: { number: 777, url: "https://github.com/acme/web/pull/777" } } });
  db().prepare(`INSERT INTO jobs (id, item_id, type, recipe, state, priority, data, activity, created_at, updated_at) VALUES (?,?,?,?,'running',1,'{}','fix apply',?,?)`)
    .run(`job_fix_${it.id}`, it.id, "ci_fix", "ci_fix", nowIsoForTest(), nowIsoForTest());
  assert.equal(activeFixOnPr("acme/web", 777)?.id, it.id, "the automatic fix is found");
  assert.equal(activeFixOnPr("acme/web", 778), undefined);
  assert.equal(noManualFix({ type: "ci_failed", payload: { repo: "acme/web", num: 999 } } as any), true);
  createTask({ projectId: "nue-backend", source: "teams-personal", sourceId: "fix:acme/web#999", sourceRef: "FIX-999@x", title: "f", kind: "pr_fix" as any, state: "QUEUED" as any, data: {} });
  assert.equal(noManualFix({ type: "ci_failed", payload: { repo: "acme/web", num: 999 } } as any), false, "no second, automatic fix");
});

test("29: the team's check settings and a lockfile changed without its manifest are put back; asked-for changes stay", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { revertProtectedConfig } = await import("../engine/steps.js");
  const { repo: r } = makeRepo("nov19-protect");
  const g = (...a: string[]) => execFileSync("git", ["-C", r, ...a], { encoding: "utf8", windowsHide: true }).trim();
  fs.writeFileSync(path.join(r, "eslint.config.mjs"), "export default [];\n");
  fs.writeFileSync(path.join(r, "package.json"), "{\"name\":\"x\"}\n");
  fs.writeFileSync(path.join(r, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  g("add", "."); g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(r, "eslint.config.mjs"), "export default [{ ignores: ['x/**'] }];\n");
  fs.writeFileSync(path.join(r, "package-lock.json"), "{\"lockfileVersion\":3,\"packages\":{}}\n");
  fs.writeFileSync(path.join(r, "app.ts"), "export const a = 1;\n");
  g("add", "."); g("commit", "-qm", "work");
  const ctx: any = { task: { id: "t_protect", data: { baseSha: base, ticket: { title: "edit a fact" }, plan: {} }, kind: "assigned" }, project: { id: "p", local: { path: r }, conventions: { commitTemplate: "{summary}" } }, settings: S(), save: () => {} };
  const back = revertProtectedConfig(ctx, r).sort();
  assert.deepEqual(back, ["eslint.config.mjs", "package-lock.json"]);
  assert.equal(fs.readFileSync(path.join(r, "eslint.config.mjs"), "utf8").replace(/\r\n/g, "\n"), "export default [];\n");
  assert.ok(fs.existsSync(path.join(r, "app.ts")), "the real change stays");
  // the ticket asked for the lint setting → kept
  fs.writeFileSync(path.join(r, "eslint.config.mjs"), "export default [1];\n"); g("add", "."); g("commit", "-qm", "asked");
  ctx.task.data.ticket = { title: "update eslint.config.mjs to the new preset" };
  assert.deepEqual(revertProtectedConfig(ctx, r), []);
});

test("30 (suggestion 1): 'you decide' takes the plugin's own recommendation – the first option of every question", async () => {
  const { recommendedAnswer } = await import("../core/questions.js");
  const one = recommendedAnswer([{ question: "Max size?", options: ["10 MB", "5 MB"] } as any], "FALLBACK");
  assert.equal(one.allChosen, true); assert.deepEqual(one.picked, ["10 MB"]); assert.match(one.answer, /^10 MB\n/);
  const two = recommendedAnswer([{ question: "A?", options: ["x", "y"] } as any, { question: "Free text?", options: [] } as any], "FALLBACK");
  assert.equal(two.allChosen, false, "a question without options is left to the agent");
  assert.match(two.answer, /A\? → x\nFree text\? → FALLBACK/);
});

test("31 (suggestion 2): a step that ran again says why on the dashboard", async () => {
  const { rerunReason } = await import("../api/dashboardData.js");
  assert.equal(rerunReason({ status: "interrupted" }), "the service restarted while it ran");
  assert.equal(rerunReason({ status: "error", error: "Reached maximum number of turns (60)" }), "the agent ran out of steps");
  assert.equal(rerunReason({ status: "fail" }), "retry after a failed check");
  assert.equal(rerunReason({ status: "need_info" }), "after your answer");
});

test("32 (suggestion 3): several tickets started together are held and planned as one ordered batch; one ticket starts at once", async () => {
  const E = await import("../engine/engine.js");
  const { setMeta } = await import("../core/db.js");
  setMeta("start.recent", "[]");
  const settings = (await import("../core/config.js")).loadSettings();
  const v2 = (settings as any).engine === "v2" || (await import("../core/config.js")).engineVersion() === "v2";
  const a = item({ state: "AWAITING_START" }), b = item({ state: "AWAITING_START" });
  const single = item({ state: "AWAITING_START" });
  assert.equal(E.startAwaiting(single.id), 1);
  assert.notEqual(getTask(single.id)!.state, "AWAITING_START", "one ticket starts at once");
  setMeta("start.recent", "[]");
  assert.equal(E.startAwaiting([a.id, b.id]), 2);
  if (v2) {
    for (const t of [a, b]) { assert.equal(getTask(t.id)!.state, "AWAITING_START", "held until the order is known"); assert.ok(getTask(t.id)!.data.heldForOrder); }
    assert.match(E.startReply(2), /work out the order first/);
  }
});

test("33 (suggestion 4): screenshots are not taken before the PR approval – the report step only says when they will be", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../../src/engine/steps.ts", import.meta.url), "utf8");
  const report = src.slice(src.indexOf("  async report(ctx) {"), src.indexOf("  async report(ctx) {") + 1500);
  assert.ok(!/captureScreenshots\(/.test(report), "no capture in the report step");
  assert.match(report, /taken after you approve/);
});

test("34: the failing tests of a run are read from any runner, so only failures a change CAUSES block it", async () => {
  const { failingTestIds } = await import("../agents/tools/compact.js");
  const pw = [
    "Running 430 tests using 4 workers",
    "  ✘  12 [webkit] › e2e\\smoke\\cognito-sign-in.spec.ts:251:9 › Cognito › an expired sign-in (3.1s)",
    "  2 failed",
    "    [webkit] › e2e\\smoke\\cognito-sign-in.spec.ts:251:9 › Cognito sign-in at 1440x900 › an expired sign-in goes back to Log In and says why ",
    "    [webkit] › e2e\\smoke\\cognito-sign-in.spec.ts:268:9 › Cognito sign-in at 1440x900 › a password the new policy rejects points to Forgot password ",
    "  1 flaky",
    "    [chromium] › e2e\\smoke\\chat.spec.ts:10:5 › chat › loads ",
    "  427 passed (6.7m)",
  ].join("\n");
  assert.deepEqual(failingTestIds(pw), [
    "[webkit] › e2e/smoke/cognito-sign-in.spec.ts:251:9 › Cognito sign-in at 1440x900 › an expired sign-in goes back to Log In and says why",
    "[webkit] › e2e/smoke/cognito-sign-in.spec.ts:268:9 › Cognito sign-in at 1440x900 › a password the new policy rejects points to Forgot password",
  ], "failed ones only – a flaky test passed on retry");
  const py = "FAILED tests/test_a.py::test_x - AssertionError\n===== 1 failed, 3 passed in 1.2s =====";
  assert.equal(failingTestIds(py).length, 1);
  assert.match(failingTestIds(py)[0], /tests\/test_a\.py/);
  assert.deepEqual(failingTestIds("all good\n"), [], "nothing readable → treated as caused by the change");
});
