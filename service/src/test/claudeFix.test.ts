import "./helpers.js";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeRepo, sh } from "./helpers.js";
import { STEPS } from "../engine/steps.js";
import { createTask, getTask, mergeData, updateTask, type Task } from "../engine/tasks.js";
import { CLAUDE_PLAYBOOK } from "../engine/steps/claudeLead.js";
import { fixRoute, claudeFix, fixedByLead, fixBrief, decisionsFromFinish, setLeadTurnForTests, CLAUDE_FIX_STEPS } from "../engine/steps/claudeFix.js";
import { FIX_STEPS, fixedSummary, ciFixLessons } from "../engine/prFix.js";
import type { StepCtx } from "../engine/steps.js";

afterEach(() => setLeadTurnForTests(null));

let seq = 0;
/** A dev-claude lead with a session, one part whose worktree is on the PR branch, and the fix job's own folder at the PR head. */
function setup(opts: { claude?: boolean } = {}) {
  const n = ++seq;
  const { repo } = makeRepo(`svc-${n}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "aiw-cfix-"));
  const partWt = path.join(base, "part");
  const fixWt = path.join(base, "fix");
  sh(repo, "worktree", "add", "-q", "-b", `feature/CF-${n}`, partWt, "HEAD");
  fs.writeFileSync(path.join(partWt, "src", "feature.ts"), "export const x = 1;\n");
  sh(partWt, "add", "-A"); sh(partWt, "commit", "-q", "-m", "feature");
  const prHead = sh(partWt, "rev-parse", "HEAD");
  sh(repo, "worktree", "add", "-q", "-b", `aiw-fix/${n}`, fixWt, prHead);

  const lead = createTask({ projectId: "p-cf", source: "jira", sourceId: `CF-${n}`, sourceRef: `CF-${n}`, title: "Claude-led", kind: "assigned" });
  updateTask(lead.id, { playbook: opts.claude === false ? "dev-lead" : CLAUDE_PLAYBOOK });
  mergeData(lead.id, { lead: { sessionId: `sess-${n}` } });
  const part = createTask({ projectId: "p-cf-api", source: "jira", sourceId: `CF-${n}#api`, sourceRef: `CF-${n}@api`, title: "part", kind: "part", data: { leadId: lead.id } });
  updateTask(part.id, { worktree: partWt, branch: `feature/CF-${n}` });
  const items = [
    { n: 1, kind: "check", id: "c:tests", check: "tests", word: "tests", ciClass: "agent", author: "CI", body: "CI check \"tests\" failed\n\nError: expected 2, got 1" },
    { n: 2, kind: "thread", id: "t9", replyTo: 9, path: "src/feature.ts", line: 1, author: "rev", body: "rev: please rename x" },
  ];
  mergeData(part.id, { fixItems: items, baseSha: prHead, prHeadRef: `feature/CF-${n}`, fix: { repo: "acme/svc", num: 40 + n, by: "you", via: "teams-personal", mode: "comments", ciRound: 1 }, prInfo: { number: 40 + n, title: "Feature", headSha: prHead } });
  const ctx: StepCtx = {
    task: { ...getTask(part.id)!, worktree: fixWt, branch: `aiw-fix/${n}` },
    project: { id: "p-cf-api", local: { path: repo } } as any,
    settings: {} as any, runner: undefined as any, params: {},
    usage: { tokensIn: 0, tokensOut: 0, cost: 0, agents: [] },
    agent: (async () => { throw new Error("no fix agent may run in this test"); }) as any,
    save(patch) { const t = mergeData(part.id, patch); ctx.task = { ...ctx.task, data: t.data }; return ctx.task; },
  };
  return { lead, part, partWt, fixWt, prHead, ctx };
}

test("routing: a dev-claude part (or the lead) goes to the ticket's session; every other ticket keeps the fix agents", () => {
  const lead = { id: "L", playbook: CLAUDE_PLAYBOOK, data: { lead: { sessionId: "s" } } } as Pick<Task, "id" | "playbook" | "data">;
  assert.equal(fixRoute({ id: "P", playbook: "claude-part-ws", data: { leadId: "L" } }, lead), "claude");
  assert.equal(fixRoute(lead, lead), "claude");
  assert.equal(fixRoute({ id: "P", playbook: null as any, data: { leadId: "L" } }, { ...lead, data: {} }), "agents", "no session yet");
  assert.equal(fixRoute({ id: "P", playbook: null as any, data: { leadId: "L" } }, { ...lead, playbook: "dev-lead" }), "agents", "a pipeline lead");
  assert.equal(fixRoute({ id: "T", playbook: "dev-feature", data: {} }, undefined), "agents", "a normal ticket");
  assert.equal(fixRoute({ id: "P", playbook: null as any, data: { leadId: "OTHER" } }, lead), "agents");
});

test("claude_fix is registered and fix_plan routes through it", () => {
  assert.equal(typeof (STEPS as any).claude_fix, "function");
  assert.equal(typeof CLAUDE_FIX_STEPS.claude_fix, "function");
});

test("the session is busy → later in about 2 minutes, nothing changed", async () => {
  const s = setup();
  let turns = 0;
  setLeadTurnForTests({ leadBusy: () => true, leadTurn: async () => { turns++; return { ok: true, text: "", tokens: 0, costUsd: 0 }; } });
  const r = await FIX_STEPS.fix_plan(s.ctx);
  assert.equal(r.status, "later");
  const at = Date.parse((r as any).retryAt) - Date.now();
  assert.ok(at > 60_000 && at <= 2 * 60_000 + 1000, `retry in ~2 min (${at})`);
  assert.equal(turns, 0);
  assert.equal(sh(s.fixWt, "rev-parse", "HEAD"), s.prHead);
  // the turn itself reports busy (it started meanwhile) → later too
  setLeadTurnForTests({ leadBusy: () => false, leadTurn: async () => ({ ok: false, busy: true, text: "", tokens: 0, costUsd: 0 }) });
  assert.equal((await claudeFix(s.ctx))!.status, "later");
});

test("the session commits in the part's worktree → the fix folder has the commit and fix_gate / fix_publish find their fields", async () => {
  const s = setup();
  let brief = ""; let ref = "";
  setLeadTurnForTests({
    leadBusy: () => false,
    leadTurn: async (r, msg, mode) => {
      assert.equal(mode, "fix");
      ref = r; brief = msg;
      fs.writeFileSync(path.join(s.partWt, "src", "feature.ts"), "export const renamed = 2;\n");
      sh(s.partWt, "add", "-A"); sh(s.partWt, "commit", "-q", "-m", "fix: rename and correct the value");
      return { ok: true, text: "done", tokens: 10, costUsd: 0.01, outcome: { kind: "finish", summary: "Renamed x and fixed the value", criteria: [
        { criterion: "Item 1", evidence: "fixed: the value is 2 now || Reply: n/a" },
        { criterion: "Item 2", evidence: "fixed: renamed x to renamed || Reply: Renamed, thanks." },
      ] } };
    },
  });
  const r = await FIX_STEPS.fix_plan(s.ctx);
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(ref, s.part.id, "the turn is on the ticket's own session (via the part)");
  assert.match(brief, /failing CI check "tests"/);
  assert.match(brief, /expected 2, got 1/, "the CI log excerpt fix_prepare gathered");
  assert.match(brief, /src\/feature\.ts` line 1/, "the comment with file:line");
  assert.match(brief, new RegExp(s.partWt.replace(/[\\.]/g, (c) => `\\${c}`)), "the part's worktree");

  const d = getTask(s.part.id)!.data;
  const partHead = sh(s.partWt, "rev-parse", "HEAD");
  assert.equal(sh(s.fixWt, "rev-parse", "HEAD"), partHead, "fix_publish pushes the session's commit from the fix folder");
  assert.deepEqual(d.fixPlan.items.map((x: any) => x.action), ["fix", "fix"]);
  assert.equal(d.fixPlan.items[1].reply, "Renamed, thanks.");
  assert.equal(d.fixPlan.items[0].reply, "", "a CI check gets no reply");
  assert.deepEqual(d.implementation.files, ["src/feature.ts"]);
  assert.equal(d.claudeFix.head, partHead);
  assert.ok(d.requirements.acceptanceCriteria.length === 2);
  assert.ok(fixedByLead(s.ctx.task));
  // fix_apply does not start the fix agents (ctx.agent throws); fix_review keeps its independent reviewer
  assert.equal((await FIX_STEPS.fix_apply(s.ctx)).status, "ok");
  // what fix_publish computes from these fields
  assert.equal(fixedSummary(d.fixItems, d.fixPlan.items, d.implementation.files), "tests in 1 file");
  // a re-run with nothing new does not start a second turn
  setLeadTurnForTests({ leadBusy: () => false, leadTurn: async () => { throw new Error("no second turn"); } });
  assert.equal((await FIX_STEPS.fix_plan(s.ctx)).status, "ok");
  void ciFixLessons;
});

test("the turn fails → the old path runs (fallback remembered, no second turn)", async () => {
  const s = setup();
  let turns = 0;
  setLeadTurnForTests({ leadBusy: () => false, leadTurn: async () => { turns++; return { ok: false, text: "", error: "boom", tokens: 0, costUsd: 0 }; } });
  assert.equal(await claudeFix(s.ctx), null);
  assert.match(getTask(s.part.id)!.data.claudeFix.fallback, /boom/);
  assert.equal(await claudeFix(s.ctx), null);
  assert.equal(turns, 1);
  assert.equal(fixedByLead(s.ctx.task), false);
});

test("a normal ticket never calls the session", async () => {
  const s = setup({ claude: false });
  setLeadTurnForTests({ leadBusy: () => false, leadTurn: async () => { throw new Error("must not run"); } });
  assert.equal(await claudeFix(s.ctx), null);
  assert.equal(getTask(s.part.id)!.data.claudeFix, undefined);
});

test("a diverged part worktree → old path (never pushes an unrelated history)", async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.fixWt, "other.txt"), "x\n");
  sh(s.fixWt, "add", "-A"); sh(s.fixWt, "commit", "-q", "-m", "style: lint fixes");
  fs.writeFileSync(path.join(s.partWt, "local.txt"), "y\n");
  sh(s.partWt, "add", "-A"); sh(s.partWt, "commit", "-q", "-m", "local only");
  setLeadTurnForTests({ leadBusy: () => false, leadTurn: async () => { throw new Error("must not run"); } });
  assert.equal(await claudeFix(s.ctx), null);
  assert.match(getTask(s.part.id)!.data.claudeFix.fallback, /diverged/);
});

test("the part worktree behind the fix folder (lint commit) is fast-forwarded before the turn", async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.fixWt, "other.txt"), "x\n");
  sh(s.fixWt, "add", "-A"); sh(s.fixWt, "commit", "-q", "-m", "style: lint fixes");
  const lint = sh(s.fixWt, "rev-parse", "HEAD");
  let seen = "";
  setLeadTurnForTests({ leadBusy: () => false, leadTurn: async () => {
    seen = sh(s.partWt, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(s.partWt, "src", "feature.ts"), "export const x = 2;\n");   // left uncommitted: committed for it
    return { ok: true, text: "", tokens: 0, costUsd: 0, outcome: { kind: "finish", summary: "fixed", criteria: [] } };
  } });
  assert.equal((await claudeFix(s.ctx))!.status, "ok");
  assert.equal(seen, lint);
  assert.equal(sh(s.fixWt, "rev-parse", "HEAD"), sh(s.partWt, "rev-parse", "HEAD"));
  assert.equal(sh(s.fixWt, "status", "--porcelain"), "");
});

test("brief and decisions helpers", () => {
  const b = fixBrief({ repo: "a/b", num: 7, folder: "/w", branch: "f", projectId: "p", items: [{ n: 1, kind: "comment", id: "c1", author: "r", body: "hi" }], feedback: ["say less"] });
  assert.match(b, /Pull request #7/); assert.match(b, /say less/); assert.match(b, /Never push/);
  const items = [{ n: 1, kind: "thread" }, { n: 2, kind: "comment" }, { n: 3, kind: "thread" }];
  const d = decisionsFromFinish(items, { summary: "s", criteria: [{ criterion: "Item 1", evidence: "disagreed: the API needs it || Reply: It is required." }, { criterion: "item #2", evidence: "answered: already handled reply: See line 4." }] }, false);
  assert.deepEqual(d.map((x) => x.action), ["disagree", "answer", "skip"]);
  assert.equal(d[0].reply, "It is required.");
  assert.equal(d[1].reply, "See line 4.");
});
