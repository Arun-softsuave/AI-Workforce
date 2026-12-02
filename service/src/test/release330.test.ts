import "./helpers.js";
import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { paths } from "../core/paths.js";
import { setSenders } from "../notify/router.js";
import { createTask, getTask, transition } from "../engine/tasks.js";
import { agentEnv } from "../agents/runner.js";
import { screenshotNeeds } from "../engine/screenshotNeeds.js";
import { parseSessionOutput, pickRoles, isPluginStack, rolesOf } from "../engine/localSession.js";
import { missingShots, MAX_SHOTS, SETTLE_HELPER } from "../engine/screenshots.js";
import { parseDeviceLogin, setSsoLoginSpawn, _resetSsoLogins } from "../engine/ssoLogin.js";
import { ssoKeys, dropCachedRoleKeys, MIN_LEFT_MS } from "../engine/ssoKeys.js";
import { classifySignIn, retryAfterFor } from "../engine/cloudKeys.js";
import { runCompactTool } from "../agents/tools/compact.js";
import { parseMigration, alembicMigrations, migrationHeads, migrationClash, rechainMigration } from "../engine/migrationHeads.js";
import { taskBudget, budgetNote, DEFAULT_PER_TASK } from "../engine/budget.js";
import { builderCheatSheet } from "../engine/steps/claudeLead.js";
import { OPERATOR_ACTIONS } from "../chat/operator.js";
import { setSsoProbe } from "../engine/autoResume.js";

// 3.3 (2 Dec, from the KAN-127 rerun): fewer tokens (no claude.ai account connectors), screenshots that sign in without
// the sign-in when the change isn't about it and show only what proves the change, honest Teams notes, fewer wasted waits.

const S = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings);
saveSettings(S());
setSenders({ desktop: { send: async () => undefined } } as any);
const { repo } = makeRepo("r330");
upsertProject(normaliseProject({ id: "r330", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/r330", baseBranch: "main" }, local: { path: repo }, roles: ["fullstack-developer"] } as any));

test("A1: every agent runs without the claude.ai account's connectors – with the Claude login and with an API key", () => {
  assert.equal(agentEnv("claude-login").ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(agentEnv("claude").ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(agentEnv("claude-login").ANTHROPIC_API_KEY, undefined);
});

test("C1: the sign-in is needed only when the change is about signing in – a role file in an auth folder is not", () => {
  const kan127 = screenshotNeeds({
    changedFiles: ["src/features/approvals/components/finance-review-panel.tsx", "src/features/auth/buyer-roles.ts", "src/features/approvals/__tests__/api.test.ts"],
    diff: '+<div className="sm:flex md:grid">Restricted</div>',
    otherFiles: ["app/components/buyer/services/commercial_access.py", "app/components/buyer/api/v1/me.py"],
    criteria: ["AC1. Commercial fields are filtered by the caller's commercial grant", "AC3. Finance review panel"],
  });
  assert.deepEqual([kan127.loginNeeded, kan127.cloudNeeded, kan127.mobileNeeded, kan127.uiChanged], [false, false, false, true]);
  assert.equal(screenshotNeeds({ changedFiles: ["src/features/auth/login-form.tsx"] }).loginNeeded, true);
  assert.equal(screenshotNeeds({ changedFiles: ["src/app/page.tsx"], criteria: ["The MFA code is asked once"] }).loginNeeded, true);
  assert.equal(screenshotNeeds({ changedFiles: ["src/app/page.tsx"], otherDiffs: ['+    s3 = boto3.client("s3")'] }).cloudNeeded, true);
  assert.equal(screenshotNeeds({ changedFiles: ["src/app/page.tsx"], diff: "+@media (max-width: 640px) { .x { display: none } }" }).mobileNeeded, true);
  assert.equal(screenshotNeeds({ changedFiles: ["src/app/page.tsx"], criteria: ["Works on mobile"] }).mobileNeeded, true);
  assert.equal(screenshotNeeds({ changedFiles: ["src/lib/api.test.ts", "app/x.py"] }).uiChanged, false, "tests and backend only: no pictures");
  assert.equal(screenshotNeeds({ changedFiles: ["src/app/page.tsx"], login: "real" }).loginNeeded, true);
  assert.equal(screenshotNeeds({ changedFiles: ["src/auth/login.tsx"], login: "local-session" }).loginNeeded, false);
});

test("C2: the local session is made only on the plugin's own backend copy with its own temporary database", () => {
  const wt = path.join(paths.worktrees(), "r330", "x-api");
  assert.equal(isPluginStack({ dir: wt, tempDb: true, origin: "http://127.0.0.1:5000" }), true);
  assert.equal(isPluginStack({ dir: wt, tempDb: false, origin: "http://127.0.0.1:5000" }), false, "the .env database: never");
  assert.equal(isPluginStack({ dir: repo, tempDb: true, origin: "http://127.0.0.1:5000" }), false, "not the plugin's copy: never");
  assert.equal(isPluginStack({ dir: wt, tempDb: true, origin: "https://dev.example.com" }), false, "a server: never");
});

test("C2: the session script's answer, the roles asked for and the roles a 'who am I' answer names", () => {
  assert.deepEqual(parseSessionOutput('log line\n{"access":"a.b.c","refresh":"r"}\n'), { access: "a.b.c", refresh: "r" });
  assert.equal(parseSessionOutput("no json")?.access, undefined);
  assert.deepEqual(parseSessionOutput('{"error":"no owner"}'), { error: "no owner" });
  assert.deepEqual(pickRoles(["Finance Reviewer", "owner"], ["owner", "approver", "finance_reviewer"]), ["finance_reviewer", "owner"]);
  assert.deepEqual(pickRoles(["nobody"], ["owner", "approver"]), ["owner"]);
  assert.deepEqual(pickRoles([], ["owner", "approver"]), ["owner", "approver"], "nothing asked: every role");
  assert.deepEqual(rolesOf({ data: { role: "buyer", memberships: [{ roles: ["finance_reviewer"] }] } }).sort(), ["buyer", "finance_reviewer"]);
});

test("C5: a picture is only taken when its criterion's text is on screen; MISSING lines name what has no picture", () => {
  assert.match(SETTLE_HELPER, /export async function proof\(/);
  assert.match(SETTLE_HELPER, /MISSING /);
  assert.equal(MAX_SHOTS, 6);
  assert.deepEqual(missingShots('ok\nMISSING .aiw-shots/out/restricted-desktop.png "Restricted"\nMISSING .aiw-shots/out/restricted-desktop.png "Restricted"\n'),
    [{ file: ".aiw-shots/out/restricted-desktop.png", text: "Restricted" }]);
});

test("F1: the AWS sign-in link and code come from the CLI's own output – the pre-filled link first", () => {
  const out = "Browser will not be automatically opened.\nPlease visit the following URL:\n\nhttps://device.sso.us-east-1.amazonaws.com/\n\nThen enter the code:\n\nPVTG-TTDL\n\nAlternatively, you may visit the following URL which will autofill the code upon loading:\nhttps://device.sso.us-east-1.amazonaws.com/?user_code=PVTG-TTDL\n";
  assert.deepEqual(parseDeviceLogin(out), { url: "https://device.sso.us-east-1.amazonaws.com/?user_code=PVTG-TTDL", code: "PVTG-TTDL" });
});

test("C3: keys with less than 45 minutes left are not handed out – that cached entry is dropped and the keys exported again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-awscache-"));
  fs.writeFileSync(path.join(dir, "old.json"), JSON.stringify({ ProviderType: "sso", Credentials: { AccessKeyId: "ASIAOLD", SecretAccessKey: "s", SessionToken: "t", Expiration: new Date(Date.now() + 10 * 60_000).toISOString() } }));
  fs.writeFileSync(path.join(dir, "other.json"), JSON.stringify({ Credentials: { AccessKeyId: "ASIAOTHER" } }));
  const answers = [
    { AccessKeyId: "ASIAOLD", SecretAccessKey: "s", SessionToken: "t", Expiration: new Date(Date.now() + 10 * 60_000).toISOString() },
    { AccessKeyId: "ASIANEW", SecretAccessKey: "s2", SessionToken: "t2", Expiration: new Date(Date.now() + 60 * 60_000).toISOString() },
  ];
  let calls = 0;
  const keys = ssoKeys("p330", () => JSON.stringify(answers[Math.min(calls++, 1)]), dir);
  assert.equal(keys?.AWS_ACCESS_KEY_ID, "ASIANEW");
  assert.equal(fs.existsSync(path.join(dir, "old.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "other.json")), true, "nothing else is touched");
  assert.equal(dropCachedRoleKeys(dir, "ASIANOPE"), false);
  assert.ok(MIN_LEFT_MS >= 45 * 60_000);
});

test("E2: a sign-up the app refuses as invalid is a plugin problem, not 'unclear' – and no retry is promised for it", () => {
  const c = classifySignIn({ status: 422, text: "creating the test account failed (HTTP 422 VALIDATION_ERROR – body -> industry: Value error, Choose an industry)" });
  assert.equal(c.cause, "signup_outdated");
  assert.equal(retryAfterFor("signup_outdated", 0), undefined);
  assert.ok(retryAfterFor("throttled", 0));
  assert.equal(classifySignIn({ status: 422, text: "something else" }).cause, "unknown");
});

test("D1: a test file that ran out of time on its own is not run again in the same ticket", async () => {
  const t = createTask({ projectId: "r330", source: "jira", sourceId: "r330-d1", sourceRef: "KAN-3301", title: "d1", kind: "assigned", data: {} });
  const profile = { testCommand: `"${process.execPath}" -e "setTimeout(() => {}, 20000)"`, testFiles: "append" as const, timeoutMs: 1500, taskId: t.id };
  const first = await runCompactTool("run_tests", { files: ["tests/test_slow.py"] }, repo, profile);
  assert.match(first.text, /will not be run again/);
  assert.deepEqual(getTask(t.id)!.data.testTimeouts, ["tests/test_slow.py"]);
  const second = await runCompactTool("run_tests", { files: ["tests/test_slow.py::test_a"] }, repo, profile);
  assert.match(second.text, /^Not run/);
  // a batch that times out names no single file – nothing is blocked, the helper is told to split it
  const t2 = createTask({ projectId: "r330", source: "jira", sourceId: "r330-d1b", sourceRef: "KAN-3302", title: "d1b", kind: "assigned", data: {} });
  const batch = await runCompactTool("run_tests", { files: ["tests/a.py", "tests/b.py"] }, repo, { ...profile, taskId: t2.id });
  assert.match(batch.text, /smaller groups/);
  assert.equal(getTask(t2.id)!.data.testTimeouts, undefined);
});

test("D3: two migration heads after the rebase – our migration is re-chained onto the base's newest, from the files alone", () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-alembic-"));
  const v = path.join(r, "alembic", "versions");
  fs.mkdirSync(v, { recursive: true });
  fs.writeFileSync(path.join(r, "alembic.ini"), "[alembic]\nscript_location = alembic\n");
  const mig = (file: string, rev: string, down: string) => fs.writeFileSync(path.join(v, file), `"""x\n\nRevision ID: ${rev}\nRevises: ${down}\n"""\nrevision: str = "${rev}"\ndown_revision: str | None = ${down === "None" ? "None" : `"${down}"`}\n`);
  mig("0001_init.py", "0001", "None");
  // a docstring that only MENTIONS down_revision must not count
  fs.writeFileSync(path.join(v, "0002_merge.py"), `"""merge\ndown_revision=None; alembic needs one head\n"""\nrevision = "0002"\ndown_revision = (\n    "0001",\n)\n`);
  mig("0003_notifications.py", "0003_notifications", "0002");
  mig("0003_finance.py", "0003_finance", "0002");
  assert.deepEqual(parseMigration(fs.readFileSync(path.join(v, "0002_merge.py"), "utf8")), { rev: "0002", down: ["0001"] });
  assert.equal(migrationHeads(alembicMigrations(r)).length, 2);
  const clash = migrationClash(r, ["alembic/versions/0003_finance.py", "app/x.py"])!;
  assert.deepEqual(clash.ours.map((m) => m.rev), ["0003_finance"]);
  assert.equal(rechainMigration(r, clash), "alembic/versions/0003_finance.py");
  assert.equal(migrationHeads(alembicMigrations(r)).length, 1);
  assert.match(fs.readFileSync(path.join(v, "0003_finance.py"), "utf8"), /Revises: 0003_notifications/);
  assert.equal(migrationClash(r, ["app/x.py"]), undefined, "a clash this work didn't cause is not touched");
});

test("E3: budgets fit the 3.2 counting, and the note says what the numbers say", () => {
  const p = normaliseProject({ id: "b330", local: { path: repo } } as any);
  p.budget = { perTaskTokens: { S: 150_000, M: 600_000, L: 1_500_000 }, dailyTokens: 4_000_000 };
  assert.equal(taskBudget(p, "L"), DEFAULT_PER_TASK.L, "the old default written at set-up means the default");
  p.budget = { perTaskTokens: { S: 1, M: 2, L: 3 }, dailyTokens: 9 };
  assert.equal(taskBudget(p, "L"), 3, "a budget someone chose stays");
  const over = budgetNote("KAN-127", 10_491_158, 1_500_000, false);
  assert.match(over.title, /over its token budget/);
  assert.doesNotMatch(`${over.title} ${over.body}`, /80%/);
  assert.match(budgetNote("KAN-1", 820, 1000, false).title, /82%/);
});

test("B1: the builders get each repository's rules card – read instead of the files it condenses", () => {
  const s = builderCheatSheet([{ repo: "nue-backend", card: "- money is Decimal\n- tests in tests/" }, { repo: "empty", card: "" }]);
  assert.match(s, /### nue-backend/);
  assert.match(s, /money is Decimal/);
  assert.doesNotMatch(s, /### empty/);
  assert.equal(builderCheatSheet([]), "");
});

test("C3: resume of a ticket waiting for an expired AWS sign-in checks it first and sends the sign-in link instead", async () => {
  const ref = "KAN-3309";
  const l = createTask({ projectId: "r330", source: "jira", sourceId: `r330-${ref}`, sourceRef: ref, title: ref, kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: ref, title: ref } } });
  db().prepare("UPDATE tasks SET data=json_set(data,'$.blocked',json(?)) WHERE id=?").run(JSON.stringify({ reason: "qa-login", ssoProfile: "p330", why: "sso expired" }), l.id);
  transition(l.id, "PAUSED", "waits for the AWS sign-in");
  setSsoProbe(() => false);
  // a fake AWS CLI that prints a link and a code
  setSsoLoginSpawn(() => {
    const p: any = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    setTimeout(() => p.stdout.emit("data", "https://device.sso.example/?user_code=ABCD-EFGH\nThen enter the code:\nABCD-EFGH\n"), 10);
    return p;
  });
  const prevPath = process.env.PATH;
  try {
    const r = await OPERATOR_ACTIONS.resume(ref, undefined, "Sneha");
    assert.match(r, /still waits for the AWS sign-in/);
    assert.equal(getTask(l.id)!.state, "PAUSED", "not resumed – it would fail the same way");
    setSsoProbe(() => true);
    assert.match(await OPERATOR_ACTIONS.resume(ref, undefined, "Sneha"), /continues/);
    assert.equal(getTask(l.id)!.state, "QUEUED");
  } finally { _resetSsoLogins(); process.env.PATH = prevPath; }
});
