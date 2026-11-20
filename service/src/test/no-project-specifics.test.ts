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
