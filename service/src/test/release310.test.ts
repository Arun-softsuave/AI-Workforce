import "./helpers.js";
import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { audit } from "../core/db.js";
import { setSenders } from "../notify/router.js";
import { createTask, getTask, type Task } from "../engine/tasks.js";
import "../engine/steps.js";
import { planMessage, withLeadNotes } from "../engine/steps.js";
import { leadToolHandlers, leadToolNames, type LeadHolder } from "../agents/tools/leadTools.js";
import { fetchInfo, kindOf, infoBlock, pastNeeds, type InfoDeps } from "../knowledge/infoRequest.js";
import { handleFlag, decideSituation, readerSkips, situationRunner, setSituationReaderForTests, situationLines, type SituationInput } from "../engine/situations.js";
import { codeStartFor, codeStartBlock, setCodeStartQueryForTests } from "../engine/steps/claudeLead.js";

// 3.1 (30 Nov): Claude can ask for missing information (request_info – code fetches it or asks you) and flag situations
// the fixed stages don't fit (flag_situation in the session; the situation reader before a pause or failure).

const S = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings;
  patch(s); return s;
};
saveSettings(S());
setSenders({ desktop: { send: async () => undefined } } as any);
const { repo: be } = makeRepo("r310-api");
const { repo: fe } = makeRepo("r310-web");
upsertProject(normaliseProject({ id: "r310-api", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/api", baseBranch: "main" }, local: { path: be }, roles: ["backend-developer"] } as any));
upsertProject(normaliseProject({ id: "r310-web", jira: { site: "acme.atlassian.net", keys: ["KAN"] }, github: { repo: "acme/web", baseBranch: "main" }, local: { path: fe }, roles: ["frontend-developer"] } as any));

let n = 0;
const ticket = (repos: string[] = ["r310-api"], data: Record<string, any> = {}): { lead: Task; parts: Task[] } => {
  const ref = `KAN-31${++n}`;
  const lead = createTask({ projectId: repos[0], source: "jira", sourceId: `r310-${ref}`, sourceRef: ref, title: "Refund button", kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: ref, title: "Refund button" }, ...data } });
  const parts = repos.map((r) => createTask({ projectId: r, source: "jira", sourceId: `r310-${ref}@${r}`, sourceRef: `${ref}@${r}`, title: ref, kind: "part", state: "RUNNING" as any, data: { leadId: lead.id } }));
  return { lead: getTask(lead.id)!, parts: parts.map((p) => getTask(p.id)!) };
};
const tools = (lead: Task, infoDeps?: InfoDeps) => { const holder: LeadHolder = {}; return { holder, h: leadToolHandlers({ taskId: lead.id, itemId: lead.id, holder, infoDeps }) }; };
const text = (r: any) => r.content.map((c: any) => c.text).join("");

test("3.1: request_info – a readable link is fetched by the code, returned now and kept for the next sessions", async () => {
  const { lead } = ticket();
  const { h, holder } = tools(lead, { resolveUrl: async () => ({ ok: true, title: "Refund API", text: "POST /refunds {amount, reason}" }) });
  const r = text(await h.request_info({ what: "the refund API spec", why: "the request fields", source: "https://docs.acme.dev/refunds", blocking: true }));
  assert.match(r, /POST \/refunds/);
  assert.equal(holder.outcome, undefined, "found – the turn goes on");
  const d = getTask(lead.id)!.data;
  assert.equal(d.infoFound.length, 1);
  assert.match(infoBlock(d), /Information fetched on request[\s\S]*the refund API spec/);
});

test("3.1: request_info – not found and blocking becomes ONE concrete question; not blocking is a gap shown in the plan", async () => {
  const { lead } = ticket();
  const { h, holder } = tools(lead, { resolveUrl: async () => ({ ok: false, error: "the page needs a sign-in" }), lookup: async () => ({ text: "No product documents.", isError: false }) });
  await h.request_info({ what: "the pricing rules", why: "the discount maths", source: "https://intranet.acme/pricing", blocking: true });
  await h.request_info({ what: "the refund limits", why: "validation", source: "refund limits", kind: "document", blocking: true });
  assert.equal(holder.outcome?.kind, "ask");
  assert.equal(holder.outcome?.questions?.length, 2, "two requests in one turn → one message with both questions");
  assert.match(holder.outcome!.questions![0].question, /I need the pricing rules \(https:\/\/intranet\.acme\/pricing\).*needs a sign-in/);
  const { lead: l2 } = ticket();
  const t2 = tools(l2, { resolveUrl: async () => ({ ok: false, error: "404" }) });
  const r = text(await t2.h.request_info({ what: "the old mock-up", source: "https://x.acme/mock", blocking: false }));
  assert.match(r, /Recorded as a gap/);
  assert.equal(t2.holder.outcome, undefined);
  assert.match(withLeadNotes(getTask(l2.id)!, "Plan\n\n💰 cost"), /⚠️ Worth knowing\n- Missing: the old mock-up \(404\)\n\n💰 cost/);
  assert.match(planMessage(getTask(l2.id)!), /Missing: the old mock-up/);
});

test("3.1: request_info refuses secrets; the kind follows the source; the lookups are used for tickets, PRs, code", async () => {
  const { lead } = ticket();
  const { h, holder } = tools(lead, {});
  assert.match(text(await h.request_info({ what: "the token ghp_abcdefghijklmnop1234", blocking: true })), /secret/);
  assert.equal(holder.outcome, undefined);
  assert.equal(kindOf("KAN-12"), "ticket");
  assert.equal(kindOf("https://github.com/a/b/pull/7"), "pr");
  assert.equal(kindOf("#7"), "pr");
  assert.equal(kindOf("https://x.y/z"), "url");
  assert.equal(kindOf("where are refunds", "code"), "code");
  const calls: string[] = [];
  const deps: InfoDeps = { lookup: async (name) => { calls.push(name); return { text: name === "code_query" ? "RefundService refund() src/refunds.ts:12" : "KAN-12 [Done] Refund API", isError: false }; } };
  assert.equal((await fetchInfo({ what: "linked ticket", source: "kan-12" }, deps)).found, true);
  assert.equal((await fetchInfo({ what: "where refunds are made", kind: "code" }, deps)).text, "RefundService refund() src/refunds.ts:12");
  assert.deepEqual(calls, ["jira_get_issue", "code_query"]);
  assert.equal((await fetchInfo({ what: "x", kind: "code" }, { lookup: async () => ({ text: "No matching code found.", isError: false }) })).found, false, "a miss is not found");
});

test("3.1: earlier tickets' requests become one line in the brief and more links are read up front", () => {
  for (const id of ["t-a", "t-b"]) audit("claude_lead", "info.requested", id, { project: "r310-api", kind: "url", found: false, what: "the API spec" });
  const p = pastNeeds("r310-api");
  assert.match(p.line, /Earlier tickets in this project had to ask for: the API spec/);
  assert.deepEqual(p.kinds, ["url"]);
  assert.equal(pastNeeds("r310-web").line, "");
});

test("3.1: flag_situation – backend-only screenshots are skipped by code; a frontend's are asked; stop is only asked; unknown moves refused", async () => {
  const back = ticket(["r310-api"]);
  const r1 = text(await tools(back.lead).h.flag_situation({ what: "only an API changes", move: "skip_screenshots" }));
  assert.match(r1, /Screenshots skipped/);
  assert.equal(getTask(back.lead.id)!.data.screenshotsMode, "skip");
  assert.equal(getTask(back.parts[0].id)!.data.screenshotsMode, "skip");
  const front = ticket(["r310-web"]);
  const t2 = tools(front.lead);
  await t2.h.flag_situation({ what: "only a tooltip text", move: "skip_screenshots" });
  assert.equal(t2.holder.outcome?.kind, "ask", "a frontend repository's screenshots are waived only by you");
  assert.notEqual(getTask(front.parts[0].id)!.data.screenshotsMode, "skip");
  const t3 = tools(ticket().lead);
  await t3.h.flag_situation({ what: "already on dev in commit abc123", move: "stop_ticket" });
  assert.equal(t3.holder.outcome?.kind, "ask");
  assert.deepEqual(t3.holder.outcome?.questions?.[0].options, ["Continue", "Stop it"]);
  const t4 = tools(ticket().lead);
  assert.match(text(await t4.h.flag_situation({ what: "x", move: "merge_now" })), /Unknown move/);
  assert.equal(t4.holder.outcome, undefined);
  const { lead } = ticket();
  const t5 = tools(lead);
  await t5.h.flag_situation({ what: "no test setup in this repository", move: "no_tests_possible" });
  await t5.h.flag_situation({ what: "the endpoint is also used by the mobile app", move: "note" });
  assert.equal(t5.holder.outcome, undefined);
  assert.deepEqual(situationLines(getTask(lead.id)!.data), ["no test setup in this repository", "the endpoint is also used by the mobile app"]);
  const r = await handleFlag(lead.id, { what: "which currency?", move: "needs_user", options: ["EUR", "USD"] });
  assert.equal(r.kind, "ask");
});

test("3.1: the new tools are offered only while their judgment is on", () => {
  const names = leadToolNames(S());
  assert.ok(names.some((x) => x.endsWith("__request_info")) && names.some((x) => x.endsWith("__flag_situation")));
  const off = leadToolNames(S((s) => { s.judgment = { missingInfo: false, situations: false }; }));
  assert.ok(!off.some((x) => x.endsWith("__request_info") || x.endsWith("__flag_situation")));
});

const sit = (patch: Partial<SituationInput> = {}): SituationInput => {
  const { lead } = ticket();
  return { item: lead, jobId: "j1", jobData: {}, step: "claude_lead", steps: ["claude_setup", "claude_lead", "claude_handback", "publish_parts"], idx: 1, status: "fail", reason: "The lead session stopped without asking, planning or finishing: socket hang up", ...patch };
};

test("3.1: situation reader – retry once (never twice, never an effector), a concrete question, the cause added, or today's text", async () => {
  const retry = async () => ({ cause: "a network hiccup ended the session", move: "retry_once", confidence: "high", evidence: "socket hang up" });
  const a = sit();
  const d1 = await decideSituation(a, retry, S());
  assert.equal(d1.kind, "retry");
  const d2 = await decideSituation({ ...a, jobData: { situationRetries: { claude_lead: 1 } } }, retry, S());
  assert.equal(d2.kind, "keep", "already retried once – today's handling");
  assert.match(d2.reason, /^The lead session stopped[\s\S]*In plain words: a network hiccup/);
  assert.equal((await decideSituation(sit({ step: "publish_parts", idx: 3 }), retry, S())).kind, "keep", "publishing is never retried");
  assert.equal((await decideSituation(sit({ noRetry: true }), retry, S())).kind, "keep");
  const ask = await decideSituation(sit({ status: "pause", reason: "Conflicts with the latest dev in 5 files" }), async () => ({ cause: "dev renamed the refund service", move: "ask_user", question: "Keep the new name and move your change onto it?", options: ["Yes, keep the new name", "No"], confidence: "high", evidence: "rename src/refund.ts → src/refunds.ts" }), S());
  assert.equal(ask.kind, "ask");
  assert.match(ask.reason, /^Conflicts with the latest dev in 5 files\n\nIn plain words: dev renamed[\s\S]*Reply: Yes, keep the new name \/ No/);
  const b = sit();
  assert.deepEqual(await decideSituation(b, async () => ({}), S()), { kind: "keep", reason: b.reason }, "the mock's {} keeps today's text");
  assert.deepEqual(await decideSituation(b, async () => ({ cause: "maybe", move: "retry_once", confidence: "low", evidence: "" }), S()), { kind: "keep", reason: b.reason });
  assert.deepEqual(await decideSituation(b, async () => { throw new Error("model down"); }, S()), { kind: "keep", reason: b.reason });
  let called = false;
  await decideSituation(sit(), async () => { called = true; return {}; }, S((s) => { s.judgment = { situations: false }; }));
  assert.equal(called, false, "judgment.situations=false – not read at all");
});

test("3.1: the reader skips pauses that resume by themselves or already ask; the mock model never reads", () => {
  assert.equal(readerSkips({ status: "pause", reason: "waiting for the sign-in", waitsFor: "credentials" }), true);
  assert.equal(readerSkips({ status: "pause", reason: "Which one should I keep?" }), true);
  assert.equal(readerSkips({ status: "pause", reason: "Stuck: the checks fail" }), false);
  assert.equal(readerSkips({ status: "fail", reason: "x", waitsFor: "env" }), false);
  assert.equal(situationRunner(S(), async () => ({})), undefined, "mock model: no reading");
  const fn = async () => ({});
  setSituationReaderForTests(fn);
  try { assert.equal(situationRunner(S(), async () => ({})), fn); } finally { setSituationReaderForTests(undefined); }
});

test("3.1: the code graph's starting point goes into the brief – a miss or no graph adds nothing", async () => {
  const { lead } = ticket(["r310-api", "r310-web"]);
  setCodeStartQueryForTests(async (repo) => (repo === "r310-api" ? "RefundService.refund src/refunds.ts:12 → PaymentGateway" : "No matching code found."));
  try {
    const cs = await codeStartFor(lead, ["r310-api", "r310-web"]);
    assert.deepEqual(cs.map((x) => x.repo), ["r310-api"]);
    assert.match(codeStartBlock({ codeStart: cs }), /Where the code graph points[\s\S]*### r310-api\nRefundService/);
    assert.equal(codeStartBlock({}), "");
    saveSettings(S((s) => { s.judgment = { missingInfo: false }; }));
    assert.deepEqual(await codeStartFor(lead, ["r310-api"]), [], "judgment.missingInfo=false – today's brief");
  } finally { setCodeStartQueryForTests(undefined); saveSettings(S()); }
});
