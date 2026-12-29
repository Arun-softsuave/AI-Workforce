import "./helpers.js";
// Runs with every 3.8 item on (the ask ladder, skill / source gates and tool clean-up have their own tests in release380.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { leadToolHandlers, leadToolNames, queueLeadMessage, leadTeamsSent, LEAD_SERVER, LEAD_TOOLS_RULE, PLAN_SECTION, type LeadHolder } from "../agents/tools/leadTools.js";
import { saveSettings, DEFAULT_SETTINGS } from "../core/config.js";
import { setSenders, inbox } from "../notify/router.js";
import type { Notice } from "../notify/channels.js";
import { createTask, getTask } from "../engine/tasks.js";
import { createDoc, readDoc } from "../knowledge/designDoc.js";
import { getActivity } from "../live/activity.js";

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");
const mk = (itemId = "LEAD-1", taskId = "task-lead-1") => {
  const holder: LeadHolder = {};
  return { holder, h: leadToolHandlers({ taskId, itemId, holder }) };
};

test("lead tool names and rule", () => {
  assert.equal(LEAD_SERVER, "aiw_lead");
  const names = leadToolNames();
  assert.equal(names.length, 22);   // 3.10: + need_source; 3.9: + brain_search;2.6.7: + ci_checks; 3.1: + request_info, flag_situation; 3.3.3: + ci_checks_result; 3.5.1: + accept_failures; 3.7: + requirements_map
  for (const t of ["ask_user", "request_plan_approval", "report_progress", "design_doc_outline", "design_doc_section", "design_doc_update", "handoff_note", "finish", "send_teams", "queue_change", "source_skip"])
    assert.ok(names.includes(`mcp__aiw_lead__${t}`), t);
  assert.ok(!names.includes("mcp__aiw_lead__design_doc_read"), "3.8 (B3): folded into design_doc_section");
  assert.match(LEAD_TOOLS_RULE, /END YOUR TURN/);
  assert.match(LEAD_TOOLS_RULE, /send_teams/);
  assert.match(LEAD_TOOLS_RULE, /queue_change/);
});

test("ask_user records the questions; an empty list is rejected", async () => {
  const { holder, h } = mk();
  const empty = await h.ask_user({ questions: [] });
  assert.match(text(empty), /at least one question/);
  assert.equal(holder.outcome, undefined);
  await h.ask_user({ questions: ["  ", ""] });
  assert.equal(holder.outcome, undefined);
  // 3.8 (C1): a bare question is refused until the ladder is climbed
  assert.match(text(await h.ask_user({ questions: ["Partial refunds?", "Who may refund?"] })), /climb the ladder/);
  assert.equal(holder.outcome, undefined);
  const lad = { checked: ["ticket", "code"], why_it_matters: "a wrong guess changes the data model" };
  const r = await h.ask_user({ questions: [{ question: "Partial refunds?", ...lad, options: ["yes", "no"] }, { question: "Who may refund?", ...lad, options: ["admins", "everyone"] }] });
  assert.equal(text(r), "Questions recorded. End your turn now; you will be resumed with the answers.");
  assert.equal((holder as any).outcome?.kind, "ask");
  assert.deepEqual((holder as any).outcome?.questions?.map((q: any) => q.question), ["Partial refunds?", "Who may refund?"]);
  // 23 Nov (§8): questions keep their options (recommended first) so Teams and the dashboard can offer them
  await h.ask_user({ questions: [{ question: "Refund limit?", ...lad, options: ["1000", "500", "none"] }] });
  assert.deepEqual((holder as LeadHolder).outcome?.questions?.map((q: any) => q.options), [["1000", "500", "none"]]);
  assert.match(text(await h.ask_user({ questions: Array.from({ length: 9 }, (_, i) => `q${i}`) })), /at most 4/);
});

test("request_plan_approval records the plan and writes it into the design document (created when missing)", async () => {
  const { holder, h } = mk("LEAD-2");
  assert.equal(readDoc("LEAD-2"), undefined);
  const r = await h.request_plan_approval({ summary: "Add refunds", plan: "1. Endpoint\n2. Button\n3. Tests" });
  assert.match(text(r), /^Plan sent for approval\. End your turn now\./);
  assert.deepEqual(holder.outcome, { kind: "plan", summary: "Add refunds", plan: "1. Endpoint\n2. Button\n3. Tests" });
  assert.equal(readDoc("LEAD-2")!.sections[PLAN_SECTION], "1. Endpoint\n2. Button\n3. Tests");
});

test("report_progress records the live line", async () => {
  const { holder, h } = mk("LEAD-3", "task-lead-3");
  assert.equal(text(await h.report_progress({ text: "Writing the refund endpoint", pct: 40 })), "ok");
  const a = getActivity("task-lead-3")!;
  assert.equal(a.line, "Writing the refund endpoint");
  assert.equal(a.step, "claude_lead");
  assert.equal(a.agent, "lead");
  assert.equal(a.progress, 40);
  assert.equal(holder.outcome, undefined);
});

test("design_doc_read / design_doc_update", async () => {
  const { h } = mk("LEAD-4");
  assert.equal(text(await h.design_doc_read({})), "No design document yet.");
  createDoc("LEAD-4", { title: "Refunds" });
  assert.equal(text(await h.design_doc_update({ section: "Tests", text: "refund.test.ts covers zero amounts", reason: "tests planned" })), "updated");
  assert.match(text(await h.design_doc_read({})), /refund\.test\.ts covers zero amounts/);
  assert.match(text(await h.design_doc_update({ section: "Nonsense", text: "x" })), /^Not updated: .*Sections: /);
});

test("finish records summary, criteria and gaps", async () => {
  const { holder, h } = mk("LEAD-5");
  const r = await h.finish({ summary: "Refunds done", criteria: [{ criterion: "Refund button", evidence: "app.test.ts:12" }], gaps: ["No e2e test"] });
  assert.equal(text(r), "Recorded. End your turn now.");
  assert.deepEqual(holder.outcome, { kind: "finish", summary: "Refunds done", criteria: [{ criterion: "Refund button", evidence: "app.test.ts:12" }], gaps: ["No e2e test"] });
});

test("an existing outcome is replaced only by ask or plan", async () => {
  const { holder, h } = mk("LEAD-6");
  await h.finish({ summary: "done", criteria: [] });
  const r = await h.ask_user({ questions: [{ question: "Really?", checked: ["ticket", "code"], why_it_matters: "scope", options: ["yes", "no"] }] });
  assert.match(text(r), /replaces the earlier finish/);
  assert.equal(holder.outcome!.kind, "ask");
  const f = await h.finish({ summary: "done again", criteria: [] });
  assert.match(text(f), /was not recorded/);
  assert.equal(holder.outcome!.kind, "ask");
  await h.request_plan_approval({ summary: "s", plan: "p" });
  assert.equal(holder.outcome!.kind, "plan");
});

// ------------------------------------------------------------------ Teams chat with the ticket's session

const sent: Notice[] = [];
setSenders({ desktop: { send: async (n: Notice) => { sent.push(n); return undefined; } } });
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });
const leadTask = (ref: string) => createTask({ projectId: "p-lt", source: "jira", sourceId: ref, sourceRef: ref, title: "Refunds", kind: "assigned", data: { feedback: ["earlier"] } });

test("send_teams sends the message for the ticket as written (title 💬 <ref>, never cut)", async () => {
  const t = leadTask("LT-1");
  const { h } = mk(t.id, t.id);
  sent.length = 0;
  assert.equal(text(await h.send_teams({ text: "The refund button is on the order page." })), "sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, "💬 LT-1");
  assert.equal(sent[0].body, "The refund button is on the order page.");
  assert.equal(sent[0].taskRef, "LT-1");
  assert.equal(sent[0].kind, "info");
  assert.equal(leadTeamsSent(t.id), 1);
  // a second message is not swallowed as a duplicate; a long one goes out whole (23 Nov, §9 – the channel splits it)
  const nine = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join("\n");
  assert.equal(text(await h.send_teams({ text: `${nine}\n\n\n\n` })), "sent");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body, nine);
  assert.ok(inbox(true).some((x) => x.task_id === t.id && x.title === "💬 LT-1"), "kept in the inbox record");
  assert.match(text(await h.send_teams({ text: "  " })), /Nothing was sent/);
  assert.equal(sent.length, 2);
});

test("queue_change appends the change to the ticket's feedback", async () => {
  const t = leadTask("LT-2");
  const { h, holder } = mk(t.id, t.id);
  assert.equal(text(await h.queue_change({ text: "Also show the refund date" })), "queued – applied in your next work turn");
  assert.deepEqual(getTask(t.id)!.data.feedback, ["earlier", "Also show the refund date"]);
  assert.match(text(await h.queue_change({ text: "" })), /Nothing was queued/);
  assert.equal(getTask(t.id)!.data.feedback.length, 2);
  assert.equal(holder.outcome, undefined);
});

test("messages sent while the session works reach it in the next tool reply, once", async () => {
  const t = leadTask("LT-3");
  const { h } = mk(t.id, t.id);
  queueLeadMessage(t.id, "Why a new table?");
  queueLeadMessage(t.id, "Also add a CSV export");
  assert.equal(getTask(t.id)!.data.leadInbox.length, 2);
  const r = text(await h.report_progress({ text: "building" }));
  assert.match(r, /^ok\n\nNew message from the user – answer it with send_teams \(that confirms you got it\); record a change with queue_change: Why a new table\?/);
  assert.match(r, /New message from the user .*: Also add a CSV export$/);
  // 3.5.1 (L30): handed over once, kept until the lead answers (send_teams / queue_change)
  assert.equal(getTask(t.id)!.data.leadInbox.length, 2);
  assert.ok(getTask(t.id)!.data.leadInbox.every((m: any) => m.deliveredAt));
  assert.equal(text(await h.report_progress({ text: "still building" })), "ok");   // not repeated
  await h.queue_change({ text: "add a CSV export" });
  assert.deepEqual(getTask(t.id)!.data.leadInbox, []);
  queueLeadMessage(t.id, "status?");
  process.env.AIW_V37_OFF = "rtm";   // this test is about the inbox, not the ticket map (release370.test.ts covers the map)
  try { assert.match(text(await h.finish({ summary: "done", criteria: [] })), /^Recorded\. End your turn now\.\n\nNew message from the user .*: status\?$/); }
  finally { delete process.env.AIW_V37_OFF; }
});
