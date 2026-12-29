import "./helpers.js";
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "../core/db.js";
import { paths } from "../core/paths.js";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS } from "../core/config.js";
import { createTask } from "../engine/tasks.js";
import { addFact, readDoc, setFactStatus } from "../brain/handbook.js";
import * as D from "../brain/docs.js";
import * as P from "../brain/shared/project.js";
import { flushShared } from "../brain/shared/hook.js";
import { LocalBackend, setBackendFactory, resetBackends } from "../brain/shared/backend.js";
import { cacheNotes, syncCache, readCache } from "../brain/shared/cache.js";
import { syncProject } from "../brain/shared/index.js";
import { searchBrain } from "../brain/index.js";
import { prd, docOutline } from "../knowledge/broker.js";
import { secretLine, textHasSecret } from "../brain/shared/notes.js";

// 3.11 part 2: a document has versions – only the one in use is read, and what the older one said is retired

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: ["inbox"], quietHours: "off" } } as any);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-docs311-"));
after(() => { setBackendFactory(); resetBackends(); fs.rmSync(TMP, { recursive: true, force: true }); });
let n = 0, a = "", b = "";
const add = (id: string, group?: string) => { const local = path.join(TMP, id); fs.mkdirSync(local, { recursive: true });
  upsertProject(normaliseProject({ id, group, local: { path: local }, jira: { keys: [] }, github: {} } as any)); return id; };
beforeEach(() => { n++; a = add(`be${n}`, `shop${n}`); b = add(`fe${n}`, `shop${n}`); delete process.env.AIW_V311_OFF; });
const file = (name: string, text: string) => { const f = path.join(TMP, name); fs.writeFileSync(f, text); return f; };

const V1 = "# Orders\n\n## 1.1 Limits\n\nFR-10 A buyer can choose 5 suppliers.\n\nFR-11 Orders must show the zebra total.\n\n## 1.2 Export\n\nThe export is a CSV file.\n";
const V2 = "# Orders\n\n## 1.1 Limits\n\nFR-10 A buyer can choose 10 suppliers.\n\nFR-12 Orders must show the walrus date.\n\n## 1.3 Export\n\nThe export is a CSV file.\n";

test("a new version with another name takes the old one's place in both repositories; the old one stays in the history", async () => {
  await D.addDocument([a, b], file("Shop PRD v0.4.md", V1), { private: true });
  const [r] = await D.addDocument([a, b], file("Shop PRD v0.5.md", V2), { private: true, replaces: "shop-prd-v0-4", by: "Asha" });
  assert.deepEqual([r.id, r.version, r.title], ["shop-prd-v0-4", 2, "Shop PRD v0.5"]);
  for (const p of [a, b]) {
    const docs = D.listDocuments(p);
    assert.deepEqual(docs.map((d) => [d.id, d.title, d.version, d.private, d.by]), [["shop-prd-v0-4", "Shop PRD v0.5", 2, true, "Asha"]]);
    assert.deepEqual(D.docVersions(p, r.id).map((v) => [v.version, v.title, v.current]), [[2, "Shop PRD v0.5", true], [1, "Shop PRD v0.4", false]]);
    // every reader: search, requirement lookup, outline
    assert.equal(searchBrain(p, "zebra", 5, ["knowledge"]).length, 0); assert.equal(searchBrain(p, "walrus", 5, ["knowledge"]).length, 1);
  }
  const t = createTask({ projectId: a, source: "jira", sourceId: `d${n}`, sourceRef: `D-${n}`, title: "x", kind: "assigned" });
  const ctx: any = { itemId: t.id, runId: `r${n}`, repos: {} };
  assert.match((await prd({ query: "FR-10" } as any, ctx)).text, /10 suppliers/);
  assert.doesNotMatch((await prd({ query: "FR-10 suppliers" } as any, ctx)).text, / 5 suppliers/);
  assert.match((await docOutline({}, ctx)).text, /v0\.5/);
  // rebuilding the index does not bring the old one back; the history is outside the repository
  const { reindexDocuments } = D; reindexDocuments(a); assert.equal(searchBrain(a, "zebra", 5, ["knowledge"]).length, 0);
  assert.ok(D.docVersions(a, r.id)[1].file.startsWith(paths.projectDir(a)));
});

test("what changed: requirements by their number, other text by its heading; a renumbered heading is the same section", () => {
  const c = D.compareDocuments(V1, V2).map((x) => `${x.what} ${x.key}`);
  assert.deepEqual(c, ["changed FR-10", "added FR-12", "removed FR-11"]);
  assert.deepEqual(D.compareDocuments(V1, V1.replace(/\n\n/g, "\n\n\n").replace("CSV", "**CSV**")), []);
  assert.deepEqual(D.compareDocuments("## Login\n\nBy password.", "## Login\n\nBy code.").map((x) => [x.what, x.key, x.requirement]), [["changed", "Login", false]]);
});

test("the same text again changes nothing; an old version can be used again; a removed document can come back", async () => {
  const [x] = await D.addDocument([a], file("Rules.md", V1), { private: true });
  assert.equal((await D.addDocument([a], file("Rules.md", V1), { private: true }))[0].unchanged, true);
  await D.addDocument([a], file("Rules.md", V2), { private: true });                       // the same name: also a new version, not lost
  assert.equal(D.docVersions(a, x.id).length, 2);
  const [back] = await D.restoreDocument([a], x.id, 1);
  assert.equal(back.version, 3); assert.match(D.docText(back.file), /zebra/); assert.equal(D.listDocuments(a)[0].private, true);
  assert.equal(D.removeDocument([a], x.id), 1);
  assert.equal(D.listDocuments(a).length, 0); assert.equal(searchBrain(a, "zebra", 5, ["knowledge"]).length, 0);
  assert.deepEqual(D.removedDocs(a).map((d) => d.id), [x.id]);
  await D.restoreDocument([a], x.id, 2);
  assert.match(D.docText(D.listDocuments(a)[0].file), /walrus/);
  await assert.rejects(D.addDocument([a], file("n.md", V1), { replaces: "nothing-here" }), /no document/);
  assert.deepEqual(D.docVersions(a, "../../etc"), []);
});

test("documents stored before 3.11 have no version: they are version 1 and keep their id", async () => {
  const dir = path.join(paths.projectDir(a), "docs"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Old_BRD.md".toLowerCase().replace("_", "-")), `<!-- aiw-doc: {"title":"Old_BRD","source":"Old_BRD.pdf","added":"2026-11-18","private":true,"truncated":false} -->\n# Old_BRD\n\n${V1}`);
  assert.deepEqual(D.listDocuments(a).map((d) => [d.id, d.version, d.private]), [["old-brd", 1, true]]);
  const [r] = await D.addDocument([a], file("new.md", V2), { title: "New BRD", private: true, replaces: "old-brd" });
  assert.equal(r.version, 2); assert.match(D.docText(D.docVersions(a, "old-brd")[1].file), /zebra/);
});

test("shared: old notes and unproven facts are retired, verified ones stay; private again: the team no longer has it", async () => {
  delete process.env.AIW_SHARE_OFF;
  try {
    const vault = path.join(TMP, `vault${n}`); setBackendFactory(() => new LocalBackend(a, vault, true));
    const [r] = await D.addDocument([a], file("Team PRD.md", V1), {});
    const repo = path.join(TMP, a);
    addFact(repo, "overview", "The zebra total includes tax for every order.", "document: Team PRD");
    const kept = addFact(repo, "overview", "Every order belongs to exactly one buyer.", "document: Team PRD"); setFactStatus(repo, [kept.id], "verified");
    await flushShared(); await syncProject(a);
    const live = () => cacheNotes(a).filter((x) => x.status === "active" || x.status === "open").map((x) => `${x.kind} ${x.claim}`).join("\n");
    assert.match(live(), /zebra total\./); assert.match(live(), /includes tax/);
    await D.addDocument([a], file("Team PRD 2.md", V2), { replaces: r.id }); await flushShared();
    assert.match(live(), /walrus/); assert.doesNotMatch(live(), /zebra/); assert.match(live(), /exactly one buyer/);
    assert.deepEqual(readDoc(repo, "overview").facts.map((f) => f.text), ["Every order belongs to exactly one buyer."]);
    // another sync regenerates local files from the brain: the version here stays
    await syncProject(a); assert.equal(D.listDocuments(a)[0].version, 2); assert.equal(P.docIsWaiting(a, r.id), false);
    await D.addDocument([a], file("Team PRD 3.md", V2 + "\nFR-14 Orders must show the badger."), { replaces: r.id, private: true }); await flushShared();
    assert.doesNotMatch(live(), /walrus|badger|product document/);
    await syncProject(a); assert.deepEqual(D.listDocuments(a).map((d) => [d.version, d.private]), [[3, true]]);
  } finally { process.env.AIW_SHARE_OFF = "1"; }
});

test("a teammate's update arrives also when only the end of the text changed, and a removed document leaves", async () => {
  delete process.env.AIW_SHARE_OFF;
  try {
    const vault = path.join(TMP, `vaultb${n}`), be = new LocalBackend(a, vault, true); setBackendFactory(() => be);
    const long = `# Guide\n\n${"The same words at the start of this text. ".repeat(80)}\n\n## End\n\nOrders must show the `;
    const [r] = await D.addDocument([a], file("Guide.md", `${long}zebra and more.`), {}); await flushShared();
    await be.save(P.docCandidates("Guide", r.id, `${long}walrus.`, []).map((c) => ({ ...c, said_by: "Teammate", said_at: new Date(Date.now() + 2 * 86400_000).toISOString() })));
    await syncProject(a);
    assert.match(D.docText(D.listDocuments(a)[0].file), /walrus/); assert.equal(D.docVersions(a, r.id).length, 2);
    for (const x of cacheNotes(a).filter((x) => x.kind === "doc" && x.status !== "replaced")) await be.markWrong(x.id, "Teammate", "removed");
    await syncProject(a);
    assert.deepEqual(D.listDocuments(a), []); assert.equal(D.removedDocs(a).length, 1);
  } finally { process.env.AIW_SHARE_OFF = "1"; }
});

test("one message names the open tickets a new version touches; nothing is stopped", async () => {
  const t = (ref: string, description: string, state = "RUNNING") => createTask({ projectId: a, source: "jira", sourceId: `${ref}${n}`, sourceRef: ref, title: "Orders", kind: "assigned", state: state as any, data: { ticket: { description } } });
  const open = t("TT-1", "Build FR-10 and FR-12"); t("TT-2", "See FR-100"); t("TT-3", "FR-11", "DONE");
  await D.addDocument([a, b], file("Msg PRD.md", V1), { private: true });
  await D.addDocument([a, b], file("Msg PRD.md", V2), { private: true });
  const m = db().prepare("SELECT title, body FROM notifications WHERE title LIKE '%Msg PRD%' AND channel='inbox'").all() as any[];
  assert.equal(m.length, 1); assert.match(m[0].body, /TT-1\*\*: FR-10 \(changed\)/); assert.doesNotMatch(m[0].body, /TT-2|TT-3/);
  assert.equal((db().prepare("SELECT state FROM tasks WHERE id=?").get(open.id) as any).state, "RUNNING");
});

test("switched off: a second name sits beside the first, as before", async () => {
  process.env.AIW_V311_OFF = "docVersions";
  await D.addDocument([a], file("One.md", V1), { private: true }); await D.addDocument([a], file("One.md", V2), { private: true });
  assert.equal(D.docVersions(a, "one").length, 1);
  await assert.rejects(D.addDocument([a], file("Two.md", V2), { replaces: "one" }), /switched off/);
});

test("a rule about passwords is not a password", () => {
  for (const ok of ["Password: must be at least 8 characters", "Token: JWT", "| Secret: optional |", "The api key: string"]) assert.equal(secretLine(`a\n${ok}`), undefined, ok);
  for (const bad of ["password: Tr0ub4dor&3", "password: hunter", "api_key=sk_live_abcdefghijk123", "AKIA" + "ABCDEFGHIJKLMNOP"]) assert.equal(secretLine(`a\n\n${bad}`), 3, bad);
  assert.equal(textHasSecret(P.softenLabels("Password: must be at least 8 characters")), false);
});

test("several syncs at the same moment: no note is lost", async () => {
  const all: any[] = []; let asked = 0;
  const be: any = { changes: async (since?: string) => { const k = ++asked, now = new Date(1_800_000_000_000 + k * 1000).toISOString();
    const notes = since ? all.slice(-1) : [...all]; if (k === 1) { all.push({ id: "n2", status: "active", claim: "two", updated_at: now }); await new Promise((r) => setTimeout(r, 40)); } return { now, notes, removed: [] }; } };
  all.push({ id: "n1", status: "active", claim: "one", updated_at: "2026-01-01T00:00:00Z" });
  await Promise.all([syncCache(a, be), syncCache(a, be), syncCache(a, be)]);
  assert.deepEqual(Object.keys(readCache(a).notes).sort(), ["n1", "n2"]);
});

test("a note saved in the same millisecond as a sync is still fetched", async () => {
  const T0 = "2026-12-01T10:00:00.500Z", late = { id: "late", status: "active", claim: "late", updated_at: T0 }; let k = 0;
  const be: any = { changes: async (since?: string) => (++k === 1 ? { now: T0, notes: [], removed: [] } : { now: T0, notes: [late].filter((n) => n.updated_at > since!), removed: [] }) };
  await syncCache(b, be); await syncCache(b, be);
  assert.ok(readCache(b).notes.late);
});

test("the service says the version of the plugin it runs from", async () => {
  const { VERSION } = await import("../core/runtime.js");
  assert.equal(VERSION, JSON.parse(fs.readFileSync(new URL("../../../.claude-plugin/plugin.json", import.meta.url), "utf8")).version);
});
