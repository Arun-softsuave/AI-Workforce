import { connectBot, sayFast, tickets, conductorCalls, item } from "./teamsHarness.js";
import { testHome } from "../helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { db, getMeta } from "../../core/db.js";
import { getTask, listTasks } from "../../engine/tasks.js";
import { itemForKey } from "../../conductor/find.js";
import { setLinkDeps } from "../../conductor/linkStart.js";
import { parseLinkMessage, classifyLink } from "../../intake/links.js";
import { isPrivateAddress, checkPublicUrl, safeFetchText, htmlToText } from "../../core/safeFetch.js";
import { inputsContext } from "../../knowledge/inputs.js";
import { linkedDocsText } from "../../engine/steps.js";
import { getProject } from "../../core/config.js";
import { adaptTicket } from "../../engine/adapt.js";
import type { FetchLike } from "../../knowledge/figma.js";

// 21 Nov – SITUATIONS.md B3b–B3g: a Teams message with ticket links and Figma links. Every link is opened through the
// connected account, each ticket gets ITS frame (or "no UI"), and the tickets start: together or side by side.

const FILE = "d3bnPo5brHzMrWdyuFwNRd";
const jiraLink = (key: string, filter = "Readiness*") =>
  `https://nuemarketplaceinc.atlassian.net/jira/software/projects/KAN/boards/2?filter=textfields%20~%20%22${encodeURIComponent(filter)}%22&groupBy=none&selectedIssue=${key}`;
const figmaLink = (node: string) => `https://www.figma.com/design/${FILE}/Nue-Marketplace?node-id=${node}&t=Cd3OexyvcrcmyGnQ-0`;

/** The user's message, as sent (FR047 / FR048 / FR049 / FR036). */
const MESSAGE = (k: [string, string, string, string]) => `FR047
Jira Link - ${jiraLink(k[0])}
Figma Link - ${figmaLink("950-5717")}

FR048
Jira Link - ${jiraLink(k[1])}
Figma Link - UI not available

FR049
Jira Link - ${jiraLink(k[2], "Unknown*")}
Figma Link - ${figmaLink("310-55432")}

FR036
Jira Link - ${jiraLink(k[3], "Return with*")}
Figma Link - ${figmaLink("310-57506")}`;

const FRAMES: Record<string, string> = { "950:5717": "Readiness verdict", "310:55432": "Unknown never positive", "310:57506": "Return with comment", "900:1": "Reproducible results v2" };
let figmaRefuses = false;
const res = (body: any, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });
const figmaFetch: FetchLike = async (url) => {
  const u = new URL(url);
  if (figmaRefuses) return res({}, 403);
  if (/\/variables\/local$/.test(u.pathname)) return res({}, 403);
  if (/\/nodes$/.test(u.pathname)) {
    const id = u.searchParams.get("ids")!;
    return res({ name: "Nue-Marketplace", nodes: { [id]: { document: { id, name: FRAMES[id] ?? `Frame ${id}`, type: "FRAME", children: [] }, styles: {} } } });
  }
  if (/^\/v1\/files\/[^/]+$/.test(u.pathname)) return res({ name: "Nue-Marketplace", version: "7", lastModified: "2026-11-01" });
  return res({}, 404);
};
setLinkDeps({ figma: { fetch: figmaFetch, token: () => "figd_test", cacheDir: path.join(testHome, "figma-links-cache") } });

const titles: Record<string, string> = { "KAN-79": "[FR-047] Readiness verdict", "KAN-80": "[FR-048] Reproducible results", "KAN-81": "[FR-049] Unknown never positive", "KAN-95": "[FR-036] Return with comment",
  "KAN-179": "Second batch A", "KAN-180": "Second batch B", "KAN-181": "Third A", "KAN-182": "Third B" };
for (const [k, title] of Object.entries(titles)) tickets[k] = { title };

const keysOf = (r: string) => [...r.matchAll(/\*\*(KAN-\d+)\*\*/g)].map((m) => m[1]);
const framesOf = (key: string) => (itemForKey(key)?.data.framePointers ?? []) as string[];
const batches = () => listTasks({ limit: 500 }).filter((t) => t.kind === "scope");

test("setup", async () => {
  await connectBot();
});

test("parsing: the message is 4 tickets, each with its own Figma frame; FR048 has no UI on purpose", () => {
  const p = parseLinkMessage(MESSAGE(["KAN-79", "KAN-80", "KAN-81", "KAN-95"]));
  assert.deepEqual(p.tickets.map((t) => t.key), ["KAN-79", "KAN-80", "KAN-81", "KAN-95"]);
  assert.deepEqual(p.tickets.map((t) => t.label), ["FR047", "FR048", "FR049", "FR036"]);
  assert.deepEqual(p.tickets.map((t) => t.links.filter((l) => l.kind === "figma").map((l) => l.nodeId)), [["950:5717"], [], ["310:55432"], ["310:57506"]]);
  assert.deepEqual(p.tickets.map((t) => t.noDesign), [false, true, false, false]);
  assert.equal(p.loose.length, 0);
  assert.equal(classifyLink(jiraLink("KAN-79")).key, "KAN-79");
  assert.equal(classifyLink("https://acme.atlassian.net/jira/software/projects/KAN/boards/2").kind, "jira-board");
  assert.equal(classifyLink("https://acme.atlassian.net/wiki/spaces/X/pages/123/PRD").kind, "confluence");
  // a plain list of keys is one ticket each; a header like "FR-36" is not a ticket of a project here
  assert.deepEqual(parseLinkMessage("start KAN-1 KAN-2 https://example.com/spec").tickets.map((t) => t.key), ["KAN-1", "KAN-2"]);
  assert.deepEqual(parseLinkMessage(`FR-36\n${jiraLink("KAN-7")}`).tickets.map((t) => [t.key, t.label]), [["KAN-7", "FR-36"]]);
});

test("B3b: the message is read without the model – 4 tickets, frames attached, one together / side-by-side question", async () => {
  const n = conductorCalls.length;
  const r = await sayFast(MESSAGE(["KAN-79", "KAN-80", "KAN-81", "KAN-95"]));
  assert.equal(conductorCalls.length, n);
  assert.deepEqual(keysOf(r), ["KAN-79", "KAN-80", "KAN-81", "KAN-95"]);
  assert.match(r, /Figma "Readiness verdict" ✅/);
  assert.match(r, /KAN-80\*\* \(FR048\)[^\n]*\n\s+no UI design \(you said so\)/);
  assert.match(r, /together.*side by side/s);
  // each ticket waits for the answer, with ITS frame already attached
  for (const k of ["KAN-79", "KAN-80", "KAN-81", "KAN-95"]) assert.equal(itemForKey(k)?.state, "AWAITING_START", k);
  assert.match(framesOf("KAN-79")[0], /Readiness verdict → 950:5717/);
  assert.match(framesOf("KAN-81")[0], /310:55432/);
  assert.match(framesOf("KAN-95")[0], /310:57506/);
  assert.deepEqual(framesOf("KAN-80"), []);
  assert.equal(itemForKey("KAN-80")?.data.designFrameChoice?.how, "none");
  assert.equal(itemForKey("KAN-79")?.data.designFrameChoice?.how, "you sent it in Teams");
  // the read frame is what the agents get (via the item's inputs)
  assert.match(inputsContext(itemForKey("KAN-79")!.id), /Link you sent: Readiness verdict[\s\S]*Read: yes, via Figma/);
});

test("B3c: \"side by side\" starts the 4 on their own – no batch, nothing paired", async () => {
  const before = batches().length;
  const r = await sayFast("side by side");
  assert.match(r, /Starting 4 of 4 tickets/);
  for (const k of ["KAN-79", "KAN-80", "KAN-81", "KAN-95"]) {
    const t = itemForKey(k)!;
    assert.equal(t.state, "DETECTED", `${k} goes on to triage`);
    assert.equal(t.data.userStarted, true);
    assert.ok(!t.data.heldForOrder, `${k} is not held for an order`);
  }
  assert.equal(batches().length, before, "no batch was created");
  assert.match(framesOf("KAN-81")[0], /310:55432/, "the frames stay attached");
});

test("B3d: the same format with \"together\" makes ONE batch and holds exactly those tickets for its order", async () => {
  const before = batches().length;
  const r = await sayFast(`build these together\n\nA1\n${jiraLink("KAN-179")}\nFigma - ${figmaLink("900-1")}\n\nA2\n${jiraLink("KAN-180")}\nDesign: N/A`);
  assert.match(r, /Building KAN-179, KAN-180 together/);
  for (const k of ["KAN-179", "KAN-180"]) {
    const t = itemForKey(k)!;
    assert.equal(t.state, "AWAITING_START");
    assert.equal(t.data.userStarted, true);
    assert.ok(t.data.heldForOrder, `${k} is held until the order is approved`);
  }
  assert.match(framesOf("KAN-179")[0], /Reproducible results v2 → 900:1/);
  assert.equal(itemForKey("KAN-180")?.data.designFrameChoice?.how, "none");
  // the batch planner runs in the background
  for (let i = 0; i < 50 && batches().length === before; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(batches().length, before + 1, "exactly one batch");
});

test("B3e: a Figma file the account can't open – the reason is shown, the frame from the link is still kept", async () => {
  figmaRefuses = true;
  try {
    const r = await sayFast(`${jiraLink("KAN-181")}\nFigma: ${figmaLink("12-34")}`);
    assert.match(r, /Figma ⚠️ .*no access to this file.*frame kept/s);
    assert.match(r, /Started KAN-181/, "one ticket starts at once");
    assert.match(framesOf("KAN-181")[0], /12:34/);
  } finally { figmaRefuses = false; }
});

test("B3f: a design link for a ticket already planned – links added, \"adapt\" re-plans with them", async () => {
  const t = item("KAN-48", "RUNNING", { plan: { summary: "x" }, linkedDocs: "old docs" });
  const r = await sayFast(`KAN-48 design: ${figmaLink("950-5717")}`);
  assert.match(r, /Already being worked on .*Say "adapt KAN-48"/s);
  assert.match(framesOf("KAN-48")[0], /950:5717/);
  assert.equal(getTask(t.id)!.data.linkedDocs, null, "the docs are read again");
  assert.match(await adaptTicket("KAN-48", "Owner"), /Re-planning KAN-48/);
  assert.equal(getTask(t.id)!.data.newLinks, null);
  // every step reads what you sent
  const docs = await linkedDocsText(getTask(t.id)!, getProject("shop")!);
  assert.match(docs, /What you sent for this ticket/);
});

test("B3g: links are never read from this computer or the local network; page text is data", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.2", "172.20.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.ok(isPrivateAddress(ip), ip);
  assert.ok(!isPrivateAddress("140.82.112.3"));
  await assert.rejects(checkPublicUrl("http://example.com"), /only https/);
  await assert.rejects(checkPublicUrl("https://localhost/x"), /local network/);
  await assert.rejects(checkPublicUrl("https://169.254.169.254/latest/meta-data"), /local network/);
  await assert.rejects(checkPublicUrl("https://internal.example", async () => ["10.1.2.3"]), /local network/);
  // a public page that redirects to a private address is refused at the redirect
  const lookup = async (h: string) => (h === "evil.example" ? ["10.0.0.1"] : ["93.184.216.34"]);
  const redirecting = async () => ({ status: 302, headers: { get: (n: string) => (n === "location" ? "https://evil.example/admin" : null) }, arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(safeFetchText("https://public.example/a", { fetch: redirecting as any, lookup }), /local network/);
  // a sign-in page means private
  const signin = async () => ({ status: 302, headers: { get: (n: string) => (n === "location" ? "https://accounts.google.com/ServiceLogin" : null) }, arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(safeFetchText("https://docs.google.com/document/d/x", { fetch: signin as any, lookup }), /private/);
  // a readable page: text only, scripts dropped
  const page = "<html><head><title>Refund PRD</title><script>steal()</script></head><body><h1>Refunds</h1><p>Limit is 1000.</p></body></html>";
  const ok = async () => ({ status: 200, headers: { get: (n: string) => (n === "content-type" ? "text/html; charset=utf-8" : null) }, arrayBuffer: async () => new TextEncoder().encode(page).buffer });
  const p = await safeFetchText("https://public.example/prd", { fetch: ok as any, lookup });
  assert.equal(p.title, "Refund PRD");
  assert.match(p.text, /Limit is 1000/);
  assert.doesNotMatch(p.text, /steal/);
  assert.deepEqual(htmlToText("<p>a &amp; b</p>").text, "a & b");
});

test("regressions: a start without links and \"start A B\" never pair into a batch; Teams links are not read here", async () => {
  const before = batches().length;
  const r = await sayFast("start KAN-182");
  assert.match(r, /KAN-182/);
  assert.equal(batches().length, before);
  assert.equal(parseLinkMessage("https://teams.microsoft.com/l/message/19:abc/123").all.length, 0);
  assert.ok(!getMeta("start.recent") || !JSON.parse(getMeta("start.recent")!).some((x: any) => /KAN-79|KAN-80/.test(getTask(x.id)?.source_ref ?? "")), "side-by-side starts are not batch candidates");
  void db;
});
