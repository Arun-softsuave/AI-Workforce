import "./helpers.js";
import { makeRepo, sh, testHome } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, type Settings } from "../core/config.js";
import { createTask, getTask, mergeData } from "../engine/tasks.js";
import { db } from "../core/db.js";
import { testDbName, ciTestDbName } from "../engine/localStack.js";
import { writeFailureReport, failingIdsOf } from "../engine/steps.js";
import { finishGate, acceptFailures, storedCiResults, HELPER_READ_TOOLS } from "../engine/steps/claudeLead.js";
import { queueLeadMessage, takeLeadInbox, ackLeadInbox, alertUnanswered, setLeadPusher, HELPER_SHARED_TOOLS, LEAD_ACK_MS } from "../agents/tools/leadTools.js";
import { lastCheckFailingIds, parseGeneric } from "../agents/tools/compact.js";
import { checkLinkClaims } from "../chat/operator.js";
import { attachMessageLinks, linkFactsText } from "../conductor/linkStart.js";
import { trackProcess, stopProcessesIn, setProcessKiller } from "../core/procs.js";
import { commandHelp, main } from "../cli/main.js";
import { isPaused, resumeAll } from "../engine/engine.js";
import type { FetchLike } from "../knowledge/figma.js";

// 3.5.1 (11 Dec): the bugs KAN-141 found on 3.5.0 (CLAUDE-LEAD-BUGS L27–L35). Generic fixtures only – no project names.

const S = (): Settings => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.models = { ...s.models, provider: "mock" };
  s.notifications = { ...s.notifications, primary: "desktop", fallback: [], quietHours: "off" };
  return s;
};
saveSettings(S());

const workflow = (repo: string, yml: string) => {
  fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), yml);
};

// ------------------------------------------------------------------ L32: the test database is named like CI's

test("3.5.1 (L32): the temporary test database ends in the name the repository's CI test job uses", () => {
  const { repo } = makeRepo("db-name-repo");
  workflow(repo, `
name: CI
on: [pull_request]
jobs:
  evals:
    name: Evals
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_DB: shop_eval
    steps:
      - run: python scripts/eval.py
  tests:
    name: Tests
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: pw
          POSTGRES_DB: shop_test
    steps:
      - run: uv run pytest -q
`);
  const project = { id: "db-name-repo", local: { path: repo } } as any;
  assert.equal(ciTestDbName(project), "shop_test", "the test job's database, not the eval job's");
  const name = testDbName(project, "t_58c31f3d8551-agent");
  assert.match(name, /^aiw_[a-z0-9]+_shop_test$/, name);
  assert.ok(name.length <= 63);
  assert.notEqual(testDbName(project, "t_other"), name, "unique per ticket");
});

test("3.5.1 (L32): without a CI service the database of a test step's DATABASE_URL is used, else <repo>_test", () => {
  const { repo } = makeRepo("url-repo");
  workflow(repo, `
name: CI
on: [pull_request]
jobs:
  tests:
    name: Tests
    runs-on: ubuntu-latest
    steps:
      - run: pytest -q
        env:
          DATABASE_URL: postgresql+asyncpg://u:p@localhost:5432/orders_test
`);
  assert.equal(ciTestDbName({ id: "url-repo", local: { path: repo } } as any), "orders_test");
  const { repo: bare } = makeRepo("plain-repo");
  const n = testDbName({ id: "plain-repo", local: { path: bare } } as any, "t_1");
  assert.match(n, /^aiw_[a-z0-9]+_plain_repo_test$/, n);
});

// ------------------------------------------------------------------ L31: the evidence reaches the helpers

const failures = (ids: string[], job = "the change's tests") => [{ job, step: -1, command: "pytest -q", tests: ids.map((id) => ({ id, message: "AssertionError: boom" })), text: "Tests fail:\nFAILED ..." }] as any[];

test("3.5.1 (L31): a failing check writes a report – the command, variable NAMES only and the failing tests", () => {
  const file = writeFailureReport("t_lead_report", "svc", {
    head: "abcdef1234567890", command: "python -m pytest -q tests/test_a.py", envNames: ["DATABASE_URL", "TEST_DATABASE_URL"],
    failures: failures(["tests/test_a.py::test_one"]), preexisting: ["tests/test_b.py::test_two"], outputs: "E   AssertionError: boom\nFAILED tests/test_a.py::test_one",
  })!;
  const text = fs.readFileSync(file, "utf8");
  assert.ok(file.includes(path.join("items", "t_lead_report", "ci")), file);
  assert.match(text, /python -m pytest -q tests\/test_a\.py/);
  assert.match(text, /names only\): DATABASE_URL, TEST_DATABASE_URL/);
  assert.match(text, /- tests\/test_a\.py::test_one/);
  assert.match(text, /Also failing on the base branch/);
  assert.ok(!/postgresql:\/\//.test(text), "no connection string (values never written)");
});

test("3.5.1 (L31): run_tests({ failed: true }) re-runs exactly the last check's failing ids; counts show on OK", () => {
  const lc = { failures: [...failures(["tests/test_a.py::test_one", "tests/test_b.py::test_x[case one]"]), { job: "x", person: "review", tests: [{ id: "manual" }] }] };
  assert.deepEqual(lastCheckFailingIds(lc), ["tests/test_a.py::test_one", "tests/test_b.py"], "a parametrised id runs as its file; a person's check is not a test");
  assert.deepEqual(lastCheckFailingIds(undefined), []);
  assert.match(parseGeneric("collected 12 items\n........\n===== 12 passed, 1 skipped in 3.20s =====", 0).text, /command: OK – 12 passed, 1 skipped/);
});

// ------------------------------------------------------------------ L33: the user's acceptance is remembered

function leadWithPart(name: string) {
  const { repo } = makeRepo(name);
  const base = sh(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "src", "feature.ts"), "export const f = 1;\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const head = sh(repo, "rev-parse", "HEAD");
  const lead = createTask({ projectId: name, source: "jira", sourceRef: `${name.toUpperCase()}-1`, kind: "ticket", title: "lead" });
  const part = createTask({ projectId: name, source: "jira", sourceRef: `${name.toUpperCase()}-1@${name}`, kind: "part", title: "part", data: { leadId: lead.id, baseSha: base } });
  db().prepare("UPDATE tasks SET worktree=? WHERE id=?").run(repo, part.id);
  return { lead, part: getTask(part.id)!, head, repo };
}
test("3.5.1 (L33): failures the user accepted pass the finish check; a new failing test does not", () => {
  const { lead, part, head } = leadWithPart("acc-repo");
  const at = new Date(Date.now() - 60_000).toISOString();
  mergeData(part.id, { leadCi: { ok: false, head, at, quick: true, failures: failures(["tests/test_x.py::test_cleanup"]) } });
  assert.match(finishGate(lead.id, [getTask(part.id)!]).refuse ?? "", /ci_checks FAILS/);
  // without a user answer newer than the check: refused
  assert.match(acceptFailures(lead.id, [getTask(part.id)!], "acc-repo", ["tests/test_x.py::test_cleanup"], "local database only"), /Refused: no user answer/);
  mergeData(lead.id, { clarifications: [{ questions: ["Accept?"], answer: "1", reply: "you decide", by: "Owner", at: new Date().toISOString(), delegated: true }] });
  assert.match(acceptFailures(lead.id, [getTask(part.id)!], "acc-repo", ["tests/other.py::nope"], "x"), /not among the failing tests/);
  assert.match(acceptFailures(lead.id, [getTask(part.id)!], "acc-repo", ["tests/test_x.py::test_cleanup"], "fails only with this computer's test database"), /Recorded: 1 failing test/);
  const g = finishGate(lead.id, [getTask(part.id)!]);
  assert.equal(g.refuse, undefined, "accepted → finish goes through");
  assert.ok(g.gaps.some((x) => /accepted by Owner \(you decide/.test(x) && /test_cleanup/.test(x)), String(g.gaps));
  assert.match(storedCiResults([getTask(part.id)!]), /Accepted by Owner/);
  // a re-run that finds one MORE failing test is refused again
  const lc = getTask(part.id)!.data.leadCi;
  mergeData(part.id, { leadCi: { ...lc, failures: failures(["tests/test_x.py::test_cleanup", "tests/test_y.py::test_new"]) } });
  assert.match(finishGate(lead.id, [getTask(part.id)!]).refuse ?? "", /ci_checks FAILS/);
});

test("3.5.1 (L33): the loop guard counts the same failing tests, not the same wording", () => {
  const { lead, part, head } = leadWithPart("sig-repo");
  const set = (job: string) => mergeData(part.id, { leadCi: { ok: false, head, at: new Date().toISOString(), quick: true, failures: failures(["tests/t.py::a"], job) } });
  set("job one"); assert.ok(finishGate(lead.id, [getTask(part.id)!]).refuse);
  set("job two – other words"); assert.ok(finishGate(lead.id, [getTask(part.id)!]).refuse);
  set("job three"); const g = finishGate(lead.id, [getTask(part.id)!]);
  // 3.7 (G-21): the third time the same tests fail, the lead is told to ask the person instead of being let through
  assert.match(g.refuse ?? "", /Still not proven after 3 tries/, "counted by the failing tests, not the wording");
});

test("3.5.1 (L31): failing ids are unique, sorted and skip people's checks", () => {
  assert.deepEqual(failingIdsOf([...failures(["b", "a", "b"]), { job: "p", person: "x", tests: [{ id: "c" }] }] as any), ["a", "b"]);
  assert.ok(HELPER_READ_TOOLS.includes("mcp__aiw_lead__ci_checks_result"), "helpers can read the stored result");
});

// ------------------------------------------------------------------ L30: the user's message reaches the lead

test("3.5.1 (L30): a queued message is never handed to a helper's read tools and stays until the lead answers", async () => {
  const t = createTask({ projectId: "inbox", source: "jira", sourceRef: "INB-1", kind: "ticket", title: "inbox" });
  for (const n of ["design_doc_outline", "design_doc_section", "ci_checks_result"]) assert.ok(HELPER_SHARED_TOOLS.has(n), n);
  assert.ok(!HELPER_SHARED_TOOLS.has("ci_checks") && !HELPER_SHARED_TOOLS.has("report_progress"));
  queueLeadMessage(t.id, "Use this design");
  const got = takeLeadInbox(t.id);
  assert.equal(got.length, 1);
  assert.equal(takeLeadInbox(t.id).length, 0, "handed over once");
  assert.equal(getTask(t.id)!.data.leadInbox.length, 1, "kept until the lead answers");
  ackLeadInbox(t.id);
  assert.equal(getTask(t.id)!.data.leadInbox.length, 0);
  // an open session gets it at once
  setLeadPusher((id) => id === t.id);
  queueLeadMessage(t.id, "Second");
  assert.ok(getTask(t.id)!.data.leadInbox[0].deliveredAt, "pushed into the open session");
  setLeadPusher(undefined);
  // unanswered after the limit: the user hears once
  assert.equal(await alertUnanswered(t.id, Date.now() + LEAD_ACK_MS + 1000), 1);
  assert.equal(await alertUnanswered(t.id, Date.now() + LEAD_ACK_MS + 2000), 0, "only once");
});

// ------------------------------------------------------------------ L27/L29/L28: links first, honest replies

const FILE = "AbCdEfGh12345678";
const res = (status: number) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) });
const refuse: FetchLike = async () => res(403) as any;
const deps = { figma: { fetch: refuse, token: () => "figd_test", cacheDir: path.join(testHome, "figma-351") } };

test("3.5.1 (L27/L29): a Figma link given for a ticket is attached before anything answers the message", async () => {
  const { repo } = makeRepo("links-app");
  upsertProject(normaliseProject({ id: "links", jira: { site: "x", keys: ["LNK"] }, local: { path: repo }, roles: ["frontend-developer"], autonomy: "plan" } as any));
  const t = createTask({ projectId: "links", source: "jira", sourceRef: "LNK-5", kind: "ticket", title: "screens", state: "AWAITING_START" as any });
  const link = `https://www.figma.com/design/${FILE}/App?node-id=12-345`;
  // the way the owner writes it: the key, a blank line, then the link
  const f = await attachMessageLinks(`start LNK-5\n\nFigma: ${link}`, "Owner", {}, deps);
  assert.ok(f && f.attached.length === 1, JSON.stringify(f));
  assert.equal(f!.attached[0].key, "LNK-5");
  assert.ok(f!.attached[0].frames.some((x) => /12:345/.test(x)), String(f!.attached[0].frames));
  assert.ok((getTask(t.id)!.data.framePointers ?? []).some((p: string) => /12:345/.test(p)), "the frame is saved on the ticket");
  assert.match(linkFactsText(f!), /LNK-5: ATTACHED/);
  // links alone while a ticket is in focus go to that ticket; no ticket and no focus: nothing
  const f2 = await attachMessageLinks(`here is the design ${link.replace("12-345", "12-999")}`, "Owner", { focusKey: "LNK-5" }, deps);
  assert.equal(f2?.attached[0]?.key, "LNK-5");
  assert.equal(await attachMessageLinks(`see ${link}`, "Owner", {}, deps), undefined);
  // a ticket with no item yet waits for its start
  const f3 = await attachMessageLinks(`start LNK-77 ${link}`, "Owner", {}, deps);
  assert.equal(f3?.pending[0]?.key, "LNK-77");
});

test("3.5.1 (L28): a reply never claims the design was given when no frame was attached", () => {
  const msg = "start KAN-1 Figma: https://www.figma.com/design/X1/A?node-id=1-2";
  const reply = "**Summary:** I started KAN-1. I gave it your Figma link as the design to follow. Nothing is built before you approve.";
  const fixed = checkLinkClaims(reply, [], msg);
  assert.ok(!/gave it your Figma link/.test(fixed), fixed);
  assert.match(fixed, /not attached to a ticket yet/);
  assert.match(fixed, /I started KAN-1/);
  assert.equal(checkLinkClaims(reply, [{ key: "KAN-1", frames: ["Frame (node 1:2)"] }], msg), reply, "true when a frame was attached");
  assert.equal(checkLinkClaims(reply, [], "start KAN-1"), reply, "no Figma link in the message: nothing to check");
});

// ------------------------------------------------------------------ L34/L35: stop really stops

test("3.5.1 (L34): commands running in a paused ticket's folders are stopped", async () => {
  const dir = fs.mkdtempSync(path.join(testHome, "procs-"));
  const killed: number[] = [];
  setProcessKiller((pid) => { killed.push(pid); try { process.kill(pid); } catch { /* gone */ } });
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: dir, stdio: "ignore" });
  trackProcess(child, dir);
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: testHome, stdio: "ignore" });
  trackProcess(other, testHome);
  assert.equal(stopProcessesIn([dir]), 1);
  assert.deepEqual(killed, [child.pid]);
  other.kill(); setProcessKiller(undefined);
});

test("3.5.1 (L35): `aiw pause --help` shows help and pauses nothing", async () => {
  resumeAll();
  assert.match(commandHelp("pause"), /pause/);
  const log = console.log; let shown = "";
  console.log = (x: any) => { shown += String(x); };
  try { assert.equal(await main(["pause", "--help"]), 0); } finally { console.log = log; }
  assert.equal(isPaused(), false, "nothing paused");
  assert.match(shown, /pause/);
});
