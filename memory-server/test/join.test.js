// 3.9.7: which brain does a person's project belong to? POST /spaces/join against a fake GitHub API.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryServer } from "../dist/server.js";

const tmp = mkdtempSync(join(tmpdir(), "aiw-join-"));
let gh, ghBase, ghDown = false, n = 0, base, server, vault, logs;
// repository → {id, full_name, private, source}; person → {repo: "push" | "pull"}
let REPOS, PEOPLE;

before(async () => {
  gh = createServer((req, res) => {
    const json = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (ghDown) return json(502, {});
    const who = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
    if (!PEOPLE[who]) return json(401, {});
    if (req.url === "/user") return json(200, { login: who });
    const asked = /^\/repos\/(.+)$/.exec(req.url || "")?.[1];
    const r = REPOS[asked];
    const p = r && PEOPLE[who][r.full_name];
    if (!p) return json(404, {});
    json(200, { id: r.id, full_name: r.full_name, private: r.private ?? true, fork: !!r.source, ...(r.source ? { source: { full_name: r.source } } : {}), permissions: { pull: true, push: p === "push" } });
  });
  await new Promise((r) => gh.listen(0, "127.0.0.1", r));
  ghBase = `http://127.0.0.1:${gh.address().port}`;
});
const start = async () => {
  logs = [];
  ({ server } = await createMemoryServer({ vault, watch: false, backupDir: `${vault}-bk`, log: (m) => logs.push(m), githubApi: ghBase, githubCacheMs: 0 }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
};
const stop = () => server && new Promise((r) => server.close(r));
beforeEach(async () => {
  await stop();
  ghDown = false;
  REPOS = Object.fromEntries([["acme/api", 1], ["acme/web", 2], ["other/thing", 3]].map(([full_name, id]) => [full_name, { id, full_name }]));
  PEOPLE = { ann: { "acme/api": "push", "acme/web": "push", "other/thing": "push" }, bob: { "acme/api": "push", "acme/web": "push" }, rita: { "acme/api": "pull", "acme/web": "pull" }, eve: {} };
  vault = join(tmp, `v${n++}`);
  await start();
});
after(async () => { await stop(); await new Promise((r) => gh.close(r)); rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); });   // only our own temp dir

async function call(method, path, body, who) {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", authorization: `Bearer gh:${who}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const joinAs = (who, ...repos) => call("POST", "/spaces/join", { repos }, who);
const save = (who, space, claim) => call("POST", "/save", [{ project: space, kind: "decision", source: "teams", said_at: "2026-01-01T10:00:00Z", subject: claim, claim }], who);
const spaces = () => JSON.parse(readFileSync(join(vault, ".spaces.json"), "utf8"));

test("one project, one brain: any repository, any order, any spelling joins the same space", async () => {
  const a = await joinAs("ann", "acme/api", "acme/web");
  assert.deepEqual([a.status, a.body.created, a.body.space, a.body.repos], [200, true, "acme__api", ["acme/api", "acme/web"]]);
  await save("ann", "acme__api", "Use OTP");
  for (const repos of [["acme/web"], ["acme/api"], ["Acme/WEB"], ["acme/web", "acme/api"]]) {
    const b = await joinAs("bob", ...repos);
    assert.deepEqual([b.body.space, b.body.created, b.body.joined], ["acme__api", false, true], repos.join());
    assert.ok(b.body.notes > 0);
  }
  // an unrelated project gets its own
  assert.equal((await joinAs("ann", "other/thing")).body.space, "other__thing");
  assert.equal(Object.keys(spaces().spaces).length, 2);
});

test("the first person adds one repository, a later one adds the project's other one: still one brain", async () => {
  assert.equal((await joinAs("ann", "acme/web")).body.space, "acme__web");
  const b = await joinAs("bob", "acme/api", "acme/web");
  assert.deepEqual([b.body.space, b.body.repos], ["acme__web", ["acme/api", "acme/web"]]);
  assert.equal((await joinAs("ann", "acme/api")).body.space, "acme__web");
});

test("read-only people join and read, cannot create, and add nothing", async () => {
  const early = await joinAs("rita", "acme/web");
  assert.equal(early.status, 403);
  assert.match(early.body.error, /no shared brain for this project yet/);
  assert.ok(!existsSync(join(vault, ".spaces.json")));
  await joinAs("ann", "acme/api");
  await save("ann", "acme__api", "Use OTP");
  const r = await call("POST", "/spaces/join", { repos: ["acme/web", "acme/api"], migrateFrom: ["local-id"] }, "rita");
  assert.deepEqual([r.status, r.body.space, r.body.read, r.body.write, r.body.repos, r.body.notAdded], [200, "acme__api", true, false, ["acme/api"], ["acme/web"]]);
  assert.ok((await call("GET", "/changes?project=acme__api", undefined, "rita")).body.notes.length > 0);
});

test("no access: refused without a hint that the brain exists; a mixed list never adds what the caller cannot open", async () => {
  await joinAs("ann", "acme/api");
  const known = await joinAs("eve", "acme/api"), unknown = await joinAs("eve", "acme/nothing");
  assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
  PEOPLE.eve["other/thing"] = "push";
  const mixed = await joinAs("eve", "other/thing", "acme/api");
  assert.equal(mixed.body.space, "other__thing");
  assert.deepEqual(mixed.body.repos, ["other/thing"]);
});

test("two people at the same moment create one brain", async () => {
  const all = await Promise.all(["ann", "bob", "ann", "bob"].map((w, i) => (i % 2 ? joinAs(w, "acme/web", "acme/api") : joinAs(w, "acme/api", "acme/web"))));
  assert.deepEqual(new Set(all.map((r) => r.body.space)), new Set(["acme__api"]));
  assert.equal(all.filter((r) => r.body.created).length, 1);
});

test("GitHub down: an error, and nothing is created", async () => {
  ghDown = true;
  assert.equal((await joinAs("ann", "acme/api")).status, 503);
  assert.ok(!existsSync(join(vault, ".spaces.json")));
});

test("a renamed repository keeps its brain; a new repository that takes the old name does not get it", async () => {
  await joinAs("ann", "acme/api");
  REPOS["acme/core"] = { id: 1, full_name: "acme/core" };
  REPOS["acme/api"] = REPOS["acme/core"];                      // GitHub forwards the old name
  PEOPLE.ann["acme/core"] = PEOPLE.bob["acme/core"] = "push";
  assert.equal((await joinAs("bob", "acme/core")).body.space, "acme__api");
  assert.equal((await joinAs("ann", "acme/api")).body.space, "acme__api");
  assert.deepEqual(spaces().spaces.acme__api.repos, ["acme/core"]);
  REPOS["acme/api"] = { id: 99, full_name: "acme/api" };
  assert.equal((await joinAs("ann", "acme/api")).status, 409);
});

test("a repository listed before ids were kept is found by its old name", async () => {
  await joinAs("ann", "acme/api");
  const d = spaces(); delete d.spaces.acme__api.ids; writeFileSync(join(vault, ".spaces.json"), JSON.stringify(d));
  REPOS["acme/core"] = { id: 1, full_name: "acme/core" }; REPOS["acme/api"] = REPOS["acme/core"]; PEOPLE.ann["acme/core"] = "push";
  assert.equal((await joinAs("ann", "acme/api")).body.space, "acme__api");
  assert.deepEqual(spaces().spaces.acme__api.ids, { "acme/core": 1 });
});

test("a fork leads to the original's brain only for people who can open the original", async () => {
  await joinAs("ann", "acme/api");
  REPOS["bob/api"] = { id: 50, full_name: "bob/api", source: "acme/api" };
  PEOPLE.bob["bob/api"] = "push"; PEOPLE.eve["bob/api"] = "push";
  const b = await joinAs("bob", "bob/api");
  assert.deepEqual([b.body.space, b.body.repos], ["acme__api", ["acme/api"]]);
  assert.equal((await joinAs("eve", "bob/api")).body.space, "bob__api");
});

test("two brains of one project merge (push on both), nothing is lost, old names forward, and it can be undone", async () => {
  await joinAs("ann", "acme/api"); await save("ann", "acme__api", "Use OTP");
  await joinAs("bob", "acme/web"); await save("bob", "acme__web", "Web uses Vite");
  // read-only: joins the older one, merges nothing
  const r = await joinAs("rita", "acme/api", "acme/web");
  assert.deepEqual([r.body.space, r.body.merged], ["acme__api", []]);
  const m = await joinAs("ann", "acme/web", "acme/api");
  assert.deepEqual([m.body.space, m.body.merged, m.body.repos], ["acme__api", ["acme__web"], ["acme/api", "acme/web"]]);
  assert.equal(readdirSync(`${vault}-bk`).length, 1);
  const claims = async (sp) => (await call("GET", `/changes?project=${sp}`, undefined, "bob")).body.notes.map((x) => x.claim);
  for (const sp of ["acme__api", "acme__web"]) { const c = await claims(sp); assert.ok(c.includes("Use OTP") && c.includes("Web uses Vite"), sp); }
  await save("bob", "acme__web", "Saved under the old name");
  assert.ok((await claims("acme__api")).includes("Saved under the old name"));
  assert.ok(!existsSync(join(vault, "acme__web")));
  // undo: apart again, and not merged again by the next join
  const commit = /space acme__web merged .* commit ([0-9a-f]{7,40})/.exec(logs.join("\n"))[1];
  const u = await call("POST", `/undo/${commit}`, undefined, "ann");
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.ok(!(await claims("acme__api")).includes("Web uses Vite"));
  assert.ok((await claims("acme__web")).includes("Web uses Vite"));
  assert.deepEqual((await joinAs("ann", "acme/web", "acme/api")).body.merged, []);
});

test("a merge that was cut off is finished at the next start", async () => {
  await joinAs("ann", "acme/api"); await joinAs("bob", "acme/web"); await save("bob", "acme__web", "Web uses Vite");
  const d = spaces(); const web = d.spaces.acme__web; delete d.spaces.acme__web;
  d.spaces.acme__api.repos = ["acme/api", "acme/web"]; d.movedTo = { acme__web: { to: "acme__api", space: web, had: ["acme/api"] } };
  writeFileSync(join(vault, ".spaces.json"), JSON.stringify(d));
  await stop(); await start();
  assert.ok((await call("GET", "/changes?project=acme__api", undefined, "ann")).body.notes.some((x) => x.claim === "Web uses Vite"));
});

test("a plugin from before 3.9.7 cannot split a brain; bad input and the switch", async () => {
  await joinAs("ann", "acme/api", "acme/web");
  const old = await call("POST", "/spaces/register", { space: "acme__web", repos: ["acme/web"] }, "bob");
  assert.equal(old.status, 409); assert.match(old.body.error, /update the AI Workforce plugin/);
  assert.equal((await call("POST", "/spaces/register", { space: "acme__api", repos: ["acme/web"] }, "bob")).status, 200);
  for (const bad of [undefined, [], ["x"], ["../x/y"]]) assert.equal((await call("POST", "/spaces/join", { repos: bad }, "ann")).status, 400);
  process.env.AIW_MEMORY_JOIN = "0";
  try { assert.equal((await joinAs("ann", "acme/api")).status, 404); } finally { delete process.env.AIW_MEMORY_JOIN; }
});
