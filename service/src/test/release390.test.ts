/**
 * AIW 3.9.0 – Claude understands every Teams message, and what you send reaches the working session. One guard test
 * (or more) per item T1–T9 of AIW-3.9-Teams-Understanding-Plan.md. Generic fixtures only (no project names).
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { v39On, v39Num, V39_KEYS, saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask, getTask, updateTask } from "../engine/tasks.js";
import { serviceRoot } from "../core/paths.js";
import * as UI from "../engine/userInputs.js";
import * as U from "../intake/understand.js";
import { recordEvent } from "../engine/sessionEvents.js";
import { recordLookup } from "../knowledge/research.js";
import { requiredSources, sourceGate } from "../engine/sourceLedger.js";
import { fitBudget } from "../engine/briefBudget.js";
import { briefOf, helperAgents, UI_resumeBlock } from "../engine/steps/claudeLead.js";
import { survivalBlock } from "../engine/compactState.js";
import { leadToolHandlers, type LeadHolder } from "../agents/tools/leadTools.js";
import { framePointersFor } from "../engine/steps/design_check.js";
import { executeCommand } from "../intake/teamsCommands.js";
import { itemContext } from "../api/dashboardData.js";
import { handleChatMessage } from "../intake/teamsIntent.js";
import { storeToolInputs } from "../conductor/tools.js";

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");
const tick = () => new Promise((r) => setTimeout(r, 30));
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } });

const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw39-repo-"));
fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "x" }));
fs.mkdirSync(path.join(repoDir, "docs", "specs"), { recursive: true });
const pdf = path.join(repoDir, "docs", "orders-api.pdf");
fs.writeFileSync(pdf, "%PDF-1.4 fake");
fs.writeFileSync(path.join(repoDir, "docs", "specs", "a.md"), "# a");
const folder = path.join(repoDir, "docs", "specs");
upsertProject(normaliseProject({ id: "p39", jira: { site: "x", keys: ["ZT"] }, github: { repo: "acme/widgets", baseBranch: "main" }, local: { path: repoDir }, roles: ["fullstack-developer"] } as any));

const FIG = "https://www.figma.com/design/FiLeKey123/App?node-id=12-34";
const FIG2 = "https://www.figma.com/design/OtherKey99/B?node-id=56-78";
const okDeps: UI.CheckDeps = { figma: async (_f, n) => n !== "99:99", jira: async () => true, githubPr: async () => true, head: async (u) => (/missing/.test(u) ? 404 : 200) };
UI.setInputCheckDeps(okDeps);

function item(ref: string, data: Record<string, any> = {}, state?: string) {
  const t = createTask({ projectId: "p39", source: "jira", sourceId: ref, sourceRef: ref, title: "Widget limit", kind: "assigned", data });
  updateTask(t.id, { playbook: "dev-claude", size: "M", ...(state ? { state } : {}) } as any);
  return getTask(t.id)!;
}

// ------------------------------------------------------------------ switches

test("3.9 switches: every item is on by default and AIW_V39_OFF turns one off; numbers have defaults", () => {
  for (const k of V39_KEYS) assert.equal(v39On(k), true, k);
  assert.equal(V39_KEYS.filter((k) => !k.startsWith("brain")).length, 14, "one key per item T1–T9 and C1–C5 (Shared Brain keys: release390brain)");
  process.env.AIW_V39_OFF = "live,keep";
  try { assert.equal(v39On("live"), false); assert.equal(v39On("keep"), false); assert.equal(v39On("brief"), true); }
  finally { delete process.env.AIW_V39_OFF; }
  assert.equal(v39On("store", { workflow: { v39: { store: false } } }), false);
  assert.equal(v39Num("x", 7, { workflow: { v39: {} } }), 7);
});

// ------------------------------------------------------------------ T1 understand

test("T1: Claude's reading keeps every input (Figma, web PDF, local folder, two tickets with their own links); a bare command takes the fast path", async () => {
  const msg = `start ZT-1, design is ${FIG}, spec at https://example.org/docs/orders-api.pdf and ${folder} – keep the old colours`;
  U.setUnderstandRunner(async () => ({ intent: "start", tickets: ["ZT-1"], note: "keep the old colours", confidence: "high", clarify: "",
    inputs: [
      { kind: "figma", url: FIG, path: "", note: "design", forTicket: "ZT-1" },
      { kind: "web_pdf", url: "https://example.org/docs/orders-api.pdf", path: "", note: "spec", forTicket: "ZT-1" },
      { kind: "local_folder", url: "", path: folder, note: "", forTicket: "ZT-1" },
      { kind: "web_page", url: "https://invented.example.com/x", path: "", note: "", forTicket: "ZT-1" },   // not in the message – dropped
    ] }));
  try {
    const u = await U.understandMessage(msg, {}, { roots: [repoDir] });
    assert.equal(u.via, "claude");
    assert.deepEqual(u.tickets, ["ZT-1"]);
    const kinds = u.inputs.map((i) => i.kind).sort();
    assert.deepEqual(kinds, ["figma", "local_folder", "text_note", "web_pdf"]);
    const f = u.inputs.find((i) => i.kind === "figma")!;
    assert.equal(f.fileKey, "FiLeKey123");
    assert.equal(f.nodeId, "12:34", "ids come from the link (code), not from the model");
    assert.ok(!u.inputs.some((i) => /invented/.test(i.url ?? "")), "an invented link is dropped");
    // two tickets, each with its own link
    const two = `ZT-2 uses ${FIG} and ZT-3 uses ${FIG2}, start both`;
    U.setUnderstandRunner(async () => ({ intent: "start", tickets: ["ZT-2", "ZT-3"], note: "", confidence: "high", clarify: "",
      inputs: [{ kind: "figma", url: FIG, path: "", note: "", forTicket: "ZT-2" }, { kind: "figma", url: FIG2, path: "", note: "", forTicket: "ZT-3" }] }));
    const u2 = await U.understandMessage(two);
    assert.deepEqual(u2.inputs.map((i) => [i.forTicket, i.fileKey]), [["ZT-2", "FiLeKey123"], ["ZT-3", "OtherKey99"]]);
  } finally { U.setUnderstandRunner(undefined); }
  // fast path: exact one-line commands never go to the model
  for (const c of ["approve ZT-42", "status", "help", "inbox", "start all", "inputs ZT-1"]) {
    assert.equal(U.isExactCommand(c), true, c);
    assert.equal(U.needsUnderstanding(c), false, c);
  }
  assert.equal(U.needsUnderstanding(`start ZT-1 ${FIG}`), true);
});

test("T1: with no model the code reading still keeps the links per ticket; nothing is invented", async () => {
  const x = UI.extractInputs(`ZT-5 uses ${FIG} and ZT-6 uses ${FIG2}; spec ${pdf}`);
  assert.deepEqual(x.tickets, ["ZT-5", "ZT-6"]);
  assert.deepEqual(x.inputs.map((i) => [i.kind, i.forTicket]), [["figma", "ZT-5"], ["figma", "ZT-6"], ["local_file", "ZT-6"]]);
  const u = await U.understandMessage(`start ZT-5 ${FIG}`);
  assert.equal(u.via, "code");
  assert.equal(u.inputs[0].kind, "figma");
});

// ------------------------------------------------------------------ T2 safety

test("T2: a vague 'ok fine' with two approvals waiting approves nothing; a pasted token and a path outside the allowed folders are refused", () => {
  const vague = U.riskyActionCheck({ intent: "approve", confidence: "low", tickets: [] }, "ok fine", ["ZT-7", "ZT-9"]);
  assert.equal(vague.act, false);
  assert.match((vague as any).ask, /ZT-7/);
  const unclear = U.riskyActionCheck({ intent: "approve", confidence: "high", tickets: ["ZT-7"] }, "hmm maybe ZT-7", ["ZT-7", "ZT-9"]);
  assert.equal(unclear.act, false, "no clear yes");
  assert.match((unclear as any).ask, /Approve ZT-7\? Reply "yes ZT-7"/);
  assert.equal(U.riskyActionCheck({ intent: "approve", confidence: "high", tickets: ["ZT-7"] }, "yes approve ZT-7", ["ZT-7", "ZT-9"]).act, true);
  const outside = path.join(os.tmpdir(), "aiw39-outside", "secret-plan.pdf");
  const s = UI.safeInputs([
    { kind: "web_page", url: "https://example.org/x?access_token=abcdef1234567890" },
    { kind: "text_note", note: "use ghp_abcdefghijklmnopqrstuvwxyz0123" },
    { kind: "local_file", path: outside },
    { kind: "local_file", path: pdf },
  ], { roots: [repoDir] });
  assert.equal(s.ok.length, 1);
  assert.equal(s.ok[0].path, pdf);
  assert.equal(s.refused.length, 3);
  assert.ok(s.refused.some((r) => /outside the folders/.test(r.why)));
  assert.ok(s.refused.filter((r) => /secret/.test(r.why)).length === 2);
  assert.ok(!JSON.stringify(s.refused).includes("ghp_abcdefghijklmnop"), "the secret is not repeated");
});

// ------------------------------------------------------------------ T3 check at once

test("T3: a missing file and a Figma frame that does not exist are reported in the reply; valid ones are confirmed", async () => {
  const checked = await UI.checkInputs([
    { kind: "local_file", path: path.join(repoDir, "docs", "nope.pdf") },
    { ...UI.classifyUrl("https://www.figma.com/design/FiLeKey123/App?node-id=99-99") },
    { kind: "local_file", path: pdf },
    { ...UI.classifyUrl(FIG) },
    { kind: "local_folder", path: folder },
  ], okDeps);
  assert.equal(checked[0].check!.ok, false);
  assert.match(checked[0].check!.detail, /can't open nope\.pdf/);
  assert.equal(checked[1].check!.ok, false);
  assert.match(checked[1].check!.detail, /frame 99-99 was not found/);
  assert.equal(checked[2].check!.ok, true);
  assert.ok(checked[2].fingerprint, "a local file gets a fingerprint");
  assert.equal(checked[3].check!.ok, true);
  assert.match(checked[4].check!.detail, /folder, 1 file/);
  const line = U.inputsReplyLine({ inputs: checked, refused: [], note: "" }, [{ key: "ZT-1", count: 3 }]);
  assert.match(line, /With your orders-api\.pdf, Figma frame 12-34/);
  assert.match(line, /can't open nope\.pdf/);
  assert.match(line, /frame 99-99 was not found/);
});

// ------------------------------------------------------------------ T4 store

test("T4: the ticket data and your-instructions.md hold the inputs; the same link again adds nothing; a ticket not created yet keeps them", async () => {
  const t = item("ZT-10", {}, "AWAITING_START");
  const first = UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG) }, { kind: "local_file", path: pdf }, { kind: "text_note", note: "Keep the old colours on the header." }], { from: "teams", messageId: "m1" });
  assert.equal(first.added.length, 3);
  const data = getTask(t.id)!.data.userInputs as UI.UserInput[];
  assert.equal(data.length, 3);
  assert.equal(data[0].from, "teams");
  assert.equal(data[0].messageId, "m1");
  assert.ok(data.find((i) => i.kind === "local_file")!.fingerprint, "fingerprint stored");
  const file = fs.readFileSync(UI.instructionsFile(t.id), "utf8");
  assert.match(file, /Keep the old colours on the header\./);
  assert.match(file, /FiLeKey123/);
  assert.match(file, /orders-api\.pdf/);
  assert.equal(UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG.replace("www.", "")) }]).added.length, 0, "the same link twice is stored once");
  // a ticket whose item does not exist yet
  await UI.keepPending("ZT-11", [{ ...UI.classifyUrl(FIG2), forTicket: "ZT-11" }]);
  const later = item("ZT-11");
  const moved = await UI.flushPending("ZT-11", later);
  assert.equal(moved.length, 1);
  assert.equal(UI.inputsOf(later.id)[0].fileKey, "OtherKey99");
  assert.equal((await UI.flushPending("ZT-11", later)).length, 0, "moved once");
});

test("T4: the Teams message path stores the links, files and note of 'ZT-12 …' on the ticket (the start pattern no longer drops them)", async () => {
  const t = item("ZT-12", {}, "AWAITING_START");
  const reply = await handleChatMessage(`ZT-12 please use the compact layout for the list, spec in ${pdf}`, "me");
  const ins = UI.inputsOf(t.id);
  assert.ok(ins.some((i) => i.kind === "local_file" && i.path === pdf), JSON.stringify(ins));
  assert.ok(ins.some((i) => i.kind === "text_note" && /compact layout/.test(i.note ?? "")));
  assert.match(reply, /orders-api\.pdf/);
});

test("T4: inputs a start tool call carries are validated (only links the message has) and stored", async () => {
  const t = item("ZT-13");
  const line = await storeToolInputs([{ kind: "figma", url: FIG }, { kind: "web_page", url: "https://not-in-the-message.example.com" }], ["ZT-13"], { who: "me", original: `start ZT-13 with ${FIG}` });
  assert.equal(UI.inputsOf(t.id).length, 1);
  assert.match(line, /Figma frame 12-34/);
});

// ------------------------------------------------------------------ T5 brief + required sources

test("T5: the first brief starts with the section; plan approval is refused until the Figma frame and the PDF are read; an oversized brief keeps the section", async () => {
  const t = item("ZT-20");
  UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG) }, { kind: "local_file", path: pdf }, { kind: "text_note", note: "Show the limit in the header, not the footer." }]);
  const lead = getTask(t.id)!;
  const brief = briefOf(lead, [], "## The ticket\nAdd a widget limit.");
  const blocks = brief.split("\n\n");
  assert.match(blocks[0], /^# Ticket/);
  assert.match(blocks[1], /^## Your instructions from Teams/, "right under the title, before the ticket");
  assert.ok(brief.indexOf("## Your instructions from Teams") < brief.indexOf("## The ticket"));
  assert.match(brief, /Your instruction overrides the ticket on this point/);
  assert.match(brief, /figma_get_design/);
  assert.match(brief, /Read .*orders-api\.pdf/);
  const src = await requiredSources(lead);
  assert.equal(src.filter((s) => s.kind === "user_input").length, 2, "the note is not a source; the frame and the PDF are");
  const gate1 = await sourceGate(t.id);
  assert.match(gate1 ?? "", /Figma frame 12-34/);
  assert.match(gate1 ?? "", /orders-api\.pdf/);
  recordLookup(t.id, "figma", { frame: "12:34" });
  recordEvent(t.id, "source_read", { ref: `file:${pdf.replace(/\\/g, "/").toLowerCase()}` });
  const gate2 = await sourceGate(t.id);
  assert.doesNotMatch(gate2 ?? "", /your /, "both read");
  // the size limit never cuts the section
  const big = `${brief}\n\n## Project knowledge\n${"lorem ipsum ".repeat(20_000)}`;
  assert.match(fitBudget(big, 2_000).text, /## Your instructions from Teams/);
});

// ------------------------------------------------------------------ T6 live

test("T6: an input sent while the session runs reaches it as a user_input context update and blocks finish until read", async () => {
  const t = item("ZT-30", { lead: { sessionId: "s-1", phase: "build" } });
  updateTask(t.id, { state: "RUNNING" } as any);
  const pushed: string[] = [];
  const CU = await import("../engine/contextUpdates.js");
  CU.setContextPusher((id, txt) => { if (id === t.id) pushed.push(txt); return true; });
  try {
    UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG2) }]);
    await tick();
    const ups = getTask(t.id)!.data.contextUpdates as { kind: string; summary: string; file?: string }[];
    assert.ok(ups.some((u) => u.kind === "user_input" && /Figma frame 56-78/.test(u.summary)), JSON.stringify(ups));
    assert.match(pushed.join("\n"), /Context update \(user input\)/);
    assert.match(pushed.join("\n"), /your-instructions\.md/);
  } finally { CU.setContextPusher(undefined); }
  const holder: LeadHolder = {};
  const h = leadToolHandlers({ taskId: t.id, itemId: t.id, holder });
  assert.match(text(await h.finish({ summary: "done", criteria: [] })), /Not finished: the user gave 1 input/);
  assert.equal(holder.outcome, undefined);
  recordLookup(t.id, "figma_get_design", { frame: "56:78" });
  assert.match(text(await h.finish({ summary: "done", criteria: [] })), /Recorded/);
  // a folder counts as read when any file inside it was read (the hook records it)
  const f = item("ZT-31");
  UI.addInputs(f.id, [{ kind: "local_folder", path: folder }]);
  assert.equal(UI.inputReadRef(f.id, "Read", { file_path: path.join(repoDir, "docs", "other.md") }), undefined);
  const ref = UI.inputReadRef(f.id, "Read", { file_path: path.join(folder, "a.md") });
  assert.ok(ref);
  recordEvent(f.id, "source_read", { ref });
  assert.equal(UI.inputGate(f.id, "finish"), undefined);
});

// ------------------------------------------------------------------ T7 keep

test("T7: the kept-state block after a compaction and a resume both hold the inputs with their read state", () => {
  const t = item("ZT-40");
  UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG) }, { kind: "text_note", note: "Only the backend this time." }]);
  const kept = survivalBlock(t.id, []);
  assert.match(kept, /## Your instructions \(from Teams/);
  assert.match(kept, /Only the backend this time\./);
  assert.match(kept, /Figma frame 12-34 .*not read yet/);
  const resumed = UI_resumeBlock(t.id);
  assert.match(resumed, /Figma frame 12-34/);
  assert.match(resumed, /Still not opened: Figma frame 12-34/);
  // a local file that changed since it was given is named
  const tmp = path.join(repoDir, "docs", "changing.md");
  fs.writeFileSync(tmp, "v1");
  const c = item("ZT-41");
  UI.addInputs(c.id, [{ kind: "local_file", path: tmp }]);
  fs.writeFileSync(tmp, "version two, longer");
  assert.match(UI_resumeBlock(c.id), /Changed since the user gave them \(read again\): changing\.md/);
});

// ------------------------------------------------------------------ T8 helpers + checks

test("T8: the design check picks the user's frame over the searched one; helpers get the inputs for their work; checkers see the note", () => {
  const t = item("ZT-50", { framePointers: ["- Searched frame → 1:1 (https://www.figma.com/design/SearchKey/?node-id=1-1)"] });
  UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG) }, { kind: "local_file", path: pdf }, { kind: "text_note", note: "Keep the old colours." }]);
  const ptrs = framePointersFor(getTask(t.id)!);
  assert.equal(ptrs[0].nodeId, "12:34", "the user's frame first");
  assert.equal(ptrs[0].fileKey, "FiLeKey123");
  assert.ok(ptrs.some((p) => p.nodeId === "1:1"), "the searched frame stays after it");
  const agents = helperAgents({
    "frontend-dev": { description: "fe", prompt: "FE" }, "backend-dev": { description: "be", prompt: "BE" }, "design-checker": { description: "dc", prompt: "DC", tools: ["Read"] },
  }, "work" as any, true, { userInputs: UI.inputsOf(t.id) });
  assert.match(agents["frontend-dev"].prompt, /Inputs from the user come first/);
  assert.match(agents["frontend-dev"].prompt, /FiLeKey123/);
  assert.match(agents["design-checker"].prompt, /FiLeKey123/);
  assert.match(agents["backend-dev"].prompt, /orders-api\.pdf/);
  assert.doesNotMatch(agents["backend-dev"].prompt, /FiLeKey123/, "frames go to the UI helpers");
  assert.match(UI.checkerNoteBlock(getTask(t.id)!), /Keep the old colours\./);
});

// ------------------------------------------------------------------ T9 visible

test("T9: the context view, the report line and the Teams 'inputs' command list each input with its read state", async () => {
  const t = item("ZT-60");
  const ins = UI.addInputs(t.id, [{ ...UI.classifyUrl(FIG) }, { kind: "local_file", path: pdf }, { kind: "local_folder", path: folder }]).added;
  recordLookup(t.id, "figma", { frame: "12:34" });
  recordEvent(t.id, "source_skip", { ref: UI.sourceId(ins[2]), detail: "old drafts, not this ticket" });
  const c = await itemContext(t.id);
  const states = Object.fromEntries((c as any).userInputs.map((r: any) => [r.label, r.state]));
  assert.equal(states["Figma frame 12-34"], "read");
  assert.equal(states["orders-api.pdf"], "unread");
  assert.equal(states[folder], "skipped");
  const line = UI.inputsLine(t.id);
  assert.match(line, /Figma frame 12-34 ✓ read/);
  assert.match(line, /✗ skipped \(old drafts, not this ticket\)/);
  const r = await executeCommand({ cmd: "inputs", ref: "ZT-60" }, "me");
  assert.match(r, /Figma frame 12-34 – ✓ read/);
  assert.match(r, /orders-api\.pdf – … not read yet/);
  process.env.AIW_V39_OFF = "visible";
  try { assert.equal(UI.inputsLine(t.id), ""); } finally { delete process.env.AIW_V39_OFF; }
});

test("3.9 skill: the understanding instructions live in a lead-kit skill with examples", () => {
  const f = path.join(serviceRoot(), "..", "lead-kit", "skills", "aiw-understand", "SKILL.md");
  const s = fs.readFileSync(f, "utf8");
  assert.match(s, /^---\nname: aiw-understand/);
  assert.match(s, /## Examples/);
  assert.match(s, /forTicket/);
});

// ------------------------------------------------------------------ Phase C: model access without stopping

import * as MA from "../core/modelAccess.js";
import { agentEnv } from "../agents/runner.js";
import { loadSettings } from "../core/config.js";
import { main as cliMain } from "../cli/main.js";

/** A fake vault and notifier – tests never touch the OS vault or Teams; keys are fake. */
function fakeDeps() {
  const store = new Map<string, string>();
  const sent: { title: string; body: string }[] = [];
  MA.setModelAccessDeps({ vault: { get: (n) => store.get(n), set: (n, v) => { store.set(n, v); }, del: (n) => { store.delete(n); } }, notify: (title, body) => { sent.push({ title, body }); } });
  try { fs.rmSync(path.join(process.env.AIW_HOME!, "model-access.json"), { force: true }); } catch { /* fresh */ }
  return { store, sent };
}
function withProvider(provider: "claude" | "claude-login", v39: Record<string, unknown> = {}) {
  const s = loadSettings();
  saveSettings({ ...s, models: { ...s.models, provider }, workflow: { ...s.workflow, v39: { ...v39 } } as any });
}
const FAKE = "sk-ant-fake-key-for-tests-0001";

test("C1: labelled keys go to the vault (labels only in the state file), are listed without values and removed; the legacy key shows as default", async () => {
  const { store } = fakeDeps();
  MA.addKey("team-a", FAKE);
  assert.equal(store.get("anthropic.key.team-a"), FAKE);
  assert.deepEqual(MA.listKeys(), ["team-a"]);
  const stateText = fs.readFileSync(path.join(process.env.AIW_HOME!, "model-access.json"), "utf8");
  assert.ok(!stateText.includes(FAKE), "the state file never holds a key value");
  assert.throws(() => MA.addKey("default", FAKE));
  assert.throws(() => MA.addKey("bad label!", FAKE));
  store.set("anthropic.apiKey", "sk-ant-fake-legacy");
  assert.deepEqual(MA.listKeys(), ["team-a", "default"]);
  assert.equal(MA.removeKey("team-a"), true);
  assert.equal(store.has("anthropic.key.team-a"), false);
  assert.deepEqual(MA.listKeys(), ["default"]);
  // the CLI lists labels only
  const logs: string[] = []; const orig = console.log; console.log = (...x: any[]) => { logs.push(x.join(" ")); };
  try { assert.equal(await cliMain(["model", "keys", "--json"]), 0); assert.equal(await cliMain(["model", "remove-key", "nope"]), 0); }
  finally { console.log = orig; }
  assert.match(logs.join("\n"), /"default"/);
  assert.ok(!logs.join("\n").includes("sk-ant"), "values are never printed");
  MA.setModelAccessDeps({});
});

test("C2: at the login's usage limit a key takes over (recorded, notified), and after the reset it switches back; pause when no key or limitFallback=pause", async () => {
  const { sent } = fakeDeps();
  withProvider("claude-login");
  const now = new Date("2026-12-28T10:00:00Z");
  const reset = "2026-12-28T13:00:00.000Z";
  assert.equal(MA.limitFallback(), "pause", "no key -> pause by default");
  assert.equal((await MA.switchToKey(reset, now)).ok, false);
  MA.addKey("backup", FAKE);
  assert.equal(MA.limitFallback(), "api-key", "a key exists -> api-key by default");
  withProvider("claude-login", { limitFallback: "pause" });
  assert.equal((await MA.switchToKey(reset, now)).ok, false);
  withProvider("claude-login");
  const r = await MA.switchToKey(reset, now);
  assert.deepEqual(r, { ok: true, label: "backup" });
  assert.equal((await MA.switchToKey(reset, now)).ok, false, "never switches twice (bounded retry)");
  assert.equal(MA.activeKeyLabel(new Date("2026-12-28T12:59:00Z")), "backup");
  assert.match(sent.at(-1)!.body, /backup/);
  assert.ok(sent.at(-1)!.body.length < 140, "short Teams message");
  assert.equal(MA.activeKeyLabel(new Date("2026-12-28T13:00:01Z")), undefined, "back on the login after the reset");
  const sw = MA.recentSwitches();
  assert.deepEqual(sw.map((x) => x.to), ["api-key:backup", "claude-login"]);
  // the autoSwitch switch off -> pause
  withProvider("claude-login", { autoSwitch: false });
  assert.equal(MA.limitFallback(), "pause");
  withProvider("claude");
  MA.setModelAccessDeps({});
});

test("C3: the Teams 'model' command and `aiw model` show the provider, the reset time when limited and today's key spend", async () => {
  fakeDeps();
  withProvider("claude-login");
  MA.addKey("backup", FAKE);
  const reset = new Date(Date.now() + 3600_000).toISOString();
  await MA.switchToKey(reset);
  await MA.noteKeySpend(1.25);
  const t = await executeCommand({ cmd: "model" } as any, "tester");
  assert.match(t, /api-key:backup/);
  assert.match(t, new RegExp(reset.slice(11, 16)));
  assert.match(t, /\$1\.25 of \$20/);
  assert.ok(!t.includes(FAKE));
  const v = MA.modelView();
  assert.equal(v.current, "api-key:backup"); assert.equal(v.resetAt, reset); assert.equal(v.spendTodayUsd, 1.25);
  const skill = fs.readFileSync(path.join(serviceRoot(), "..", "skills", "aiw-model", "SKILL.md"), "utf8");
  assert.match(skill, /^---\nname: aiw-model/);
  assert.ok(fs.existsSync(path.join(serviceRoot(), "..", "commands", "aiw-model.md")));
  withProvider("claude-login", { modelView: false });
  assert.match(await executeCommand({ cmd: "model" } as any, "tester"), /Unknown command/);
  withProvider("claude");
  MA.setModelAccessDeps({});
});

test("C4: claude-login removes ANTHROPIC_API_KEY; when switched the key is in the session env copy only, never process.env", async () => {
  fakeDeps();
  const before = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-fake-global";
  try {
    withProvider("claude-login");
    assert.equal(agentEnv("claude-login").ANTHROPIC_API_KEY, undefined);
    MA.addKey("backup", FAKE);
    await MA.switchToKey(new Date(Date.now() + 3600_000).toISOString());
    const env = agentEnv("claude-login");
    assert.equal(env.ANTHROPIC_API_KEY, FAKE);
    assert.equal(process.env.ANTHROPIC_API_KEY, "sk-ant-fake-global", "process.env is never changed");
    withProvider("claude-login", { keyEnv: false });
    assert.equal(agentEnv("claude-login").ANTHROPIC_API_KEY, undefined);
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before;
    withProvider("claude");
    MA.setModelAccessDeps({});
  }
});

test("C5: key spend alerts once at 80% and at 100% switches back to pausing; no new switch the same day", async () => {
  const { sent } = fakeDeps();
  withProvider("claude-login", { keyDailyCapUsd: 10 });
  MA.addKey("backup", FAKE);
  const now = new Date("2026-12-28T10:00:00Z");
  await MA.switchToKey("2026-12-28T15:00:00.000Z", now);
  await MA.noteKeySpend(8.5, now);
  assert.match(sent.at(-1)!.title, /80%/);
  await MA.noteKeySpend(0.2, now);
  assert.equal(sent.filter((x) => /80%/.test(x.title)).length, 1, "the 80% alert is sent once");
  await MA.noteKeySpend(1.5, now);
  assert.match(sent.at(-1)!.title, /cap reached/);
  assert.equal(MA.activeKeyLabel(now), undefined, "back to the login (which pauses until its reset)");
  assert.equal(MA.capReached(now), true);
  assert.deepEqual(await MA.switchToKey("2026-12-28T15:00:00.000Z", now), { ok: false, why: "daily key cap reached" });
  assert.equal(MA.capReached(new Date("2026-12-29T00:01:00Z")), false, "a new day starts fresh");
  withProvider("claude");
  MA.setModelAccessDeps({});
});

// ------------------------------------------------------------------ 3.9.1 audit fixes

/** A lead item with one part whose worktree is a real git folder, resumed from a session – for the claude_lead step. */
function leadWithPart(ref: string) {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "aiw391-wt-"));
  execFileSync("git", ["init", "-q"], { cwd: wt, windowsHide: true });
  const lead = item(ref, { lead: { sessionId: "sess-1", phase: "plan", seen: { clar: 0, feedback: 0 } } });
  const part = createTask({ projectId: "p39", source: "jira", sourceId: `${ref}#p39`, sourceRef: `${ref}@p39`, title: "part", kind: "part", data: { leadId: lead.id } });
  updateTask(part.id, { worktree: wt, state: "BUILDING" } as any);
  return getTask(lead.id)!;
}
function stepCtx(t: ReturnType<typeof getTask>): any {
  return { task: t, project: {}, settings: loadSettings(), runner: {}, params: {}, usage: { tokensIn: 0, tokensOut: 0, cost: 0, agents: [] },
    agent: async () => ({ ok: false }), save: (patch: Record<string, any>) => { const { mergeData } = TASKS; mergeData(t!.id, patch); return getTask(t!.id)!; } };
}
import * as TASKS from "../engine/tasks.js";
import { execFileSync } from "node:child_process";

test("3.9.1 (2+6): in the claude_lead step the CLI's usage-limit text switches to the key and the same session goes on; 'rate limit' text never switches", async () => {
  const { CLAUDE_STEPS, setLeadRunnerForTests } = await import("../engine/steps/claudeLead.js");
  fakeDeps();
  withProvider("claude-login");
  MA.addKey("backup", FAKE);
  const prompts: (string | undefined)[] = [];
  try {
    // a test / API "rate limit" message: waits as before, never moves to the paid key
    setLeadRunnerForTests(async (_l, _p, _pr, resume) => { prompts.push(resume); return { sessionId: "sess-1", text: "API rate limit exceeded (429) in the payments test", error: "error_during_execution" }; });
    const r1: any = await CLAUDE_STEPS.claude_lead(stepCtx(leadWithPart("ZT-391")));
    assert.equal(r1.status, "later");
    assert.equal(MA.activeKeyLabel(), undefined, "no switch on 'rate limit' text");
    assert.equal(prompts.length, 1);
    // the CLI's own limit wording: the key takes over and the SAME session runs again at once
    prompts.length = 0;
    let n = 0;
    setLeadRunnerForTests(async (_l, _p, _pr, resume, holder) => {
      prompts.push(resume); n++;
      if (n === 1) return { sessionId: "sess-1", text: "You've hit your limit · resets 9pm (UTC)", error: "success" };
      holder.outcome = { kind: "ask", questions: ["Which colour should the badge use?"] };
      return { sessionId: "sess-1", text: "asked" };
    });
    const r2: any = await CLAUDE_STEPS.claude_lead(stepCtx(leadWithPart("ZT-392")));
    assert.equal(r2.status, "need_info", JSON.stringify(r2));
    assert.equal(n, 2, "ran again after the switch");
    assert.deepEqual(prompts, ["sess-1", "sess-1"], "the same session continues");
    assert.equal(MA.activeKeyLabel(), "backup");
  } finally { setLeadRunnerForTests(); withProvider("claude"); MA.setModelAccessDeps({}); }
});

test("3.9.1 (3): key spend is counted while the run streams – the meter stops at the cap; the lead step stops at the cap mid-session and before a new turn", async () => {
  fakeDeps();
  withProvider("claude-login", { keyDailyCapUsd: 10 });
  MA.addKey("backup", FAKE);
  const now = new Date();
  await MA.switchToKey(new Date(Date.now() + 2 * 3600_000).toISOString(), now);
  await MA.noteKeySpend(2, now);
  // fake usage stream: $1 per 1000 output tokens; a message's usage repeated per block counts once
  const meter = new MA.KeySpendMeter((_m, u) => (u.output_tokens ?? 0) / 1000, "m", now);
  const asst = (id: string, out: number) => ({ type: "assistant", message: { id, model: "m", usage: { output_tokens: out } } });
  assert.equal(meter.see(asst("a1", 3000)), false);
  assert.equal(meter.see(asst("a1", 3000)), false, "same message id → counted once");
  assert.equal(meter.costUsd, 3);
  assert.equal(meter.see({ type: "system" }), false);
  assert.equal(meter.see(asst("a2", 5000)), true, "2 spent + 8 this run = the $10 cap → stop now");
  const m2 = new MA.KeySpendMeter(() => 0, "m", now);
  assert.equal(m2.see({ type: "result", total_cost_usd: 8.5 }), true, "the result's running total counts too");
  const { CLAUDE_STEPS, setLeadRunnerForTests } = await import("../engine/steps/claudeLead.js");
  try {
    // the session was stopped at the cap (the meter inside the run): wait for the login's reset, back on the login
    setLeadRunnerForTests(async (_l, _p, _pr, _r, holder) => { holder.keyCapStop = true; return { sessionId: "sess-1", costUsd: 8, error: "aborted" }; });
    const r: any = await CLAUDE_STEPS.claude_lead(stepCtx(leadWithPart("ZT-393")));
    assert.equal(r.status, "later"); assert.match(r.reason, /daily cap/);
    assert.equal(MA.activeKeyLabel(), undefined, "back on the login");
    // already at the cap with a key still active: no new turn starts at all
    MA.setModelAccessDeps({ vault: { get: () => FAKE, set: () => {}, del: () => {} }, notify: () => {} });
    const st = JSON.parse(fs.readFileSync(path.join(process.env.AIW_HOME!, "model-access.json"), "utf8"));
    st.active = { label: "backup", since: now.toISOString(), until: new Date(Date.now() + 3600_000).toISOString(), reason: "login usage limit" };
    fs.writeFileSync(path.join(process.env.AIW_HOME!, "model-access.json"), JSON.stringify(st));
    let ran = 0;
    setLeadRunnerForTests(async () => { ran++; return { sessionId: "sess-1" }; });
    const r2: any = await CLAUDE_STEPS.claude_lead(stepCtx(leadWithPart("ZT-394")));
    assert.equal(r2.status, "later"); assert.equal(ran, 0, "checked before the turn");
    assert.equal(MA.activeKeyLabel(), undefined);
  } finally { setLeadRunnerForTests(); withProvider("claude"); MA.setModelAccessDeps({}); }
});

test("3.9.1 (6): the kernel runner re-queues the step at once when a key takes over at the usage limit; waits for the reset without a key", async () => {
  const { onStepError } = await import("../kernel/runner.js");
  const { createJob } = await import("../kernel/mailbox.js");
  const { getItem } = await import("../kernel/items.js");
  const { UsageLimit } = await import("../engine/machine.js");
  fakeDeps();
  withProvider("claude-login");
  try {
    const t = item("ZT-395", {}, "BUILDING");
    const job = createJob({ itemId: t.id, type: "build", recipe: "dev-claude", data: { retryAt: "x" } } as any);
    const noKey = await onStepError(job, getItem(t.id)!, false, "build", new UsageLimit("You've hit your limit · resets 9pm"));
    assert.ok(noKey.data.retryAt && noKey.data.retryAt !== "x", "no key → waits for the reset");
    MA.addKey("backup", FAKE);
    const j2 = createJob({ itemId: t.id, type: "build", recipe: "dev-claude", data: {} } as any);
    const onKey = await onStepError(j2, getItem(t.id)!, true, "build", new UsageLimit("You've hit your limit · resets 9pm"));
    assert.equal(onKey.state, "queued");
    assert.equal(onKey.data.retryAt, null, "runs again at once on the key");
    assert.equal(MA.activeKeyLabel(), "backup");
  } finally { withProvider("claude"); MA.setModelAccessDeps({}); }
});

test("3.9.1 (5): 'start ZT-N <file>' while a follow-up waits is not swallowed – the inputs are kept and the follow-up still answers its own replies", async () => {
  const { setAwaiting, getAwaiting, clearAwaiting } = await import("../conductor/state.js");
  const t = item("ZT-396", {}, "AWAITING_START");
  setAwaiting({ type: "confirm_cancel", ref: "ZT-9999", at: Date.now() });
  const reply = await handleChatMessage(`start ZT-396 please use the compact layout for the list, spec in ${pdf}`, "me");
  const ins = UI.inputsOf(t.id);
  assert.ok(ins.some((i) => i.kind === "local_file" && i.path === pdf), `${reply}\n${JSON.stringify(ins)}`);
  assert.doesNotMatch(reply, /was not cancelled/, "the start was not taken as the answer to 'cancel?'");
  assert.equal(getAwaiting()?.type, "confirm_cancel", "the follow-up keeps waiting");
  // a real answer to the follow-up still works
  const yes = await handleChatMessage("yes", "me");
  assert.match(yes, /can't find ZT-9999|Cancelled/);
  clearAwaiting();
});
