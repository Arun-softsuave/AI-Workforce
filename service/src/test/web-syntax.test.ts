import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

// One syntax error (e.g. an apostrophe inside a '…' string) stops the whole dashboard script: the page stays on "Loading…".
for (const name of ["app.js", "brain.js", "brain-md.js", "brain-graph.js"]) test(`${name === "app.js" ? "dashboard script" : name} parses`, () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", name);
  assert.doesNotThrow(() => new Script(readFileSync(file, "utf8"), { filename: file }));
});
