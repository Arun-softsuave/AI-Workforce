/**
 * 2.4 – 2.6: every agent gets the complete ticket and what earlier steps decided; nothing already known is read, run or
 * asked again; usage is counted as billed; groups of tickets share knowledge and never collide.
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { adfToText, mapJiraIssue } from "../connectors/jira.js";
import { truncateMiddle } from "../core/util.js";
import { diffItem } from "../intake/intake.js";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask, getTask, mergeData, updateTask, startStep, endStep } from "../engine/tasks.js";
import { ticketText, TICKET_BLOCK_CHARS } from "../engine/steps.js";
import { createDoc } from "../knowledge/designDoc.js";
import {
  usageResetAt, filesFromDesign, designToRequirements, leadSystemPrompt, LEAD_TOOLS_BY_MODE, ticketContext, chatStatus, uniqueLines,
  LEAD_FIX_SYSTEM, LEAD_CHAT_SYSTEM,
} from "../engine/steps/claudeLead.js";
import { LEAD_TOOLS_RULE } from "../agents/tools/leadTools.js";
import { commandKey } from "../git/cmdCache.js";
import { tokensToday, phaseOfStep, phaseCost } from "../engine/budget.js";
import { citedLines, namedFileBlocks } from "../knowledge/goldfish.js";
import { writeCodeNote, sharedNotes, sharedNotesIndex } from "../knowledge/codeNote.js";
import { TRIAGE_BACKOFF_MIN } from "../engine/engine.js";
import { runLookup } from "../agents/lookup.js";
import { db } from "../core/db.js";

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "inbox", fallback: [], quietHours: "off" } });
const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw24-repo-"));
const git = (...a: string[]) => execFileSync("git", a, { cwd: repoDir, stdio: "pipe" }).toString().trim();
git("init", "-q"); git("config", "user.email", "t@example.com"); git("config", "user.name", "T");
fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
fs.writeFileSync(path.join(repoDir, "src", "orders.ts"), Array.from({ length: 300 }, (_, i) => `// line ${i + 1}`).join("\n"));
git("add", "."); git("commit", "-q", "-m", "init");
upsertProject(normaliseProject({ id: "p24", jira: { projectKey: "R" }, github: { repo: "acme/orders", baseBranch: "dev" }, local: { path: repoDir }, roles: ["fullstack-developer"] } as any));

function lead(ref: string, data: Record<string, any> = {}) {
  const t = createTask({ projectId: "p24", source: "jira", sourceId: ref, sourceRef: ref, title: "Order notes", kind: "assigned", data });
  updateTask(t.id, { playbook: "dev-claude", size: "M" });
  const p = createTask({ projectId: "p24", source: "jira", sourceId: `${ref}@p24`, sourceRef: `${ref}@p24`, title: "Order notes", kind: "part", data: { leadId: t.id } });
  updateTask(p.id, { worktree: repoDir, parent_id: t.id, branch: `feat/${ref}/notes` } as any);
  return { lead: getTask(t.id)!, part: getTask(p.id)! };
}

// ------------------------------------------------------------------ 2.4 A: the complete ticket

test("Jira text keeps link addresses, smart-link cards, images, tables and numbered lists", () => {
  const doc = { type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "See the " }, { type: "text", text: "design", marks: [{ type: "link", attrs: { href: "https://www.figma.com/design/AbC/x?node-id=1-2" } }] }] },
    { type: "paragraph", content: [{ type: "inlineCard", attrs: { url: "https://acme.atlassian.net/wiki/spaces/X/pages/123/Spec" } }] },
    { type: "mediaSingle", content: [{ type: "media", attrs: { alt: "mockup.png" } }] },
    { type: "table", content: [
      { type: "tableRow", content: [{ type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Field" }] }] }, { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Limit" }] }] }] },
      { type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "note" }] }] }, { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "500" }] }] }] },
    ] },
    { type: "orderedList", content: [
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "first" }] }] },
      { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "second" }] }] },
    ] },
  ] };
  const s = adfToText(doc);
  assert.match(s, /\[design\]\(https:\/\/www\.figma\.com\/design\/AbC\/x\?node-id=1-2\)/);
  assert.match(s, /https:\/\/acme\.atlassian\.net\/wiki\/spaces\/X\/pages\/123\/Spec/);
  assert.match(s, /\[image: mockup\.png\]/);
  assert.match(s, /\| Field \| Limit \|\n\| --- \| --- \|\n\| note \| 500 \|/);
  assert.match(s, /1\. first\n2\. second/);
});

test("Jira mapping keeps the criteria field, linked tickets, sub-tasks, attachments and the epic's title", () => {
  const i = mapJiraIssue("https://acme.atlassian.net", { id: "1", key: "R-1", fields: {
    summary: "Notes", description: null, status: { name: "To Do" }, labels: [], project: { key: "R" },
    parent: { key: "R-0", fields: { summary: "Order improvements", issuetype: { name: "Epic" } } },
    issuelinks: [{ type: { outward: "blocks", inward: "is blocked by" }, outwardIssue: { key: "R-2", fields: { summary: "API field", status: { name: "Done" } } } }],
    subtasks: [{ key: "R-3", fields: { summary: "UI", status: { name: "To Do" } } }],
    attachment: [{ filename: "spec.pdf", mimeType: "application/pdf", size: 10, content: "u" }],
    customfield_10050: { type: "doc", content: [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "A note is saved" }] }] }] }] },
  } }, "customfield_10050");
  assert.equal(i.parentTitle, "Order improvements");
  assert.deepEqual(i.linkedIssues, [{ key: "R-2", title: "API field", status: "Done", how: "blocks" }]);
  assert.equal(i.subtasks?.[0].key, "R-3");
  assert.equal(i.attachments?.[0].name, "spec.pdf");
  assert.match(i.acceptanceCriteria ?? "", /- A note is saved/);
});

test("ticket text: the answers come first and survive the cut; the description is shortened instead", () => {
  const { lead: t } = lead("R-10", {
    ticket: { key: "R-10", title: "Notes", description: "D".repeat(20_000), comments: Array.from({ length: 10 }, (_, n) => ({ author: "A", body: `comment ${n} ${"c".repeat(800)} END${n}` })),
      acceptanceCriteria: "- note saved", linkedIssues: [{ key: "R-2", title: "API", status: "Done", how: "blocks" }], priority: "High", parentKey: "R-0", parentTitle: "Epic" },
    clarifications: [{ questions: ["How long may a note be?"], answer: "500 characters", by: "you" }],
  });
  const s = ticketText(t, TICKET_BLOCK_CHARS);
  assert.ok(s.length <= TICKET_BLOCK_CHARS + 200, `${s.length}`);
  assert.ok(s.indexOf("500 characters") < s.indexOf("Description:"), "answers before the description");
  assert.match(s, /Acceptance criteria \(from the ticket's field\):\n- note saved/);
  assert.match(s, /blocks: R-2 API \(Done\)/);
  assert.match(s, /Priority: High/);
  assert.match(s, /Epic \/ parent: R-0 – Epic/);
  assert.match(s, /END9/, "a long comment keeps its end");
  assert.match(truncateMiddle("start-" + "x".repeat(1000) + "-the-end", 200), /^start-[\s\S]*-the-end$/);
});

test("a converter change is not a ticket edit: same Jira `updated` → no description_changed event", () => {
  const item: any = { id: "9", key: "R-9", title: "t", description: "new text", status: "To Do", labels: [], updated: "2026-11-25T10:00:00.000+0000", assignee: "me" };
  const prev: any = { issue_id: "9", desc_hash: "old-hash", fields_hash: "x", assignee: "me", status: "To Do", issue_key: "R-9", summary: "t", updated_at: "2026-11-25T10:00:00.000+0000" };
  const project: any = { roles: ["fullstack-developer"] };
  assert.ok(!diffItem(prev, item, "me", project).some((e) => e.type === "description_changed"));
  assert.ok(diffItem({ ...prev, updated_at: "2026-11-24T10:00:00.000+0000" }, item, "me", project).some((e) => e.type === "description_changed"));
});

// ------------------------------------------------------------------ 2.4 B: the Claude path gets what the pipeline had

test("ticket context: the whole ticket, links, documents, scope note, every feedback point once and the questions triage kept", async () => {
  const { lead: t } = lead("R-11", {
    ticket: { key: "R-11", title: "Notes", description: "Buyers add a note." },
    links: [{ url: "https://acme.atlassian.net/wiki/x", kind: "confluence", title: "Spec" }],
    leadDocs: "### Spec\nNotes are plain text.",
    scopeNote: { title: "Order epic", wave: 2, contracts: [{ name: "GET /orders/{id}.note", producer: "R-11" }] },
    feedback: ["Keep the limit at 500", "keep the limit at 500 ", "Show the count"],
    laterQuestions: ["Should admins edit notes?"],
  });
  const c = await ticketContext(t);
  assert.match(c, /Buyers add a note/);
  assert.match(c, /confluence Spec https:\/\/acme\.atlassian\.net\/wiki\/x/);
  assert.match(c, /Notes are plain text/);
  assert.match(c, /Part of a larger scope/);
  assert.equal((c.match(/limit at 500/gi) ?? []).length, 1, "feedback written twice is shown once");
  assert.match(c, /Show the count/);
  assert.match(c, /Should admins edit notes\?/);
  assert.deepEqual(uniqueLines(["a", " A ", "b"]), ["a", "b"]);
});

test("plan approval: the design document's criteria and contract become the ticket's data; its files are read", async () => {
  const { lead: t } = lead("R-12");
  createDoc(t.id, { title: "Notes", sections: { "Acceptance criteria": "- A note is saved\n- A note over 500 chars is refused", Contract: "PATCH /orders/{id} {note: string|null}", "Files to change and why": "- `src/orders.ts:42` – add the field\n- backend:src/api/notes.py – new route\n- tests/test_notes.py" } });
  await designToRequirements(t);
  const d = getTask(t.id)!.data;
  assert.deepEqual(d.requirements.acceptanceCriteria, ["A note is saved", "A note over 500 chars is refused"]);
  assert.match(d.contract.summary, /PATCH \/orders/);
  assert.deepEqual(filesFromDesign("- `src/orders.ts:42` – add\n- backend:src/api/notes.py – new\n- tests/test_notes.py"), ["src/orders.ts", "src/api/notes.py", "tests/test_notes.py"]);
});

test("fix and chat sessions get their own short roles; a chat turn cannot finish, ask or plan", () => {
  const fix = leadSystemPrompt(LEAD_TOOLS_RULE, "fix");
  const chat = leadSystemPrompt(LEAD_TOOLS_RULE, "chat");
  assert.ok(fix.startsWith(LEAD_FIX_SYSTEM) && chat.startsWith(LEAD_CHAT_SYSTEM));
  assert.doesNotMatch(fix, /goldfish_review|request_plan_approval/);
  assert.doesNotMatch(chat, /goldfish_review|request_plan_approval/);
  assert.ok(!LEAD_TOOLS_BY_MODE.chat!.some((t) => ["finish", "ask_user", "request_plan_approval"].includes(t)));
  assert.ok(LEAD_TOOLS_BY_MODE.fix!.includes("ask_user") && LEAD_TOOLS_BY_MODE.fix!.includes("finish"));
});

test("a chat turn knows where the ticket stands: PRs, final checks and the last fixes", () => {
  const { lead: t, part } = lead("R-13");
  mergeData(t.id, { lead: { lastFixes: [{ at: "2026-11-25T10:00:00Z", summary: "Fixed the lint error in notes.ts" }] } });
  mergeData(part.id, { pr: { number: 7, url: "https://github.com/acme/orders/pull/7" }, finalChecks: { passed: true } });
  const s = chatStatus(getTask(t.id)!, [getTask(part.id)!]);
  assert.match(s, /PR https:\/\/github\.com\/acme\/orders\/pull\/7/);
  assert.match(s, /final checks passed/);
  assert.match(s, /Fixed the lint error/);
});

test("a usage limit is waited out: the reset time is read from the message", () => {
  const now = new Date("2026-11-25T10:00:00");
  const at = new Date(usageResetAt("You've hit your 5-hour limit · resets 9pm (Asia/Kolkata)", now));
  assert.equal(at.getHours(), 21);
  assert.ok(Date.parse(usageResetAt("rate_limit_error, try again in 2 hours", now)) >= now.getTime() + 2 * 3_600_000);
  assert.ok(Date.parse(usageResetAt("usage limit", now)) - now.getTime() >= 59 * 60_000, "an hour when it does not say");
  assert.deepEqual(TRIAGE_BACKOFF_MIN, [5, 15, 60]);
});

test("goldfish sees the cited lines, and a missing path that is not a planned new file is flagged", () => {
  const cited = citedLines("Today: `src/orders.ts:250` handles it.");
  assert.deepEqual(cited.get("src/orders.ts"), [250]);
  const out = namedFileBlocks(["src/orders.ts", "src/old.ts", "src/new.ts"], [{ path: repoDir }], cited, new Set(["src/new.ts"]));
  assert.match(out, /250: \/\/ line 250/);
  assert.doesNotMatch(out, /^1: \/\/ line 1$/m, "not the top of the file");
  assert.match(out, /src\/old\.ts\n\(DOES NOT EXIST/);
  assert.match(out, /src\/new\.ts\n\(new file – does not exist yet\)/);
});

// ------------------------------------------------------------------ 2.4 E: usage as billed

test("the daily budget counts cache reads at their real weight (they no longer cut the slots to 1)", () => {
  const { lead: t } = lead("R-14");
  const sid = startStep(t.id, 1, 0, "claude_lead");
  endStep(sid, "ok", { tokensIn: 1_000_000, tokensOut: 10_000, freshIn: 0, cacheRead: 1_000_000, cacheWrite: 0, cost: 0.5 } as any);
  const before = tokensToday("p24");
  assert.ok(before < 200_000, `1M cache reads count as ~100k, not 1M (${before})`);
  assert.equal(phaseOfStep("claude_lead"), "plan & build");
  assert.equal(phaseOfStep("prepublish"), "final checks");
  assert.equal(phaseOfStep("goldfish:readiness"), "fresh-eyes review");
  assert.equal(phaseOfStep("lead:fix"), "fixes");
  const rows = phaseCost([t.id]);
  assert.equal(rows[0].phase, "plan & build");
  assert.ok(rows[0].tokens > 100_000 && rows[0].tokens < 120_000);
  void db;
});

// ------------------------------------------------------------------ 2.5: no repeated work

test("the same command on the same code is one cached result, whatever step runs it; another environment is another result", () => {
  const a = commandKey("npm test", repoDir, {}, "tests");
  const b = commandKey("npm  test", repoDir, {}, "ci:test");
  assert.ok(a && a === b, "label and spacing do not matter");
  assert.notEqual(commandKey("npm test", repoDir, { CI: "true" }, "ci:test"), a, "a different environment is a different result");
});

test("a repeated Jira lookup in the same run gives a pointer; full: true gives it again", async () => {
  const { clients } = await import("../connectors/registry.js");
  const prev = clients.jira;
  clients.jira = () => ({ getIssue: async () => ({ key: "R-2", title: "API field", status: "Done", description: "The note field.", url: "u", comments: [] }) } as any);
  try {
    const scope = {} as any;
    const r1 = await runLookup("jira_get_issue", { key: "R-2" }, scope);
    assert.match(r1.text, /The note field/);
    const r2 = await runLookup("jira_get_issue", { key: "R-2" }, scope);
    assert.match(r2.text, /unchanged since your earlier jira_get_issue result/);
    const r3 = await runLookup("jira_get_issue", { key: "R-2", full: true }, scope);
    assert.match(r3.text, /The note field/);
    const other = await runLookup("jira_get_issue", { key: "R-2" }, {} as any);
    assert.match(other.text, /The note field/, "another run gets the whole result");
  } finally { clients.jira = prev; }
});

test("code notes are shared between tickets while their files are unchanged", () => {
  const { lead: a } = lead("R-15");
  const { lead: b } = lead("R-16");
  writeCodeNote(a.id, "p24", repoDir, "orders.ts builds the order view at line 42.", ["src/orders.ts"]);
  assert.equal(sharedNotes("p24", repoDir, b.id).length, 1);
  assert.match(sharedNotesIndex("p24", repoDir, b.id, (id) => getTask(id)?.source_ref ?? id), /R-15 .*src\/orders\.ts/);
  assert.equal(sharedNotes("p24", repoDir, a.id).filter((n) => n.itemId === a.id).length, 0, "not its own note");
  fs.appendFileSync(path.join(repoDir, "src", "orders.ts"), "\n// changed");
  assert.equal(sharedNotes("p24", repoDir, b.id).filter((n) => n.itemId === a.id).length, 0, "a changed file makes the note stale");
});
