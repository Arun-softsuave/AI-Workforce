import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { preflight, diskWatch, resetDiskWatch, partBytes, DEFAULT_PART_BYTES } from "../engine/preflight.js";
import { setMachineProbe, GB } from "../engine/machine.js";
import { helperAgents, HELPER_BUDGET_RULE } from "../engine/steps/claudeLead.js";

// 3.7.3 – environment and cost (G-24, G-29, G-30). Generic fixtures only.

test("G-30: pre-flight refuses a ticket when the disk can't hold it next to the running ones, and says why", () => {
  setMachineProbe({ freeDiskBytes: () => 3 * GB });
  try {
    const tasks = [{ project_id: "api", state: "RUNNING", worktree: "/nowhere/a", kind: "part" }];
    const pf = preflight(["api", "web"], { tools: [], tasks });
    assert.equal(pf.ok, false);
    assert.equal(pf.running, 1);
    assert.match(pf.problems[0], /not enough free disk: 3\.0 GB free/);
    assert.match(pf.problems[0], /AIW_HOME/);
  } finally { setMachineProbe(); }
});

test("G-30: plenty of disk, or unknown free space, never blocks; a missing tool does", () => {
  setMachineProbe({ freeDiskBytes: () => undefined });
  try {
    assert.equal(preflight(["api"], { tools: [], tasks: [] }).ok, true);
    const pf = preflight(["api"], { tools: ["aiw-no-such-tool-xyz"], tasks: [] });
    assert.equal(pf.ok, false);
    assert.match(pf.problems[0], /aiw-no-such-tool-xyz is not available/);
  } finally { setMachineProbe(); }
});

test("G-30: a workspace's size is measured from existing workspaces (median), else a default", () => {
  assert.equal(partBytes("x", []), DEFAULT_PART_BYTES);
  const dirs = [fs.mkdtempSync("aiw-pb-"), fs.mkdtempSync("aiw-pb-"), fs.mkdtempSync("aiw-pb-")];
  const sizes: Record<string, number> = { [dirs[0]]: 1 * GB, [dirs[1]]: 3 * GB, [dirs[2]]: 9 * GB };
  setMachineProbe({ folderBytes: (d) => sizes[d] });
  try { assert.equal(partBytes("x", dirs), 3 * GB); } finally { setMachineProbe(); for (const d of dirs) fs.rmdirSync(d); }
});

test("G-30: the disk watch tells the lead to stop and ask the user below the floor (throttled)", () => {
  resetDiskWatch();
  setMachineProbe({ freeDiskBytes: () => 0.5 * GB });
  try {
    assert.match(diskWatch(1_000_000) ?? "", /STOP – the disk is nearly full.*ask_user/s);
    setMachineProbe({ freeDiskBytes: () => 50 * GB });
    assert.ok(diskWatch(1_010_000), "within 30 s the last answer is reused");
    assert.equal(diskWatch(1_100_000), undefined);
  } finally { setMachineProbe(); resetDiskWatch(); }
});

test("G-29: builders and the ci-fixer carry the context budget and hand-back rule; read-only helpers don't", () => {
  const a = helperAgents({ "backend-dev": { description: "b", prompt: "B", tools: ["Read", "Edit", "Bash"] }, explorer: { description: "e", prompt: "E", tools: ["Read"] } }, "work", false);
  assert.ok(a["backend-dev"].prompt.includes(HELPER_BUDGET_RULE));
  assert.match(HELPER_BUDGET_RULE, /HANDBACK: done=.*commit=/);
  assert.ok(!a.explorer.prompt.includes("HANDBACK"));
});

test("G-24: the quick CI check brings in the latest base first (same sync as the full run)", () => {
  const src = fs.readFileSync(new URL("../../src/engine/steps.ts", import.meta.url), "utf8");
  const quick = src.slice(src.indexOf('localCiMode(ctx.settings) === "quick"'), src.indexOf("quickLeadCheck(ctx, wt, lead)"));
  assert.match(quick, /syncBaseForLead\(ctx, wt\)/);
});
