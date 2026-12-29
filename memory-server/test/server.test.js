import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createMemoryServer, scheduleBackups } from "../dist/server.js";
import { invite, revoke } from "../dist/auth.js";

const tmp = mkdtempSync(join(tmpdir(), "aiw-memsrv-test-"));
const vault = join(tmp, "vault");
const logs = [];
let base, server, key;

before(async () => {
  key = invite(vault, "alice");
  ({ server } = await createMemoryServer({ vault, log: (m) => logs.push(m) }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); // only our own temp dir
});

async function call(method, path, body, k = key) {
  const headers = { "content-type": "application/json" };
  if (k) headers.authorization = `Bearer ${k}`;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const save = (notes) => call("POST", "/save", notes);
const note = (o) => ({ project: "p1", kind: "decision", source: "teams", said_by: "bob", said_at: "2026-01-01T10:00:00Z", ...o });

test("health is open", async () => {
  const r = await call("GET", "/health", undefined, null);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
});

test("auth rejects missing and invalid key, and revoked key", async () => {
  assert.equal((await call("GET", "/search?q=x", undefined, null)).status, 401);
  assert.equal((await call("GET", "/search?q=x", undefined, "aiwm_wrong")).status, 401);
  const k2 = invite(vault, "carol");
  assert.equal((await call("GET", "/search?q=x", undefined, k2)).status, 200);
  revoke(vault, "carol");
  assert.equal((await call("GET", "/search?q=x", undefined, k2)).status, 401);
});

test("3.9.6: the front page is public, shows no project data, and opens nothing else", async () => {
  const s = await save([note({ project: "acme__shop", subject: "zebra topic", claim: "Zebra claim only for members", said_by: "quentin" })]);
  assert.equal(s.status, 200);
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
  const html = await r.text();
  assert.match(html, /aiw-brain-view/);
  assert.match(html, /holding \d+ notes/);
  for (const secret of ["acme", "zebra", "quentin", "p1", s.body.results[0].id]) assert.ok(!html.toLowerCase().includes(secret), secret);
  for (const p of ["/search?q=zebra&project=acme__shop", "/changes?project=acme__shop", "/spaces/acme__shop", `/note/${s.body.results[0].id}`, "/graph", "/nope"]) assert.equal((await call("GET", p, undefined, null)).status, 401, p);
  process.env.AIW_MEMORY_HOME = "0";
  try { assert.equal((await fetch(`${base}/`)).status, 401); } finally { delete process.env.AIW_MEMORY_HOME; }
});

test("save creates, dedupes, replaces, and commits", async () => {
  const a = await save([note({ subject: "login method", claim: "Use email OTP for login" })]);
  assert.equal(a.status, 200);
  assert.equal(a.body.results[0].action, "created");
  assert.match(a.body.commit, /^[0-9a-f]{40}$/);
  const id = a.body.results[0].id;

  const dup = await save([note({ subject: "Login method", claim: "use email OTP for login!", source_ref: "msg-2" })]);
  assert.equal(dup.body.results[0].action, "skipped");
  assert.equal(dup.body.results[0].id, id);
  assert.deepEqual((await call("GET", `/note/${id}`)).body.seen_in, ["msg-2"]);

  const rep = await save([note({ subject: "login method", claim: "Use passkeys for login", said_at: "2026-01-05T10:00:00Z" })]);
  assert.equal(rep.body.results[0].action, "replaced");
  const newId = rep.body.results[0].id;
  const old = (await call("GET", `/note/${id}`)).body;
  assert.equal(old.status, "replaced");
  assert.equal(old.replaced_by, newId);
  const nw = (await call("GET", `/note/${newId}`)).body;
  assert.equal(nw.replaces, id);
  assert.ok(nw.links.includes(id));
  assert.ok(old.links.includes(newId));
  const log = execFileSync("git", ["-C", vault, "log", "--oneline"], { encoding: "utf8" });
  assert.ok(log.split("\n").filter(Boolean).length >= 4);
});

test("conflicting statements from different people within a day become open", async () => {
  const a = await save([note({ subject: "release day", claim: "Release on Friday", said_by: "dan", said_at: "2026-02-01T09:00:00Z" })]);
  const b = await save([note({ subject: "release day", claim: "Release on Monday", said_by: "erin", said_at: "2026-02-01T15:00:00Z" })]);
  assert.equal(b.body.results[0].action, "open");
  const A = (await call("GET", `/note/${a.body.results[0].id}`)).body;
  const B = (await call("GET", `/note/${b.body.results[0].id}`)).body;
  assert.equal(A.status, "open");
  assert.equal(B.status, "open");
  assert.deepEqual(B.conflicts_with, [A.id]);
});

test("search finds by keyword, filters by kind and project, hides wrong", async () => {
  await save([note({ project: "p2", kind: "owner", subject: "billing owner", claim: "Frank owns the billing module" })]);
  const r = await call("GET", "/search?project=p2&q=billing");
  assert.equal(r.body.notes.length, 1);
  assert.equal(r.body.notes[0].kind, "owner");
  assert.equal((await call("GET", "/search?project=p2&q=billing&kind=decision")).body.notes.length, 0);
  assert.equal((await call("GET", "/search?project=p1&q=billing")).body.notes.length, 0);
  const id = r.body.notes[0].id;
  const w = await call("POST", "/mark-wrong", { id, reason: "not true" });
  assert.equal(w.body.note.status, "wrong");
  assert.equal(w.body.note.wrong_by, "alice");
  assert.equal((await call("GET", "/search?project=p2&q=billing")).body.notes.length, 0);
});

test("changes since returns only newer notes", async () => {
  const t0 = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 5));
  const s = await save([note({ project: "p3", subject: "db", claim: "Use Postgres" })]);
  const c = await call("GET", `/changes?project=p3&since=${encodeURIComponent(t0)}`);
  assert.deepEqual(c.body.notes.map((n) => n.id), [s.body.results[0].id]);
  const c2 = await call("GET", `/changes?project=p3&since=${encodeURIComponent(c.body.now)}`);
  assert.equal(c2.body.notes.length, 0);
});

test("lock contention", async () => {
  const a = await call("POST", "/lock/acquire", { project: "p1", source: "teams", holder: "m1", ttlSec: 60 });
  assert.equal(a.status, 200);
  const b = await call("POST", "/lock/acquire", { project: "p1", source: "teams", holder: "m2", ttlSec: 60 });
  assert.equal(b.status, 409);
  assert.equal(b.body.holder, "m1");
  assert.equal((await call("POST", "/lock/acquire", { project: "p1", source: "slack", holder: "m2" })).status, 200);
  assert.equal((await call("POST", "/lock/release", { project: "p1", source: "teams", holder: "m2" })).status, 409);
  assert.equal((await call("POST", "/lock/release", { project: "p1", source: "teams", holder: "m1" })).status, 200);
  assert.equal((await call("POST", "/lock/acquire", { project: "p1", source: "teams", holder: "m2" })).status, 200);
});

test("undo reverts a save and reports removal in changes", async () => {
  const t0 = new Date().toISOString();
  const s = await save([note({ project: "p4", subject: "cache", claim: "Use Redis for cache" })]);
  const id = s.body.results[0].id;
  const u = await call("POST", `/undo/${s.body.commit}`);
  assert.equal(u.status, 200);
  assert.deepEqual(u.body.removed, [id]);
  assert.equal((await call("GET", `/note/${id}`)).status, 404);
  const c = await call("GET", `/changes?project=p4&since=${encodeURIComponent(t0)}`);
  assert.deepEqual(c.body.removed.map((r) => r.id), [id]);
  assert.equal((await call("POST", "/undo/zzz")).status, 400);
  assert.equal((await call("POST", "/undo/0123456789abcdef0123456789abcdef01234567")).status, 404);
});

test("undo of a replace restores the old note as active", async () => {
  const a = await save([note({ project: "p5", subject: "theme", claim: "Dark theme default" })]);
  const b = await save([note({ project: "p5", subject: "theme", claim: "Light theme default", said_at: "2026-03-01T00:00:00Z" })]);
  await call("POST", `/undo/${b.body.commit}`);
  const A = (await call("GET", `/note/${a.body.results[0].id}`)).body;
  assert.equal(A.status, "active");
  assert.equal(A.replaced_by, undefined);
});

test("secret scan drops notes and never logs the secret", async () => {
  const secrets = ["token ghp_abcdefghijklmnopqrstuvwxyz0123", "key AKIAABCDEFGHIJKLMNOP", "password=hunter22",
    "sk-abcdefghijklmnopqrstuvwxyz", "-----BEGIN RSA PRIVATE KEY-----", "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcdefghijk"];
  const r = await save([...secrets.map((s, i) => note({ project: "p6", subject: `s${i}`, claim: s })), note({ project: "p6", subject: "ok", claim: "Plain note" })]);
  assert.equal(r.body.droppedSecrets, secrets.length);
  assert.equal(r.body.results.filter((x) => x.action === "created").length, 1);
  const joined = logs.join("\n");
  assert.ok(joined.includes(`dropped ${secrets.length}`));
  for (const s of secrets) assert.ok(!joined.includes(s));
  assert.equal((await call("GET", "/search?project=p6&q=ghp")).body.notes.length, 0);
});

test("validation and size caps", async () => {
  const r = await save([{ project: "../x", kind: "decision", claim: "a" }, note({ kind: "nope", claim: "a" }), note({ claim: "x".repeat(20000) })]);
  assert.deepEqual(r.body.results.map((x) => x.action), ["rejected", "rejected", "rejected"]);
  assert.equal((await save(Array.from({ length: 201 }, (_, i) => note({ claim: `c${i}` })))).status, 413);
  assert.equal((await call("POST", "/save", { nope: 1 })).status, 400);
});

test("concurrent saves are serialized: no lost updates, one commit each", async () => {
  const before = Number(execFileSync("git", ["-C", vault, "rev-list", "--count", "HEAD"], { encoding: "utf8" }));
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => save([note({ project: "p7", subject: "same topic", claim: "Same claim", source_ref: `m${i}` })])));
  const created = rs.filter((r) => r.body.results[0].action === "created");
  assert.equal(created.length, 1);
  const id = created[0].body.results[0].id;
  assert.equal((await call("GET", `/note/${id}`)).body.seen_in.length, 9);
  const after = Number(execFileSync("git", ["-C", vault, "rev-list", "--count", "HEAD"], { encoding: "utf8" }));
  assert.equal(after - before, 10);
});

test("index is rebuilt from disk on restart", async () => {
  const { store } = await createMemoryServer({ vault, log: () => {} });
  assert.ok(store.search({ project: "p2", q: "billing", status: "wrong" }).length === 1);
});

test("backup copies vault once per day", () => {
  const dir = join(tmp, "backups");
  const stop = scheduleBackups(vault, dir, () => {});
  stop();
  const days = readdirSync(dir);
  assert.equal(days.length, 1);
  assert.ok(existsSync(join(dir, days[0], ".git")));
});

// ------------------------------------------------------------------ 3.9.3 one shared brain per project
import { writeFileSync, mkdirSync as mkd, readFileSync as rf } from "node:fs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("3.9.3 G1: project kinds and sources accepted, unknown kind rejected, doc size cap separate, tags merge on repeat", async () => {
  const p = { project: "k1", said_by: "ann" };
  for (const kind of ["rule", "lesson", "convention", "doc", "fact"]) {
    const r = await save([{ ...p, kind, subject: `s ${kind}`, claim: `A useful ${kind} statement for the project`, source: "handbook" }]);
    assert.equal(r.body.results[0].action, "created", kind);
  }
  assert.equal((await save([{ ...p, kind: "gossip", claim: "nope nope nope" }])).body.results[0].reason, "bad kind");
  assert.equal((await save([{ ...p, kind: "requirement", claim: "Must export CSV", source: "document", source_ref: "PRD §Export" }])).body.results[0].action, "created");
  const big = "x".repeat(20 * 1024);
  assert.equal((await save([{ ...p, kind: "fact", claim: "big fact", body: big }])).body.results[0].reason, "note too large");
  assert.equal((await save([{ ...p, kind: "doc", subject: "doc big", claim: "Big PRD (document)", body: big }])).body.results[0].action, "created");
  const a = await save([{ ...p, kind: "lesson", subject: "lesson ci lint", claim: "Run the linter before pushing changes", tags: ["lesson:ci"] }]);
  const b = await save([{ ...p, kind: "lesson", subject: "lesson ci lint", claim: "Run the linter before pushing changes", tags: ["lesson:ci", "verified"] }]);
  assert.equal(b.body.results[0].action, "skipped");
  assert.deepEqual((await call("GET", `/note/${a.body.results[0].id}`)).body.tags, ["lesson:ci", "verified"]);
});

test("3.9.3 G6: hub notes for topic / person / doc / ticket links; graph.json resolves links", async () => {
  const r = await save([{ project: "g1", kind: "decision", subject: "checkout tax", claim: "Tax is computed at checkout", said_by: "ann",
    body: "Tax is computed at checkout\n\nLinks: [[topic-checkout]] [[KAN-12]] [[person-ann]] [[doc-prd]] [[not a hub]]" }]);
  const id = r.body.results[0].id;
  for (const t of ["topic-checkout", "KAN-12", "person-ann", "doc-prd"]) {
    const h = (await call("GET", `/note/g1--${t}`)).body;
    assert.equal(h.kind, "hub", t); assert.equal(h.subject, t);
    assert.ok(existsSync(join(vault, "g1", "hub", `${t}.md`)), "hub file is named after the link target (Obsidian resolves it)");
  }
  assert.equal((await call("GET", "/note/g1--not a hub")).status, 404);
  // a second note on the same topic reuses the hub (no new hub, no replace of the hub)
  const r2 = await save([{ project: "g1", kind: "fact", subject: "checkout currency", claim: "Prices are shown in EUR", body: "Prices are shown in EUR\n\nLinks: [[topic-checkout]]" }]);
  assert.equal(r2.body.results[0].action, "created");
  const g = await call("GET", "/graph.json?space=g1");
  assert.equal(g.status, 200);
  assert.ok(g.body.nodes.some((n) => n.id === id && n.kind === "decision"));
  assert.ok(g.body.edges.some((e) => e.from === id && e.to === "g1--topic-checkout"));
  assert.ok(g.body.edges.some((e) => e.from === r2.body.results[0].id && e.to === "g1--topic-checkout"));
  assert.ok(g.body.nodes.every((n) => !n.id.startsWith("k1")), "only the asked space");
  assert.ok(existsSync(join(vault, ".obsidian", "graph.json")));
  assert.match(rf(join(vault, ".gitignore"), "utf8"), /\.viewkey/);
});

test("3.9.3 G7: view token – issued with read access, opens /graph and graph.json of ONE space, rejects bad and expired", async () => {
  assert.equal((await call("POST", "/view-token", { space: "g1" }, null)).status, 401);
  const t = await call("POST", "/view-token", { space: "g1" });
  assert.equal(t.status, 200);
  assert.ok(Date.parse(t.body.expires) - Date.now() <= 12 * 3600 * 1000 + 1000);
  const page = await fetch(`${base}/graph?space=g1&vt=${t.body.token}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<canvas/); assert.doesNotMatch(html, /https?:\/\/(cdn|unpkg|jsdelivr)/);
  const gj = await fetch(`${base}/graph.json?space=g1&vt=${t.body.token}`);
  assert.equal(gj.status, 200); assert.ok((await gj.json()).nodes.length > 0);
  assert.equal((await fetch(`${base}/graph.json?space=k1&vt=${t.body.token}`)).status, 403, "another space");
  assert.equal((await fetch(`${base}/search?project=g1&vt=${t.body.token}`)).status, 401, "a view token is not a key");
  const bad = t.body.token.slice(0, -2) + (t.body.token.endsWith("AA") ? "BB" : "AA");
  assert.equal((await fetch(`${base}/graph?vt=${bad}`)).status, 401);
  const short = await call("POST", "/view-token", { space: "g1", ttlSec: 1 });
  await sleep(1300);
  assert.equal((await fetch(`${base}/graph.json?space=g1&vt=${short.body.token}`)).status, 401, "expired");
  assert.equal((await fetch(`${base}/graph`)).status, 401, "no token, no key");
});

test("3.9.3 G8: a hand-edited note is re-indexed, committed and in /changes; invalid and secret files are ignored and not committed", async () => {
  const since = new Date().toISOString();
  const dir = join(vault, "w1", "fact"); mkd(dir, { recursive: true });
  writeFileSync(join(dir, "hand-note.md"), `---\nkind: "fact"\nsubject: "deploy day"\nclaim: "We deploy on Tuesdays"\nsaid_by: "ann"\n---\n\nWe deploy on Tuesdays. [[topic-deploy]]\n`);
  writeFileSync(join(dir, "broken.md"), "no frontmatter here");
  writeFileSync(join(dir, "leak.md"), `---\nkind: "fact"\nclaim: "the key"\n---\n\napi_key = sk-ant-abcdefghijklmnopqrstuvwxyz\n`);
  let got;
  for (let i = 0; i < 40 && !got; i++) { await sleep(250); got = (await call("GET", `/changes?project=w1&since=${since}`)).body.notes.find((n) => n.id === "hand-note"); }
  assert.ok(got, "the hand edit shows in /changes");
  assert.equal(got.claim, "We deploy on Tuesdays"); assert.equal(got.status, "active"); assert.equal(got.source, "obsidian");
  await sleep(1500);
  const tracked = execFileSync("git", ["-C", vault, "ls-files", "w1"], { encoding: "utf8" });
  assert.match(tracked, /w1\/fact\/hand-note\.md/);
  assert.doesNotMatch(tracked, /broken|leak/, "invalid and secret files are never committed");
  assert.ok(logs.some((l) => /broken\.md ignored/.test(l)));
  assert.ok(logs.some((l) => /leak\.md ignored – looks like it contains a secret/.test(l)));
  assert.ok(!logs.some((l) => l.includes("sk-ant-")), "the secret is never logged");
  // the server's own writes do not loop back as hand edits
  const n = logs.filter((l) => /re-indexed hand edit/.test(l)).length;
  await save([{ project: "w1", kind: "fact", subject: "own", claim: "Saved through the API itself" }]);
  await sleep(1800);
  assert.equal(logs.filter((l) => /re-indexed hand edit/.test(l)).length, n);
  // a later save does not sweep the stray files into a commit either
  assert.doesNotMatch(execFileSync("git", ["-C", vault, "ls-files", "w1"], { encoding: "utf8" }), /leak/);
});

// ------------------------------------------------------------------ 3.9.4 Obsidian per space, readable notes
test("3.9.4 O2: every space folder is its own Obsidian vault – graph colours by kind, replaced / wrong hidden, read-friendly app config", async () => {
  await save([{ project: "o1", kind: "decision", subject: "s", claim: "A brand new space gets its vault config" }]);
  const g = JSON.parse(rf(join(vault, "o1", ".obsidian", "graph.json"), "utf8"));
  assert.match(g.search, /-\[status:replaced\]/); assert.match(g.search, /-\[status:wrong\]/);
  for (const k of ["decision", "requirement", "rule", "lesson", "fact", "doc", "answer", "hub", "open"]) assert.ok(g.colorGroups.some((c) => c.query === `path:${k}/`), k);
  assert.equal(JSON.parse(rf(join(vault, "o1", ".obsidian", "app.json"), "utf8")).defaultViewMode, "preview");
  // a user's own change is never overwritten
  writeFileSync(join(vault, "o1", ".obsidian", "graph.json"), "{\"mine\":true}");
  await save([{ project: "o1", kind: "fact", subject: "t", claim: "Another note in the same space here" }]);
  assert.equal(rf(join(vault, "o1", ".obsidian", "graph.json"), "utf8"), "{\"mine\":true}");
  assert.ok(logs.some((l) => /new space o1: Obsidian vault config written/.test(l)));
  assert.doesNotMatch(execFileSync("git", ["-C", vault, "ls-files", "o1"], { encoding: "utf8" }), /\.obsidian/, "Obsidian config is not note history");
});

test("3.9.4 O4: file names read like the note, a header line says what / who / when / where, hubs list their notes", async () => {
  const r = await save([{ project: "o2", kind: "requirement", subject: "export", claim: "Users can export orders as CSV", said_by: "ann", said_at: "2026-02-03T10:00:00Z", source: "document", source_ref: "PRD §Export",
    body: "Users can export orders as CSV\n\nLinks: [[topic-export]]" }]);
  const id = r.body.results[0].id;
  assert.match(id, /^users-can-export-orders-as-csv-[0-9a-f]{8}$/);
  assert.ok(existsSync(join(vault, "o2", "requirement", `${id}.md`)));
  const n = (await call("GET", `/note/${id}`)).body;
  assert.match(n.body, /^> \*\*Requirement\*\* · ann · 2026-02-03 · document: PRD §Export\n\n/);
  const r2 = await save([{ project: "o2", kind: "decision", subject: "export format", claim: "CSV uses semicolons as separator", body: "CSV uses semicolons as separator\n\nLinks: [[topic-export]]" }]);
  const hub = (await call("GET", "/note/o2--topic-export")).body;
  assert.match(hub.body, new RegExp(`\\[\\[${id}\\]\\]`)); assert.match(hub.body, new RegExp(`\\[\\[${r2.body.results[0].id}\\]\\]`));
  assert.match(hub.body, /2 note\(s\)/);
});

test("3.9.4 O5: Obsidian's own files are never treated as notes", async () => {
  const before = logs.length;
  mkd(join(vault, "o2", ".obsidian", "plugins"), { recursive: true });
  writeFileSync(join(vault, "o2", ".obsidian", "workspace.md"), `---\nkind: "fact"\nclaim: "not a note at all here"\n---\n`);
  writeFileSync(join(vault, "o2", ".obsidian", "plugins", "x.md"), `---\nkind: "fact"\nclaim: "not a note either here"\n---\n`);
  await sleep(2500);
  assert.ok(!logs.slice(before).some((l) => /re-indexed hand edit/.test(l)));
  assert.ok(!(await call("GET", "/search?project=o2&q=not+a+note")).body.notes.some((n) => /^not a note/.test(n.claim)));
});

test("3.9.4: /changes never moves past a write that is still committing (a concurrent sync cannot skip notes)", async () => {
  const since0 = new Date().toISOString();
  const saving = save(Array.from({ length: 40 }, (_, i) => ({ project: "o3", kind: "fact", subject: `race ${i}`, claim: `Race note number ${i} for the sync test` })));
  await sleep(5);
  const mid = (await call("GET", `/changes?project=o3&since=${since0}`)).body;
  await saving;
  const after = (await call("GET", `/changes?project=o3&since=${mid.now}`)).body;
  const seen = new Set([...mid.notes, ...after.notes].map((n) => n.id));
  assert.equal([...seen].filter((id) => !id.startsWith("o3--")).length, 40, "every note reaches a client that synced during the write");
});
