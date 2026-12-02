/**
 * 3.2 – fewer tokens per ticket with the same quality. Measured on KAN-127 (1 Dec 2026): ~155M tokens read in 719 calls,
 * ~150M of them cache reads, while the plugin recorded 8.49M. These tests pin each change of the plan.
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileUsage, sessionUsage, usageDelta, currentContext, usageLine } from "../agents/sessionUsage.js";

function line(id: string, u: Record<string, number>, model = "claude-opus-5-5"): string {
  return JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:00:00Z", message: { id, model, role: "assistant", content: [{ type: "text", text: "x" }], usage: u } });
}

function sessionDir(): { root: string; dir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-su-"));
  const dir = path.join(root, "C--wt-backend");
  fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
  return { root, dir };
}

test("step 0: a call written as several lines (one per content block) is counted once, with its last usage", () => {
  const { dir } = sessionDir();
  const f = path.join(dir, "s1.jsonl");
  fs.writeFileSync(f, [
    line("m1", { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 5 }),
    line("m1", { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 50 }),
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
    line("m2", { input_tokens: 0, cache_read_input_tokens: 3000, cache_creation_input_tokens: 200, output_tokens: 20 }),
    "not json",
  ].join("\n"));
  const u = fileUsage(f);
  assert.equal(u.calls, 2);
  assert.equal(u.freshIn, 10);
  assert.equal(u.cacheRead, 4000);
  assert.equal(u.cacheWrite, 200);
  assert.equal(u.out, 70);
  assert.equal(u.peakContext, 3200);
  assert.equal(u.lastContext, 3200);
  assert.equal(u.model, "claude-opus-5-5");
});

test("step 0: the session total includes every helper (named from its meta file) – the part result.usage never had", () => {
  const { root, dir } = sessionDir();
  fs.writeFileSync(path.join(dir, "s1.jsonl"), line("a", { input_tokens: 0, cache_read_input_tokens: 100_000, output_tokens: 10 }));
  const sub = path.join(dir, "s1", "subagents");
  fs.writeFileSync(path.join(sub, "agent-x1.jsonl"), [line("b", { cache_read_input_tokens: 300_000, output_tokens: 10 }), line("c", { cache_read_input_tokens: 480_000, output_tokens: 10 })].join("\n"));
  fs.writeFileSync(path.join(sub, "agent-x1.meta.json"), JSON.stringify({ agentType: "backend-dev" }));
  const s = sessionUsage("s1", undefined, root);
  assert.equal(s.calls, 3);
  assert.equal(s.tokensIn, 880_000);
  assert.equal(s.peakContext, 480_000);
  assert.deepEqual(s.agents.map((a) => a.agent), ["lead", "backend-dev"]);
  assert.match(usageLine(s), /880k read in 3 calls \(peak context 480k\)/);
});

test("step 0: one run's usage is the difference of two readings of the same session (resumed sessions are not counted twice)", () => {
  const { root, dir } = sessionDir();
  const f = path.join(dir, "s1.jsonl");
  fs.writeFileSync(f, line("a", { cache_read_input_tokens: 1000, output_tokens: 1 }));
  const before = sessionUsage("s1", undefined, root);
  fs.appendFileSync(f, "\n" + line("b", { cache_read_input_tokens: 5000, output_tokens: 2 }));
  const d = usageDelta(before, sessionUsage("s1", undefined, root));
  assert.equal(d.calls, 1);
  assert.equal(d.tokensIn, 5000);
  assert.equal(d.out, 2);
  assert.equal(usageDelta(undefined, before).tokensIn, 1000);
});

test("step 0: the current context of a helper is its latest call's input (cheap tail read for the hooks)", () => {
  const { dir } = sessionDir();
  const f = path.join(dir, "s1", "subagents", "agent-y.jsonl");
  fs.writeFileSync(f, [line("a", { cache_read_input_tokens: 50_000 }), line("b", { input_tokens: 5, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 1000 })].join("\n"));
  assert.equal(currentContext(f), 151_005);
  assert.equal(currentContext(path.join(dir, "missing.jsonl")), 0);
});

test("step 0: missing transcripts give zeros, never an error", () => {
  const { root } = sessionDir();
  const s = sessionUsage("nope", undefined, root);
  assert.equal(s.calls, 0);
  assert.equal(s.tokensIn, 0);
});
