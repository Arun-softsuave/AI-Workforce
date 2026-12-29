import "./helpers.js";
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "../core/paths.js";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { startApiServer } from "../api/server.js";
import * as K from "../api/knowledge.js";
import * as D from "../brain/docs.js";
import { setRunner } from "../agents/runner.js";
import { LocalBackend, setBackendFactory, resetBackends } from "../brain/shared/backend.js";
import { flushShared } from "../brain/shared/hook.js";
import { cacheNotes } from "../brain/shared/cache.js";
import { proposeRule, readRules } from "../brain/projectRules.js";
import { needsYou } from "../api/dashboardData.js";

// 3.11 parts 3–5: files and transcripts are added on the dashboard: upload, check, choose, then read – one at a time

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } } as any);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-up311-"));
for (const [id, group] of [["sbe", "shop"], ["sfe", "shop"], ["solo", undefined]] as const) { const local = path.join(TMP, id); fs.mkdirSync(local); upsertProject(normaliseProject({ id, group, local: { path: local }, jira: { keys: [] }, github: {} } as any)); }
const { server, port } = await startApiServer(0, "tok");
const base = `http://127.0.0.1:${port}`;
after(async () => { setRunner(undefined as any); setBackendFactory(); resetBackends(); server.closeAllConnections(); await new Promise((r) => server.close(r)); fs.rmSync(TMP, { recursive: true, force: true }); });
afterEach(async () => { await K.work(); await flushShared(); setRunner(undefined); setBackendFactory(); process.env.AIW_SHARE_OFF = "1"; delete process.env.AIW_V311_OFF; });

const up = async (name: string, body: string | Uint8Array, token = "tok") => { const r = await fetch(`${base}/api/knowledge/upload?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "x-aiw-token": token }, body: body as any }); return { status: r.status, ...(await r.json() as any) }; };
const post = async (p: string, body: any = {}) => { const r = await fetch(base + p, { method: "POST", headers: { "x-aiw-token": "tok", "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json() as any) }; };
const get = async (p: string) => (await fetch(base + p, { headers: { "x-aiw-token": "tok" } })).json() as any;
const confirm = async (id: string, b: any) => { const r = await post(`/api/knowledge/items/${id}/confirm`, { group: "g:shop", share: false, ...b }); await K.work(); return r; };
const left = () => { const d = path.join(paths.home(), "knowledge-inbox"); return fs.existsSync(d) ? fs.readdirSync(d).length : 0; };
const reader = (notes: any[], seen: any[] = []) => setRunner({ run: async (r: any) => { seen.push(r); return { ok: true, data: { notes, facts: [] }, tokensIn: 0, tokensOut: 0, costUsd: 0 } as any; } } as any);
const note = (claim: string, more: any = {}) => ({ claim, subject: claim.slice(0, 20), kind: "decision", said_by: "Asha", said_at: "2026-12-20T10:00:00Z", source_ref: "transcript:x#1", ...more });
const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "test-fixtures");

test("every type is read, a 5 MB file too; nothing is stored before the person confirms", async () => {
  const D16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# Größe\n\nOrders must show the date.", "utf16le")]);
  const files: [string, string | Uint8Array][] = [["a.md", "# A\n\nText here."], ["b.txt", new Uint8Array(D16)], ["c.vtt", "WEBVTT\n\n00:01.000 --> 00:02.000\nAsha: We use codes."], ["big.txt", "Orders must show the date. ".repeat(200_000)]];
  const found = fs.readdirSync(fixtures).filter((f) => /\.(pdf|docx)$/.test(f)); assert.ok(found.length >= 2);
  for (const f of found) files.push([f, new Uint8Array(fs.readFileSync(path.join(fixtures, f)))]);
  for (const [name, body] of files) {
    const r = await up(name, body); assert.equal(r.status, 200, `${name}: ${r.error}`); assert.equal(r.state, "preview"); assert.ok(r.chars > 0);
    if (name === "b.txt") assert.deepEqual(r.sections, ["Größe"]);
    assert.equal(r.kind, name === "c.vtt" ? "transcript" : "document", name);
    assert.equal(r.truncated, name === "big.txt" ? true : undefined);
    assert.equal((await post(`/api/knowledge/items/${r.id}/discard`)).ok, true);
  }
  assert.equal(left(), 0); assert.deepEqual(D.listDocuments("sbe"), []);
});

test("stops with a clear reason and keeps nothing", async () => {
  for (const [name, body, status, why] of [["x.exe", "a", 415, /can't be read/], ["x", "a", 415, /can't be read/], ["e.md", "", 400, /empty/], ["s.md", "  \n ", 422, /no text/i], ["p.pdf", "not a pdf", 422, /could not be read/], ["bin.txt", "a\0b", 422, /not a text/],
    ["k.md", "ok\npassword: Tr0ub4dor&3", 422, /Line 2 looks like a password/], ["big.txt", new Uint8Array(K.MAX_UPLOAD + 1).fill(97), 413, /30 MB/]] as const) {
    const r = await up(name, body as any).catch((e) => ({ status: 413, error: `30 MB ${e.message}` })); assert.equal(r.status, status, name); assert.match(r.error, why); assert.doesNotMatch(r.error, /Tr0ub/);
  }
  assert.equal((await up("a.md", "text", "wrong")).status, 401);
  assert.equal(left(), 0);
  process.env.AIW_V311_OFF = "knowledgePage"; assert.equal((await up("a.md", "text")).status, 403);
});

test("another site can not upload, and other calls keep their 1 MB limit", async () => {
  const status = await new Promise((r) => { const q = http.request({ port, host: "127.0.0.1", method: "POST", path: "/api/knowledge/upload?name=a.md", headers: { "x-aiw-token": "tok", host: "evil.example" } }, (x) => { x.resume(); r(x.statusCode); }); q.end("text"); });
  assert.equal(status, 403);
  const big = await post("/api/knowledge/doc", { action: "x".repeat(1_100_000) }).catch(() => ({ status: 413 })); assert.notEqual(big.status, 200);
  assert.equal(left(), 0);
});

test("a name can not leave the folder; an item id neither", async () => {
  const r = await up("..\\..\\evil/../../Plan.md", "# Plan\n\nText."); assert.equal(r.name, "Plan.md");
  await confirm(r.id, { title: "../../../Plan" });
  const [d] = D.listDocuments("sbe"); assert.equal(path.dirname(d.file), path.join(paths.projectDir("sbe"), "docs"));
  assert.equal((await post("/api/knowledge/items/k_x/discard")).status, 404);
  D.removeDocument(["sbe", "sfe"], d.id);
});

test("a new version: found by its name, compared, stored for both repositories, private by choice; a taken name is not overwritten", async () => {
  const a = await up("Shop PRD v0.4.md", "# Shop\n\nFR-1 Five suppliers.");
  assert.equal((await post(`/api/knowledge/items/${a.id}/confirm`, { group: "g:shop" })).status, 400, "who may use it is always asked");
  await confirm(a.id, { title: "Shop PRD v0.4" });
  const b = await up("Shop PRD v0.5 final.md", "# Shop\n\nFR-1 Ten suppliers.");
  const id = D.listDocuments("sfe")[0].id; assert.equal(b.suggests, id);
  assert.deepEqual((await get(`/api/knowledge/items/${b.id}/changes?group=g:shop&replaces=${id}`)).changes.map((c: any) => [c.what, c.key]), [["changed", "FR-1"]]);
  assert.equal((await confirm(b.id, { title: "Shop PRD v0.4" })).status, 409);
  await confirm(b.id, { title: "Shop PRD v0.5", replaces: id });
  const v = await get("/api/knowledge");
  const doc = v.docs.find((d: any) => d.id === id);
  assert.deepEqual([doc.version, doc.versions, doc.private, doc.projects, doc.source], [2, 2, true, ["sbe", "sfe"], "Shop PRD v0.5 final.md"]);
  for (const p of doc.paths) assert.ok(fs.existsSync(p));
  assert.match(v.items.find((i: any) => i.id === b.id).result, /Version 2 is in use now/);
  assert.match((await get(`/api/knowledge/doc?group=g:shop&id=${id}&version=1`)).text, /Five/);
  assert.equal((await post("/api/knowledge/doc", { action: "restore", group: "g:shop", id, version: 1 })).ok, true); assert.match(D.docText(D.currentDoc("sbe", id)!.file), /Five/);
  assert.equal((await post("/api/knowledge/doc", { action: "remove", group: "g:shop", id })).ok, true); assert.ok((await get("/api/knowledge")).removed.some((x: any) => x.id === id));
});

test("a shared call: only short notes reach the brain, and a long call is read to its end", async () => {
  delete process.env.AIW_SHARE_OFF;
  setBackendFactory(() => new LocalBackend("solo", path.join(TMP, "vault"), true));
  const seen: any[] = []; reader([note("Login uses e-mail codes.")], seen);
  const lines = Array.from({ length: 1700 }, (_, i) => `Asha: this is what was said in line number ${i} of the long call.`);
  const r = await up("Client call.txt", lines.join("\n")); assert.equal(r.kind, "transcript");
  await confirm(r.id, { group: "p:solo", kind: "transcript", share: true });
  const i = K.getItem(r.id); assert.equal(i.state, "saved", i.error ?? ""); assert.match(i.result!, /saved in the shared brain/);
  assert.ok(seen.length >= 2); for (const k of [0, 900, 1699]) assert.ok(seen.some((x) => x.prompt.includes(`line number ${k} of`)), `line ${k}`);
  assert.ok(cacheNotes("solo").some((x) => /e-mail codes/.test(x.claim))); assert.ok(!cacheNotes("solo").some((x) => /line number/.test(x.body)));
});

test("private: a document and a call never reach the shared brain", async () => {
  delete process.env.AIW_SHARE_OFF;
  const calls: string[] = [];
  setBackendFactory(() => new Proxy({}, { get: (_t, k) => { if (k === "then") return undefined; calls.push(String(k)); return () => { throw new Error("no"); }; } }) as any);
  const seen: any[] = []; reader([note("The budget is fixed for this year."), note("Who tests the export?", { kind: "open" })], seen);
  const a = await up("Budget.md", "# Budget\n\nThe budget must stay secret from everyone."); await confirm(a.id, { group: "p:solo" });
  const b = await up("Call.vtt", "WEBVTT\n\n00:01.000 --> 00:02.000\nAsha: The budget is fixed."); await confirm(b.id, { group: "p:solo", kind: "transcript" });
  await flushShared();
  assert.deepEqual(calls, []); assert.equal(K.getItem(b.id).notes, 2, K.getItem(b.id).error ?? "");
  const docs = D.listDocuments("solo"); assert.equal(docs.length, 2); assert.ok(docs.every((d) => d.private));
  assert.match(D.docText(docs.find((d) => /Call/.test(d.title))!.file), /## Decision\n\n- The budget is fixed/);
  assert.equal(seen.filter((x) => x.agent === "doc-reader").length, 0);
});

test("a failed reading says why and can be tried again; a restart goes on; old uploads are cleaned", async () => {
  setRunner({ run: async () => ({ ok: false, error: "usage limit reached", tokensIn: 0, tokensOut: 0, costUsd: 0 }) } as any);
  const r = await up("Call two.vtt", "WEBVTT\n\nAsha: We ship on Friday."); await confirm(r.id, { group: "p:solo", kind: "transcript" });
  assert.equal(K.getItem(r.id).state, "failed"); assert.match(K.getItem(r.id).error!, /usage limit/);
  reader([note("Shipping is on Friday this week.")]);
  await post(`/api/knowledge/items/${r.id}/retry`); await K.work(); assert.equal(K.getItem(r.id).state, "saved");
  // the service stopped in the middle
  const m = await up("Half.md", "# Half\n\nText."); const f = path.join(paths.home(), "knowledge-inbox", m.id, "item.json");
  fs.writeFileSync(f, JSON.stringify({ ...K.getItem(m.id), state: "reading", group: "p:solo", share: false }));
  assert.equal(K.resumeItems(), 1); await K.work(); assert.equal(K.getItem(m.id).state, "saved"); assert.ok(D.currentDoc("solo", "half"));
  const old = await up("Never.md", "text"); assert.ok(K.cleanItems(Date.now() + 2 * 86400_000) >= 1); assert.throws(() => K.getItem(old.id)); assert.ok(K.getItem(m.id));
});

test("a proposed rule waits under Needs you and is decided there", async () => {
  const r = proposeRule("solo", { rule: "Always add a changelog line", from: "your answer" });
  const n = needsYou().find((x) => x.kind === "rule")!; assert.match(n.title, /changelog/);
  assert.equal((await post((n.options[0] as any).path, n.options[0].body)).ok, true);
  assert.equal(readRules("solo").find((x) => x.id === r.id)!.state, "confirmed"); assert.ok(!needsYou().some((x) => x.kind === "rule"));
});
