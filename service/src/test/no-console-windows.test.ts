import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 19 Nov: console windows kept flashing on the user's screen – the background service has no console of its own, so on
// Windows every command started WITHOUT windowsHide (git, gh, python --version…) opened its own window for a moment.
// Every process the plugin starts must be hidden.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (e.name === "test" ? [] : walk(path.join(d, e.name))) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []);
// commands that only ever run on Linux / macOS (no console windows there)
const NOT_WINDOWS = /systemctl|osascript|notify-send|xdg-open/;

test("every process the plugin starts is hidden on Windows (no flashing console windows)", () => {
  const missing: string[] = [];
  for (const f of walk(SRC)) {
    const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
    lines.forEach((l, i) => {
      if (/^\s*(\/\/|\*)/.test(l) || /function (spawn|exec)/.test(l)) return;
      const m = /(?<!\w)(spawn|spawnSync|execFileSync|execFile|execSync)\s*\(/.exec(l);
      if (!m || NOT_WINDOWS.test(l)) return;
      if (!/windowsHide/.test(lines.slice(i, i + 4).join(" "))) missing.push(`${path.relative(SRC, f)}:${i + 1}  ${l.trim().slice(0, 90)}`);
    });
  }
  assert.deepEqual(missing, [], `started without windowsHide:\n${missing.join("\n")}`);
});
