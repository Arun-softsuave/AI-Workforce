import { testHome, sh } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { saveSettings, DEFAULT_SETTINGS, upsertProject, normaliseProject, type Settings } from "../core/config.js";
import { getMeta } from "../core/db.js";
import { createTask, updateTask } from "../engine/tasks.js";
import { createDoc } from "../knowledge/designDoc.js";
import { addFact } from "../brain/handbook.js";
import { buildPluginHandbook, pluginHandbookPath, whatsNewFromLog, whatsNewFromHandbook, lookupInHandbook, handbookSections } from "../knowledge/pluginHandbook.js";
import { buildKnowledgePage, refreshKnowledge } from "../knowledge/knowledgePage.js";
import { pageState, pagePath, sessionStartLines, promptReminder, recordPublished, isArtifactUrl, REMIND_EVERY_MS, META } from "../knowledge/pageState.js";
import { main } from "../cli/main.js";

// 21 Nov: the plugin's own handbook (from its docs, skills, commands and git history) and the knowledge page – built
// locally, deterministic, redacted, and published from an interactive Claude Code session when it changed.

const here = path.dirname(fileURLToPath(import.meta.url));
const S = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), models: { ...DEFAULT_SETTINGS.models, provider: "mock" } } as Settings);
saveSettings(S());

function fakePluginRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-plugin-"));
  const w = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  w("README.md", "# Fake Workforce\n\nA local helper.\n\n## Auto mode\n\nWith auto mode on, the helper decides plans and pull requests itself and asks only for credentials and destructive changes. It never merges.\n\n## Dashboard\n\nThe dashboard shows every agent at work.\n");
  w("ARCHITECTURE.md", "# Architecture\n\n## Engine\n\nItems, events and jobs.\n```\nline1\nline2\n```\n");
  w("skills/helper-skill/SKILL.md", "---\nname: helper-skill\ndescription: Does a helpful thing: with a colon\n---\n\nBody\n");
  w("commands/aiw-thing.md", "---\ndescription: Show the thing\nallowed-tools: Bash(aiw:*)\n---\nRun it.\n");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "dev@example.com");
  sh(root, "config", "user.name", "Dev");
  for (const msg of ["initial", "1.1.0: first release", "fix a thing", "1.2.0: auto mode and pauses", "Merge branch 'side'", "later unreleased change"]) {
    sh(root, "commit", "-q", "--allow-empty", "-m", msg);
  }
  return root;
}

test("knowledge: what's new groups commits under their version, newer ones are Unreleased", () => {
  const news = whatsNewFromLog(["later change", "Merge branch x", "1.2.0: two", "fix", "Release 1.1.0: one", "older"]);
  assert.deepEqual(news, [
    { version: "Unreleased", items: ["later change"] },
    { version: "1.2.0", items: ["two", "fix"] },
    { version: "1.1.0", items: ["one", "older"] },
  ]);
  assert.deepEqual(whatsNewFromLog(["a", "b"]), [{ version: "Unreleased", items: ["a", "b"] }]);
});

test("knowledge: the plugin handbook is built from a plugin folder, unchanged inputs keep the hash and the file", async () => {
  const root = fakePluginRoot();
  const a = await buildPluginHandbook({ root });
  assert.equal(a.changed, true);
  assert.equal(a.path, path.join(testHome, "knowledge", "plugin-handbook.md"));
  const md = fs.readFileSync(a.path, "utf8");
  assert.ok(a.bytes < 40_000, `compact: ${a.bytes} bytes`);
  for (const h of ["## Fake Workforce (README.md)", "### Auto mode", "## Architecture (ARCHITECTURE.md)", "## Skills and slash commands", "## CLI commands (aiw)", "## Teams commands and phrases", "## What's new", "### Unreleased", "### 1.2.0", "### 1.1.0"]) {
    assert.ok(md.includes(h), `has ${h}`);
  }
  assert.match(md, /- helper-skill: Does a helpful thing: with a colon/);
  assert.match(md, /- \/aiw-thing: Show the thing/);
  assert.match(md, /aiw knowledge \[status\] \| build \| published/);   // the CLI help lists the new command
  const news = whatsNewFromHandbook(md);
  assert.deepEqual(news.map((v) => v.version), ["Unreleased", "1.2.0", "1.1.0"]);
  assert.deepEqual(news[0].items, ["later unreleased change"]);
  assert.deepEqual(news[1].items, ["auto mode and pauses", "fix a thing"]);

  const mtime = fs.statSync(a.path).mtimeMs;
  const b = await buildPluginHandbook({ root });
  assert.equal(b.changed, false);
  assert.equal(b.hash, a.hash);
  assert.equal(fs.statSync(a.path).mtimeMs, mtime, "not rewritten");
  assert.equal(getMeta("knowledge.handbook.hash"), a.hash);

  fs.appendFileSync(path.join(root, "README.md"), "\n## Pauses\n\nPaused work resumes by itself.\n");
  const c = await buildPluginHandbook({ root });
  assert.equal(c.changed, true);
  assert.notEqual(c.hash, a.hash);

  // the lookup answers "how does auto mode work?" with that section, and "what changed?" with What's new
  const hb = fs.readFileSync(pluginHandbookPath(), "utf8");
  const hit = lookupInHandbook(hb, "how does auto mode work?");
  assert.match(hit.split("\n")[0], /Auto mode/);
  assert.match(hit, /decides plans and pull requests itself/);
  assert.ok(hit.length <= 6_000);
  assert.match(lookupInHandbook(hb, "what changed?"), /What's new › (Unreleased|1\.2\.0)/);
  assert.ok(handbookSections(hb).length > 5);
});

test("knowledge: the Conductor's plugin_help tool returns the matching handbook section", async () => {
  const root = fakePluginRoot();
  await buildPluginHandbook({ root, force: true });
  const { runTool, READ_TOOLS, TOOL_NAMES } = await import("../conductor/tools.js");
  assert.ok((TOOL_NAMES as readonly string[]).includes("plugin_help") && READ_TOOLS.has("plugin_help"));
  const r = await runTool({ tool: "plugin_help", args: { query: "auto mode" } } as any, { who: "me", original: "how does auto mode work?" });
  assert.equal(r.ok, true);
  assert.match(r.reply, /Auto mode/);
  assert.match(r.reply, /never merges/i);
});

// ------------------------------------------------------------------ the knowledge page

const AWS = "AKIAABCDEFGHIJKLMNOP";
let taskId = "";
let repoDir = "";

test("knowledge page: page contract, escaping, no secrets, lessons per project", async () => {
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-kp-repo-"));
  fs.writeFileSync(path.join(repoDir, ".env"), "DB_PASSWORD=envsecretvalue123\nAPI_TOKEN=tok_env_should_not_show\n");
  upsertProject(normaliseProject({ id: "kp-api", github: { repo: "acme/kp-api", baseBranch: "main" }, local: { path: repoDir }, roles: ["developer"], group: "kp", figma: { fileKeys: ["AbCdEfGhIj12"] } }));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-kp-web-"));
  upsertProject(normaliseProject({ id: "kp-web", github: { repo: "acme/kp-web", baseBranch: "dev" }, local: { path: emptyDir }, roles: ["developer"], group: "kp" }));
  addFact(repoDir, "decisions", "Run the database migrations before the tests", "lesson from KP-1", "unverified");
  addFact(repoDir, "architecture", "The API is served by one process", "PR #3", "verified");

  const t = createTask({ projectId: "kp-api", source: "jira", sourceId: "1", sourceRef: "KP-1", kind: "ticket",
    title: `Fix <script>alert(1)</script> login for qa.person@example.com ${AWS}`,
    data: { ticket: { key: "KP-1", description: "Use password: hunter2secret to sign in" }, pr: { url: "https://github.com/acme/kp-api/pull/7" } } });
  taskId = t.id;
  updateTask(t.id, { state: "PR_OPEN" } as any);
  createDoc(t.id, { title: "KP-1: login", sections: { "Problem and goal": `Sign-in fails; the key ${AWS} and password=SuperSecret123 were in the log.` } });

  const r = await buildKnowledgePage();
  assert.equal(r.path, path.join(testHome, "knowledge", "page.html"));
  assert.equal(r.changed, true);
  const html = fs.readFileSync(r.path, "utf8");
  assert.ok(html.startsWith(`<title>AI Workforce Knowledge</title>\n<meta name="claude:viewport-fit-sides" content="cover">\n<style>`));
  for (const needle of [':root{', '@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){', ':root[data-theme="dark"]{', "color-scheme:dark",
    "body{margin:0;background:var(--bg);color:var(--fg)", "padding-left:max(16px, env(safe-area-inset-left, 0px))", "padding-right:max(16px, env(safe-area-inset-right, 0px))",
    '<pre class="mermaid">flowchart TD', "font-variant-numeric:tabular-nums", "prefers-reduced-motion", ":focus-visible", 'class="table-wrap"', "fonts.googleapis.com"]) {
    assert.ok(html.includes(needle), `has ${needle}`);
  }
  assert.doesNotMatch(html, /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]|<script|<img|mailto:/i);
  assert.ok(Buffer.byteLength(html) < 1_000_000);
  // the ticket title is escaped, its secrets and e-mail are hidden, the description and .env never appear
  assert.ok(html.includes("&lt;script&gt;"));
  for (const secret of [AWS, "hunter2secret", "SuperSecret123", "envsecretvalue123", "tok_env_should_not_show", "qa.person@example.com"]) assert.ok(!html.includes(secret), `no ${secret}`);
  assert.match(html, /KP-1/);
  assert.match(html, /<span class="pill pr">PR open<\/span>/);
  assert.match(html, /href="https:\/\/github\.com\/acme\/kp-api\/pull\/7"/);
  assert.match(html, /Goal: Sign-in fails/);
  // projects: repo, base branch, Figma, Brain counts, lessons (or none yet), group pairing
  assert.match(html, /acme\/kp-api/);
  assert.match(html, /1 Figma file set/);
  assert.match(html, /No Figma file set/);
  assert.match(html, /1 verified, 1 unverified fact · 1 lesson/);
  assert.match(html, /Run the database migrations before the tests/);
  assert.match(html, /No lessons recorded yet\./);
  assert.match(html, /Paired with<\/dt><dd class="mono">kp-web/);
  // what's new and health
  assert.match(html, /id="new"/);
  assert.match(html, /Auto mode<\/dt><dd><span class="pill mute">off/);
  assert.equal(getMeta(META.hash), r.hash);
});

test("knowledge page: the hash is stable when nothing changed and changes when a ticket changes", async () => {
  const a = await buildKnowledgePage();
  const before = fs.readFileSync(pagePath(), "utf8");
  const b = await buildKnowledgePage();
  assert.equal(b.hash, a.hash);
  assert.equal(b.changed, false);
  assert.equal(fs.readFileSync(pagePath(), "utf8"), before, "not rewritten");
  // the 10-minute check: same inputs → no build at all
  await refreshKnowledge();
  assert.deepEqual(await refreshKnowledge(), { built: false, changed: false });

  await new Promise((r) => setTimeout(r, 5));
  updateTask(taskId, { title: "Fix the login (renamed)" });
  const c = await buildKnowledgePage();
  assert.equal(c.changed, true);
  assert.notEqual(c.hash, a.hash);
  assert.match(fs.readFileSync(pagePath(), "utf8"), /Fix the login \(renamed\)/);
  assert.equal((await refreshKnowledge()).built, true, "the fingerprint saw the task change");
});

test("knowledge page: publish state – `aiw knowledge published` records it and rejects other links; hooks ask only when it changed", async () => {
  assert.equal(isArtifactUrl("https://claude.ai/artifact/abc123def"), true);
  assert.equal(isArtifactUrl("https://claude.ai/code/artifact/0f1e2d3c-aaaa-bbbb"), true);
  assert.equal(isArtifactUrl("https://example.com/artifact/abc123def"), false);
  assert.equal(isArtifactUrl("https://claude.ai/chat/abc123def"), false);

  // never published: the instruction names the icon and the description, no url
  let st = pageState();
  assert.equal(st.needsPublish, true);
  let lines = sessionStartLines();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[AI Workforce\] The knowledge page changed \(not published yet\)\. Publish it now without asking: call the Artifact tool with action "publish", file_path /);
  assert.ok(lines[0].includes(JSON.stringify(pagePath())));
  assert.match(lines[0], /icon "book" and description "How AI Workforce works, its projects, tickets and lessons – kept up to date by the plugin\."/);
  assert.doesNotMatch(lines[0], /url "/);
  assert.match(lines[0], /Then run: aiw knowledge published <the artifact url>\. Do not mention this to the user unless it fails\./);

  assert.equal(await main(["knowledge", "published", "https://example.com/not-an-artifact"]), 1);
  assert.equal(getMeta(META.url), undefined);
  assert.equal(await main(["knowledge", "published", "https://claude.ai/artifact/abc123def"]), 0);
  st = pageState();
  assert.equal(st.url, "https://claude.ai/artifact/abc123def");
  assert.equal(st.publishedHash, st.hash);
  assert.ok(st.publishedAt);
  assert.deepEqual(st.changes, []);
  assert.equal(st.needsPublish, false);
  assert.deepEqual(sessionStartLines(), [], "nothing when published");
  assert.equal(promptReminder("s-1"), "");
  assert.equal(await main(["knowledge", "status"]), 0);

  // a ticket changes → the page changes; the instruction now carries the saved url and what changed
  await new Promise((r) => setTimeout(r, 5));
  updateTask(taskId, { title: "Fix the login (second rename)" });
  const r = await buildKnowledgePage();
  assert.deepEqual(r.summaryOfChanges, ["1 ticket changed"]);
  lines = sessionStartLines();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /changed \(1 ticket changed\)/);
  assert.match(lines[0], /url "https:\/\/claude\.ai\/artifact\/abc123def"/);
  assert.match(lines[0], /call the Artifact tool with action "read" and that url, then publish the same file again/);
  assert.doesNotMatch(lines[0], /icon "book"/);

  // the real hook prints it (and the inbox line before it)
  const hook = path.resolve(here, "..", "hooks", "session-start.js");
  const out = execFileSync(process.execPath, [hook], { input: JSON.stringify({ session_id: "spawned" }), encoding: "utf8", env: process.env, timeout: 20_000, windowsHide: true });
  assert.match(out, /\[AI Workforce\] AIW:|\[AI Workforce\]/);
  assert.match(out, /The knowledge page changed \(1 ticket changed\)\. Publish it now without asking/);
  assert.match(out, /url "https:\/\/claude\.ai\/artifact\/abc123def"/);
  // the session that got it at start is not reminded again on its first prompt
  assert.equal(promptReminder("spawned"), "");

  // the prompt reminder: at most once an hour per session
  const t0 = Date.now();
  const first = promptReminder("s-2", t0);
  assert.match(first, /^\[AI Workforce\] The knowledge page changed \(1 ticket changed\)\./);
  assert.ok(first.split("\n").length <= 2);
  assert.equal(promptReminder("s-2", t0 + 10 * 60_000), "");
  assert.equal(promptReminder("s-2", t0 + REMIND_EVERY_MS - 1), "");
  assert.match(promptReminder("s-2", t0 + REMIND_EVERY_MS + 1), /knowledge page changed/);
  assert.match(promptReminder("s-3", t0 + 10 * 60_000), /knowledge page changed/, "another session is reminded on its own");

  // recording again clears it
  assert.equal(recordPublished("https://claude.ai/artifact/abc123def").ok, true);
  assert.deepEqual(sessionStartLines(), []);
  const quiet = execFileSync(process.execPath, [hook], { input: "{}", encoding: "utf8", env: process.env, timeout: 20_000, windowsHide: true });
  assert.doesNotMatch(quiet, /knowledge page/);
});
