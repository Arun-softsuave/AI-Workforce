import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveSettings, loadSettings, upsertProject, normaliseProject } from "../core/config.js";
import { db, getMeta, setMeta } from "../core/db.js";
import { createTask, mergeData } from "../engine/tasks.js";
import { requestApproval } from "../approvals/approvals.js";
import { myLogin, cachedLogin, rememberLogin, forgetLogin, LOGIN_TTL_MS } from "../engine/targets.js";
import { closeDownNotices } from "../intake/health.js";
import { keepPreviousRuns } from "../engine/screenshots.js";
import { noticeOutsidePrs } from "../intake/prActivity.js";

// 3.5.3 (14 Dec): what still stopped a ticket on its way to the PR – a stale GitHub login refused the owner's own PR
// (L43), PRs raised outside the plugin left a stale "raise the PRs?" (L44), "disconnected" notices outlived the outage,
// the evidence of a failed screenshot run was wiped by the next run (L38). Generic fixtures only – no project names.

const fakeGh = (login: string) => ({ user: async () => ({ login }) });

test("3.5.3 (L43): the configured login wins over an old cached one", async () => {
  rememberLogin("former-account");
  const s = loadSettings();
  saveSettings({ ...s, team: { ...(s.team ?? {}), me: { github: "current-dev" } } } as any);
  assert.equal(await myLogin(fakeGh("someone-else")), "current-dev");
  saveSettings(s);
});

test("3.5.3 (L43): a cached login expires after an hour and is asked from GitHub again", async () => {
  const s = loadSettings();
  saveSettings({ ...s, team: { ...(s.team ?? {}), me: {} } } as any);
  setMeta("github.login", "former-account");
  setMeta("github.login_at", new Date(Date.now() - LOGIN_TTL_MS - 1000).toISOString());
  assert.equal(cachedLogin(), undefined);
  assert.equal(await myLogin(fakeGh("current-dev")), "current-dev");
  assert.equal(cachedLogin(), "current-dev");
  forgetLogin();
  assert.equal(cachedLogin(), undefined, "a reconnect forgets the cached login");
  saveSettings(s);
});

test("3.5.3: a connector that is up again closes its old 'disconnected' notices", () => {
  const ins = db().prepare(`INSERT INTO notifications (id, channel, kind, idem_key, title, body, action_needed, status, attempts, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  ins.run("n_t1", "inbox", "connector_problem", "connector_problem:-:github:2026-12-12T00:00:00Z:inbox", "⚠️ GitHub disconnected – run `aiw connect github`", "", 1, "unread", 0, new Date().toISOString());
  ins.run("n_t2", "inbox", "connector_problem", "connector_problem:-:jira:2026-12-12T00:00:00Z:inbox", "⚠️ Jira disconnected – run `aiw connect jira`", "", 1, "unread", 0, new Date().toISOString());
  assert.equal(closeDownNotices("github"), 1);
  const st = (id: string) => (db().prepare("SELECT status, action_needed FROM notifications WHERE id=?").get(id) as any);
  assert.deepEqual({ ...st("n_t1") }, { status: "read", action_needed: 0 });
  assert.deepEqual({ ...st("n_t2") }, { status: "unread", action_needed: 1 }, "another connector's notice stays");
});

test("3.5.3 (L38): a new screenshot capture keeps the last attempts' evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runs-"));
  fs.writeFileSync(path.join(dir, "run-1.log"), "exit code 0\nMISSING shot.png");
  keepPreviousRuns(dir);
  const prev = fs.readdirSync(dir).filter((f) => f.startsWith("previous-"));
  assert.equal(prev.length, 1);
  assert.ok(fs.readFileSync(path.join(dir, prev[0], "run-1.log"), "utf8").includes("MISSING"));
  for (let i = 0; i < 5; i++) { fs.writeFileSync(path.join(dir, `run-${i}.log`), "x"); fs.mkdirSync(path.join(dir, `previous-2020-0${i}`)); }
  keepPreviousRuns(dir, 3);
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith("previous-")).length, 3, "only the newest attempts are kept");
});

test("3.5.3 (L44): PRs already open for a ticket's branches are reported once – nothing is approved", async () => {
  upsertProject(normaliseProject({ id: "outside-api", jira: { site: "x", keys: ["OUT"] }, github: { repo: "org/outside-api" }, local: { path: os.tmpdir() }, roles: ["backend-developer"], autonomy: "plan" } as any));
  const lead = createTask({ projectId: "outside-api", source: "jira", sourceRef: "OUT-7", kind: "ticket", title: "t" });
  const part = createTask({ projectId: "outside-api", source: "jira", sourceRef: "OUT-7@outside-api", kind: "part", title: "t" });
  mergeData(part.id, { leadId: lead.id, branchName: "feat/OUT-7/thing" });
  const a = requestApproval(lead.id, "create_pr", {});
  const gh: any = { findOpenPr: async (repo: string, branch: string) => (repo === "org/outside-api" && branch === "feat/OUT-7/thing" ? { number: 42, url: "https://github.com/org/outside-api/pull/42" } : undefined) };
  assert.equal(await noticeOutsidePrs(gh), 1);
  assert.equal(await noticeOutsidePrs(gh), 0, "said once");
  assert.ok(getMeta(`outside.prs:${a.id}`));
  const st = (db().prepare("SELECT state FROM approvals WHERE id=?").get(a.id) as any).state;
  assert.equal(st, "pending", "the approval stays the owner's decision");
});
