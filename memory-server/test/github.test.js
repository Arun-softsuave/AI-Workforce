// GitHub sign-in, space permissions, register rules, migration and path safety – against a fake GitHub API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryServer } from "../dist/server.js";
import { invite } from "../dist/auth.js";
import { normRepo, repoSpaceId, spaceRepo } from "../dist/github.js";

const tmp = mkdtempSync(join(tmpdir(), "aiw-memsrv-gh-"));
const vault = join(tmp, "vault");
const logs = [];
// fake GitHub: token → login; (login, repo) → permissions
const USERS = { "tok-writer": "wendy", "tok-reader": "rita", "tok-none": "nora" };
const PERMS = {
  "wendy|acme/api": { pull: true, push: true }, "wendy|acme/web": { pull: true, push: true },
  "rita|acme/api": { pull: true, push: false },
};
let ghCalls = 0, rateLimited = false, ghDown = false;
let gh, ghBase, server, base, adminKey;

before(async () => {
  gh = createServer((req, res) => {
    ghCalls++;
    if (rateLimited) { res.writeHead(403, { "x-ratelimit-remaining": "0", "content-type": "application/json" }); return res.end('{"message":"API rate limit exceeded"}'); }
    const tok = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
    const login = USERS[tok];
    if (!login) { res.writeHead(401); return res.end('{"message":"Bad credentials"}'); }
    if (req.url === "/user") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ login })); }
    const m = /^\/repos\/([^/]+\/[^/]+)$/.exec(req.url || "");
    const p = m && PERMS[`${login}|${m[1]}`];
    if (!p) { res.writeHead(404); return res.end('{"message":"Not Found"}'); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ full_name: m[1], private: true, permissions: { admin: false, ...p } }));
  });
  await new Promise((r) => gh.listen(0, "127.0.0.1", r));
  ghBase = `http://127.0.0.1:${gh.address().port}`;
  adminKey = invite(vault, "admin");
  ({ server } = await createMemoryServer({ vault, log: (m) => logs.push(m), githubApi: ghBase }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => gh.close(r));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); // only our own temp dir
});

async function call(method, path, body, auth) {
  const headers = { "content-type": "application/json" };
  if (auth) headers.authorization = auth;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const ghAuth = (t) => `Bearer gh:${t}`;
const note = (o) => ({ kind: "decision", source: "teams", said_at: "2026-01-01T10:00:00Z", ...o });

test("repo id helpers: normalise, encode as owner__name, decode", () => {
  assert.equal(normRepo("Acme/API"), "acme/api");
  assert.equal(normRepo("acme/../x"), null);
  assert.equal(normRepo("../x"), null);
  assert.equal(repoSpaceId("Acme/my_repo.js"), "acme__my_repo.js");
  assert.equal(spaceRepo("acme__my_repo.js"), "acme/my_repo.js");
  assert.equal(spaceRepo("plainproject"), null);
});

test("register: a new space needs push on its repos and an id of one of them; read-only users cannot create", async () => {
  assert.equal((await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/api", "acme/web"] }, ghAuth("tok-reader"))).status, 403);
  assert.equal((await call("POST", "/spaces/register", { space: "other__thing", repos: ["acme/api"] }, ghAuth("tok-writer"))).status, 400);
  const r = await call("POST", "/spaces/register", { space: "acme__api", repos: ["Acme/API"] }, ghAuth("tok-writer"));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.repos, ["acme/api"]);
  // grows only with push on the added repo
  assert.equal((await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/api", "acme/web"] }, ghAuth("tok-reader"))).status, 403);
  const g = await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/web"] }, ghAuth("tok-writer"));
  assert.deepEqual(g.body.repos, ["acme/api", "acme/web"]);
  // a reader re-registering the same repos is fine (nothing added)
  const rr = await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/api"] }, ghAuth("tok-reader"));
  assert.equal(rr.status, 200);
  assert.equal(rr.body.read, true);
  assert.equal(rr.body.write, false);
  const saved = JSON.parse(readFileSync(join(vault, ".spaces.json"), "utf8"));
  assert.deepEqual(saved.spaces.acme__api.repos, ["acme/api", "acme/web"]);
  assert.match(readFileSync(join(vault, ".gitignore"), "utf8"), /^\.spaces\.json$/m);
});

test("read needs pull, write needs push; said_by/actor is the GitHub login", async () => {
  const w = await call("POST", "/save", [note({ project: "acme__api", subject: "auth", claim: "Use OTP" })], ghAuth("tok-writer"));
  assert.equal(w.status, 200);
  assert.equal(w.body.results[0].action, "created");
  const id = w.body.results[0].id;
  assert.equal((await call("GET", `/note/${id}`, undefined, ghAuth("tok-writer"))).body.said_by, "wendy");
  assert.ok(logs.some((l) => l.startsWith("save by wendy")));
  // reader: can search and read, cannot save, lock or mark wrong
  const s = await call("GET", "/search?project=acme__api&q=otp", undefined, ghAuth("tok-reader"));
  assert.equal(s.status, 200);
  assert.equal(s.body.notes.length, 1);
  assert.equal((await call("GET", "/changes?project=acme__api", undefined, ghAuth("tok-reader"))).status, 200);
  assert.equal((await call("POST", "/save", [note({ project: "acme__api", claim: "x" })], ghAuth("tok-reader"))).status, 403);
  assert.equal((await call("POST", "/lock/acquire", { project: "acme__api", source: "teams" }, ghAuth("tok-reader"))).status, 403);
  assert.equal((await call("POST", "/mark-wrong", { id }, ghAuth("tok-reader"))).status, 403);
  assert.equal((await call("POST", `/undo/${w.body.commit}`, undefined, ghAuth("tok-reader"))).status, 403);
  // no access at all
  assert.equal((await call("GET", "/search?project=acme__api&q=otp", undefined, ghAuth("tok-none"))).status, 403);
  assert.equal((await call("GET", `/note/${id}`, undefined, ghAuth("tok-none"))).status, 403);
  // GitHub callers must name the space
  assert.equal((await call("GET", "/search?q=otp", undefined, ghAuth("tok-reader"))).status, 400);
  // bad token
  assert.equal((await call("GET", "/search?project=acme__api", undefined, ghAuth("tok-bogus"))).status, 401);
  // mark wrong by the writer records the login, whatever "by" says
  const mw = await call("POST", "/mark-wrong", { id, by: "someone-else" }, ghAuth("tok-writer"));
  assert.equal(mw.body.note.wrong_by, "wendy");
  // X-GitHub-Token header works too
  const r = await fetch(`${base}/search?project=acme__api&q=otp&status=wrong`, { headers: { "x-github-token": "tok-reader" } });
  assert.equal(r.status, 200);
});

test("lock: one reader per space+source across users", async () => {
  USERS["tok-web"] = "walt"; PERMS["walt|acme/web"] = { pull: true, push: true };   // writes through the space's second repo only
  const a = await call("POST", "/lock/acquire", { project: "acme__api", source: "teams", holder: "pc1:wendy" }, ghAuth("tok-writer"));
  assert.equal(a.status, 200);
  const b = await call("POST", "/lock/acquire", { project: "acme__api", source: "teams", holder: "pc2:walt" }, ghAuth("tok-web"));
  assert.equal(b.status, 409);
  assert.equal(b.body.holder, "pc1:wendy");
  assert.equal((await call("POST", "/lock/acquire", { project: "acme__api", source: "slack", holder: "pc2:walt" }, ghAuth("tok-web"))).status, 200);
  await call("POST", "/lock/release", { project: "acme__api", source: "teams", holder: "pc1:wendy" }, ghAuth("tok-writer"));
  assert.equal((await call("POST", "/lock/acquire", { project: "acme__api", source: "teams", holder: "pc2:walt" }, ghAuth("tok-web"))).status, 200);
});

test("decisions are cached per (token, repo) for ~10 minutes", async () => {
  const before = ghCalls;
  for (let i = 0; i < 5; i++) assert.equal((await call("GET", "/search?project=acme__api&q=otp", undefined, ghAuth("tok-reader"))).status, 200);
  assert.equal(ghCalls, before);                              // every answer came from the cache
});

test("GitHub rate limit or outage denies with a clear 503 and grants nothing", async () => {
  rateLimited = true;
  try {
    const r = await call("GET", "/search?project=acme__api&q=otp", undefined, ghAuth("tok-new-user"));
    assert.equal(r.status, 503);
    assert.match(r.body.error, /rate limit/i);
  } finally { rateLimited = false; }
  // network down: point a second server at a closed port
  const v2 = join(tmp, "vault2");
  const { server: s2 } = await createMemoryServer({ vault: v2, log: () => {}, githubApi: "http://127.0.0.1:1" });
  await new Promise((r) => s2.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${s2.address().port}/search?project=acme__api`, { headers: { authorization: ghAuth("tok-writer") } });
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /could not be reached/);
  } finally { await new Promise((r) => s2.close(r)); }
  assert.ok(!logs.join("\n").includes("tok-"), "a token was logged");
});

test("path traversal and bad space names are rejected", async () => {
  for (const bad of ["..", "../x", "a/b", "..__x", ".hidden", "a\\b"]) {
    assert.equal((await call("GET", `/search?project=${encodeURIComponent(bad)}`, undefined, ghAuth("tok-writer"))).status, 400, bad);
    assert.equal((await call("POST", "/spaces/register", { space: bad, repos: ["acme/api"] }, ghAuth("tok-writer"))).status, 400, bad);
  }
  assert.equal((await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/../etc"] }, ghAuth("tok-writer"))).status, 400);
  const r = await call("POST", "/save", [note({ project: "../evil", claim: "x" })], ghAuth("tok-writer"));
  assert.equal(r.body.results[0].action, "rejected");
  assert.ok(!existsSync(join(tmp, "evil")));
});

test("register migrates a local project's notes into the space once (ids kept, project rewritten)", async () => {
  const s = await call("POST", "/save", [note({ project: "legacy-proj", subject: "db", claim: "Use Postgres" })], `Bearer ${adminKey}`);
  const id = s.body.results[0].id;
  // a reader joins but moves nothing (3.9.7: it used to be refused, which kept read-only people out altogether)
  const reader = await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/api"], migrateFrom: ["legacy-proj"] }, ghAuth("tok-reader"));
  assert.equal(reader.status, 200);
  assert.deepEqual(reader.body.migrated, {});
  assert.ok(existsSync(join(vault, "legacy-proj")));
  const r = await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/api"], migrateFrom: ["legacy-proj", "acme__web", "../x"] }, ghAuth("tok-writer"));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.migrated, { "legacy-proj": 1 });
  assert.ok(!existsSync(join(vault, "legacy-proj")));
  assert.ok(existsSync(join(vault, "acme__api", "decision", `${id}.md`)));
  const n = await call("GET", `/note/${id}`, undefined, ghAuth("tok-reader"));
  assert.equal(n.body.project, "acme__api");
  // second time: nothing left to move
  const again = await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/api"], migrateFrom: ["legacy-proj"] }, ghAuth("tok-writer"));
  assert.deepEqual(again.body.migrated, {});
  // survives a restart (index rebuilt from disk)
  const { store } = await createMemoryServer({ vault, log: () => {}, githubApi: ghBase });
  assert.equal(store.get(id).project, "acme__api");
});

test("invite keys keep working for every space (admin / scripts)", async () => {
  assert.equal((await call("GET", "/search?project=acme__api&q=otp", undefined, `Bearer ${adminKey}`)).status, 200);
  assert.equal((await call("GET", "/search?q=otp", undefined, `Bearer ${adminKey}`)).status, 200);
  assert.equal((await call("POST", "/spaces/register", { space: "zeta__repo", repos: ["zeta/repo"] }, `Bearer ${adminKey}`)).status, 200);
});
