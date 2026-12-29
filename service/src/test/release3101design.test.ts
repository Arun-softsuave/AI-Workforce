import { makeRepo } from "./helpers.js";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "../core/db.js";
import { DEFAULT_SETTINGS, saveSettings, loadSettings, upsertProject, normaliseProject, getProject } from "../core/config.js";
import { createTask, getTask, mergeData, type Task } from "../engine/tasks.js";
import { buildStepCtx } from "../engine/stepRun.js";
import { candidatesOf, tellingWords, vagueFrames, designAnswer, designFiles, designLine, findDesign, setDesignRunForTests, NO_DESIGN, NO_FILE_EVER, WHICH_FILE, WHICH_FRAME } from "../engine/designFinder.js";
import { findDesignFrames } from "../engine/figmaMatch.js";
import { framesOf } from "../engine/contextNeeds.js";
import { contextTimeline } from "../engine/sessionEvents.js";
import { itemFramePointers, framePointerLine, framePointer, type FetchLike } from "../knowledge/figma.js";
import { attachLinks } from "../knowledge/itemLinks.js";
import type { FigmaFrameRef } from "../connectors/docs.js";

// 3.10.1: a ticket's design is found when nobody sent a Figma link – by number, name and PICTURE; never skipped silently

const FILE = "DesignFileKey01";
const s0 = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as any;
s0.notifications = { ...s0.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" };
saveSettings(s0);
const { repo } = makeRepo("d-web");
const web = (id: string, files: string[] = [FILE]) => { upsertProject(normaliseProject({ id, jira: { site: "x.atlassian.net", keys: [id.toUpperCase()] }, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: repo }, roles: ["frontend-developer"], ...(files.length ? { figma: { fileKeys: files } } : {}) } as any)); return getProject(id)!; };
db().prepare("INSERT OR REPLACE INTO connections (provider, account, status, meta, updated_at) VALUES ('figma', 'me', 'connected', '{}', datetime())").run();

const F = (id: string, p: string, type = "FRAME"): FigmaFrameRef => ({ id, name: p.split(" › ").at(-1)!, page: p.split(" › ")[0], path: p, type, ancestors: [] });
const INDEX = [F("9:1", "App › REQ-12 · Refund limit", "SECTION"), F("9:2", "App › REQ-12 · Refund limit › Limit reached"), F("9:3", "App › REQ-12 · Refund limit › Limit form"),
  F("9:4", "App › REQ-120 · Orders export"), F("9:5", "App › Preview › Money sent back preview"), F("9:6", "App › Login")];
let calls: string[] = [], limited = false;
const res = (body: any, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => new TextEncoder().encode("PNG").buffer });
const figma: FetchLike = async (url) => {
  calls.push(url);
  if (limited) return res({}, 429) as any;
  const ids = decodeURIComponent(/ids=([^&]+)/.exec(url)?.[1] ?? "").split(",");
  if (/\/images\//.test(url)) return res({ images: Object.fromEntries(ids.map((i) => [i, `https://img/${i}`])) }) as any;
  if (/\/nodes\?/.test(url)) return res({ nodes: Object.fromEntries(ids.map((id) => [id, { document: { id, type: "FRAME", name: id, children: [{ id: `${id}1`, type: "TEXT", name: "t", characters: `words of ${id}` }] } }])) }) as any;
  if (/variables/.test(url)) return res({}, 403) as any;
  return res({ version: "v1", name: "File" }) as any;
};
const deps = () => ({ fetch: figma, token: () => "t", cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), "aiw-figma-")) });
let n = 0;
const mk = (project: string, title = "[REQ-12] Refund limit", data: any = {}): Task => { const ref = `${project.toUpperCase()}-${++n}`; return createTask({ projectId: project, source: "jira", sourceId: `i-${ref}`, sourceRef: ref, title, kind: "assigned", state: "RUNNING", data: { ticket: { key: ref, title, description: "Show the refund limit and a preview of the money sent back" }, ...data } }); };
const ctxOf = (t: Task) => buildStepCtx({ task: getTask(t.id)!, project: getProject(t.project_id)!, settings: loadSettings(), runner: {} as any });
const find = (t: Task, o: any = {}) => findDesign(ctxOf(t), [getProject(t.project_id)!], "Refund limit. Show the refund limit and a preview of the money sent back", { deps: deps(), index: async () => INDEX, ...o });
const never = async () => { throw new Error("not expected"); };
const match = (frames: string[], why = "it shows the limit", missing = "") => ({ verdict: "match", frames, why, missing, options: [] });

beforeEach(() => { calls = []; limited = false; delete process.env.AIW_V310_OFF; });
afterEach(() => { setDesignRunForTests(undefined); delete process.env.AIW_V310_OFF; });

test("3.10.1: frames carrying the ticket's or its requirement's number come first (the section's number counts, REQ-12 is not REQ-120)", () => {
  const c = candidatesOf(INDEX, FILE, { key: "WEB-1", title: "[REQ-12] Refund limit", text: "refund limit" });
  assert.deepEqual(c.slice(0, 2).map((x) => x.nodeId).sort(), ["9:2", "9:3"]);
  assert.deepEqual(c[0].carries, ["REQ-12"]);
  assert.ok(!c.some((x) => x.nodeId === "9:1" || x.nodeId === "9:6"), "no sections, nothing unrelated");
  assert.ok(!c.find((x) => x.nodeId === "9:4")?.carries.length);
});

test("3.10.1: a clear match is stored with its reason, shown in the plan and in the Context view; pictures come in one request", async () => {
  web("d-one"); const t = mk("d-one"); let images: string[] = [];
  setDesignRunForTests({ shortlist: async (p) => { assert.match(p, /9:2 \| App › REQ-12 · Refund limit › Limit reached \[carries REQ-12\]/); return { changesScreen: true, why: "a screen", picks: ["9-2", "9:3", "77:7"] }; },
    compare: async (p, im) => { images = im; assert.match(p, /words of 9:2/); return match(["9:2", "9:3"]); } });
  assert.equal(await find(t), undefined);
  assert.equal(images.length, 2); assert.ok(images.every((i) => fs.existsSync(i)));
  assert.equal(calls.filter((u) => /\/nodes\?/.test(u)).length, 1); assert.equal(calls.filter((u) => /\/v1\/images\//.test(u)).length, 1);
  const now = getTask(t.id)!;
  assert.deepEqual(itemFramePointers(now).map((f) => f.nodeId), ["9:2", "9:3"]);
  assert.match(designLine(now), /Design I found:[\s\S]*Limit reached[\s\S]*Why: it shows the limit[\s\S]*Wrong one\? Reply with the right Figma link/);
  assert.ok(contextTimeline(t.id).some((r) => r.kind === "design" && /found/.test(r.title) && r.detail.some((d) => /Limit reached/.test(d))));
});

test("3.10.1: what the opened frames do not show is looked for once more in the whole file; still missing = said, never invented", async () => {
  web("d-two"); const t = mk("d-two"); const seen: string[] = [];
  setDesignRunForTests({ shortlist: async (p) => { seen.push(p); return seen.length === 1 ? { changesScreen: true, why: "", picks: ["9:2"] } : { changesScreen: true, why: "", picks: ["9:5"] }; },
    compare: async (p) => /Look only for this/.test(p) ? match(["9:5"], "the preview", "the email") : match(["9:2"], "the limit", "preview of the money sent back") });
  await find(t);
  assert.equal(seen.length, 2); assert.match(seen[1], /Still missing[\s\S]*preview of the money sent back[\s\S]*9:5/);
  const now = getTask(t.id)!;
  assert.deepEqual(itemFramePointers(now).map((f) => f.nodeId), ["9:2", "9:5"]);
  assert.match(designLine(now), /Not in any frame I found: the email/);
});

test("3.10.1: two designs that fit = ONE question only you can answer; your choice, your own link, 'you decide' and 'no design' all work", async () => {
  web("d-ask");
  const ask = async () => { const t = mk("d-ask"); setDesignRunForTests({ shortlist: async () => ({ changesScreen: true, why: "", picks: ["9:2", "9:3"] }), compare: async () => ({ verdict: "unsure", frames: [], why: "old and new form", missing: "", options: [{ ids: ["9:3"], difference: "a form" }, { ids: ["9:2"], difference: "a banner" }] }) }); return { t, r: await find(t) as any }; };
  const { t, r } = await ask();
  assert.equal(r.status, "need_info"); assert.equal(r.questions.length, 1);
  const q = r.questions[0];
  assert.equal(q.question, WHICH_FRAME); assert.equal(q.mustAsk, true); assert.deepEqual(q.options.length, 3); assert.equal(q.options.at(-1), NO_DESIGN); assert.equal(q.effects[0], "a form");
  assert.equal(itemFramePointers(getTask(t.id)!).length, 0);
  const answer = (id: string, a: string) => { mergeData(id, { clarifications: [{ questions: [WHICH_FRAME], answer: `${WHICH_FRAME} → ${a}`, by: "me" }] }); return designAnswer(getTask(id)!) as any; };
  assert.equal(answer(t.id, q.options[1]).frames[0].nodeId, "9:2");
  assert.equal(answer(t.id, "you decide").frames[0].nodeId, "9:3", "the likeliest one, not 'no design'");
  assert.deepEqual(answer(t.id, "https://www.figma.com/design/OtherFile0001/x?node-id=4-5").frames[0].nodeId, "4:5");
  assert.equal(answer(t.id, NO_DESIGN).none, true);
  assert.equal(answer(t.id, "the one called limit form").hint, "the one called limit form");
  // a hint in your own words starts one better search
  let hinted = ""; setDesignRunForTests({ shortlist: async (p) => { hinted = p; return { changesScreen: true, why: "", picks: ["9:3"] }; }, compare: async () => match(["9:3"]) });
  await find(t); assert.match(hinted, /the one called limit form/); assert.equal(itemFramePointers(getTask(t.id)!)[0].nodeId, "9:3");
});

test("3.10.1: frames named only by a number are told apart by the words on them", async () => {
  web("d-vague"); const t = mk("d-vague"); const index = [F("8:1", "App › REQ-12 › REQ-12"), F("8:2", "App › REQ-12 › REQ-12"), F("8:3", "App › REQ-12 › REQ-12 · Limit form filled")];
  const c = candidatesOf(index, FILE, { key: "W-1", title: "[REQ-12] Refund limit", text: "" });
  assert.deepEqual(vagueFrames(c).map((x) => x.nodeId), ["8:1", "8:2"]);
  assert.deepEqual(tellingWords([["Menu", "a"], ["Menu", "b"], ["Menu", "c"], ["Menu"]]), [["a"], ["b"], ["c"], ["Menu"]]);
  let names = "";
  setDesignRunForTests({ shortlist: async (p) => { names = p; return { changesScreen: true, why: "", picks: ["8:2"] }; }, compare: async () => match(["8:2"]) });
  await find(t, { index: async () => index });
  assert.match(names, /8:2 \| App › REQ-12 › REQ-12 \[carries REQ-12\] – words on it: words of 8:2/); assert.doesNotMatch(names, /words of 8:3/);
});

test("3.10.1: only one design fits = no question: it is used and what it lacks is said", async () => {
  web("d-single"); const t = mk("d-single"); let n2 = 0;
  setDesignRunForTests({ shortlist: async () => ({ changesScreen: true, why: "", picks: n2++ ? [] : ["9:2"] }), compare: async () => ({ verdict: "unsure", frames: [], why: "shows a part", missing: "the pill", options: [{ ids: ["9:2"], difference: "only a banner" }] }) });
  assert.equal(await find(t), undefined);
  assert.match(designLine(getTask(t.id)!), /Limit reached[\s\S]*Not in any frame I found: the pill/);
});

test("3.10.1: Figma limiting requests = the ticket waits; never a decision on part of the pictures", async () => {
  web("d-wait"); const t = mk("d-wait"); limited = true;
  setDesignRunForTests({ shortlist: async () => ({ changesScreen: true, why: "", picks: ["9:2"] }), compare: never });
  const r = await find(t) as any;
  assert.equal(r.status, "later"); assert.match(r.reason, /cannot be opened now/);
  assert.equal(getTask(t.id)!.data.designFrameChoice, undefined, "nothing is decided");
  limited = false; setDesignRunForTests({ shortlist: async () => ({ changesScreen: true, why: "", picks: ["9:2"] }), compare: async () => match(["9:2"]) });
  assert.equal(await find(t), undefined); assert.equal(itemFramePointers(getTask(t.id)!).length, 1);
});

test("3.10.1: a ticket that changes no screen opens nothing and asks nothing; a failing search is said in the plan", async () => {
  web("d-none"); const t = mk("d-none", "Refactor the refund module");
  setDesignRunForTests({ shortlist: async () => ({ changesScreen: false, why: "backend only", picks: [] }), compare: never });
  assert.equal(await find(t), undefined); assert.equal(calls.length, 0);
  assert.match(designLine(getTask(t.id)!), /No design needed: backend only/);
  const u = mk("d-none"); setDesignRunForTests({ shortlist: async () => { throw new Error("model down"); }, compare: never });
  assert.equal(await find(u), undefined); assert.match(designLine(getTask(u.id)!), /⚠️ Built without a design: the search failed: model down/);
});

test("3.10.1: the file is learned from the product's earlier tickets; a project without one is asked once, 'no designs' is remembered", async () => {
  const p = web("d-learn", []); const old = mk("d-learn", "Orders"); mergeData(old.id, { framePointers: [framePointerLine(framePointer("Orders", "9:4", "LearnedFile001"))] });
  const t = mk("d-learn");
  assert.deepEqual(await designFiles(getTask(t.id)!, [p], "no link"), [{ key: "LearnedFile001", from: "earlier tickets" }]);
  assert.deepEqual(await designFiles(getTask(t.id)!, [p], "see https://www.figma.com/design/LinkedFile001/x"), [{ key: "LinkedFile001", from: "ticket" }]);
  web("d-new", []); const a = mk("d-new");
  setDesignRunForTests({ shortlist: async () => ({ changesScreen: true, why: "a screen", picks: [] }), compare: never });
  const r = await find(a) as any;
  assert.equal(r.questions[0].question, WHICH_FILE); assert.ok(r.questions[0].options.includes(NO_FILE_EVER)); assert.match(r.questions[0].why, /Send its link once/);
  mergeData(a.id, { clarifications: [{ questions: [WHICH_FILE], answer: NO_FILE_EVER, by: "me" }] });
  assert.equal(await find(a), undefined);
  const b = mk("d-new"); assert.equal(await find(b), undefined, "not asked again");
  assert.match(designLine(getTask(b.id)!), /No design for this ticket \(this project has no Figma designs/);
  // a link to the whole file in the answer becomes the project's file
  web("d-file", []); const c = mk("d-file"); await find(c);
  mergeData(c.id, { clarifications: [{ questions: [WHICH_FILE], answer: "https://www.figma.com/design/GivenFile0001/App", by: "me" }] });
  setDesignRunForTests({ shortlist: async () => ({ changesScreen: true, why: "", picks: ["9:2"] }), compare: async () => match(["9:2"]) });
  await find(c); assert.deepEqual(getProject("d-file")!.figma?.fileKeys, ["GivenFile0001"]); assert.equal(itemFramePointers(getTask(c.id)!)[0].fileKey, "GivenFile0001");
});

test("3.10.1: a frame you name replaces the one AIW found; a frame you sent before is kept next to a new one", () => {
  const link = (node: string) => ({ url: `https://www.figma.com/design/${FILE}/?node-id=${node.replace(":", "-")}`, kind: "figma", ok: true, title: node, frame: framePointer(node, node, FILE) }) as any;
  const t = mk("d-one"); mergeData(t.id, { framePointers: [framePointerLine(framePointer("found", "9:2", FILE))], designFrameChoice: { how: "found", by: "aiw" } });
  attachLinks(t.id, [link("9:3")]);
  assert.deepEqual(getTask(t.id)!.data.framePointers.length, 1); assert.match(getTask(t.id)!.data.framePointers[0], /9:3|9-3/);
  attachLinks(t.id, [link("9:5")]);
  assert.equal(getTask(t.id)!.data.framePointers.length, 2);
});

test("3.10.1: the step uses the finder; a frame linked in the ticket still wins; the switch gives the old search", async () => {
  const p = web("d-step"); let used = 0;
  setDesignRunForTests({ shortlist: async () => { used++; return { changesScreen: false, why: "x", picks: [] }; }, compare: never });
  const linked = mk("d-step", "Refund", { ticket: { key: "D-1", title: "Refund", description: `https://www.figma.com/design/${FILE}/x?node-id=9-2` } });
  await findDesignFrames(ctxOf(linked), [p], { lead: true }); assert.equal(used, 0); assert.equal(itemFramePointers(getTask(linked.id)!)[0].nodeId, "9:2");
  process.env.AIW_V310_OFF = "designFinder"; const off = mk("d-step"); await findDesignFrames(ctxOf(off), [p], { lead: true, http: async () => ({ document: { children: [] } }) }).catch(() => undefined); assert.equal(used, 0);
});

test("3.10.1: the frame list is read again when the file changed, not after a day", async () => {
  let reads = 0; const load = async () => { reads++; return [reads]; };
  assert.deepEqual(await framesOf("VersionedFile1", load, 1000, "v1"), [1]); assert.deepEqual(await framesOf("VersionedFile1", load, 1000, "v1"), [1]);
  assert.deepEqual(await framesOf("VersionedFile1", load, 1000, "v2"), [2]);
});
