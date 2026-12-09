/**
 * 3.2 – Steps 1–6 of the token plan: fresh helpers with a context cap, reading through the graph, batched tests, the
 * builder model, the lead's token rules, streaming input (L17) and the usage limit in every step.
 */
import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { efficiencyGuard, helperTranscript, testRunnerSegment, codeReadSegment, type EfficiencyCtx } from "../agents/efficiencyGuard.js";
import { leadGuard, shellSegments } from "../agents/leadHooks.js";
import { EFFICIENCY_DEFAULTS, efficiency, DEFAULT_SETTINGS } from "../core/config.js";
import { helperAgents, efficiencyRules, leadSystemPrompt, HELPER_READ_TOOLS, leadInput, LEAD_STREAM_QUIET_MS } from "../engine/steps/claudeLead.js";
import { LEAD_SUBAGENTS } from "../agents/leadAgents.js";
import { LEAD_TOOLS_RULE } from "../agents/tools/leadTools.js";
import { UsageLimit, usageLimitText } from "../engine/machine.js";

function line(id: string, u: Record<string, number>): string {
  return JSON.stringify({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [], usage: u } });
}
function effCtx(over: Partial<typeof EFFICIENCY_DEFAULTS> = {}, extra: Partial<EfficiencyCtx> = {}): EfficiencyCtx {
  return { eff: { ...EFFICIENCY_DEFAULTS, freshHelpers: true, readGuard: true, testBatch: true, ...over }, hasGraph: true, hasRunTests: true, wholeReads: new Map(), ...extra };
}
/** A lead transcript with one helper whose latest call had `ctx` input tokens. */
function withHelper(ctx: number): { transcript: string; id: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-eg-"));
  fs.mkdirSync(path.join(dir, "s1", "subagents"), { recursive: true });
  const transcript = path.join(dir, "s1.jsonl");
  fs.writeFileSync(transcript, "");
  fs.writeFileSync(path.join(dir, "s1", "subagents", "agent-a3e9.jsonl"), line("m", { cache_read_input_tokens: ctx }));
  return { transcript, id: "a3e9" };
}
const bash = (cmd: string) => shellSegments(cmd);
const reason = (r: any) => String(r.reason ?? "");

test("defaults keep today's behaviour until the bench proves a change", () => {
  const e = efficiency(DEFAULT_SETTINGS);
  assert.equal(e.freshHelpers, false);
  assert.equal(e.readGuard, false);
  assert.equal(e.testBatch, false);
  assert.equal(e.builderModel, "large");
  assert.equal(e.parallelBuilders, "always");
  assert.equal(e.streamingInput, false);
  assert.equal(leadGuard("Bash", { command: "cat app/big.py" }, { worktrees: ["C:/wt"] }).allow, true);
});

test("step 1: a helper's transcript is found from the lead's transcript and the helper id (ids are cleaned)", () => {
  assert.equal(helperTranscript("C:/p/s1.jsonl", "a3e9")!.replace(/\\/g, "/"), "C:/p/s1/subagents/agent-a3e9.jsonl");
  assert.equal(helperTranscript(undefined, "x"), undefined);
  assert.match(helperTranscript("C:/p/s1.jsonl", "../../etc")!.replace(/\\/g, "/"), /subagents\/agent-etc\.jsonl$/);
});

test("step 1: SendMessage to a helper above the cap is refused ('start a fresh helper'); below the cap it is sent", () => {
  const big = withHelper(300_000);
  const r = efficiencyGuard("SendMessage", { to: big.id, message: "next task" }, { transcriptPath: big.transcript }, effCtx());
  assert.equal(r.allow, false);
  assert.match(reason(r), /FRESH helper/);
  const small = withHelper(60_000);
  assert.equal(efficiencyGuard("SendMessage", { to: small.id }, { transcriptPath: small.transcript }, effCtx()).allow, true);
  assert.equal(efficiencyGuard("SendMessage", { to: big.id }, { transcriptPath: big.transcript }, effCtx({ freshHelpers: false })).allow, true);
});

test("step 1: a helper over the hard cap wraps up – no edits or tests; reading, git commit and its report stay", () => {
  const h = withHelper(250_000);
  const meta = { agentId: h.id, transcriptPath: h.transcript };
  const edit = efficiencyGuard("Edit", { file_path: "a.py" }, meta, effCtx());
  assert.equal(edit.allow, false);
  assert.match(reason(edit), /STATE block/);
  assert.equal(efficiencyGuard("Bash", { command: "pytest tests/a.py" }, meta, effCtx({ testBatch: false }), bash("pytest tests/a.py")).allow, false);
  assert.equal(efficiencyGuard("mcp__aiw_compact_1__run_tests", { files: ["a"] }, meta, effCtx()).allow, false);
  const commit = "git add -A && git commit -m \"fix(buyer): masking KAN-1\"";
  assert.equal(efficiencyGuard("Bash", { command: commit }, meta, effCtx(), bash(commit)).allow, true);
  assert.equal(efficiencyGuard("Read", { file_path: "x.py", offset: 1, limit: 50 }, meta, effCtx()).allow, true);
  // the lead itself is never wrapped up by the helper cap
  assert.equal(efficiencyGuard("Edit", { file_path: "a.py" }, { transcriptPath: h.transcript }, effCtx()).allow, true);
});

test("step 2: a big whole-file Read is refused (graph + offset/limit); a ranged read passes; a second whole read is refused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-read-"));
  const big = path.join(dir, "approval_service.py"); fs.writeFileSync(big, "x".repeat(35 * 1024));
  const small = path.join(dir, "schemas.py"); fs.writeFileSync(small, "y".repeat(4 * 1024));
  const c = effCtx();
  const r = efficiencyGuard("Read", { file_path: big }, {}, c);
  assert.equal(r.allow, false);
  assert.match(reason(r), /code_query[\s\S]*offset and limit/);
  assert.equal(efficiencyGuard("Read", { file_path: big, offset: 100, limit: 200 }, {}, c).allow, true);
  assert.equal(efficiencyGuard("Read", { file_path: small }, {}, c).allow, true);
  const again = efficiencyGuard("Read", { file_path: small }, {}, c);
  assert.equal(again.allow, false);
  assert.match(reason(again), /Already read/);
  assert.equal(efficiencyGuard("Read", { file_path: small }, { agentId: "h2" }, c).allow, true);
  // no code graph: only the size rule
  const ng = effCtx({}, { hasGraph: false });
  assert.equal(efficiencyGuard("Read", { file_path: small }, {}, ng).allow, true);
  assert.equal(efficiencyGuard("Read", { file_path: small }, {}, ng).allow, true);
  assert.doesNotMatch(reason(efficiencyGuard("Read", { file_path: big }, {}, ng)), /code_query/);
});

test("step 2: reading code through the shell is refused; git, searching one file and pipes stay", () => {
  for (const cmd of ["cat app/x.py", "head -n 80 app/x.py", "sed -n '1,200p' app/x.py", "grep -rn approve app/", "tail -50 tests/test_a.py"])
    assert.ok(codeReadSegment(bash(cmd)[0]), cmd);
  for (const cmd of ["git log --oneline -5", "git diff --stat", "grep -n approve app/x.py", "ls app", "echo done"])
    assert.equal(codeReadSegment(bash(cmd)[0]), "", cmd);
  assert.ok(bash("git log --oneline | head -5").every((s) => !codeReadSegment(s)));
  const r = efficiencyGuard("Bash", { command: "cat app/x.py" }, {}, effCtx(), bash("cat app/x.py"));
  assert.equal(r.allow, false);
  assert.match(reason(r), /Read with offset and limit/);
});

test("step 3: a test runner in the shell is refused for one run_tests call; without run_tests it stays allowed", () => {
  for (const cmd of ["python -m pytest -q tests/a.py", "pytest tests/a.py::test_x", "npx vitest run src/a.test.tsx", "npm test -- a.test.ts", "uv run pytest -k approve"])
    assert.ok(testRunnerSegment(bash(cmd)[0]), cmd);
  for (const cmd of ["npm run lint", "ruff check app", "npx tsc --noEmit", "git status"])
    assert.equal(testRunnerSegment(bash(cmd)[0]), "", cmd);
  const cmd = "cd C:/wt && python -m pytest -q tests/a.py";
  const r = efficiencyGuard("Bash", { command: cmd }, { agentId: "h" }, effCtx(), bash(cmd));
  assert.equal(r.allow, false);
  assert.match(reason(r), /run_tests tool with ALL the test files/);
  assert.equal(efficiencyGuard("Bash", { command: cmd }, {}, effCtx({}, { hasRunTests: false }), bash(cmd)).allow, true);
});

test("the safety rules come first: a push is refused for safety, not for tokens", () => {
  const r = leadGuard("Bash", { command: "git push origin feat/x" }, { worktrees: ["C:/wt"], efficiency: effCtx() });
  assert.equal(r.allow, false);
  assert.doesNotMatch(reason(r), /run_tests|Read with offset/);
});

test("step 4: builderModel auto – S/M tickets (any number of repos) build on sonnet with a -strong twin; L keeps the lead's model", () => {
  const eff = { ...EFFICIENCY_DEFAULTS, builderModel: "auto" as const };
  const m = helperAgents(LEAD_SUBAGENTS, "work", false, { eff, size: "M", repos: 1 });
  assert.equal(m["backend-dev"].model, "sonnet");
  assert.equal(m["frontend-dev"].model, "sonnet");
  assert.ok(m["backend-dev-strong"]);
  assert.equal(m["backend-dev-strong"].model, undefined);
  assert.equal(m.reviewer.model, LEAD_SUBAGENTS.reviewer.model);
  assert.equal(helperAgents(LEAD_SUBAGENTS, "work", false, { eff, size: "M", repos: 2 })["frontend-dev"].model, "sonnet");
  for (const o of [{ size: "L", repos: 1 }, { size: "L", repos: 2 }]) {
    const x = helperAgents(LEAD_SUBAGENTS, "work", false, { eff, ...o });
    assert.equal(x["backend-dev"].model, LEAD_SUBAGENTS["backend-dev"].model);
    assert.ok(!x["backend-dev-strong"]);
  }
  const today = helperAgents(LEAD_SUBAGENTS, "work", false);
  assert.ok(!today["backend-dev-strong"]);
  assert.equal(today["backend-dev"].model, LEAD_SUBAGENTS["backend-dev"].model);
});

test("step 2: with readGuard, helpers with a fixed tool list also get the graph and section tools", () => {
  const a = helperAgents(LEAD_SUBAGENTS, "work", false, { eff: { ...EFFICIENCY_DEFAULTS, readGuard: true } });
  for (const t of HELPER_READ_TOOLS) assert.ok(a.reviewer.tools.includes(t), t);
  assert.ok(!helperAgents(LEAD_SUBAGENTS, "work", false).reviewer.tools.includes(HELPER_READ_TOOLS[0]));
});

test("the lead is told every enforced token rule – and nothing when all are off (the prompt stays as today)", () => {
  assert.equal(efficiencyRules(EFFICIENCY_DEFAULTS, "claude-login", 2), "");
  assert.equal(leadSystemPrompt(LEAD_TOOLS_RULE, "work", ""), leadSystemPrompt(LEAD_TOOLS_RULE, "work"));
  const all = efficiencyRules({ ...EFFICIENCY_DEFAULTS, freshHelpers: true, readGuard: true, testBatch: true, builderModel: "auto", parallelBuilders: "auto" }, "claude-login", 2);
  for (const re of [/FRESH helper for every new task/, /120k/, /code_query/, /run_tests/, /-strong/, /Builders are staggered/, /as soon as the Contract is in the design document/, /Never wait for the backend's CI/]) assert.match(all, re);
  assert.doesNotMatch(efficiencyRules({ ...EFFICIENCY_DEFAULTS, parallelBuilders: "auto" }, "claude", 2), /Builders are staggered/);
  assert.match(leadSystemPrompt(LEAD_TOOLS_RULE, "work", all), /# Token rules \(enforced\)/);
});

test("step 1: every builder report ends with a STATE block a fresh helper continues from", () => {
  for (const n of ["backend-dev", "frontend-dev"]) assert.match(LEAD_SUBAGENTS[n].prompt, /STATE block/);
});

test("step 6: the open input yields the brief, then pushed nudges, and ends when closed", async () => {
  const inp = leadInput("brief");
  const got: string[] = [];
  const reader = (async () => { for await (const m of inp.iterable) got.push(m.message.content); })();
  await new Promise((r) => setTimeout(r, 10));
  inp.push("carry on");
  await new Promise((r) => setTimeout(r, 10));
  inp.close();
  inp.push("ignored after close");
  await reader;
  assert.deepEqual(got, ["brief", "carry on"]);
  assert.ok(inp.closed);
  assert.ok(LEAD_STREAM_QUIET_MS >= 30_000);
});

test("step 5: the CLI's limit wording is a usage limit with a reset time; a test about rate limits is not", () => {
  const now = new Date("2026-12-01T13:47:00Z");
  const t = usageLimitText("success", "You've hit your 5-hour limit · resets 8:50pm (Asia/Kolkata)");
  assert.ok(t);
  const e = new UsageLimit(t!, now);
  assert.ok(new Date(e.resetAt).getTime() > now.getTime());
  assert.match(e.message, /usage limit reached/);
  assert.equal(usageLimitText("Tests fail: test_rate_limit_returns_429 failed"), undefined);
  assert.equal(usageLimitText("implementer agent failed: success"), undefined);
});
