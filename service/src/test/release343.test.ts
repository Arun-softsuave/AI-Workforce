import "./helpers.js";
import { makeRepo, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { saveSettings, upsertProject, normaliseProject, DEFAULT_SETTINGS, type Settings } from "../core/config.js";
import { db, audit } from "../core/db.js";
import { createTask, getTask, mergeData } from "../engine/tasks.js";
import { scoreGuardText, guardTests, noteGuardFailures, sourceRoots, migrationDirs } from "../brain/guardTests.js";
import { ciFactsBlock, situationBlock, leadSystemPrompt } from "../engine/steps/claudeLead.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { leaseTestWorkers } from "../engine/machine.js";
import { ciChecksForParts } from "../engine/steps.js";
import { ciStats, renderCiStats } from "../bench/benchmark.js";
import { serviceRoot } from "../core/paths.js";
// 3.5: these tests cover the 3.4 way – workflow.localCi "full" (every CI job on this computer before the PR)
DEFAULT_SETTINGS.workflow.localCi = "full";

// 3.4.3–3.4.5: the CI is learned before coding (guard tests found by code, the CI facts in the briefs, the situation on
// every resume), the repositories' CI runs at the same time on one shared worker budget, and a ticket's CI is measured.
// Generic fixtures only – no project names.

saveSettings({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" }, notifications: { ...DEFAULT_SETTINGS.notifications, primary: "desktop", fallback: [], quietHours: "off" } } as Settings);

const write = (repo: string, f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };

test("3.4.3: guard tests are scored from any language's signals – walkers, the source root, the migration chain – never plain fixture tests", () => {
  const roots = ["app", "example.com/shop", "com.acme"];
  const migs = ["alembic/versions"];
  const py = scoreGuardText("tests/core/test_context_inventory.py", "import os\nfor dirpath, _, files in os.walk('app/'):\n    pass\n", roots, migs);
  assert.ok(py.score >= 4, `python inventory ${py.score}`);
  assert.equal(py.line, 2);
  const go = scoreGuardText("internal/arch_test.go", 'import "go/parser"\nfunc TestLayers(t *testing.T) { pkgs, _ := parser.ParseDir(fset, "example.com/shop/internal", nil, 0) }', roots, migs);
  assert.ok(go.score >= 4, `go walker ${go.score}`);
  const java = scoreGuardText("src/test/java/com/acme/ArchitectureTest.java", 'JavaClasses c = new ClassFileImporter().importPackages("com.acme");\nArchRule r = noClasses().should()...;', roots, migs);
  assert.ok(java.score >= 4, `java archunit ${java.score}`);
  const mig = scoreGuardText("tests/test_migration_chain.py", "import os\nfiles = os.listdir('alembic/versions')\nassert heads(down_revision) == 1\n", roots, migs);
  assert.ok(mig.score >= 4, `migration chain ${mig.score}`);
  assert.ok(mig.signals.includes("reads the migration chain"));
  const fixture = scoreGuardText("tests/test_invoice.py", "data = json.load(open('tests/fixtures/invoice.json'))\nassert total(data) == 3\n", roots, migs);
  assert.ok(fixture.score < 4, "a fixture test is not a guard test");
});

test("3.4.3: a repository's guard tests are found, cached, ranked by history, and listed for the brief", () => {
  const { repo } = makeRepo("guard343");
  write(repo, "pyproject.toml", '[project]\nname = "shopcore"\n');
  for (const f of ["a.py", "b.py", "c.py"]) write(repo, `shopcore/${f}`, "x = 1\n");
  write(repo, "alembic/versions/0001_init.py", "down_revision = None\n");
  write(repo, "tests/test_inventory.py", "import os\nfor d, _, f in os.walk('shopcore'):\n    pass\n");
  write(repo, "tests/test_migration_heads.py", "import os\nfrom alembic.script import ScriptDirectory\nassert len(os.listdir('alembic/versions')) == 1\n");
  write(repo, "tests/test_cart.py", "from shopcore.a import x\nassert x == 1\n");
  write(repo, "tests/test_rules.py", "def test_one():\n    assert True\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "init");
  assert.deepEqual(sourceRoots(repo, ["shopcore/a.py", "shopcore/b.py", "shopcore/c.py"]).includes("shopcore"), true);
  assert.deepEqual(migrationDirs(["alembic/versions/0001_init.py"]), ["alembic/versions"]);
  upsertProject(normaliseProject({ id: "guard343", local: { path: repo }, github: { repo: "acme/guard343", baseBranch: "main" }, roles: ["backend-developer"] } as any));
  const list = guardTests(repo, "guard343");
  assert.deepEqual(list.map((g) => g.file).sort(), ["tests/test_inventory.py", "tests/test_migration_heads.py"]);
  assert.ok(!list.some((g) => g.file === "tests/test_cart.py"), "an ordinary test is not listed");
  // history: a test that failed far from the change in an earlier ticket is listed (+3 per ticket) even with weak signals
  assert.equal(noteGuardFailures("guard343", ["tests/test_rules.py", "tests/test_cart.py"], ["shopcore/cart.py"], [], "KAN-9001"), 1, "test_cart is the change's own test (same name) – not a guard");
  noteGuardFailures("guard343", ["tests/test_rules.py"], ["shopcore/other.py"], [], "KAN-9002");
  const again = guardTests(repo, "guard343");
  const rules = again.find((g) => g.file === "tests/test_rules.py");
  assert.ok(rules, "history makes it a guard test");
  assert.equal(rules!.history, 2);
  assert.equal(again[0].file, "tests/test_rules.py", "two tickets of history rank it first");
});

test("3.4.3: the brief carries what CI checks and the guard tests; the situation block says where CI stands (≤1k)", () => {
  const { repo } = makeRepo("facts343");
  write(repo, ".github/workflows/ci.yml", ["on: pull_request", "jobs:", "  t:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:", "      - run: npx jest", "  e:", "    name: E2E", "    runs-on: ubuntu-latest", "    steps:", "      - uses: cypress-io/github-action@v6", ""].join("\n"));
  write(repo, "package.json", '{"name":"facts343"}');
  for (const f of ["a.ts", "b.ts", "c.ts"]) write(repo, `src/lib/${f}`, "export const x = 1;\n");
  write(repo, "src/routes.inventory.test.ts", "import fg from 'fast-glob';\nconst files = fg.sync('src/lib/**/*.ts');\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "init");
  upsertProject(normaliseProject({ id: "facts343", local: { path: repo }, github: { repo: "acme/facts343", baseBranch: "main" }, roles: ["frontend-developer"] } as any));
  const part = createTask({ projectId: "facts343", source: "jira", sourceId: "r343-f", sourceRef: "KAN-3431@facts343", title: "t", kind: "assigned", state: "RUNNING" as any, data: { baseSha: sh(repo, "rev-parse", "HEAD") } });
  db().prepare("UPDATE tasks SET worktree = ? WHERE id = ?").run(repo, part.id);
  const p = getTask(part.id)!;
  const facts = ciFactsBlock([p]);
  assert.match(facts, /## What CI checks/);
  assert.match(facts, /Runs on this computer through ci_checks: Tests \(test\)/);
  assert.match(facts, /Only GitHub CI runs: E2E \(it runs through the action cypress-io\/github-action\)/);
  assert.match(facts, /Guard tests[\s\S]*src\/routes\.inventory\.test\.ts:1/);
  let sit = situationBlock([p]);
  assert.match(sit, /facts343: ci_checks not run yet/);
  mergeData(p.id, { leadCi: { ok: false, head: sh(repo, "rev-parse", "HEAD"), failures: [{ job: "Tests", tests: [1, 2] }], timedOut: ["E2E"] } });
  sit = situationBlock([getTask(p.id)!]);
  assert.match(sit, /ci_checks FAILS on the current commit \(1 job, 2 tests\)/);
  assert.match(sit, /unproven, not failed\): E2E/);
  assert.ok(sit.length <= 1000);
});

test("3.4.3: the CI-first skill loads, builders and the lead point to it, and the prompts stay within their caps", () => {
  const text = fs.readFileSync(path.join(serviceRoot(), "..", "lead-kit", "skills", "aiw-ci-first", "SKILL.md"), "utf8");
  assert.match(text, /^name: aiw-ci-first$/m);
  assert.ok(text.length < 4600);
  assert.match(LEAD_SUBAGENTS["backend-dev"].prompt, /skill aiw-ci-first/);
  assert.match(leadSystemPrompt("", "work"), /Build \(skill aiw-ci-first\)/);
});

test("3.4.4: checks running at once share the computer's test workers", () => {
  const a = leaseTestWorkers("check-a", 4);
  const b = leaseTestWorkers("check-b", 4);
  assert.equal(b.workers, 2, "two checks: half each");
  b.release(); a.release();
  const c = leaseTestWorkers("check-c", 4);
  assert.equal(c.workers, 4, "alone again: all of them");
  c.release();
  assert.equal(leaseTestWorkers("check-d", 1).workers, 1, "never below one");
});

function repoWithTests(name: string) {
  const { repo } = makeRepo(name);
  upsertProject(normaliseProject({ id: name, local: { path: repo }, github: { repo: `acme/${name}`, baseBranch: "main" }, roles: ["backend-developer"] } as any));
  write(repo, ".github/workflows/ci.yml", ["name: CI", "on: [pull_request]", "jobs:", "  test:", "    name: Tests", "    runs-on: ubuntu-latest", "    steps:", "      - run: node pytest", ""].join("\n"));
  write(repo, "pytest", "setTimeout(()=>{console.log('==== 3 passed in 1.0s ====')},1500)\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "ci"); sh(repo, "push", "-q", "origin", "HEAD:main");
  const base = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "-b", `feat/${name}`);
  write(repo, "feature.txt", "work\n"); sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "work");
  const part = createTask({ projectId: name, source: "jira", sourceId: `r344-${name}`, sourceRef: `KAN-3440@${name}`, title: "t", kind: "assigned", state: "RUNNING" as any, data: { baseSha: base } });
  db().prepare("UPDATE tasks SET worktree = ?, branch = ? WHERE id = ?").run(repo, `feat/${name}`, part.id);
  return getTask(part.id)!;
}

test("3.4.4: with enough memory, the repositories' CI runs at the same time – each reported in order", async () => {
  const prev = process.env.AIW_FREE_MEM_GB;
  process.env.AIW_FREE_MEM_GB = "64";
  try {
    const a = repoWithTests("para344a"), b = repoWithTests("para344b");
    const lead = createTask({ projectId: "para344a", source: "jira", sourceId: "r344-lead", sourceRef: "KAN-3440", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
    const t0 = Date.now();
    const text = await ciChecksForParts(lead, [a, b]);
    assert.match(text, /ci_checks: PASSED/);
    assert.ok(text.indexOf("## para344a") < text.indexOf("## para344b"), "in the parts' order");
    assert.deepEqual(getTask(a.id)!.data.leadCi.testJobsPassed, ["Tests"]);
    assert.deepEqual(getTask(b.id)!.data.leadCi.testJobsPassed, ["Tests"]);
    assert.ok(Date.now() - t0 < 60_000);
  } finally { if (prev === undefined) delete process.env.AIW_FREE_MEM_GB; else process.env.AIW_FREE_MEM_GB = prev; }
});

test("3.4.5: a ticket's CI is measured from what is stored – full runs, fix rounds, failed-only runs, pauses, tokens", () => {
  const lead = createTask({ projectId: "stat345", source: "jira", sourceId: "r345-l", sourceRef: "KAN-3450", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
  const part = createTask({ projectId: "stat345", source: "jira", sourceId: "r345-p", sourceRef: "KAN-3450@stat345", title: "t", kind: "assigned", state: "RUNNING" as any, data: {} });
  audit("service", "lead.ci_checks", part.id, { ok: false, failedOnly: false, minutes: 40 });
  audit("service", "lead.ci_checks", part.id, { ok: true, failedOnly: true, minutes: 3 });
  audit("service", "lead.ci_checks", part.id, { ok: true, failedOnly: false, minutes: 35, timedOut: [] });
  audit("service", "task.transition", lead.id, { from: "RUNNING", to: "PAUSED", note: "Stuck: Tests fail: …" });
  db().prepare("INSERT INTO steps (task_id, run_no, idx, name, agent, status, tokens_in, tokens_out, cost_usd, started_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(lead.id, 1, 0, "claude_lead", "lead", "ok", 1000, 50, 0, "2026-12-01T10:00:00.000Z", "2026-12-01T13:00:00.000Z");
  const s = ciStats("KAN-3450");
  assert.deepEqual(s.repos, [{ repo: "stat345", fullRuns: 2, failedFullRuns: 1, failedOnlyRuns: 1, stoppedUnproven: 0, ciMinutes: 78 }]);
  assert.equal(s.pauses, 1);
  assert.equal(s.testPauses, 1);
  assert.equal(s.tokensIn, 1000);
  assert.match(renderCiStats([s]), /stat345: 2 full CI runs \(1 failing = fix rounds\), 1 failed-only run/);
});
