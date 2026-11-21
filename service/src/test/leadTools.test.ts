import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { leadToolHandlers, leadToolNames, LEAD_SERVER, LEAD_TOOLS_RULE, PLAN_SECTION, type LeadHolder } from "../agents/tools/leadTools.js";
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
  assert.equal(names.length, 6);
  for (const t of ["ask_user", "request_plan_approval", "report_progress", "design_doc_read", "design_doc_update", "finish"])
    assert.ok(names.includes(`mcp__aiw_lead__${t}`), t);
  assert.match(LEAD_TOOLS_RULE, /END YOUR TURN/);
});

test("ask_user records the questions; an empty list is rejected", async () => {
  const { holder, h } = mk();
  const empty = await h.ask_user({ questions: [] });
  assert.match(text(empty), /at least one question/);
  assert.equal(holder.outcome, undefined);
  await h.ask_user({ questions: ["  ", ""] });
  assert.equal(holder.outcome, undefined);
  const r = await h.ask_user({ questions: ["Partial refunds?", "Who may refund?"] });
  assert.equal(text(r), "Questions recorded. End your turn now; you will be resumed with the answers.");
  assert.deepEqual(holder.outcome, { kind: "ask", questions: ["Partial refunds?", "Who may refund?"] });
  assert.match(text(await h.ask_user({ questions: Array.from({ length: 9 }, (_, i) => `q${i}`) })), /at most 8/);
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
  const r = await h.ask_user({ questions: ["Really?"] });
  assert.match(text(r), /replaces the earlier finish/);
  assert.equal(holder.outcome!.kind, "ask");
  const f = await h.finish({ summary: "done again", criteria: [] });
  assert.match(text(f), /was not recorded/);
  assert.equal(holder.outcome!.kind, "ask");
  await h.request_plan_approval({ summary: "s", plan: "p" });
  assert.equal(holder.outcome!.kind, "plan");
});
