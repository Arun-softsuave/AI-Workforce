import { compact as compactOutput, failingTestIds } from "../agents/tools/compact.js";
import { truncate } from "../core/util.js";

/**
 * 3.3.3 (8 Dec, KAN-141): every failing CI job of one check run, not only the first. The checks used to stop at the first
 * failing job, so the 120 + 1 + 3 failures of one change surfaced one CI run at a time (6 runs of 16–90 minutes), and the
 * helpers hunted the rest folder by folder. Now every job runs, every failure is listed, and one fix round fixes them all.
 */
export interface CiFailure {
  job: string;
  /** index of the failing step in the job, and its exact command (what runs on the PR) */
  step: number;
  command: string;
  /** the compact report of this job's failure (count line + first failures) */
  text: string;
  /** every failing test: id (pytest node id, test name…), file and line when known, first error line */
  tests: { id: string; file?: string; line?: number; message?: string }[];
  /** a person's check (eval / recorded baseline) – reported, never "fixed" by the agent */
  person?: boolean;
}

/** Every failing test of a run's output, deduplicated – with file, line and the first error line where the runner says. */
export function failingTests(output: string, code = 1): CiFailure["tests"] {
  const out = new Map<string, CiFailure["tests"][number]>();
  try {
    for (const f of compactOutput(output, code).failures) {
      const id = String(f.name ?? "").trim() || `${f.file ?? "?"}:${f.line ?? ""}`;
      // a pytest node id names its test file; the parsed location may be the app file the error was raised in
      const own = /^([^\s:]+\.py)::/.exec(id)?.[1];
      if (!out.has(id)) out.set(id, { id, file: own ?? (f.file ? String(f.file).replace(/\\/g, "/") : undefined), line: f.line, message: f.message ? truncate(String(f.message).split(/\r?\n/).find((l) => l.trim()) ?? "", 300) : undefined });
    }
  } catch { /* unreadable output */ }
  if (!out.size) for (const id of failingTestIds(output)) out.set(id, { id });
  return [...out.values()];
}

/** The heading line: "3 CI jobs fail (124 failing tests): A, B, C". */
export function ciFailuresHeading(failures: CiFailure[]): string {
  const tests = failures.reduce((n, f) => n + f.tests.length, 0);
  return `${failures.length} CI job${failures.length === 1 ? "" : "s"} fail${failures.length === 1 ? "s" : ""}${tests ? ` (${tests} failing test${tests === 1 ? "" : "s"})` : ""}: ${failures.map((f) => `"${f.job}"`).join(", ")}`;
}

/**
 * The text an agent reads: every failing job with its exact command and its failures, fairly sharing `cap` characters
 * (each job gets at least its command and count). The complete list is in the file named by `fullList` when given.
 */
export function ciFailuresText(failures: CiFailure[], cap = 6000, fullList?: string): string {
  if (!failures.length) return "";
  const head = `${ciFailuresHeading(failures)}${fullList ? `\nEvery failing test, by job and file: ${fullList} (read it by section)` : ""}`;
  const share = Math.max(600, Math.floor((cap - head.length) / failures.length));
  const parts = failures.map((f) => truncate(f.text, share));
  return `${head}\n\n${parts.join("\n\n")}`;
}

/** The complete list as a document – one section per job, the tests grouped by file. */
export function ciFailuresDoc(repo: string, head: string, failures: CiFailure[]): string {
  const lines = [`# CI failures – ${repo} at ${head.slice(0, 8)}`, "", ciFailuresHeading(failures), "",
    "Fix ALL of these in one round. This list is complete: every CI job ran. Do not look for more failures by running other folders.", ""];
  for (const f of failures) {
    lines.push(`## ${f.job}${f.person ? " (a person's check – reported, not fixed by the agent)" : ""}`, "", `Command (runs on the PR): \`${f.command}\``, "");
    const byFile = new Map<string, CiFailure["tests"]>();
    for (const t of f.tests) {
      const file = t.file ?? (/^([^:\s]+\.\w+)::/.exec(t.id)?.[1]) ?? "(file not named)";
      byFile.set(file, [...(byFile.get(file) ?? []), t]);
    }
    if (!byFile.size) lines.push("```", truncate(f.text, 4000), "```", "");
    for (const [file, tests] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`### ${file} (${tests.length})`);
      for (const t of tests) lines.push(`- ${t.id}${t.line ? ` (line ${t.line})` : ""}${t.message ? ` – ${t.message}` : ""}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

/** Windows cmd.exe stops at 8191 characters – stay well under it. */
const MAX_CMD = 7000;
const quoteArg = (a: string) => (/[\s"'&|<>^()[\]]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/**
 * The job's own command, run only on the tests that failed: pytest gets the node ids (or their files when the ids are
 * too long for one command line), other runners get the failing test files (`npm …` gets them after `--`). Undefined when
 * the failures can't be targeted – the caller then runs the whole job.
 */
export function failedOnlyCommand(command: string, tests: CiFailure["tests"]): string | undefined {
  if (!tests.length) return undefined;
  const cmd = command.trim();
  const isPytest = /(^|[\s/\\"])(py\.test|pytest)(\.exe)?["]?(\s|$)/i.test(cmd) || /-m\s+pytest\b/.test(cmd);
  const files = [...new Set(tests.map((t) => (t.file ?? (/^([^:\s]+\.\w+)::/.exec(t.id)?.[1]) ?? /›\s*([^\s›:]+\.(?:spec|test)\.[cm]?[jt]sx?)/.exec(t.id)?.[1])).filter((f): f is string => !!f && !/^\(/.test(f)))];
  const add = (args: string[]) => {
    const sep = !isPytest && /^(npm|pnpm|yarn|bun)\s+(run\s+)?\S+/.test(cmd) && !/\s--(\s|$)/.test(cmd) ? " --" : "";
    const c = `${cmd}${sep} ${args.map(quoteArg).join(" ")}`;
    return c.length <= MAX_CMD ? c : undefined;
  };
  if (isPytest) {
    const ids = tests.map((t) => t.id).filter((id) => /^[^\s:]+\.py::\S/.test(id.replace(/\\/g, "/")));
    if (ids.length === tests.length) { const c = add(ids.map((i) => i.replace(/\\/g, "/"))); if (c) return c; }
    return files.length ? add(files) : undefined;
  }
  // a runner whose failures name no file can't be narrowed safely
  return files.length ? add(files) : undefined;
}
