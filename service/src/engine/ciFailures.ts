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
    lines.push(`## ${f.job}${f.person ? " (a person's check – reported, not fixed by the agent)" : ""}`, "", f.step < 0 ? `Checked before the CI jobs${/\s/.test(f.command) ? `: \`${f.command}\`` : ""}` : `Command (runs on the PR): \`${f.command}\``, "");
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
  // 3.4.2: every other runner family selects tests its own way – each needs every failure named in its own form
  const family = runnerFamily(cmd);
  if (family) return targetFamily(family, cmd, tests);
  // a runner whose failures name no file can't be narrowed safely
  return files.length ? add(files) : undefined;
}

type Family = "go" | "cargo" | "dotnet" | "gradle" | "maven" | "rspec" | "playwright" | "cypress";

/** The runner family of a test command (a wrapper such as make or tox has none – the caller re-runs the job). */
export function runnerFamily(cmd: string): Family | undefined {
  if (/(^|\s)go\s+test\b/.test(cmd)) return "go";
  if (/(^|\s)cargo\s+(test|nextest\s+run)\b/.test(cmd)) return "cargo";
  if (/(^|\s)dotnet\s+test\b/.test(cmd)) return "dotnet";
  if (/(^|[\s/\\])gradlew?(\.bat)?\s.*\b(test|check)\b/.test(cmd)) return "gradle";
  if (/(^|[\s/\\])mvnw?(\.cmd)?\s.*\b(test|verify)\b/.test(cmd)) return "maven";
  if (/(^|\s)(bundle exec\s+)?rspec\b/.test(cmd)) return "rspec";
  if (/(^|\s)(npx\s+|pnpm\s+(exec\s+)?|yarn\s+)?playwright\s+test\b/.test(cmd)) return "playwright";
  if (/(^|\s)(npx\s+|pnpm\s+(exec\s+)?|yarn\s+)?cypress\s+run\b/.test(cmd)) return "cypress";
  return undefined;
}

const regexEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function targetFamily(family: Family, cmd: string, tests: CiFailure["tests"]): string | undefined {
  const fit = (c: string) => (c.length <= MAX_CMD ? c : undefined);
  const ids = tests.map((t) => t.id.trim());
  switch (family) {
    case "go": {
      // "<package>::<TestName>": only the failing packages, only the failing tests ("<package>::" = the whole package)
      const parsed = ids.map((id) => /^(\S+)::(\w*)$/.exec(id));
      if (parsed.some((m) => !m)) return undefined;
      const pkgs = [...new Set(parsed.map((m) => m![1]))];
      const names = [...new Set(parsed.map((m) => m![2]).filter(Boolean))];
      const whole = parsed.some((m) => !m![2]);
      const base = cmd.replace(/\s+-run(=|\s+)\S+/g, "").replace(/(\s)\.\/(?:[\w.-]+\/)*\.\.\.(?=\s|$)/g, "$1").replace(/\s+/g, " ").trim();
      const run = !whole && names.length ? ` -run ${quoteArg(`^(${names.map(regexEscape).join("|")})$`)}` : "";
      return fit(`${base}${run} ${pkgs.map(quoteArg).join(" ")}`);
    }
    case "cargo": {
      if (ids.some((id) => !/^[\w:]+$/.test(id))) return undefined;
      return fit(/\s--(\s|$)/.test(cmd) ? `${cmd} ${ids.join(" ")}` : `${cmd} -- --exact ${ids.join(" ")}`);
    }
    case "dotnet": {
      if (ids.some((id) => !/^[\w.+`]+$/.test(id)) || /--filter\b/.test(cmd)) return undefined;
      return fit(`${cmd} --filter ${quoteArg(ids.map((i) => `FullyQualifiedName=${i.replace(/\(.*$/, "")}`).join("|"))}`);
    }
    case "gradle": {
      const parsed = ids.map((id) => /^([\w.$]+)\.(\w+)$/.exec(id));
      if (parsed.some((m) => !m)) return undefined;
      return fit(`${cmd} ${parsed.map((m) => `--tests "*${m![1].split(".").pop()}.${m![2]}"`).join(" ")}`);
    }
    case "maven": {
      const parsed = ids.map((id) => /^([\w.$]+)\.(\w+)$/.exec(id));
      if (parsed.some((m) => !m) || /-Dtest=/.test(cmd)) return undefined;
      const byCls = new Map<string, string[]>();
      for (const m of parsed) { const c = m![1].split(".").pop()!; byCls.set(c, [...(byCls.get(c) ?? []), m![2]]); }
      const sel = [...byCls.entries()].map(([c, ms]) => `${c}#${[...new Set(ms)].join("+")}`).join(",");
      return fit(`${cmd} ${quoteArg(`-Dtest=${sel}`)} -Dsurefire.failIfNoSpecifiedTests=false`);
    }
    case "rspec": case "playwright": {
      // "file:line" selects one example / test in both
      // playwright's own ids: "[project] › tests/a.spec.ts:12:5 › title"
      const pw = (id: string) => { const m = /›\s*([^\s›]+\.[cm]?[jt]sx?):(\d+)/.exec(id); return m ? `${m[1]}:${m[2]}` : undefined; };
      const locs = tests.map((t) => (/^\S+:\d+$/.test(t.id) ? t.id : pw(t.id) ?? (t.file && t.line ? `${t.file}:${t.line}` : undefined)));
      if (locs.some((l) => !l)) {
        const files = [...new Set(tests.map((t) => t.file).filter((f): f is string => !!f))];
        return files.length === 0 || tests.some((t) => !t.file) ? undefined : fit(`${cmd} ${files.map(quoteArg).join(" ")}`);
      }
      return fit(`${cmd} ${[...new Set(locs as string[])].map((l) => quoteArg(l.replace(/\\/g, "/"))).join(" ")}`);
    }
    case "cypress": {
      const files = [...new Set(tests.map((t) => t.file).filter((f): f is string => !!f))];
      if (!files.length || tests.some((t) => !t.file) || /--spec\b/.test(cmd)) return undefined;
      return fit(`${cmd} --spec ${quoteArg(files.map((f) => f.replace(/\\/g, "/")).join(","))}`);
    }
  }
}
