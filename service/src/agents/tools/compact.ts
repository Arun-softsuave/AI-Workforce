import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { trackProcess } from "../../core/procs.js";
import * as G from "../../git/git.js";
import { expandCheck } from "../../brain/conventions.js";
import type { TestProfile } from "../../engine/testProfile.js";

/**
 * Small tool outputs (IMPLEMENTATION-PLAN §9.1.2, module 5.8a): test, lint, CI and diff results reduced to counts,
 * the failures (name, file:line, first 3 message lines) and a short text – never the full log.
 * The parsers are pure; runTests / runLint / gitDiffStat run real commands; createCompactToolsServer offers them to an
 * agent as MCP tools (run_tests, run_lint, git_diff_stat).
 */

export interface CompactFailure { name: string; file?: string; line?: number; message: string }
export interface Compact {
  tool: string;
  ok: boolean;
  passed: number;
  failed: number;
  skipped: number;
  /** lint / type checkers only */
  warnings?: number;
  failures: CompactFailure[];
  /** At most TEXT_MAX characters. */
  text: string;
}
export type Parser = (raw: string) => Compact;

export const TEXT_MAX = 1500;
const MSG_LINE_MAX = 200;

// ------------------------------------------------------------------ helpers

/** Remove colour codes, carriage returns and a BOM. */
export const clean = (raw: string) => String(raw ?? "").replace(/^﻿/, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r(?=\n)/g, "").replace(/\r/g, "\n");

/** First n non-empty lines, trimmed and capped. */
function firstLines(lines: string[], n = 3): string {
  return lines.map((l) => l.trim()).filter(Boolean).slice(0, n).map((l) => (l.length > MSG_LINE_MAX ? `${l.slice(0, MSG_LINE_MAX)}…` : l)).join("\n");
}

const fileUrlToPath = (p: string) => p.replace(/^file:\/\/\/?(?=[A-Za-z]:)/, "").replace(/^file:\/\//, "");

/** Counts "3 passed, 1 failed" / "3 passed | 1 failed" into a map. */
function counts(line: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of line.matchAll(/(\d+)\s+([a-z]+)/gi)) out[m[2].toLowerCase()] = (out[m[2].toLowerCase()] ?? 0) + Number(m[1]);
  return out;
}

function dedupe(fs_: CompactFailure[]): CompactFailure[] {
  const seen = new Set<string>();
  return fs_.filter((f) => { const k = `${f.name}|${f.file ?? ""}|${f.line ?? ""}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** The short text an agent sees: one header line, then each failure with its place and first message lines. */
export function compactText(c: Omit<Compact, "text">, extra = ""): string {
  const lint = c.warnings !== undefined;
  const head = lint
    ? `${c.tool}: ${c.failed} error${c.failed === 1 ? "" : "s"}, ${c.warnings} warning${c.warnings === 1 ? "" : "s"}${c.ok ? " – OK" : ""}`
    : `${c.tool}: ${c.failed} failed, ${c.passed} passed, ${c.skipped} skipped${c.ok ? " – OK" : ""}`;
  const parts = [head + (extra ? `\n${extra}` : "")];
  let used = parts[0].length;
  let shown = 0;
  for (const f of c.failures) {
    const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
    const block = `- ${f.name}${loc}${f.message ? `\n  ${f.message.split("\n").join("\n  ")}` : ""}`;
    if (used + block.length + 1 > TEXT_MAX - 40) break;
    parts.push(block); used += block.length + 1; shown++;
  }
  if (shown < c.failures.length) parts.push(`…and ${c.failures.length - shown} more`);
  return parts.join("\n").slice(0, TEXT_MAX);
}

function finish(c: Omit<Compact, "text">, extra = ""): Compact {
  const failures = dedupe(c.failures);
  const out = { ...c, failures };
  return { ...out, text: compactText(out, extra) };
}

// ------------------------------------------------------------------ pytest

export const parsePytest: Parser = (raw) => {
  const text = clean(raw);
  const lines = text.split("\n");
  // summary: "=== 2 failed, 10 passed, 1 skipped in 0.52s ===" or (-q) "2 failed, 10 passed in 0.12s"
  let c: Record<string, number> = {};
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\d+\s+(passed|failed|errors?|skipped|xfailed|xpassed|deselected)\b/.test(lines[i]) && /\bin\s+[\d.]+s\b/.test(lines[i])) { c = counts(lines[i]); break; }
  }
  if (!Object.keys(c).length && /no tests ran/.test(text)) c = {};
  // sections "____ test_name ____" hold the traceback of each failure
  const sections = new Map<string, string[]>();
  let cur: string[] | undefined;
  for (const l of lines) {
    const h = /^_{3,} (.+?) _{3,}$/.exec(l);
    if (h) { cur = []; sections.set(h[1].replace(/^ERROR (at \w+ of|collecting) /, ""), cur); continue; }
    if (/^={3,}/.test(l)) cur = undefined;
    else cur?.push(l);
  }
  const fromSection = (body: string[] | undefined, fileHint?: string) => {
    if (!body) return {};
    let file: string | undefined, line: number | undefined;
    for (const l of body) {
      const m = /^(\S.*?\.py):(\d+):(?:\s|$)/.exec(l);
      if (m && (!fileHint || m[1].replace(/\\/g, "/").endsWith(fileHint.replace(/\\/g, "/")) || !file)) { file = m[1]; line = Number(m[2]); }
    }
    const e = body.filter((l) => /^E\s+/.test(l)).map((l) => l.replace(/^E\s+/, ""));
    return { file, line, message: e.length ? firstLines(e) : undefined };
  };
  const failures: CompactFailure[] = [];
  for (const l of lines) {
    const m = /^(FAILED|ERROR)\s+(\S+)(?:\s+-\s+(.*))?$/.exec(l);
    if (!m) continue;
    const nodeid = m[2];
    const file = nodeid.split("::")[0];
    const short = nodeid.split("::").slice(1).join(".") || file;
    const sec = fromSection(sections.get(short) ?? sections.get(short.split(".").pop()!) ?? sections.get(file), file);
    failures.push({ name: nodeid, file: sec.file ?? file, line: sec.line, message: sec.message ?? firstLines([m[3] ?? ""]) });
  }
  if (!failures.length) {
    for (const [name, body] of sections) {
      const sec = fromSection(body);
      failures.push({ name, file: sec.file, line: sec.line, message: sec.message ?? "" });
    }
  }
  const failed = (c.failed ?? 0) + (c.error ?? 0) + (c.errors ?? 0) || failures.length;
  return finish({ tool: "pytest", ok: failed === 0, passed: (c.passed ?? 0) + (c.xpassed ?? 0), failed, skipped: (c.skipped ?? 0) + (c.xfailed ?? 0), failures });
};

// ------------------------------------------------------------------ jest

const JS_LOC = /\(?((?:[A-Za-z]:)?[^\s():'"]*?\.[cm]?[jt]sx?):(\d+):(\d+)\)?/;
const notDeps = (l: string) => !/node_modules|node:internal|\(internal\//.test(l);

export const parseJest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const sum = lines.find((l) => /^Tests:\s+/.test(l)) ?? "";
  const c = counts(sum);
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = /^\s*● (.+)$/.exec(lines[i]);
    if (!h) continue;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (/^\s*● /.test(lines[j]) || /^(PASS|FAIL)\s/.test(lines[j]) || /^(Test Suites|Tests|Summary of all failing tests):?/.test(lines[j])) break;
      body.push(lines[j]);
    }
    const stackAt = body.findIndex((l) => /^\s+at\s/.test(l));
    const msgLines = (stackAt < 0 ? body : body.slice(0, stackAt)).filter((l) => !/^\s*\d+\s*\|/.test(l) && !/^\s*>\s*\d+\s*\|/.test(l) && !/^\s*\|\s*\^/.test(l));
    const locLine = body.find((l) => /^\s+at\s/.test(l) && notDeps(l) && JS_LOC.test(l)) ?? body.find((l) => JS_LOC.test(l) && notDeps(l));
    const loc = locLine ? JS_LOC.exec(locLine) : null;
    failures.push({ name: h[1].trim(), file: loc ? fileUrlToPath(loc[1]) : undefined, line: loc ? Number(loc[2]) : undefined, message: firstLines(msgLines) });
    i = j - 1;
  }
  const failed = c.failed ?? failures.length;
  return finish({ tool: "jest", ok: failed === 0 && !/^Test Suites:.*\d+ failed/m.test(lines.join("\n")), passed: c.passed ?? 0, failed, skipped: (c.skipped ?? 0) + (c.todo ?? 0), failures });
};

// ------------------------------------------------------------------ vitest

export const parseVitest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const sum = lines.find((l) => /^\s*Tests\s+\d+/.test(l)) ?? "";
  const c = counts(sum.replace(/\(\d+\)\s*$/, ""));
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = /^\s*FAIL\s+(\S+?)\s+>\s+(.+?)\s*$/.exec(lines[i]);
    if (!h) continue;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (/^\s*FAIL\s+\S/.test(lines[j]) || /^\s*⎯{3,}/.test(lines[j]) || /^\s*(Test Files|Tests)\s+\d/.test(lines[j])) break;
      body.push(lines[j]);
    }
    const locLine = body.find((l) => /❯\s/.test(l) && JS_LOC.test(l) && notDeps(l)) ?? body.find((l) => JS_LOC.test(l) && notDeps(l));
    const loc = locLine ? JS_LOC.exec(locLine) : null;
    const msg = body.filter((l) => !/^\s*❯/.test(l) && !/^\s*\d+\s*\|/.test(l) && !/^\s*\|\s*\^/.test(l) && !/^\s*at\s/.test(l));
    failures.push({ name: h[2], file: loc ? fileUrlToPath(loc[1]) : h[1], line: loc ? Number(loc[2]) : undefined, message: firstLines(msg) });
    i = j - 1;
  }
  if (!failures.length) {
    for (const l of lines) { const m = /^\s*[×✗]\s+(.+?)(?:\s+\d+m?s)?\s*$/.exec(l); if (m) failures.push({ name: m[1], message: "" }); }
  }
  const failed = c.failed ?? failures.length;
  return finish({ tool: "vitest", ok: failed === 0 && !/Test Files\s+\d+ failed/.test(lines.join("\n")), passed: c.passed ?? 0, failed, skipped: (c.skipped ?? 0) + (c.todo ?? 0), failures });
};

// ------------------------------------------------------------------ node --test (spec and tap)

function nodeLoc(s: string): { file?: string; line?: number } {
  const m = /((?:file:\/\/\/?)?(?:[A-Za-z]:)?[^\s'"()]+?):(\d+):(\d+)/.exec(s);
  return m ? { file: fileUrlToPath(m[1]), line: Number(m[2]) } : {};
}

export const parseNodeSpec: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const stat = (k: string) => { const l = lines.find((x) => new RegExp(`^ℹ ${k} \\d+`).test(x)); return l ? Number(/\d+/.exec(l)![0]) : 0; };
  const failures: CompactFailure[] = [];
  const start = lines.findIndex((l) => /^✖ failing tests:/.test(l));
  if (start >= 0) {
    for (let i = start + 1; i < lines.length; i++) {
      const at = /^test at (.+)$/.exec(lines[i]);
      if (!at) continue;
      const name = /^\s*✖ (.+?)(?:\s+\([\d.]+m?s\))?\s*$/.exec(lines[i + 1] ?? "")?.[1] ?? "test";
      const body: string[] = [];
      let j = i + 2;
      for (; j < lines.length && !/^test at /.test(lines[j]) && !/^ℹ /.test(lines[j]); j++) body.push(lines[j]);
      const msg = body.filter((l) => !/^\s+at\s/.test(l) && !/^\s*(generatedMessage|code|actual|expected|operator|diff):/.test(l) && !/^\s*[{}]\s*$/.test(l));
      failures.push({ name, ...nodeLoc(at[1]), message: firstLines(msg) });
      i = j - 1;
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*✖ (.+?)(?:\s+\([\d.]+m?s\))?\s*$/.exec(lines[i]);
      if (!m) continue;
      const body = lines.slice(i + 1, i + 12);
      const stack = body.find((l) => /^\s+at\s/.test(l) && notDeps(l));
      failures.push({ name: m[1], ...(stack ? nodeLoc(stack) : {}), message: firstLines(body.filter((l) => /\S/.test(l) && !/^\s+at\s/.test(l) && !/^\s*[✖✔﹣]/.test(l))) });
    }
  }
  const failed = stat("fail") + stat("cancelled");
  return finish({ tool: "node --test", ok: failed === 0, passed: stat("pass"), failed, skipped: stat("skipped") + stat("todo"), failures: failed ? failures : [] });
};

export const parseNodeTap: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const stat = (k: string) => { const l = lines.find((x) => new RegExp(`^# ${k} \\d+`).test(x)); return l ? Number(/\d+/.exec(l)![0]) : 0; };
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const yaml: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (new RegExp(`^\\s{0,${indent}}(not )?ok \\d+`).test(l) || /^#\s/.test(l)) break;
      yaml.push(l);
    }
    const y = yaml.join("\n");
    if (/failureType:\s*'subtestsFailed'/.test(y)) continue;
    const loc = /location:\s*'([^']+)'/.exec(y)?.[1] ?? /location:\s*"([^"]+)"/.exec(y)?.[1] ?? "";
    let msg = "";
    const ei = yaml.findIndex((l) => /^\s*error:/.test(l));
    if (ei >= 0) {
      const first = yaml[ei].replace(/^\s*error:\s*/, "");
      if (/^[|>][-+]?\s*$/.test(first)) {
        const ind = (/^(\s*)/.exec(yaml[ei])![1].length);
        const block: string[] = [];
        for (let k = ei + 1; k < yaml.length && (/^\s*$/.test(yaml[k]) || /^(\s*)/.exec(yaml[k])![1].length > ind); k++) block.push(yaml[k]);
        msg = firstLines(block);
      } else msg = firstLines([first.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1")]);
    }
    failures.push({ name: m[2], ...nodeLoc(loc), message: msg });
  }
  const failed = stat("fail") + stat("cancelled");
  return finish({ tool: "node --test", ok: failed === 0 && !failures.length, passed: stat("pass"), failed: failed || failures.length, skipped: stat("skipped") + stat("todo"), failures });
};

// ------------------------------------------------------------------ eslint (stylish)

export const parseEslint: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  let file = "";
  let errors = 0, warnings = 0;
  const failures: CompactFailure[] = [];
  for (const l of lines) {
    const p = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/.exec(l);
    if (p) {
      if (p[3] === "error") { errors++; failures.push({ name: p[5] ?? "error", file, line: Number(p[1]), message: p[4] }); }
      else warnings++;
      continue;
    }
    if (/^\S/.test(l) && !/^[✖×]/.test(l) && !/^\d+ (error|problem)/.test(l)) file = l.trim();
  }
  const sum = /[✖×] (\d+) problems? \((\d+) errors?, (\d+) warnings?\)/.exec(lines.join("\n"));
  if (sum) { errors = Number(sum[2]); warnings = Number(sum[3]); }
  return finish({ tool: "eslint", ok: errors === 0, passed: 0, failed: errors, skipped: 0, warnings, failures });
};

// ------------------------------------------------------------------ ruff

export const parseRuff: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const concise = /^(.+?):(\d+):(\d+): ([A-Z]+\d+) (?:\[\*\] )?(.+)$/.exec(lines[i]);
    if (concise) { failures.push({ name: concise[4], file: concise[1], line: Number(concise[2]), message: concise[5] }); continue; }
    const full = /^([A-Z]+\d+) (?:\[\*\] )?(.+)$/.exec(lines[i]);
    if (full) {
      const at = lines.slice(i + 1, i + 4).map((l) => /^\s*-->\s+(.+?):(\d+):(\d+)/.exec(l)).find(Boolean);
      if (at) failures.push({ name: full[1], file: at[1], line: Number(at[2]), message: full[2] });
    }
  }
  const found = /Found (\d+) errors?/.exec(lines.join("\n"));
  const failed = found ? Number(found[1]) : failures.length;
  return finish({ tool: "ruff", ok: failed === 0, passed: 0, failed, skipped: 0, warnings: 0, failures });
};

// ------------------------------------------------------------------ tsc

export const parseTsc: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/.exec(lines[i]) ?? /^(.+?):(\d+):(\d+) - error (TS\d+): (.+)$/.exec(lines[i]);
    if (!m) continue;
    const more: string[] = [];
    for (let j = i + 1; j < lines.length && /^\s{2,}\S/.test(lines[j]) && !/^\s*\d+\s/.test(lines[j]) && more.length < 2; j++) more.push(lines[j]);
    failures.push({ name: m[4], file: m[1], line: Number(m[2]), message: firstLines([m[5], ...more]) });
  }
  const found = /Found (\d+) errors?/.exec(lines.join("\n"));
  const failed = found ? Number(found[1]) : failures.length;
  return finish({ tool: "tsc", ok: failed === 0, passed: 0, failed, skipped: 0, warnings: 0, failures });
};

// ------------------------------------------------------------------ 3.4.2: go, cargo, dotnet, rspec, gradle, maven
// Each failure's name is what the runner itself selects a test by, so "run only the failed tests" can target it
// (engine/ciFailures.ts failedOnlyCommand): go "<package>::<TestName>", cargo the test path, dotnet the fully
// qualified name, rspec "<file>:<line>", gradle and maven "<Class>.<method>".

export const parseGoTest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  let pending: CompactFailure[] = [];
  let passed = 0, skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*--- PASS: /.test(l)) { passed++; continue; }
    if (/^\s*--- SKIP: /.test(l)) { skipped++; continue; }
    const f = /^\s*--- FAIL: (\S+)/.exec(l);
    if (f) {
      // its log comes after the FAIL line, or before it (go test -v streams it as it runs)
      const at = (l: string) => /^\s+([\w./-]+_test\.go):(\d+): (.*)$/.exec(l);
      let loc: RegExpExecArray | null = null;
      for (let k = i + 1; k < lines.length && k <= i + 4 && !loc; k++) { if (/^--- |^\s*--- (PASS|SKIP)|^(ok|FAIL)|^=== RUN/.test(lines[k])) break; loc = at(lines[k]); }
      for (let k = i - 1; k >= 0 && k >= i - 12 && !loc; k--) { if (/^\s*--- (PASS|FAIL|SKIP)|^(ok|FAIL)/.test(lines[k])) break; loc = at(lines[k]); }
      // a subtest (TestA/case) runs through its parent: the top-level test is listed once
      const top = f[1].split("/")[0];
      if (!pending.some((x) => x.name === top)) pending.push({ name: top, file: loc?.[1], line: loc ? Number(loc[2]) : undefined, message: loc ? loc[3].slice(0, MSG_LINE_MAX) : "" });
      continue;
    }
    const pkg = /^FAIL\s+(\S+)\s+(?:[\d.]+s|\[(?:build|setup) failed\])/.exec(l);
    if (pkg) {
      if (!pending.length) failures.push({ name: `${pkg[1]}::`, message: /build failed|setup failed/.test(l) ? "the package does not build" : "the package failed" });
      for (const x of pending) failures.push({ ...x, name: `${pkg[1]}::${x.name}` });
      pending = [];
    }
  }
  for (const x of pending) failures.push(x);
  return finish({ tool: "go test", ok: failures.length === 0, passed, failed: failures.length, skipped, failures });
};

export const parseCargoTest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  let passed = 0, skipped = 0;
  for (const l of lines) {
    const m = /^test (\S+) \.\.\. (FAILED|ok|ignored)\b/.exec(l);
    if (!m) { const r = /^test result: \w+\. (\d+) passed; \d+ failed; (\d+) ignored/.exec(l); if (r) { passed += Number(r[1]); skipped += Number(r[2]); } continue; }
    if (m[2] === "FAILED" && !failures.some((f) => f.name === m[1])) failures.push({ name: m[1], message: "" });
  }
  for (const f of failures) {
    // "---- tests::x stdout ----", then "thread '…' panicked at src/lib.rs:12:5:" and the message
    const i = lines.findIndex((l) => l.trim() === `---- ${f.name} stdout ----`);
    if (i < 0) continue;
    const at = lines.slice(i + 1, i + 6).map((l) => /panicked at ([^:\s]+\.rs):(\d+)/.exec(l)).find(Boolean);
    if (at) { f.file = at[1]; f.line = Number(at[2]); }
    f.message = firstLines(lines.slice(i + 1, i + 8).filter((l) => l.trim() && !/^note:/.test(l)));
  }
  return finish({ tool: "cargo test", ok: failures.length === 0, passed, failed: failures.length, skipped, failures });
};

export const parseDotnetTest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*Failed (\S+) \[[^\]]*\]\s*$/.exec(lines[i]);
    if (!m) continue;
    const body = lines.slice(i + 1, i + 12);
    const at = body.map((l) => /in (\S+\.cs):line (\d+)/.exec(l)).find(Boolean);
    const msg = body.slice(body.findIndex((l) => /Error Message:/.test(l)) + 1).filter((l) => l.trim()).slice(0, 2);
    failures.push({ name: m[1], file: at?.[1], line: at ? Number(at[2]) : undefined, message: firstLines(msg) });
  }
  const all = lines.join("\n");
  const sum = /(?:Failed|Passed)!\s+-\s+Failed:\s+(\d+), Passed:\s+(\d+), Skipped:\s+(\d+)/.exec(all);
  const failed = sum ? Number(sum[1]) : failures.length;
  return finish({ tool: "dotnet test", ok: failed === 0, passed: sum ? Number(sum[2]) : 0, failed, skipped: sum ? Number(sum[3]) : 0, failures });
};

export const parseRspec: Parser = (raw) => {
  const text = clean(raw);
  const failures: CompactFailure[] = [];
  for (const m of text.matchAll(/^rspec (?:\.\/)?(\S+?):(\d+) # (.*)$/gm)) failures.push({ name: `${m[1]}:${m[2]}`, file: m[1], line: Number(m[2]), message: m[3].slice(0, MSG_LINE_MAX) });
  const sum = /(\d+) examples?, (\d+) failures?(?:, (\d+) pending)?/.exec(text);
  const failed = sum ? Number(sum[2]) : failures.length;
  const pending = Number(sum?.[3] ?? 0);
  return finish({ tool: "rspec", ok: failed === 0, passed: sum ? Number(sum[1]) - failed - pending : 0, failed, skipped: pending, failures });
};

export const parseGradleTest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\S+) > (.+?) FAILED\s*$/.exec(lines[i]);
    if (!m) continue;
    const method = m[2].replace(/^.* > /, "").replace(/\(\)$/, "");
    const at = lines.slice(i + 1, i + 8).map((l) => /at \S+\((\w+\.(?:java|kt)):(\d+)\)/.exec(l)).find(Boolean);
    failures.push({ name: `${m[1]}.${method}`, file: at?.[1], line: at ? Number(at[2]) : undefined, message: firstLines(lines.slice(i + 1, i + 3)) });
  }
  const sum = /(\d+) tests completed, (\d+) failed(?:, (\d+) skipped)?/.exec(lines.join("\n"));
  const failed = sum ? Number(sum[2]) : failures.length;
  const skipped = Number(sum?.[3] ?? 0);
  return finish({ tool: "gradle test", ok: failed === 0, passed: sum ? Number(sum[1]) - failed - skipped : 0, failed, skipped, failures });
};

export const parseMavenTest: Parser = (raw) => {
  const lines = clean(raw).split("\n");
  const failures: CompactFailure[] = [];
  let inList = false;
  for (const l of lines) {
    if (/^\[ERROR\] (Failures|Errors):\s*$/.test(l)) { inList = true; continue; }
    if (!inList) continue;
    const m = /^\[ERROR\]\s+(?:Run \d+: )?([\w.$]+)\.(\w+)(?::(\d+))?\s*(.*)$/.exec(l);
    if (m && !/^Tests$/.test(m[1])) {
      const name = `${m[1]}.${m[2]}`;
      if (!failures.some((f) => f.name === name)) failures.push({ name, line: m[3] ? Number(m[3]) : undefined, message: m[4].slice(0, MSG_LINE_MAX) });
      continue;
    }
    if (/^\[(INFO|ERROR)\]\s*$/.test(l) || /^\[\w+\] Tests run:/.test(l)) inList = false;
  }
  const sums = [...lines.join("\n").matchAll(/^\[\w+\] Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)\s*$/gm)];
  const last = sums[sums.length - 1];
  const failed = last ? Number(last[2]) + Number(last[3]) : failures.length;
  const skipped = Number(last?.[4] ?? 0);
  return finish({ tool: "maven test", ok: failed === 0, passed: last ? Number(last[1]) - failed - skipped : 0, failed, skipped, failures });
};

// ------------------------------------------------------------------ detect

const ERROR_LINE = /(##\[error\]|\berror\b[:\s]|Error:|\bFAIL(ED)?\b|AssertionError|Traceback|not ok \d)/i;

/** Output that no parser recognises: the exit code decides, plus the first error line and the end of the output. */
export function parseGeneric(raw: string, code?: number): Compact {
  const text = clean(raw).trim();
  const lines = text.split("\n");
  const err = lines.find((l) => ERROR_LINE.test(l));
  const ok = code === undefined ? !err : code === 0;
  const tail = text.slice(-900);
  const extra = ok ? "" : [err ? `First error: ${err.trim().slice(0, 300)}` : "", `End of the output:\n${tail}`].filter(Boolean).join("\n");
  const c = { tool: "command", ok, passed: 0, failed: ok ? 0 : 1, skipped: 0, failures: [] as CompactFailure[] };
  // 3.5.1 (L31): a summary line with counts ("12 passed, 1 skipped in 3.2s", "Tests: 4 passed") is shown on OK too
  const summary = [...lines].reverse().find((l) => /\b\d+\s+(passed|failed|errors?|skipped|tests?)\b/i.test(l))?.replace(/^[=\-\s]+|[=\-\s]+$/g, "").slice(0, 200);
  return { ...c, text: `${ok ? `command: OK${summary ? ` – ${summary}` : " – no test counts in the output: exit code 0 only, not proof of which tests ran"}` : `command: failed${code !== undefined ? ` (exit code ${code})` : ""}`}${extra ? `\n${extra}` : ""}`.slice(0, TEXT_MAX) };
}

/** Pick the parser for this output, or undefined when none recognises it. */
export function detect(raw: string): { name: string; parse: Parser } | undefined {
  const t = clean(raw);
  if (/^ℹ (tests|pass|fail) \d+/m.test(t)) return { name: "node-spec", parse: parseNodeSpec };
  if (/^TAP version \d+/m.test(t) || (/^# (pass|fail) \d+/m.test(t) && /^\s*(not )?ok \d+/m.test(t))) return { name: "node-tap", parse: parseNodeTap };
  if (/^\s*Test Files\s+\d+/m.test(t) || /^\s*Tests\s+\d+ (failed|passed)/m.test(t)) return { name: "vitest", parse: parseVitest };
  if (/^Tests:\s+.*\d+ total/m.test(t) || /^Test Suites:/m.test(t)) return { name: "jest", parse: parseJest };
  if (/^=+ .*test session starts/m.test(t) || /^(FAILED|ERROR) \S+::/m.test(t) || /\d+ (passed|failed)(, \d+ \w+)* in [\d.]+s\b/.test(t)) return { name: "pytest", parse: parsePytest };
  if (/^(.+?)\(\d+,\d+\): error TS\d+:/m.test(t) || /^.+?:\d+:\d+ - error TS\d+:/m.test(t)) return { name: "tsc", parse: parseTsc };
  if (/^\s*--- FAIL: \S+/m.test(t) || /^(ok|FAIL)\s+\S+\s+(\(cached\)|[\d.]+s)\s*$/m.test(t)) return { name: "go test", parse: parseGoTest };
  if (/^test result: \w+\. \d+ passed; \d+ failed/m.test(t)) return { name: "cargo test", parse: parseCargoTest };
  if (/^(Failed|Passed)!\s+-\s+Failed:\s+\d+, Passed:/m.test(t)) return { name: "dotnet test", parse: parseDotnetTest };
  if (/^\d+ examples?, \d+ failures?/m.test(t)) return { name: "rspec", parse: parseRspec };
  if (/^\[\w+\] Tests run: \d+, Failures: \d+, Errors: \d+/m.test(t)) return { name: "maven test", parse: parseMavenTest };
  if (/^\S+ > .+ FAILED\s*$/m.test(t) || /^\d+ tests completed, \d+ failed/m.test(t)) return { name: "gradle test", parse: parseGradleTest };
  if (/^\s+\d+:\d+\s+(error|warning)\s+/m.test(t)) return { name: "eslint", parse: parseEslint };
  if (/^.+?:\d+:\d+: [A-Z]+\d+ /m.test(t) || (/^[A-Z]+\d+ /m.test(t) && /^\s*-->\s+\S/m.test(t)) || /^All checks passed!/m.test(t)) return { name: "ruff", parse: parseRuff };
  return undefined;
}

/** Compact any output: the detected parser, else the generic one. The exit code wins over a parser that saw no failures. */
export function compact(raw: string, code?: number): Compact {
  const d = detect(raw);
  if (!d) return parseGeneric(raw, code);
  const c = d.parse(raw);
  if (code !== undefined && code !== 0 && c.ok) {
    const g = parseGeneric(raw, code);
    return { ...c, ok: false, text: `${c.text.split("\n")[0].replace(/ – OK$/, "")} – but the command failed (exit code ${code})\n${g.text.split("\n").slice(1).join("\n")}`.slice(0, TEXT_MAX) };
  }
  return c;
}

// ------------------------------------------------------------------ running commands

export interface RunOpts { timeoutMs?: number; maxBytes?: number; env?: Record<string, string> }
export interface RawRun { code: number; output: string; timedOut: boolean; truncated: boolean; ms: number }

/**
 * Run a shell command with a time limit and an output cap: when the output is larger than maxBytes, its start and its
 * end are kept (runners print their summary at the end). The whole process tree is stopped on timeout.
 */
/** The command's environment: no colours, CI mode, and never the test-runner state of this process. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function execCapped(cmd: string, cwd: string, opts: RunOpts = {}): Promise<RawRun> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000, maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  const t0 = Date.now();
  if (!cwd || !fs.existsSync(cwd)) return Promise.resolve({ code: 1, output: `working directory missing (${cwd || "none"})`, timedOut: false, truncated: false, ms: 0 });
  return new Promise((resolve) => {
    const win = process.platform === "win32";
    const shell = win ? "cmd.exe" : "/bin/sh";
    const args = win ? ["/d", "/s", "/c", `"${cmd}"`] : ["-c", cmd];
    const half = Math.max(1024, Math.floor(maxBytes / 2));
    let head = "", tail = "", dropped = 0, timedOut = false, done = false;
    const add = (s: string) => {
      if (head.length < half) { const room = half - head.length; head += s.slice(0, room); s = s.slice(room); }
      if (!s) return;
      tail += s;
      if (tail.length > half * 2) { dropped += tail.length - half; tail = tail.slice(-half); }
    };
    let child: ChildProcess;
    try {
      child = spawn(shell, args, { cwd, windowsHide: true, windowsVerbatimArguments: win, detached: !win, env: childEnv(opts.env) });
      trackProcess(child, cwd);                                   // 3.5.1 (L34): a pause / cancel stops it
    } catch (e: any) {
      resolve({ code: 1, output: `could not start the command: ${e.message}`, timedOut: false, truncated: false, ms: 0 });
      return;
    }
    child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", add); child.stderr?.on("data", add);
    const kill = () => {
      try {
        if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        else process.kill(-child.pid!, "SIGKILL");
      } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const end = (code: number) => {
      if (done) return; done = true;
      clearTimeout(timer);
      const output = dropped ? `${head}\n…[${dropped} characters of output left out]…\n${tail}` : head + tail;
      resolve({ code: timedOut ? 124 : code, output, timedOut, truncated: dropped > 0, ms: Date.now() - t0 });
    };
    child.on("error", (e) => { add(`\n${e.message}`); end(1); });
    child.on("close", (code) => end(typeof code === "number" ? code : 1));
  });
}

export type CompactRun = Compact & { code: number; timedOut: boolean; ms: number };

/** Paths in the text are shown relative to the working directory. */
function relativise(c: Compact, cwd: string): Compact {
  const roots = [cwd, cwd.replace(/\\/g, "/"), cwd.replace(/\//g, "\\")].map((r) => r.replace(/[\\/]+$/, "")).filter((r, i, a) => r && a.indexOf(r) === i);
  const rel = (s: string) => roots.reduce((acc, r) => acc.split(`${r}\\`).join("").split(`${r}/`).join(""), s);
  return { ...c, text: rel(c.text), failures: c.failures.map((f) => ({ ...f, file: f.file ? rel(f.file) : f.file })) };
}

async function runCompact(kind: string, cwd: string, cmd: string, opts: RunOpts): Promise<CompactRun> {
  const r = await execCapped(cmd, cwd, opts);
  let c = relativise(compact(r.output, r.code), cwd);
  if (r.timedOut) c = { ...c, ok: false, text: `${kind} stopped: no result after ${Math.round((opts.timeoutMs ?? 600_000) / 1000)} s.\n${c.text}`.slice(0, TEXT_MAX) };
  return { ...c, code: r.code, timedOut: r.timedOut, ms: r.ms };
}

/** Run a test command and return only the compact result. */
export function runTests(cwd: string, cmd: string, opts: RunOpts = {}): Promise<CompactRun> {
  return runCompact("Tests", cwd, cmd, { timeoutMs: 15 * 60_000, ...opts });
}

/** Run a lint / format / type-check command and return only the compact result. */
export function runLint(cwd: string, cmd: string, opts: RunOpts = {}): Promise<CompactRun> {
  return runCompact("Check", cwd, cmd, { timeoutMs: 5 * 60_000, ...opts });
}

// ------------------------------------------------------------------ CI log

export interface CiExcerpt { step?: string; error?: string; file?: string; line?: number; summary?: Compact; text: string }

/**
 * A CI job log (GitHub Actions, or plain "$ command" logs) reduced to the failing step, its first error and file:line,
 * plus the compact test / lint result when the step's output is one a parser recognises.
 */
export function ciLog(rawLog: string): CiExcerpt {
  const lines = clean(rawLog).split("\n").map((l) => l.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, ""));
  if (!lines.join("").trim()) return { text: "No log available for this check." };
  const markers: { at: number; name: string }[] = [];
  lines.forEach((l, i) => {
    const m = /^##\[group\]Run (.+)$/.exec(l) ?? /^\$ (.+)$/.exec(l);
    if (m) markers.push({ at: i, name: m[1].trim() });
  });
  const real = (l: string) => !/^##\[error\]Process completed with exit code/.test(l);
  let errAt = lines.findIndex((l) => /^##\[error\]/.test(l) && real(l));
  if (errAt < 0) errAt = lines.findIndex((l) => /^##\[error\]/.test(l));
  if (errAt < 0) errAt = lines.findIndex((l) => ERROR_LINE.test(l) && !/^##\[group\]/.test(l));
  const marker = [...markers].reverse().find((m) => errAt < 0 || m.at <= errAt) ?? markers[markers.length - 1];
  const from = marker ? marker.at + 1 : 0;
  const next = markers.find((m) => m.at >= from);
  const to = next ? next.at : lines.length;
  let body = lines.slice(from, to).map((l) => (/^##\[error\]Process completed/.test(l) ? l : l.replace(/^##\[(error|warning)\]/, "")));
  const eg = body.findIndex((l) => /^##\[endgroup\]/.test(l));
  if (eg >= 0 && eg < 40) body = body.slice(eg + 1);       // the step's command and env block
  const stepText = body.join("\n");
  const d = detect(stepText);
  const summary = d ? d.parse(stepText) : undefined;
  const firstErr = body.find((l) => ERROR_LINE.test(l) && real(l)) ?? (errAt >= 0 ? lines[errAt] : undefined);
  const error = firstErr?.replace(/^##\[error\]/, "").trim().slice(0, 300);
  const sf = summary?.failures.find((f) => f.file);
  let file = sf?.file, line = sf?.line;
  if (!file) {
    const startAt = Math.max(0, firstErr ? body.indexOf(firstErr) : 0);
    for (const l of body.slice(startAt)) {
      const m = /((?:[A-Za-z]:)?[\w./\\-]+\.[A-Za-z]{1,5})(?::|\()(\d+)/.exec(l);
      if (m && !/node_modules|site-packages/.test(m[1])) { file = m[1]; line = Number(m[2]); break; }
    }
  }
  const step = marker?.name.split("\n")[0].slice(0, 200);
  const text = [
    step ? `Failing step: ${step}` : "",
    error ? `First error: ${error}` : "",
    file ? `At: ${file}${line ? `:${line}` : ""}` : "",
    summary ? summary.text : "",
  ].filter(Boolean).join("\n").slice(0, TEXT_MAX) || "The log shows no error line – open the check's link.";
  return { step, error, file, line, summary, text };
}

// ------------------------------------------------------------------ git diff stat

export interface DiffStat { files: { path: string; added: number; removed: number; binary?: boolean; untracked?: boolean }[]; added: number; removed: number; text: string }

/** Files changed since `base` (committed, staged, unstaged and new files) with +/- line counts. */
export function gitDiffStat(cwd: string, base = "HEAD"): DiffStat {
  const from = base === "HEAD" ? "HEAD" : (G.git(cwd, ["merge-base", base, "HEAD"], { allowFail: true }) || base);
  const files: DiffStat["files"] = [];
  for (const l of G.git(cwd, ["diff", "--numstat", from], { allowFail: true }).split("\n").filter(Boolean)) {
    const [a, r, ...p] = l.split("\t");
    const binary = a === "-" && r === "-";
    files.push({ path: p.join("\t"), added: +a || 0, removed: +r || 0, ...(binary ? { binary } : {}) });
  }
  for (const p of G.git(cwd, ["ls-files", "--others", "--exclude-standard"], { allowFail: true }).split("\n").filter(Boolean)) {
    let added = 0;
    try { const st = fs.statSync(path.join(cwd, p)); if (st.size < 2_000_000) { const s = fs.readFileSync(path.join(cwd, p), "utf8"); added = s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0; } } catch { /* unreadable */ }
    files.push({ path: p, added, removed: 0, untracked: true });
  }
  const added = files.reduce((s, f) => s + f.added, 0), removed = files.reduce((s, f) => s + f.removed, 0);
  const head = files.length ? `${files.length} file${files.length === 1 ? "" : "s"} changed, +${added} -${removed}` : "No changes.";
  const rows: string[] = [];
  let used = head.length;
  for (const f of files) {
    const row = `${f.binary ? "binary" : `+${f.added} -${f.removed}`} ${f.path}${f.untracked ? " (new, not added yet)" : ""}`;
    if (used + row.length + 1 > TEXT_MAX - 30) { rows.push(`…and ${files.length - rows.length} more`); break; }
    rows.push(row); used += row.length + 1;
  }
  return { files, added, removed, text: [head, ...rows].join("\n").slice(0, TEXT_MAX) };
}

// ------------------------------------------------------------------ MCP server for agents

export const COMPACT_SERVER = "aiw_compact";
export const COMPACT_TOOLS = ["run_tests", "run_lint", "git_diff_stat"] as const;
export const compactToolNames = () => COMPACT_TOOLS.map((n) => `mcp__${COMPACT_SERVER}__${n}`);
export const COMPACT_RULE =
  "Use run_tests, run_lint and git_diff_stat instead of running test, lint or diff commands in the shell: they return only the counts, " +
  "each failure with file:line and its first message lines. Pass `files` to run only the tests or checks for the files you changed – all of them in ONE call, not one call per file.";

/** What the tools may run: the project's own commands (from its test profile and conventions), never one the agent writes. */
export interface CompactProfile {
  /** {python} is filled in with the project's working Python. */
  testCommand?: string;
  testFiles?: TestProfile["testFiles"];
  /** The team's checks (conventions.checks); {py} / {js} / {all} are filled with the changed files. */
  lintCommands?: string[];
  /** Base for git_diff_stat and for "changed files" (default HEAD). */
  base?: string;
  /** Extra environment for the test command (e.g. a temporary database). */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** 3.3 (D1): the ticket the tools run for – test files that already timed out in it are not run again */
  taskId?: string;
}

/** 3.3 (D1): test files that timed out earlier in this ticket (kept on the task, so every helper sees them). */
async function timedOutFiles(taskId?: string): Promise<string[]> {
  if (!taskId) return [];
  try { const { getTask } = await import("../../engine/tasks.js"); return (getTask(taskId)?.data?.testTimeouts ?? []) as string[]; } catch { return []; }
}
async function rememberTimeout(taskId: string | undefined, files: string[]): Promise<void> {
  if (!taskId || !files.length) return;
  try {
    const { getTask, mergeData } = await import("../../engine/tasks.js");
    const had = (getTask(taskId)?.data?.testTimeouts ?? []) as string[];
    mergeData(taskId, { testTimeouts: [...new Set([...had, ...files])] });
  } catch { /* a convenience */ }
}
/** A test file (a pytest node id counts as its file). */
const testFileOf = (f: string) => f.split("::")[0];

const SAFE_FILE = /^(?!.*\.\.)[\w@+.\-/\\:]+$/;
/** Relative paths (pytest node ids like tests/a.py::test_x allowed); no options, no absolute paths, no "..", no shell characters. */
/**
 * 3.5.1 (L31): the failing test ids of a part's last ci_checks (data.leadCi). An id the shell can't take as it is (a
 * parametrised one with spaces or brackets) is run as its file.
 */
export function lastCheckFailingIds(leadCi: any): string[] {
  const ids: string[] = (leadCi?.failures ?? []).filter((f: any) => !f.person).flatMap((f: any) => (f.tests ?? []).map((t: any) => String(t.id ?? "").trim())).filter(Boolean);
  return [...new Set(ids.map((id) => (SAFE_FILE.test(id) ? id : id.split("::")[0].split(" > ")[0].trim())).filter(Boolean))];
}

const safeFiles = (files?: string[]) => (files ?? []).filter((f) => typeof f === "string" && SAFE_FILE.test(f) && !/^[-\\/]/.test(f) && !/^[A-Za-z]:/.test(f)).slice(0, 50);

/**
 * A project command with the Python of THIS folder's branch: the environment built from its own lockfile (built here when
 * missing), exactly as the final checks run it. 3.3.1 (8 Dec, KAN-141): the project's test command named the user's own
 * `.venv-local\Scripts\python.exe`; the branch had moved to a new package (PyJWT) the user's environment never got, so
 * every run_tests call failed with "No module named 'jwt'" while the lockfile environment had it. A virtualenv python,
 * a bare `python`, `{python}` and `uv run / poetry run …` forms all go to the lockfile environment when there is one.
 */
export async function fillPython(cmd: string, cwd: string): Promise<string | undefined> {
  const L = await import("../../engine/localStack.js");
  try { await L.ensureLockedEnv(cwd); } catch { /* no uv / no disk: the folder's own Python below */ }
  let out = cmd;
  if (out.includes("{python}")) {
    const py = L.lockedPython(cwd) ?? L.findPython(cwd);
    if (!py) return undefined;
    out = out.split("{python}").join(`"${py}"`);
  }
  out = L.useLockedPythonIfAble(out, cwd);
  // `uv run pytest …` (a runner the computer may not have) → the lockfile environment's own tool
  const locked = L.lockedPython(cwd);
  if (locked && /^(?:uv|poetry|pipenv|hatch|pdm) run\s/i.test(out.trim())) {
    const { localCommand } = await import("../../brain/ciPipeline.js");
    out = localCommand(out.trim(), locked) ?? out;
  }
  return out;
}

/** A run's output that says the Python used lacks a package (the environment is out of date, not the change). */
export function missingModule(output: string): string | undefined {
  return /ModuleNotFoundError: No module named ['"]([^'"]+)['"]/.exec(output)?.[1];
}

// ------------------------------------------------------------------ targeted runs and whole-suite coverage gates (bug #15)

const readText = (cwd: string, f: string): string => { try { return fs.readFileSync(path.join(cwd, f), "utf8"); } catch { return ""; } };
/** The `addopts` values of a pytest config (ini / cfg / toml; one line, an indented continuation, a list or a """ string). */
function pytestAddopts(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/^[ \t]*addopts[ \t]*=[ \t]*("""[\s\S]*?"""|'''[\s\S]*?'''|\[[\s\S]*?\]|[^\n]*(?:\n[ \t]+[^\n]*)*)/gm)) out.push(m[1]);
  return out.join("\n");
}
/** The package.json script an `npm test` / `pnpm run x` / `yarn x` command runs (one level), or "". */
function scriptOf(cmd: string, cwd: string): string {
  const m = /^\s*(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?([\w:.@/-]+)/.exec(cmd);
  if (!m) return "";
  try { return String(JSON.parse(readText(cwd, "package.json") || "{}")?.scripts?.[m[1]] ?? ""); } catch { return ""; }
}
const COV_ON = /(^|\s)--cov(?:[=\s]|$)/;

/**
 * A targeted run (only some test files) must not fail on the repository's WHOLE-SUITE coverage threshold (pytest-cov
 * --cov-fail-under / [coverage] fail_under, jest coverageThreshold, vitest coverage thresholds): a subset can never reach
 * it, so the run always "fails" and the real failures drown in coverage noise (OBSERVED-BUGS #15). Derived from the
 * command (and the npm script it runs) and the runner's own config – never project-specific:
 *  pytest  coverage on (--cov in the command or in addopts)      → `--no-cov` (a pytest-cov flag, so only then)
 *  jest    coverage on (--coverage, collectCoverage: true)       → `--coverage=false` (the last boolean flag wins)
 *  vitest  coverage on (--coverage, coverage.enabled: true)      → a bare `--coverage` in the command is dropped, `--coverage.enabled=false`
 * The full-suite run (no files) keeps the gate, like CI. Returns the (possibly cleaned) command and the flags to put
 * before the file names; `flags` is empty when nothing applies.
 */
export function targetedCoverageOff(cmd: string, cwd: string, mode: TestProfile["testFiles"] = "append"): { cmd: string; flags: string[]; runner?: string } {
  const script = scriptOf(cmd, cwd);
  // flags for a runner behind an npm script only reach it after "--"
  if (script && mode !== "after-dashdash") return { cmd, flags: [] };
  const text = `${cmd} ${script}`;
  if (/\bpy\.?test\b/.test(text)) {
    if (/(^|\s)--no-cov\b/.test(text)) return { cmd, flags: [], runner: "pytest" };
    const config = ["pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"].map((f) => pytestAddopts(readText(cwd, f))).join("\n");
    return COV_ON.test(text) || COV_ON.test(config.replace(/["',\[\]]/g, " ")) ? { cmd, flags: ["--no-cov"], runner: "pytest" } : { cmd, flags: [], runner: "pytest" };
  }
  if (/\bvitest\b/.test(text)) {
    const config = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs", "vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"].map((f) => readText(cwd, f)).join("\n");
    const inline = /(^|\s)--coverage(?:\.enabled)?(?:=true)?(?=\s|$)/.test(cmd);
    const on = inline || /(^|\s)--coverage(?:\.enabled)?(?:=true)?(?=\s|$)/.test(script) || /coverage\s*:\s*\{[\s\S]*?enabled\s*:\s*true/.test(config);
    if (!on) return { cmd, flags: [], runner: "vitest" };
    return { cmd: inline ? cmd.replace(/(^|\s)--coverage(?:\.enabled)?(?:=true)?(?=\s|$)/g, "$1").replace(/\s{2,}/g, " ").trim() : cmd, flags: ["--coverage.enabled=false"], runner: "vitest" };
  }
  if (/\bjest\b/.test(text)) {
    const config = ["jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs", "jest.config.json"].map((f) => readText(cwd, f)).join("\n");
    let pkgJest = "";
    try { const j = JSON.parse(readText(cwd, "package.json") || "{}")?.jest; if (j) pkgJest = JSON.stringify(j); } catch { /* not json */ }
    const on = /(^|\s)--coverage(?:=true)?(?=\s|$)/.test(text) || /["']?collectCoverage["']?\s*:\s*true/.test(`${config}\n${pkgJest}`);
    return on ? { cmd, flags: ["--coverage=false"], runner: "jest" } : { cmd, flags: [], runner: "jest" };
  }
  return { cmd, flags: [] };
}

export const COVERAGE_SKIPPED_NOTE = "\n(coverage gate skipped for this targeted run – the whole-suite threshold applies only when the full suite runs)";

/**
 * 2.5 (B3): remember that these commands passed on this folder's exact code (git/cmdCache.ts) – under the forms the final
 * check uses (the project's command, and the locked-Python form). Only a clean tree has a key; never throws.
 */
async function rememberWholeSuite(cwd: string, cmds: (string | undefined)[]): Promise<void> {
  try {
    const { commandKey, rememberPass } = await import("../../git/cmdCache.js");
    const { useLockedPython } = await import("../../engine/localStack.js");
    const forms = new Set<string>();
    for (const c of cmds) { if (!c) continue; forms.add(c); try { forms.add(useLockedPython(c, cwd)); } catch { /* not python */ } }
    for (const c of forms) rememberPass(commandKey(c, cwd, {}, ""));
  } catch { /* a cache is a convenience */ }
}

/** Run one compact tool the way an agent would (also used by tests). Never throws: problems become short text. */
export async function runCompactTool(name: string, args: { files?: string[] } | undefined, cwd: string, profile: CompactProfile): Promise<{ text: string; isError: boolean }> {
  try {
    // 3.5.1 (L31): { failed: true } – exactly the tests the last ci_checks found failing, in the same environment
    let failedIds: string[] | undefined;
    if (name === "run_tests" && (args as any)?.failed === true) {
      let lc: any;
      try { const { getTask } = await import("../../engine/tasks.js"); lc = profile.taskId ? getTask(profile.taskId)?.data?.leadCi : undefined; } catch { /* no task store */ }
      failedIds = lastCheckFailingIds(lc);
      if (!failedIds.length) return { text: "No failing tests are stored from the last ci_checks of this repository – run the files you changed instead.", isError: false };
    }
    const files = failedIds ? safeFiles(failedIds) : safeFiles(args?.files);
    const rejected = (args?.files ?? []).length - files.length;
    const note = rejected ? `\n(${rejected} file name${rejected > 1 ? "s were" : " was"} left out: only relative paths inside the repository are allowed)` : "";
    if (name === "git_diff_stat") return { text: gitDiffStat(cwd, profile.base).text, isError: false };
    if (name === "run_tests") {
      if (!profile.testCommand) return { text: "No test command is set up for this project.", isError: true };
      const cmd = await fillPython(profile.testCommand, cwd);
      if (!cmd) return { text: "The tests cannot run here: no working Python was found for this project.", isError: true };
      const mode = profile.testFiles ?? "append";
      // 3.3 (D1): a file that already ran out of time in this ticket is not run again (KAN-127: 3 × 15 min on one file).
      // The final check runs the whole suite – it runs that file there.
      const slow = new Set(await timedOutFiles(profile.taskId));
      const skipped = files.filter((f) => slow.has(testFileOf(f)));
      if (skipped.length) files.splice(0, files.length, ...files.filter((f) => !slow.has(testFileOf(f))));
      const slowNote = skipped.length ? `\n(not run again – timed out earlier in this ticket; the final check runs the whole suite, including: ${[...new Set(skipped.map(testFileOf))].join(", ")})` : "";
      if (skipped.length && !files.length) return { text: `Not run: ${slowNote.trim().replace(/^\(|\)$/g, "")}. Check your change by reading it, or run the tests of the other files you changed.`, isError: false };
      const targeted = files.length > 0 && mode !== "none";
      const cov = targeted ? targetedCoverageOff(cmd, cwd, mode) : { cmd, flags: [] as string[] };
      const full = !targeted ? cmd : `${cov.cmd} ${mode === "after-dashdash" ? "-- " : ""}${[...cov.flags, ...files].join(" ")}`;
      const { withTestDbLock, testDbLockKey } = await import("../../engine/localStack.js");
      const r = await withTestDbLock(testDbLockKey(profile.env), () => runTests(cwd, full, { env: profile.env, ...(profile.timeoutMs ? { timeoutMs: profile.timeoutMs } : {}) }));
      // 2.5 (B3): a whole-suite pass on a clean tree is remembered – the final check does not run the same suite again on
      // the same code (anything that changes the tree – a rebase onto a moved base, a fix – runs it again)
      if (!targeted && r.ok && !r.timedOut) await rememberWholeSuite(cwd, [cmd, profile.testCommand]);
      // 3.3 (D1): ONE test file that ran out of time on its own is not run again in this ticket (a batch that timed out
      // doesn't say which file was slow – the helper is told to run the files separately instead)
      const ran = [...new Set(files.map(testFileOf))];
      if (targeted && r.timedOut && ran.length === 1) await rememberTimeout(profile.taskId, ran);
      const timeoutNote = !(targeted && r.timedOut) ? "" : ran.length === 1
        ? `\n(${ran[0]} will not be run again in this ticket – the final check's whole suite runs it)`
        : "\n(the batch ran out of time: run the files in smaller groups to find the slow one – a file that times out on its own is left to the final check)";
      // 3.3.1: a missing package is this computer's environment, not the change – say which Python ran and what to do
      const missing = !r.ok ? missingModule(r.text) : undefined;
      const envNote = missing ? `\n(the Python that ran – ${cmd.split(/\s(?=-m\s)/)[0]} – has no package for "${missing}". If the branch declares it (pyproject / lockfile), the environment is out of date, not your change: report it (the lead: flag_situation) instead of working around it)` : "";
      return { text: r.text + (cov.flags.length ? COVERAGE_SKIPPED_NOTE : "") + note + slowNote + timeoutNote + envNote, isError: false };
    }
    if (name === "run_lint") {
      const checks = profile.lintCommands ?? [];
      if (!checks.length) return { text: "No lint or format checks are set up for this project.", isError: false };
      const changed = files.length ? files : gitDiffStat(cwd, profile.base).files.filter((f) => fs.existsSync(path.join(cwd, f.path))).map((f) => f.path);
      const out: string[] = [];
      let ran = 0;
      for (const raw of checks) {
        const expanded = expandCheck(raw, changed);
        // 3.3.1: the same Python as run_tests and the final checks (the branch's lockfile environment)
        const cmd = expanded ? await fillPython(expanded, cwd) : undefined;
        if (!cmd) continue;
        ran++;
        const r = await runLint(cwd, cmd, profile.timeoutMs ? { timeoutMs: profile.timeoutMs } : {});
        if (r.ok && !files.length) await rememberWholeSuite(cwd, [cmd]);   // 2.5 (B3): same command, same code = same result
        out.push(r.ok ? `${raw}: OK` : `${raw}:\n${r.text}`);
      }
      if (!ran) return { text: "No check applies to the changed files.", isError: false };
      return { text: (out.join("\n\n") + note).slice(0, TEXT_MAX * 2), isError: false };
    }
    return { text: `${name} is not a compact tool.`, isError: true };
  } catch (e: any) {
    return { text: `${name} failed: ${String(e?.message ?? e).slice(0, 300)}`, isError: true };
  }
}

/** In-process MCP server (Claude Agent SDK) with run_tests, run_lint and git_diff_stat for one agent run in `cwd`. */
export async function createCompactToolsServer(cwd: string, profile: CompactProfile): Promise<any> {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk");
  const filesArg = { files: z.array(z.string()).optional().describe("Relative paths of the files to run for (optional; default: the whole suite / the changed files)") };
  const testsArg = { ...filesArg, failed: z.boolean().optional().describe("true: re-run exactly the tests the last ci_checks found failing, in the same environment (reproduce before fixing)") };
  const wrap = (name: string) => async (args: any) => {
    const r = await runCompactTool(name, args, cwd, profile);
    return { content: [{ type: "text" as const, text: r.text }], isError: r.isError };
  };
  return createSdkMcpServer({
    name: COMPACT_SERVER, version: "1.0.0",
    tools: [
      tool("run_tests", "Run the project's tests (optionally only some test files). Returns counts and each failure with file:line and its first message lines. failed: true re-runs the last ci_checks failures.", testsArg, wrap("run_tests")),
      tool("run_lint", "Run the project's lint / format / type checks on the changed files (or the given files). Returns only the errors with file:line.", filesArg, wrap("run_lint")),
      tool("git_diff_stat", "List the files changed so far with +/- line counts.", {}, wrap("git_diff_stat"), { annotations: { readOnlyHint: true } }),
    ].map((t: any) => (t.name === "run_tests" ? { ...t, _meta: { ...(t._meta ?? {}), "anthropic/alwaysLoad": true } } : t)),
  });
}

/**
 * The failing tests / checks in a run's output, as comparable ids (test name or file:line + rule), forward slashes, no
 * timings – to tell the failures a change CAUSED from failures the base branch has too (19 Nov: WebKit sign-in tests
 * that fail on Windows but pass on CI's Linux blocked a frontend fix). Playwright: the "N failed / N timed out /
 * N interrupted" sections of its summary (flaky ones passed on retry and are not failures). Others: the parsed failures.
 * Empty when nothing could be read (then a failure is treated as caused by the change).
 */
export function failingTestIds(raw: string): string[] {
  const t = clean(raw);
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\s+\(\d+(\.\d+)?m?s\)\s*$/, "").replace(/\s+/g, " ").trim();
  const ids = new Set<string>();
  const lines = t.split(/\r?\n/);
  let inFailed = false;
  for (const l of lines) {
    const head = /^\s*\d+ (failed|flaky|passed|skipped|did not run|interrupted|timed out)\b/.exec(l);
    if (head) { inFailed = /failed|interrupted|timed out/.test(head[1]); continue; }
    if (inFailed && /^\s*\[[^\]]+\]\s*›\s*\S/.test(l)) ids.add(norm(l));
    else if (inFailed && !l.trim()) inFailed = false;
  }
  if (ids.size) return [...ids].sort();
  try {
    const c = compact(raw, 1);
    for (const f of c.failures) ids.add(norm(`${f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : ""}${f.name}`));
  } catch { /* unreadable */ }
  return [...ids].sort();
}
