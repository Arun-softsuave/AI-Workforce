import { testHome } from "./helpers.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, getProject, type Settings } from "../core/config.js";
import { setSecret } from "../core/secrets.js";
import { createTask, getTask, updateTask } from "../engine/tasks.js";
import { STEPS } from "../engine/steps.js";
import { getPlaybook } from "../engine/playbooks.js";
import { runTask } from "../engine/engine.js";
import { waitsForOf } from "../engine/autoResume.js";
import { ensureLockedEnv } from "../engine/localStack.js";
import { ensureLockedNodeModules } from "../engine/nodeEnv.js";
import { setMachineProbe, LowDisk, requireFreeDisk, GB } from "../engine/machine.js";
import { readyCheck, globalReady, readyText, setupGaps, machineReady, checkPairing, checkKeys, checkCiLocal, checkHeavyTools, checkSignIn } from "../engine/ready.js";
import type { FetchLike } from "../engine/cloudKeys.js";
import { sampleRepo } from "./sampleApp.js";

// 21 Nov (E2): the gaps that used to surface in the middle of a ticket – a frontend with no backend, expired cloud keys,
// CI jobs that only run on GitHub, no Docker for a branch's migrations, a nearly full disk – are found once, at setup,
// each with its fix. And heavy work stops with the folder named when the disk is nearly full.

const S = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);
saveSettings(S());
after(() => setMachineProbe());

const tmp = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-e2-"));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
};
const add = (id: string, dir: string, over: Record<string, any> = {}) => {
  upsertProject(normaliseProject({ id, github: { repo: `acme/${id}`, baseBranch: "main" }, local: { path: dir }, roles: ["developer"], ...over }));
  return getProject(id)!;
};
const webDir = () => tmp({ "package.json": JSON.stringify({ name: "w", scripts: { dev: "node server.js" }, devDependencies: { "@playwright/test": "1.0.0" } }) });
const noTools = { docker: async () => false, uv: async () => false };
const allTools = { docker: async () => true, uv: async () => true };

test("E2: a web frontend with no paired backend is a warning (screenshots on fake data, labelled) with the pairing command", async () => {
  const fe = add("orders-web", webDir(), { roles: ["frontend-developer"] });
  const items = await checkPairing(fe);
  assert.equal(items.length, 1);
  assert.equal(items[0].state, "warn");
  assert.match(items[0].detail, /No backend is paired.*fake API answers.*test data – not the live app/);
  assert.match(items[0].fix!, /--group/);
  assert.deepEqual(await checkSignIn(fe), [], "no sign-in check without a backend to sign in to");
  // a backend in the same group: paired
  const { repo } = sampleRepo("backend", "orders-api");
  add("orders-api", repo, { group: "orders" });
  const paired = add("orders-web", fe.local.path, { group: "orders", roles: ["frontend-developer"] });
  const ok = await checkPairing(paired);
  assert.equal(ok[0].state, "ok");
  assert.match(ok[0].detail, /Paired with orders-api/);
  // no kept account yet: said, not a problem – the plugin makes its own at the first screenshot run
  const s = await checkSignIn(paired);
  assert.equal(s[0].state, "ok");
  assert.match(s[0].detail, /checked at the first screenshot run/);
  setSecret("qa.orders-web.email", "qa-demo-1@example.com");
  setSecret("qa.orders-web.password", "x-password-1");
  assert.match((await checkSignIn(paired))[0].detail, /A test account is kept/);
  // a backend project is not a frontend: no pairing line
  assert.deepEqual(await checkPairing(getProject("orders-api")!), []);
});

test("E2: expired cloud keys are a warning with the evidence and the Teams fix (SET NAME=value lines); valid ones are ok", async () => {
  const keys = "AWS_ACCESS_KEY_ID=AKIAEXAMPLEEXAMPLE12\nAWS_SECRET_ACCESS_KEY=secret-value\nAWS_REGION=eu-west-1\n";
  const { repo } = sampleRepo("backend", "billing-api", { ".env": keys });
  const be = add("billing-api", repo);
  const expired: FetchLike = async () => ({ status: 403, text: async () => "<ErrorResponse><Error><Code>ExpiredToken</Code><Message>The security token included in the request is expired</Message></Error></ErrorResponse>" });
  const items = await checkKeys(be, { fetchImpl: expired });
  assert.equal(items[0].state, "warn");
  assert.match(items[0].detail, /AWS_ACCESS_KEY_ID.*expired – the identity check answered HTTP 403 ExpiredToken/);
  assert.match(items[0].fix!, /Send fresh keys in Teams as SET NAME=value lines \(SET AWS_ACCESS_KEY_ID=…, SET AWS_SECRET_ACCESS_KEY=…/);
  assert.ok(!items[0].detail.includes("secret-value") && !items[0].fix!.includes("secret-value"), "a key's value is never shown");
  // a fresh key set is checked again (the cache is per key set), and a valid answer is ok
  fs.writeFileSync(path.join(repo, ".env"), keys.replace("secret-value", "another-secret"));
  const valid: FetchLike = async () => ({ status: 200, text: async () => "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/qa</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>" });
  const good = await checkKeys(be, { fetchImpl: valid });
  assert.equal(good[0].state, "ok");
  assert.match(good[0].detail, /valid/);
  // a backend without cloud keys: nothing to say
  const { repo: plain } = sampleRepo("backend", "plain-api");
  assert.deepEqual(await checkKeys(add("plain-api", plain)), []);
});

test("E2: CI jobs are split into the ones that run here before a PR and the ones that only run on GitHub", () => {
  const { repo } = sampleRepo("backend", "ledger-api");
  const items = checkCiLocal(add("ledger-api", repo));
  assert.equal(items.length, 1);
  assert.equal(items[0].state, "warn");
  assert.match(items[0].detail, /Run here before every PR: lint, test\./);
  assert.match(items[0].detail, /Only on GitHub \(.*\): contract-tests\./);
  assert.match(items[0].fix!, /not checked locally/);
  assert.deepEqual(checkCiLocal(add("no-ci", tmp({ "README.md": "x" }))), []);
});

test("E2: Docker is asked for when a backend has migrations, uv when it has a uv.lock – each with its fix", async () => {
  const { repo } = sampleRepo("backend", "stock-api");
  const be = add("stock-api", repo);
  const missing = await checkHeavyTools(be, { tools: noTools });
  assert.deepEqual(missing.map((i) => [i.area, i.state]), [["Docker", "warn"], ["Python packages", "warn"]]);
  assert.match(missing[0].detail, /branch that adds migrations can't get a temporary postgres database/);
  assert.match(missing[0].fix!, /Start Docker Desktop.*aiw qa database stock-api/);
  assert.match(missing[1].fix!, /Install uv/);
  assert.deepEqual((await checkHeavyTools(be, { tools: allTools })).map((i) => i.state), ["ok", "ok"]);
  // a frontend without a database or a uv.lock needs neither
  assert.deepEqual(await checkHeavyTools(add("stock-web", webDir()), { tools: noTools }), []);
});

test("E2: low disk where the plugin keeps its data is a blocker with the AIW_HOME fix; under 10 GB a warning; low memory a warning", () => {
  setMachineProbe({ freeDiskBytes: () => 1 * GB, freeMemBytes: () => 1 * GB, folderBytes: () => 3 * GB });
  fs.mkdirSync(path.join(testHome, "worktrees"), { recursive: true });
  const items = machineReady();
  const disk = items.find((i) => i.area === "Disk")!;
  assert.equal(disk.state, "fail");
  assert.match(disk.detail, /Only 1\.0 GB free where the plugin keeps its data: .*worktrees 3\.0 GB/);
  assert.ok(disk.detail.includes(testHome));
  assert.match(disk.fix!, /^Move the plugin's data to a bigger drive: set AIW_HOME .*the service must be restarted.*clean finished worktrees/);
  const mem = items.find((i) => i.area === "This computer")!;
  assert.equal(mem.state, "warn");
  assert.match(mem.detail, /1\.0 GB of free memory \(heavy work needs 2\.5 GB\)/);
  // in the global report, so `aiw ready` counts it as a thing to fix
  assert.ok(globalReady().some((i) => i.area === "Disk" && i.state === "fail"));
  setMachineProbe({ freeDiskBytes: () => 6 * GB });
  assert.equal(machineReady().find((i) => i.area === "Disk")!.state, "warn");
  setMachineProbe({ freeDiskBytes: () => 50 * GB, freeMemBytes: () => 8 * GB });
  assert.deepEqual(machineReady().map((i) => i.state), ["ok", "ok"]);
  setMachineProbe();
});

test("E2: the ready report carries the setup gaps; readyText shows them with their fixes", async () => {
  saveSettings(S());
  const fe = add("loose-web", webDir(), { roles: ["frontend-developer"] });
  const r = await readyCheck(fe.id, { tools: allTools });
  assert.ok(r.items.some((i) => i.area === "Backend" && i.state === "warn"), "the pairing gap is in the full report");
  const gaps = await setupGaps(fe, { tools: allTools });
  const text = readyText([{ project: fe.id, items: gaps, ok: true, at: "" }], []);
  assert.match(text, /! Backend: No backend is paired/);
  assert.match(text, /→ .*--group/);
});

test("E2: heavy work stops below 2 GB free disk with the folder named – the item pauses for you, not retried", async () => {
  setMachineProbe({ freeDiskBytes: () => 0.5 * GB });
  // the gate itself
  assert.throws(() => requireFreeDisk(testHome, "a test"), (e: any) => e instanceof LowDisk && e.folder === testHome && /0\.5 GB free/.test(e.message));
  // building a lockfile's Python environment / Node packages
  const py = tmp({ "pyproject.toml": "[project]\nname='x'\nversion='0'\n", "uv.lock": "version = 1\n" });
  await assert.rejects(ensureLockedEnv(py), (e: any) => e instanceof LowDisk && e.folder.startsWith(testHome));
  const js = tmp({ "package.json": JSON.stringify({ name: "x", version: "1.0.0" }), "package-lock.json": JSON.stringify({ name: "x", lockfileVersion: 3, packages: {} }) });
  await assert.rejects(ensureLockedNodeModules(js), (e: any) => e instanceof LowDisk);
  // a step that hits it: the item pauses (waits for you) with the folder, its free space and the fix – no retries
  const p = add("disk-api", py);
  const t = createTask({ projectId: p.id, source: "jira", sourceId: "id-KAN-9901", sourceRef: "KAN-9901", title: "x", kind: "assigned", state: "QUEUED" as any, data: { ticket: { key: "KAN-9901", title: "x" } } });
  updateTask(t.id, { playbook: "dev-feature" });
  const first = getPlaybook("dev-feature").steps[0].name;
  const real = STEPS[first];
  STEPS[first] = async () => { await ensureLockedEnv(py); return { status: "ok" }; };
  try { await runTask(t.id); } finally { STEPS[first] = real; setMachineProbe(); }
  const done = getTask(t.id)!;
  assert.equal(done.state, "PAUSED");
  assert.equal(waitsForOf(done), "user");
  assert.match(done.error!, /^Disk nearly full – building the Python environment of a lockfile needs at least 2\.0 GB free, but .+ has 0\.5 GB free\./);
  assert.ok(done.error!.includes(testHome), "the folder is named");
  assert.match(done.error!, /set AIW_HOME/);
  assert.match(done.error!, /resume KAN-9901/);
  assert.ok(!done.data.errorCount, "not counted as a crash to retry");
});
