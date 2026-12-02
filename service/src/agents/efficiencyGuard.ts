import fs from "node:fs";
import path from "node:path";
import type { EfficiencySettings } from "../core/config.js";
import { currentContext } from "./sessionUsage.js";

/**
 * 3.2: the token rules of a Claude-led ticket, enforced in the PreToolUse hook (agents/leadHooks.ts) – code, not advice.
 *
 * Measured on KAN-127 (1 Dec 2026): the backend helper was given task after task through SendMessage for 2+ hours, its
 * context grew from 34k to 481k and every call re-read it (83.9M of the ticket's ~155M). 121 of its 208 shell calls read
 * code with cat / grep / sed, and it ran pytest 61 times one file at a time. Each rule below targets one of those.
 * Every rule only applies when its switch in settings.efficiency is on.
 */

export interface HookMeta {
  /** set when the call comes from a helper (subagent); absent for the lead itself */
  agentId?: string;
  /** the lead session's transcript (…/<session>.jsonl) – helpers' transcripts are in …/<session>/subagents/ */
  transcriptPath?: string;
}

export interface EfficiencyCtx {
  eff: Required<EfficiencySettings>;
  /** run_tests is available for the repositories (a test command is known) – else a shell test run stays allowed */
  hasRunTests?: boolean;
  /** the code graph exists for the ticket's repositories – else only the size rule of readGuard applies */
  hasGraph?: boolean;
  /** whole files already read, per agent ("lead" or the helper id) – a second whole read is refused */
  wholeReads?: Map<string, Set<string>>;
}

export type EffResult = { allow: true } | { allow: false; reason: string };
const OK: EffResult = { allow: true };
const no = (reason: string): EffResult => ({ allow: false, reason });

/** A helper's transcript file from the lead's transcript path and the helper's id. */
export function helperTranscript(transcriptPath: string | undefined, agentId: string | undefined): string | undefined {
  if (!transcriptPath || !agentId) return undefined;
  const id = String(agentId).replace(/[^A-Za-z0-9_-]/g, "");
  if (!id) return undefined;
  const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), "subagents");
  return path.join(dir, `agent-${id}.jsonl`);
}

export const FRESH_HELPER_DENY = (ctx: number, cap: number) =>
  `Not sent: that helper's context is already ${Math.round(ctx / 1000)}k tokens (limit ${Math.round(cap / 1000)}k), and every call it makes re-reads all of it. ` +
  "Start a FRESH helper for this task instead (Agent tool) with a short task note: the task, the design-document sections to read (design_doc_section), " +
  "the files changed and commits so far, the failing tests with file:line, and what not to redo. Use SendMessage only to answer a helper's question on its current task.";

export const WRAP_UP_DENY = (ctx: number, cap: number) =>
  `Stop working on new changes: your context is ${Math.round(ctx / 1000)}k tokens (limit ${Math.round(cap / 1000)}k). ` +
  "Commit what is finished (git add + git commit), then end with your report and a STATE block (files changed, commits, tests run with results, what is left). " +
  "The lead continues with a fresh helper from your STATE block. Reading, git status/diff/log/add/commit and your report are still allowed.";

/** Git subcommands a helper over the hard cap may still run (to commit and report). */
const WRAP_UP_GIT = new Set(["status", "diff", "log", "add", "commit", "show", "rev-parse", "branch"]);

/** Strip env assignments and wrappers so the program is first. */
function program(words: string[]): string[] {
  let w = [...words];
  while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
  while (w.length && ["sudo", "time", "nice", "command", "exec", "env"].includes(w[0])) w = w.slice(1);
  if (w[0] === "cd") return [];
  return w;
}
const base = (s: string) => path.basename(String(s ?? "")).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");

/** Does this shell segment run a test runner (any target)? */
export function testRunnerSegment(words: string[]): string {
  const w = program(words);
  if (!w.length) return "";
  const at = w.findIndex((x, i) => base(x) === "pytest" || base(x) === "py.test" || (x === "pytest" && w[i - 1] === "-m"));
  if (at >= 0) return "pytest";
  const runner = w.find((x) => ["vitest", "jest", "mocha"].includes(base(x)));
  if (runner) return base(runner);
  const c = base(w[0]);
  if (/^(npm|pnpm|yarn|bun)$/.test(c)) {
    const script = ["run", "run-script"].includes(w[1]) ? w[2] ?? "" : w[1] ?? "";
    if (/^(test|tests|t)([:_-].*)?$/.test(script) && !/lint|type|format/.test(script)) return `${c} ${script}`;
  }
  if (c === "go" && w[1] === "test") return "go test";
  if (c === "cargo" && w[1] === "test") return "cargo test";
  return "";
}

/** Does this shell segment read code (print a file or search a tree) – the job of Read with a range, Grep or the graph? */
export function codeReadSegment(words: string[]): string {
  const w = program(words);
  if (!w.length) return "";
  const c = base(w[0]);
  const files = w.slice(1).filter((a) => !a.startsWith("-"));
  if (["cat", "less", "more", "type", "get-content", "gc", "nl", "bat"].includes(c) && files.length) return `${c} ${files[0]}`;
  if ((c === "head" || c === "tail") && files.length && !w.includes("-f")) return `${c} ${files[files.length - 1]}`;
  if (c === "sed" && w.includes("-n") && files.length >= 2) return "sed -n";
  if (c === "awk" && files.length >= 2) return "awk";
  if ((c === "grep" || c === "egrep" || c === "findstr") && w.some((a) => /^-[A-Za-z]*[rR]/.test(a) || a === "--recursive" || a === "/s")) return `${c} -r`;
  return "";
}

/** Read of a whole file (no offset / limit). */
function wholeRead(input: any): boolean {
  return input?.offset === undefined && input?.limit === undefined;
}

function fileKb(file: string): number {
  try { return fs.statSync(file).size / 1024; } catch { return 0; }
}

/**
 * The efficiency verdict for one tool call. `segments` are the shell segments of a Bash call (shellSegments from
 * leadHooks). Pure apart from reading the helper's transcript tail and the file size.
 */
export function efficiencyGuard(toolName: string, input: any, meta: HookMeta, ctx: EfficiencyCtx, segments: string[][] = []): EffResult {
  const e = ctx.eff;
  const isHelper = !!meta.agentId;

  // 1. fresh helper per task: the lead may not pile a new task onto a helper whose context is already big
  if (e.freshHelpers && !isHelper && /(^|__)SendMessage$/.test(toolName)) {
    const to = String(input?.to ?? input?.agent_id ?? input?.recipient ?? "");
    const file = helperTranscript(meta.transcriptPath, to);
    const size = file ? currentContext(file) : 0;
    if (size > e.helperCap) return no(FRESH_HELPER_DENY(size, e.helperCap));
  }
  // 1b. a helper over the hard cap wraps up: no new edits, tests or shell work – reading, git commit and the report stay
  if (e.freshHelpers && isHelper) {
    const file = helperTranscript(meta.transcriptPath, meta.agentId);
    const size = file ? currentContext(file) : 0;
    if (size > e.helperHardCap) {
      const shellOk = toolName === "Bash" && segments.length > 0 && segments.every((s) => {
        const w = program(s);
        return !w.length || (base(w[0]) === "git" && WRAP_UP_GIT.has(w.find((x, i) => i > 0 && !x.startsWith("-")) ?? ""));
      });
      const work = ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(toolName) || /__run_(tests|lint)$/.test(toolName) || (toolName === "Bash" && !shellOk);
      if (work) return no(WRAP_UP_DENY(size, e.helperHardCap));
    }
  }

  // 2. read code by range or through the graph – not whole big files, not twice, not with cat / sed / grep -r
  if (e.readGuard) {
    if (toolName === "Read" && wholeRead(input)) {
      const file = String(input?.file_path ?? "");
      const kb = fileKb(file);
      if (kb > e.readMaxKb && !/\.(png|jpe?g|gif|webp|pdf|ipynb)$/i.test(file))
        return no(`Not read: ${path.basename(file)} is ${Math.round(kb)} KB and every later call re-reads it. ` +
          `${ctx.hasGraph ? "Find the part you need with code_query / code_affected (or Grep), then " : "Find the part you need with Grep, then "}Read it with offset and limit (a few hundred lines at most).`);
      if (ctx.hasGraph && ctx.wholeReads) {
        const who = meta.agentId ?? "lead";
        const seen = ctx.wholeReads.get(who) ?? new Set<string>();
        const key = path.resolve(file).toLowerCase();
        if (seen.has(key)) return no(`Already read: you read all of ${path.basename(file)} earlier and it is still in your context. Read only the lines you need now (offset and limit) if it changed.`);
        seen.add(key); ctx.wholeReads.set(who, seen);
      }
    }
    if (toolName === "Bash") {
      for (const s of segments) {
        const what = codeReadSegment(s);
        if (what) return no(`Not run: \`${what}\` reads code through the shell and its whole output stays in your context. ` +
          `Use ${ctx.hasGraph ? "code_query / code_affected to find it, " : ""}Grep to search (with a path and head_limit) and Read with offset and limit to look at it.`);
      }
    }
  }

  // 3. tests in one batched call through run_tests (counts + failures only), never one shell run per file
  if (e.testBatch && ctx.hasRunTests && toolName === "Bash") {
    for (const s of segments) {
      const r = testRunnerSegment(s);
      if (r) return no(`Not run: use the run_tests tool with ALL the test files you changed in one call (it runs only those and returns the counts and each failure with file:line) instead of \`${r}\` in the shell.`);
    }
  }
  return OK;
}
