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
