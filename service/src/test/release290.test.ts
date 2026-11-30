import "./helpers.js";
import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db } from "../core/db.js";
import { setSenders } from "../notify/router.js";
import { createTask, getTask, transition, type Task } from "../engine/tasks.js";
import { requestApproval } from "../approvals/approvals.js";
import { handleChatMessage } from "../intake/teamsIntent.js";
import { operatorEnabled, setOperatorTurnForTests, OPERATOR_ACTIONS, plainDecision, operatorContext } from "../chat/operator.js";
import { echoToTeams } from "../api/actions.js";
import { canonicalOp, judge, operatorFixturePath } from "../bench/conductorEval.js";

// 2.9 (30 Nov): the Teams Operator – messages the exact commands don't cover go to one Claude session that acts with the
// plugin's tools (like a Claude Code terminal); the old chain answers when it is off or fails.

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings;
  patch(s); return s;
};
saveSettings(S());
const sent: { title: string; body: string }[] = [];
setSenders({ desktop: { send: async (n: any) => { sent.push({ title: n.title, body: n.body }); return undefined; } } } as any);
const { repo } = makeRepo("r290");
upsertProject(normaliseProject({ id: "r290", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/r290", baseBranch: "main" }, local: { path: repo }, roles: ["frontend-developer"] } as any));
let n = 0;
const lead = (state = "RUNNING", data: Record<string, any> = {}): { lead: Task; part: Task } => {
  const ref = `KAN-29${++n}`;
  const l = createTask({ projectId: "r290", source: "jira", sourceId: `r290-${ref}`, sourceRef: ref, title: ref, kind: "assigned", state: state as any, data: { ticket: { key: ref, title: ref }, ...data } });
  db().prepare("UPDATE tasks SET playbook='dev-claude' WHERE id=?").run(l.id);
  const p = createTask({ projectId: "r290", source: "jira", sourceId: `r290-${ref}@r290`, sourceRef: `${ref}@r290`, title: ref, kind: "part", state: state as any, data: { leadId: l.id, ticket: { key: ref, title: ref } } });
  return { lead: getTask(l.id)!, part: getTask(p.id)! };
};

test("2.9: the Operator is off unless you switch it on – and never with the mock model", () => {
  const before = process.env.AIW_OPERATOR;
  delete process.env.AIW_OPERATOR;                           // tests run with AIW_OPERATOR=0 (helpers.ts) – look at the settings themselves here
  assert.equal(operatorEnabled(S()), false);
  assert.equal(operatorEnabled(S((s) => { s.operator = { enabled: true }; })), false, "mock model: no Operator");
  assert.equal(operatorEnabled({ ...S((s) => { s.operator = { enabled: true }; }), models: { ...DEFAULT_SETTINGS.models, provider: "claude" } } as Settings), true);
  process.env.AIW_OPERATOR = "0";
  assert.equal(operatorEnabled({ ...S((s) => { s.operator = { enabled: true }; }), models: { ...DEFAULT_SETTINGS.models, provider: "claude" } } as Settings), false, "AIW_OPERATOR=0 turns it off");
  if (before === undefined) delete process.env.AIW_OPERATOR; else process.env.AIW_OPERATOR = before;
});

test("2.9: free wording goes to the Operator; exact commands, secrets and a plain yes for the one waiting item never do", async () => {
  const seen: string[] = [];
  setOperatorTurnForTests(async (text) => { seen.push(text); return `operator: ${text}`; });
  try {
    const free = await handleChatMessage("bypass the MFA and take the screenshots for KAN-1", "Sneha");
    assert.equal(free, "operator: bypass the MFA and take the screenshots for KAN-1");
    // a secret is taken before anything reads the message
    seen.length = 0;
    await handleChatMessage("SET AWS_ACCESS_KEY_ID=AKIAEXAMPLEEXAMPLE12", "Sneha");
    assert.equal(seen.length, 0, "credentials never reach a model");
    // an exact command keeps its fast path
    const { part } = lead();
    await handleChatMessage(`skip screenshots ${part.source_ref}`, "Sneha");
    assert.equal(seen.length, 0);
    // exactly one approval waits: "yes" is settled by the fast rules
    const w = lead("AWAITING_APPROVAL");
    requestApproval(w.lead.id, "create_pr", {});
    await handleChatMessage("yes", "Sneha");
    assert.equal(seen.length, 0, "a plain yes for the only waiting item stays with the rules");
    // "Ok" quoting a DIFFERENT (paused) item goes to the Operator – it means: continue that one
    const pz = lead("RUNNING");
    transition(pz.lead.id, "PAUSED", "conflicts");
    await handleChatMessage("Ok", "Sneha", { quotedItem: pz.lead.source_ref! } as any);
    assert.deepEqual(seen, ["Ok"]);
  } finally { setOperatorTurnForTests(undefined); }
});

test("2.9: when the Operator gives up before acting, the usual path answers", async () => {
  setOperatorTurnForTests(async () => undefined);
  try {
    const r = await handleChatMessage("what is going on with everything?", "Sneha");
    assert.ok(r && !/^operator:/.test(r), "answered by the usual chain");
  } finally { setOperatorTurnForTests(undefined); }
});

test("2.9: screenshots_mode sets the ticket and its repositories, and the work paused for the screenshots goes on", async () => {
  const { lead: l, part } = lead("RUNNING", {});
  db().prepare("UPDATE tasks SET data=json_set(data,'$.blocked',json(?)) WHERE id=?").run(JSON.stringify({ reason: "qa-login", why: "sso expired" }), part.id);
  transition(part.id, "PAUSED", "screenshots wait for the sign-in");
  const r = await OPERATOR_ACTIONS.screenshotsMode(l.source_ref!, "test_data", "Sneha");
  assert.match(r, /test data/);
  assert.equal(getTask(l.id)!.data.screenshotsMode, "test_data");
  assert.equal(getTask(part.id)!.data.screenshotsMode, "test_data");
  assert.equal(getTask(part.id)!.state, "QUEUED", "the paused repository continues");
  assert.equal(getTask(part.id)!.data.blocked, null);
});

test("2.9: resume continues a paused ticket with your note; a pause that offered to resolve a big conflict takes it as your go-ahead", async () => {
  const { lead: l } = lead("RUNNING");
  db().prepare("UPDATE tasks SET data=json_set(data,'$.blocked',json(?)) WHERE id=?").run(JSON.stringify({ reason: "user", why: "Conflicts with the latest dev (5 files conflict – bigger than I resolve without your OK)." }), l.id);
  transition(l.id, "PAUSED", "conflicts");
  const r = await OPERATOR_ACTIONS.resume(l.source_ref!, "keep both validations", "Sneha");
  assert.match(r, /continues with your note/);
  const now = getTask(l.id)!;
  assert.equal(now.state, "QUEUED");
  assert.equal(now.data.baseConflictAsked, true);
  assert.ok(now.data.feedback.some((f: string) => /keep both validations/.test(f)));
  assert.match(await OPERATOR_ACTIONS.resume(l.source_ref!, undefined, "Sneha"), /is not paused/);
});

test("2.9: 'use test data for KAN-x' works as an exact phrase even with the Operator off", async () => {
  const { lead: l } = lead("RUNNING");
  const r = await handleChatMessage(`use test data for the screenshots of ${l.source_ref}`, "Sneha");
  assert.match(r, /screenshots set to test data/);
  assert.equal(getTask(l.id)!.data.screenshotsMode, "test_data");
});

test("2.9: the Operator sees why an item is paused (what 'ok' most likely means) and what is quoted", () => {
  const { lead: l } = lead("RUNNING");
  db().prepare("UPDATE tasks SET data=json_set(data,'$.blocked',json(?)) WHERE id=?").run(JSON.stringify({ reason: "user", why: "the AWS SSO sign-in for nue-dev has expired" }), l.id);
  transition(l.id, "PAUSED", "sso");
  const c = operatorContext({ quotedItem: l.source_ref! });
  assert.match(c, new RegExp(`${l.source_ref} \\[paused: the AWS SSO sign-in for nue-dev has expired\\]`));
  assert.match(c, new RegExp(`QUOTED: the owner replied to our message about ${l.source_ref}`));
  assert.equal(plainDecision("ok", 1), true);
  assert.equal(plainDecision("ok", 0), false, "nothing waits: 'ok' needs the context");
  assert.equal(plainDecision("ok please go ahead with the sso", 1), false);
});

test("2.9: an action sent from a Claude Code terminal is labelled so in Teams – never 'From the dashboard'", async () => {
  const { lead: l } = lead("RUNNING");
  sent.length = 0;
  await echoToTeams(l, "took it over", "ok", "claude-code");
  assert.ok(sent.some((m) => /^✅ From Claude Code – /.test(m.title)));
  await echoToTeams(l, "took it over", "ok");
  assert.ok(sent.some((m) => /^✅ From the dashboard – /.test(m.title)));
  const tools = fs.readFileSync(new URL("../../src/conductor/tools.ts", import.meta.url), "utf8");
  assert.ok(!/decideAndApply\([^)]*ctx\.who, "teams-personal"/.test(tools), "approve / reject follow the order's channel");
});

test("2.9: the bench reads the Operator's calls and its own cases (the KAN-90 phrases)", () => {
  assert.deepEqual(canonicalOp("screenshots_mode", { ref: "kan-52", mode: "test_data" }), { name: "screenshots_mode:test_data", ref: "KAN-52" });
  assert.deepEqual(canonicalOp("control", { action: "resume", ref: "KAN-1" }), { name: "control:resume", ref: "KAN-1" });
  assert.equal(canonicalOp("ci_status", { key: "KAN-3" }).name, "status");
  const cases = JSON.parse(fs.readFileSync(operatorFixturePath(), "utf8")).cases;
  assert.ok(cases.length >= 12);
  for (const k of cases) assert.ok(k.expect?.length || k.noAction, `${k.id} says what is right`);
  const op01 = cases.find((k: any) => k.id === "op-01");
  assert.equal(judge(op01, [canonicalOp("screenshots_mode", { ref: "KAN-52", mode: "test_data" })]).pass, true);
  assert.equal(judge(op01, [canonicalOp("control", { action: "resume", ref: "KAN-52" })]).pass, false);
});
