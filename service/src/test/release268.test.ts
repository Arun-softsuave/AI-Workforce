import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { commitMerge, failedHooks, blamedFiles } from "../git/hookGate.js";

// 2.6.8 (27 Nov, KAN-90): the frontend's pre-commit (gitleaks, detect-private-key) refused every local "merge dev in"
// because dev itself holds a test file full of fake secrets – the ticket paused for hours with "the git hook refused".

const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function repoWithHook(): string {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-hook-"));
  g(r, "init", "-q", "-b", "dev"); g(r, "config", "user.email", "t@example.com"); g(r, "config", "user.name", "t");
  fs.writeFileSync(path.join(r, "app.ts"), "export const a = 1;\n"); g(r, "add", "-A"); g(r, "commit", "-qm", "init");
  g(r, "checkout", "-qb", "feat");
  fs.writeFileSync(path.join(r, "app.ts"), "export const a = 2;\n"); g(r, "commit", "-qam", "feat: work");
  g(r, "checkout", "-q", "dev");
  fs.writeFileSync(path.join(r, "app.ts"), "export const a = 3;\n");
  fs.writeFileSync(path.join(r, "test_secrets.py"), "KEY = 'FAKE-SECRET'\n"); g(r, "add", "-A"); g(r, "commit", "-qm", "chore: dev");
  g(r, "checkout", "-q", "feat");
  // a pre-commit style hook: refuses any staged file containing FAKE-SECRET, names it on stdout
  const hook = path.join(r, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, "#!/bin/sh\nbad=$(git diff --cached --name-only | while read f; do grep -l FAKE-SECRET \"$f\" 2>/dev/null; done)\n[ -z \"$bad\" ] && exit 0\necho 'Detect hardcoded secrets.................................................Failed'\nfor f in $bad; do echo \"File:        $f\"; done\nexit 1\n");
  fs.chmodSync(hook, 0o755);
  return r;
}

test("2.6.8: hook names and the files they blame are read from pre-commit / gitleaks output", () => {
  const out = "git commit failed:\ndetect private key.......................................................Failed\n- hook id: detect-private-key\nPrivate key found: .claude\\skills\\x\\test_scan.py\nFile:        e2e/smoke/a.spec.ts";
  assert.deepEqual(failedHooks(out), ["detect private key", "detect-private-key"]);
  assert.deepEqual(blamedFiles(out, [".claude/skills/x/test_scan.py", "e2e/smoke/a.spec.ts", "src/app.ts"]), [".claude/skills/x/test_scan.py", "e2e/smoke/a.spec.ts"]);
});

test("2.6.8: a hook that blames only the base branch's own files lets the merge commit through, recorded", () => {
  const r = repoWithHook();
  try { g(r, "merge", "--no-ff", "--no-commit", "dev"); } catch { /* conflict in app.ts */ }
  fs.writeFileSync(path.join(r, "app.ts"), "export const a = 23;\n"); g(r, "add", "-A");
  const res = commitMerge(r, "chore: merge dev into feat", "dev");
  assert.equal(res.ok, true);
  assert.ok(res.ok && res.bypassed && res.bypassed.files.includes("test_secrets.py"), JSON.stringify(res));
  assert.equal(g(r, "rev-list", "--count", "--merges", "HEAD"), "1");
});

test("2.6.8: a hook that blames this work's own file still stops, naming the hook and the file", () => {
  const r = repoWithHook();
  try { g(r, "merge", "--no-ff", "--no-commit", "dev"); } catch { /* conflict */ }
  fs.writeFileSync(path.join(r, "app.ts"), "export const a = 'FAKE-SECRET';\n"); g(r, "add", "-A");
  const res = commitMerge(r, "chore: merge dev into feat", "dev");
  assert.equal(res.ok, false);
  assert.match(!res.ok ? res.reason : "", /Detect hardcoded secrets.*this work's files: app\.ts/);
  assert.equal(g(r, "rev-list", "--count", "--merges", "HEAD"), "0", "nothing committed");
});

test("2.6.8: a second pause whose reason starts like the first, or the same pause after your resume, still reaches Teams", async () => {
  const { db } = await import("../core/db.js");
  const { saveSettings, DEFAULT_SETTINGS } = await import("../core/config.js");
  const { createTask, getTask, transition } = await import("../engine/tasks.js");
  const { pause } = await import("../engine/stepRun.js");
  const { resumeTask } = await import("../engine/engine.js");
  const s = { ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as any;
  s.notifications = { ...s.notifications, primary: "teams-personal" }; saveSettings(s);
  const t = createTask({ projectId: "p268", source: "jira", sourceId: "id-KAN-2680", sourceRef: "KAN-2680", title: "x", kind: "assigned", state: "RUNNING" as any, data: { ticket: { key: "KAN-2680", title: "x" } } });
  const sent = () => (db().prepare("SELECT COUNT(*) n FROM notifications WHERE task_id=? AND kind='paused' AND channel='teams-personal'").get(t.id) as any).n;
  await pause(getTask(t.id)!, "The nue-frontend part is paused: Conflicts with the latest dev (5 files conflict)");
  assert.equal(sent(), 1);
  transition(t.id, "QUEUED", "test"); transition(t.id, "RUNNING", "test");
  await pause(getTask(t.id)!, "The nue-frontend part is paused: Conflicts with the latest dev (the git hook refused the merge commit)");
  assert.equal(sent(), 2, "a different reason with the same first 40 characters is a new message");
  transition(t.id, "QUEUED", "test"); transition(t.id, "RUNNING", "test");
  await pause(getTask(t.id)!, "The nue-frontend part is paused: Conflicts with the latest dev (the git hook refused the merge commit)");
  assert.equal(sent(), 2, "the same pause again without a resume is not repeated");
  resumeTask(t.id); transition(t.id, "RUNNING", "test");
  await pause(getTask(t.id)!, "The nue-frontend part is paused: Conflicts with the latest dev (the git hook refused the merge commit)");
  assert.equal(sent(), 3, "after your resume the same pause is news");
});
