/**
 * 2.2 Phase E – side-job folders (rebase / fix / screenshots / live check) are cleaned when no job needs them; old
 * test-result files go after 7 days; ticket folders and busy job folders stay.
 */
import "./helpers.js";
import { makeRepo } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paths } from "../core/paths.js";
import { upsertProject, normaliseProject } from "../core/config.js";
import { sweepJobFolders } from "../engine/engine.js";
import { db } from "../core/db.js";

test("job folders older than a day with no open job are removed; busy ones, fresh ones and ticket folders stay", () => {
  const { repo } = makeRepo("sweep-repo");
  upsertProject(normaliseProject({ id: "sweep", jira: { projectKey: "SW" }, github: { repo: "acme/sweep", baseBranch: "main" }, local: { path: repo }, roles: ["fullstack-developer"] } as any));
  const dir = path.join(paths.worktrees(), "sweep");
  fs.mkdirSync(dir, { recursive: true });
  const mk = (name: string, ageDays: number) => {
    const p = path.join(dir, name); fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, "x.txt"), "x");
    const t = new Date(Date.now() - ageDays * 86_400_000); fs.utimesSync(p, t, t); return p;
  };
  const old = mk("t_old1-rebase-12", 3);
  const fresh = mk("t_fresh-fix-7", 0.1);
  const busy = mk("t_busy-shots-1", 3);
  const ticket = mk("t_ticket1", 30);
  db().prepare("INSERT INTO jobs (id, item_id, type, recipe, state, step_index, attempts, priority, data, created_at, updated_at) VALUES ('j_busy','t_busy','pr_screenshots','pr_screenshots','queued',0,0,5,'{}',datetime('now'),datetime('now'))").run();
  const qa = path.join(paths.worktrees(), ".qa"); fs.mkdirSync(qa, { recursive: true });
  const oldXml = path.join(qa, "junit-old.xml"); fs.writeFileSync(oldXml, "<x/>"); const t9 = new Date(Date.now() - 9 * 86_400_000); fs.utimesSync(oldXml, t9, t9);
  const newXml = path.join(qa, "junit-new.xml"); fs.writeFileSync(newXml, "<x/>");

  const n = sweepJobFolders();
  assert.equal(fs.existsSync(old), false, "an old, idle job folder goes");
  assert.equal(fs.existsSync(fresh), true, "a job folder from the last day stays");
  assert.equal(fs.existsSync(busy), true, "a folder whose item still has an open job stays");
  assert.equal(fs.existsSync(ticket), true, "ticket folders follow their own 7-days-after-done rule");
  assert.equal(fs.existsSync(oldXml), false);
  assert.equal(fs.existsSync(newXml), true);
  assert.equal(n, 2);
});
