import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 19 Nov: "every change should be dynamic". The plugin works for any team's repositories, so its code never names one
// product, one cloud region or one sign-in vendor in a value it acts on – those are read from the repository (.env,
// the API description, the code). Benchmark fixtures (bench/) are data about real past tickets and stay exempt;
// comments may tell the history.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (["test", "bench"].includes(e.name) ? [] : walk(path.join(d, e.name))) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []);
const SPECIFIC = /\bnue\b|nue[-_]|nuemarket|softsuave|ap-south-1|\bcognito\b|supabase/i;

test("plugin code names no single product, region or sign-in vendor in its strings", () => {
  const hits: string[] = [];
  for (const f of walk(SRC)) {
    fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((l, i) => {
      if (/^\s*(\*|\/\*|\/\/)/.test(l)) return;
      const code = l.replace(/\s\/\/.*$/, "");
      for (const s of code.match(/(["'`])(?:\\.|(?!\1).)*\1/g) ?? []) if (SPECIFIC.test(s)) hits.push(`${path.relative(SRC, f)}:${i + 1}  ${s.slice(0, 80)}`);
    });
  }
  assert.deepEqual(hits, [], `project-specific values in plugin code (read them from the repository instead):\n${hits.join("\n")}`);
});

// 2.2 (F3): what a NEW developer gets – the start-here note, the scripts, skills and commands – names no team's product,
// no local folder of the team that built it and no person; and a fresh install starts with the same defaults.
const ROOT = path.resolve(SRC, "..", "..");
const SHIPPED = [path.join(ROOT, "START-HERE.md"), path.join(ROOT, "QUICKSTART.md"), ...["scripts", "skills", "commands"].flatMap((d) => {
  const dir = path.join(ROOT, d);
  const all = (x: string): string[] => fs.existsSync(x) ? fs.readdirSync(x, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? all(path.join(x, e.name)) : [path.join(x, e.name)]) : [];
  return all(dir).filter((f) => /\.(md|ps1|sh|json|ya?ml)$/.test(f));
})].filter((f) => fs.existsSync(f));
/** A folder on the team's own computers (an example like C:\tools\… is fine). */
const LOCAL = /\b[A-Z]:\\(?!tools\\)[A-Za-z]|\/Users\/[A-Za-z]|D:\/New folder|\\Users\\[A-Za-z]+\\/;

test("shipped docs and scripts name no team product, local folder or person", () => {
  const hits: string[] = [];
  for (const f of SHIPPED) fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((l, i) => {
    if (SPECIFIC.test(l) || LOCAL.test(l)) hits.push(`${path.relative(ROOT, f)}:${i + 1}  ${l.trim().slice(0, 90)}`);
  });
  assert.deepEqual(hits, [], `team-specific text in what a new developer receives:\n${hits.join("\n")}`);
});

test("a fresh install (no settings file) starts like the team's own: one Claude session per ticket, temporary databases", async () => {
  const os = await import("node:os");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-fresh-"));
  const prevHome = process.env.AIW_HOME, prevFlag = process.env.AIW_INSTALL_DEFAULTS;
  process.env.AIW_HOME = home; delete process.env.AIW_INSTALL_DEFAULTS;
  try {
    const { loadSettings } = await import("../core/config.js");
    const s = loadSettings();
    assert.equal((s.workflow as any).orchestrator, "claude");
    assert.equal(s.workflow.testDatabase, "temp");
  } finally {
    if (prevHome === undefined) delete process.env.AIW_HOME; else process.env.AIW_HOME = prevHome;
    if (prevFlag === undefined) delete process.env.AIW_INSTALL_DEFAULTS; else process.env.AIW_INSTALL_DEFAULTS = prevFlag;
  }
});
