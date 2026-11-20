import { makeRepo } from "./helpers.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type ProjectConfig } from "../core/config.js";
import { envTestEnvironment, testDbLockKey, withTestDbLock, isTestDbVar } from "../engine/localStack.js";
import { testCommandOf, type StepCtx } from "../engine/steps.js";
import type { Task } from "../engine/tasks.js";

/**
 * Shared test database (your decision, 18 Nov): when the .env names a database for test suites (TEST_DATABASE_URL…),
 * the suite gets it (task workspaces have no .env), and suites on the same database run one at a time.
 */
saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } });

test("test-database variable names", () => {
  for (const k of ["TEST_DATABASE_URL", "TEST_DB_URL", "TEST_DATABASE_URL_SYNC", "DATABASE_URL_TEST", "DB_URL_TEST"]) assert.ok(isTestDbVar(k), k);
  for (const k of ["DATABASE_URL", "DATABASE_URL_SYNC", "MY_TEST_DATABASE", "TESTING", "LATEST_DATABASE_URL"]) assert.ok(!isTestDbVar(k), k);
});

test("the .env TEST database is passed to the suite (the app database is not); unreachable is said plainly", async () => {
  const { repo } = makeRepo("shareddb");
  const server = net.createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as net.AddressInfo).port;
  try {
    fs.writeFileSync(path.join(repo, ".env"), [
      `DATABASE_URL=postgresql+asyncpg://dev:pw@127.0.0.1:${port}/nue_market`,
      `TEST_DATABASE_URL=postgresql+asyncpg://dev:pw@127.0.0.1:${port}/nue_market_test`,
    ].join("\n"));
    const p = normaliseProject({ id: "shareddb", local: { path: repo }, roles: ["fullstack-developer"],
      qa: { profile: { language: "python", database: { engine: "postgres", urlVars: ["DATABASE_URL"], syncUrlVars: [] }, quietEnv: [] } } } as any) as ProjectConfig;
    upsertProject(p);
    const te = await envTestEnvironment(p, repo);
    assert.ok(!("error" in te), JSON.stringify(te));
    if (!("error" in te)) {
      assert.equal(te.env.TEST_DATABASE_URL, `postgresql+asyncpg://dev:pw@127.0.0.1:${port}/nue_market_test`);
      assert.equal(te.env.DATABASE_URL, undefined, "the app database is never pointed anywhere");
      assert.match(te.where, /the \.env test database \(nue_market_test\)/);
      assert.equal(testDbLockKey(te.env), `127.0.0.1:${port}/nue_market_test`);
    }
    fs.writeFileSync(path.join(repo, ".env"), "TEST_DATABASE_URL=postgresql://dev:pw@127.0.0.1:1/nue_market_test\n");
    const off = await envTestEnvironment(p, repo);
    assert.match((off as any).error, /the test database in \.env \(TEST_DATABASE_URL: postgresql:\/\/\*\*\*@127\.0\.0\.1:1\/nue_market_test\) is not reachable/);
  } finally { server.close(); }
});

test("suites on the same test database run one at a time; other databases are not held up", async () => {
  const events: string[] = [];
  const run = (name: string, key: string | undefined, ms: number) => withTestDbLock(key, async () => {
    events.push(`${name}+`);
    await new Promise((r) => setTimeout(r, ms));
    events.push(`${name}-`);
    return name;
  }, { pollMs: 10 });
  const [a, b, c] = await Promise.all([run("a", "h:5432/t", 80), run("b", "h:5432/t", 10), run("c", "other:5432/t", 10)]);
  assert.deepEqual([a, b, c], ["a", "b", "c"]);
  const ai = events.indexOf("a-"), bi = events.indexOf("b+");
  assert.ok(ai < bi, `b started before a finished: ${events.join(" ")}`);
  assert.ok(events.indexOf("c-") < ai, `c waited for another database: ${events.join(" ")}`);
  // no key (no test database): runs straight away
  assert.equal(await withTestDbLock(undefined, async () => 1), 1);
});

test("a stale lock (crashed run) is taken over, and a long wait runs anyway instead of blocking the work", async () => {
  const key = "stale:5432/t";
  let inner = "";
  // hold the lock and, while holding it, try again with a short wait: the second one runs anyway
  await withTestDbLock(key, async () => {
    inner = await withTestDbLock(key, async () => "ran anyway", { waitMs: 50, pollMs: 10 });
  });
  assert.equal(inner, "ran anyway");
  // a lock older than staleMs is removed
  let staleRan = false;
  await withTestDbLock(key, async () => {
    await withTestDbLock(key, async () => { staleRan = true; }, { staleMs: 0, pollMs: 10, waitMs: 5_000 });
  });
  assert.ok(staleRan);
});

test("a bare `python -m pytest` test command uses the project's working Python, not the computer's", () => {
  const { repo } = makeRepo("barepy");
  fs.writeFileSync(path.join(repo, "pyproject.toml"), "[project]\nname='x'\n");
  fs.mkdirSync(path.join(repo, "tests"));
  upsertProject(normaliseProject({ id: "barepy", local: { path: repo, testCommand: "python -m pytest -q" }, roles: ["backend-developer"] } as any));
  const ctx = { task: { id: "t", data: {}, source_ref: "KAN-1" } as unknown as Task, project: getProject("barepy")!, settings: DEFAULT_SETTINGS } as unknown as StepCtx;
  const cmd = testCommandOf(ctx)!;
  assert.match(cmd, /^"[^"]+" -m pytest/, cmd);                     // an absolute interpreter path, filled in
  // a frontend command is left alone
  upsertProject(normaliseProject({ id: "barejs", local: { path: makeRepo("barejs").repo, testCommand: "npm test" }, roles: ["frontend-developer"] } as any));
  assert.equal(testCommandOf({ ...ctx, project: getProject("barejs")! } as StepCtx), "npm test");
});
