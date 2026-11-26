import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { branchMerged } from "../engine/steps.js";

// 2.6.3 (26 Nov): KAN-90 was stacked on KAN-54's branch because the plugin's record said KAN-54's PR was open – it had
// been merged three days earlier. A stack is only valid while the parent's branch is not merged; git decides.

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

test("2.6.3: branchMerged – merged into the base or deleted from the remote = merged; an open branch = not merged; no remote = not merged", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiw263-"));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const repo = path.join(root, "repo");
  git(root, "init", "-q", "--bare", "-b", "dev", origin);
  git(root, "clone", "-q", origin, work);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"], ["commit.gpgsign", "false"]]) git(work, "config", k, v);
  fs.writeFileSync(path.join(work, "a.txt"), "a\n"); git(work, "add", "."); git(work, "commit", "-q", "-m", "a"); git(work, "push", "-q", "origin", "HEAD:dev");
  // merged: feat/merged is in dev
  git(work, "checkout", "-q", "-b", "feat/merged"); fs.writeFileSync(path.join(work, "b.txt"), "b\n"); git(work, "add", "."); git(work, "commit", "-q", "-m", "b");
  git(work, "push", "-q", "origin", "feat/merged"); git(work, "checkout", "-q", "dev"); git(work, "merge", "-q", "--ff-only", "feat/merged"); git(work, "push", "-q", "origin", "dev");
  // open: feat/open is not in dev
  git(work, "checkout", "-q", "-b", "feat/open"); fs.writeFileSync(path.join(work, "c.txt"), "c\n"); git(work, "add", "."); git(work, "commit", "-q", "-m", "c"); git(work, "push", "-q", "origin", "feat/open");
  // deleted after merge: pushed (the plugin's clone saw it), merged into dev, then removed from the remote
  git(work, "checkout", "-q", "dev"); git(work, "checkout", "-q", "-b", "feat/deleted"); git(work, "push", "-q", "origin", "feat/deleted");
  // closed unmerged: pushed with its own commit, then removed
  git(work, "checkout", "-q", "-b", "feat/abandoned"); fs.writeFileSync(path.join(work, "d.txt"), "d\n"); git(work, "add", "."); git(work, "commit", "-q", "-m", "d"); git(work, "push", "-q", "origin", "feat/abandoned");
  git(root, "clone", "-q", origin, repo);
  git(work, "push", "-q", "origin", "--delete", "feat/deleted"); git(work, "push", "-q", "origin", "--delete", "feat/abandoned");

  assert.equal(branchMerged(repo, "feat/merged", "dev"), true);
  assert.equal(branchMerged(repo, "feat/open", "dev"), false, "an open branch stays a valid stack base");
  assert.equal(branchMerged(repo, "feat/deleted", "dev"), true, "deleted after merge");
  assert.equal(branchMerged(repo, "feat/abandoned", "dev"), false, "deleted without merging: not merged");
  assert.equal(branchMerged(repo, "feat/never-pushed", "dev"), false, "never pushed: not merged (keeps the stack)");
  assert.equal(branchMerged(path.join(root, "nope"), "feat/open", "dev"), false, "no repository: unknown = not merged");
  git(repo, "remote", "set-url", "origin", path.join(root, "missing.git"));
  assert.equal(branchMerged(repo, "feat/open", "dev"), false, "remote unreachable: unknown = not merged (keeps the stack)");
});
