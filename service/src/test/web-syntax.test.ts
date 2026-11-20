import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

// One syntax error (e.g. an apostrophe inside a '…' string) stops the whole dashboard script: the page stays on "Loading…".
test("dashboard script parses", () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "app.js");
  assert.doesNotThrow(() => new Script(readFileSync(file, "utf8"), { filename: file }));
});
