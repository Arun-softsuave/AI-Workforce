import path from "node:path";
import fs from "node:fs";
import { v310On } from "../core/config.js";
import { isProtectedBranch, cleanBranch } from "../policy/gate.js";
import { attributionHits } from "../core/attribution.js";

/**
 * Hard rules for the Ticket Lead session, enforced in a PreToolUse hook (the model cannot talk its way past them):
 * no push / gh / merge / publish, no attributed commits, no checkout of a protected branch, and file edits only inside
 * the ticket's worktrees. A deny carries a one-line reason the model can act on.
 */
import { efficiencyGuard, type EfficiencyCtx, type HookMeta } from "./efficiencyGuard.js";

export interface LeadGuardCtx { worktrees: string[]; protectedBranches?: string[]; /** 2.6.7: whole-suite runs only through ci_checks */ wholeSuiteGuard?: boolean;
  /** 3.2: the token rules (settings.efficiency) – absent = off */ efficiency?: EfficiencyCtx;
  /** 3.3.3: the worktrees a ci_checks run is checking right now – no edit or commit there until it ends */ ciBusy?: () => string[];
  /** 3.8: the ticket's task / item ids and the current phase, for the context audit (skills, sources, compactions) */
  taskId?: string; itemId?: string; phase?: () => string;
  /** 3.8 (B2): the state that must survive a compaction, rebuilt from the stores after it */
  afterCompact?: () => string | Promise<string>;
  /** 3.8 (D2): a Mechanic session – may repair the environment, never read secrets or change repo code */
  mechanic?: boolean }
export type GuardResult = { allow: true } | { allow: false; reason: string };

export const DEFAULT_PROTECTED = ["main", "master", "dev", "develop"];

const ALLOW: GuardResult = { allow: true };
const deny = (reason: string): GuardResult => ({ allow: false, reason });

// ------------------------------------------------------------------ shell parsing (small, quote-aware)

/** Splits a command line into segments (on &&, ||, ;, |, &, newlines outside quotes), each a list of words. */
export function shellSegments(cmd: string): string[][] {
  const segs: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let has = false;
  let q: '"' | "'" | null = null;
  const endWord = () => { if (has) words.push(cur); cur = ""; has = false; };
  const endSeg = () => { endWord(); if (words.length) segs.push(words); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === "\\" && i + 1 < cmd.length && cmd[i + 1] !== "\n") { cur += cmd[++i]; has = true; continue; }
    if (c === "\\" && cmd[i + 1] === "\n") { i++; continue; }      // line continuation
    if (c === "\n" || c === ";" || c === "|" || c === "&") { endSeg(); continue; }
    if (c === " " || c === "\t" || c === "\r") { endWord(); continue; }
    cur += c; has = true;
  }
  endSeg();
  return segs;
}

/** Drops leading VAR=value assignments and wrappers (sudo, env, command, time). */
function stripPrefix(words: string[]): string[] {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || /^(sudo|env|command|time|exec|nohup)$/.test(words[i]))) i++;
  return words.slice(i);
}

/** git's subcommand and its arguments, skipping global options like -C <dir> / -c k=v / --no-pager. */
function gitSub(words: string[]): { sub: string; args: string[] } | undefined {
  if (!words.length || !/^git(\.exe)?$/i.test(path.basename(words[0]))) return undefined;
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) {
    if (/^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(words[i])) i += 2;
    else i++;
  }
  return i < words.length ? { sub: words[i], args: words.slice(i + 1) } : undefined;
}

/** The commit message arguments: -m <msg>, -m<msg>, --message <msg>, --message=<msg>. */
function commitMessages(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-m" || a === "--message") { if (i + 1 < args.length) out.push(args[++i]); }
    else if (a.startsWith("--message=")) out.push(a.slice(10));
    else if (/^-[a-zA-Z]*m./.test(a) && !a.startsWith("--")) out.push(a.slice(a.indexOf("m") + 1));
    else if (/^-[a-zA-Z]*m$/.test(a) && i + 1 < args.length) out.push(args[++i]);   // -am "msg"
  }
  return out;
}

function protectedList(ctx: LeadGuardCtx): Set<string> {
  return new Set((ctx.protectedBranches ?? DEFAULT_PROTECTED).map((b) => cleanBranch(b).toLowerCase()));
}

function isProtected(branch: string, ctx: LeadGuardCtx): boolean {
  const b = cleanBranch(branch);
  return !!b && (protectedList(ctx).has(b.toLowerCase()) || isProtectedBranch(b));
}

/** The branch a checkout / switch moves to (undefined for file checkouts and when there is none). */
function checkoutTarget(args: string[]): string | undefined {
  if (args.includes("--")) return undefined;                       // git checkout -- <file>
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-[bBcC]$/.test(a) || a === "--orphan") return args[i + 1]; // new branch name
    if (a.startsWith("-")) continue;
    return a;
  }
  return undefined;
}

function checkSegment(words0: string[], ctx: LeadGuardCtx): GuardResult {
  const words = stripPrefix(words0);
  if (!words.length) return ALLOW;
  const cmd = path.basename(words[0]).toLowerCase().replace(/\.(exe|cmd)$/, "");
  if (cmd === "gh") return deny("gh commands are not allowed: the service creates PRs and talks to GitHub itself – call finish when the work is done.");
  if (/^(npm|pnpm|yarn|bun)$/.test(cmd) && words.slice(1).includes("publish")) return deny("Publishing packages is not allowed.");
  const g = gitSub(words);
  if (!g) return ALLOW;
  const { sub, args } = g;
  if (sub === "push") return deny("git push is not allowed: commit locally and call finish – the service pushes after approval.");
  if (sub === "merge") {
    // 23 Nov: bringing the base (or the PR head) INTO the ticket's own branch is how a published branch is updated
    // without a force-push – allowed. The lead can never be on a protected branch (checkout is refused), so a merge
    // here never lands in dev/main. Merging a LOCAL branch in, or anything without a remote-tracking source, stays refused.
    const flags = args.filter((a) => a.startsWith("-"));
    if (flags.some((f) => f === "--abort" || f === "--continue" || f === "--quit")) return ALLOW;
    const sources = args.filter((a, i) => !a.startsWith("-") && !/^(-m|--message|-F|--file|-s|--strategy|-X|--strategy-option)$/.test(args[i - 1] ?? ""));
    if (sources.length && sources.every((s) => /^(origin\/|refs\/remotes\/origin\/|FETCH_HEAD$)/.test(s))) return ALLOW;
    return deny("Only update your own branch from the remote: git fetch origin, then git merge origin/<base> (or origin/<your PR branch>). Merging other local branches is not allowed – merging into the team's branches is the team's job.");
  }
  if (sub === "pull" && !args.some((a) => a === "--rebase" || a === "-r" || a.startsWith("--rebase="))) return deny("git pull (a merge) is not allowed – use git fetch + git rebase origin/<base>.");
  if (sub === "checkout" || sub === "switch") {
    const target = checkoutTarget(args);
    if (target && isProtected(target, ctx)) return deny(`Do not check out ${cleanBranch(target)}: it is a protected branch – stay on the ticket branch (read other branches with git show / git diff origin/${cleanBranch(target)}).`);
  }
  if (sub === "commit") {
    const hits = commitMessages(args).flatMap((m) => attributionHits(m));
    if (hits.length) return deny(`The commit message mentions AI / tool attribution (${hits.slice(0, 2).join(", ")}): remove it and commit again.`);
  }
  return ALLOW;
}

// ------------------------------------------------------------------ 2.6.7: the whole suite runs once, through ci_checks

/** pytest options that take a value (the value is not a test path). */
const PYTEST_VALUE_FLAGS = new Set(["-n", "--numprocesses", "-k", "-m", "-p", "-c", "-o", "-W", "--rootdir", "--maxfail", "--tb", "--ignore", "--ignore-glob", "--deselect", "--durations", "--timeout", "--confcutdir", "--basetemp", "--junitxml", "--junit-xml", "--cov-report", "--cov-config", "--log-level", "-r", "--dist", "--import-mode", "--override-ini", "--cov-fail-under"]);
const JS_VALUE_FLAGS = new Set(["-t", "--testNamePattern", "--maxWorkers", "--max-workers", "--project", "--config", "-c", "--reporter", "--shard", "--workers", "-j", "--grep", "-g", "--retries", "--timeout", "--environment", "--dir", "--root", "--mode", "--outputFile", "--testTimeout", "--pool"]);
/** A runner's own "only some tests" flags: a run with one of them is targeted, whatever paths it names. */
const TARGETED_FLAGS = /^(-k|--lf|--last-failed|--sw|--stepwise|--ff|-t|--testNamePattern|--grep|-g|--changed|--related|--onlyChanged|--findRelatedTests|--only-failures)$/;
/** A folder that is the whole suite (the repository root or its top test folder). */
const ROOT_TEST_DIR = /^(\.\/?|tests?\/?|\.\/tests?\/?|src\/?|e2e\/?|__tests__\/?|spec\/?)$/i;

function positionals(args: string[], valueFlags: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    if (a.startsWith("-")) { if (!a.includes("=") && valueFlags.has(a)) i++; continue; }
    out.push(a);
  }
  return out;
}

/** Positional targets → the whole suite? No target, the top test folder, a generated list ($(…)), or 2+ folders. */
function wholeTargets(pos: string[], raw: string): boolean {
  if (/\$\(|`/.test(raw)) return true;
  if (!pos.length) return true;
  if (pos.some((p) => ROOT_TEST_DIR.test(p))) return true;
  const folders = pos.filter((p) => !/\.[A-Za-z0-9]{1,5}$/.test(p.replace(/::.*$/, "")) && !p.includes("::"));
  return folders.length >= 2;
}

/**
 * The reason a shell segment starts a WHOLE test suite, a coverage run or the whole e2e suite, or "" (targeted runs, lint,
 * types and builds pass). Exported for tests. 26 Nov (KAN-90): helpers and the lead started the whole backend suite 7
 * times (killed, backgrounded, duplicated) – only 1 finished, and none of it counted for the final check.
 */
export function wholeSuiteRun(words0: string[]): string {
  let w = stripPrefix(words0);
  if (w[0] === "timeout" ) w = stripPrefix(w.slice(w[1] && /^\d/.test(w[1]) ? 2 : 1));
  if (!w.length) return "";
  const raw = w.join(" ");
  const base = (s: string) => path.basename(s).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  // python -m pytest / uv run pytest / poetry run pytest / pytest
  const pyAt = w.findIndex((x, i) => base(x) === "pytest" || base(x) === "py.test" || (x === "pytest" && w[i - 1] === "-m"));
  if (pyAt >= 0) {
    const args = w.slice(pyAt + 1);
    if (args.some((a) => TARGETED_FLAGS.test(a.split("=")[0]))) return "";
    const pos = positionals(args, PYTEST_VALUE_FLAGS);
    if (args.some((a) => /^--cov(=|$)/.test(a)) && pos.every((p) => !/\.py(::|$)/.test(p))) return "a coverage run of the suite";
    return wholeTargets(pos, raw) ? "the whole test suite" : "";
  }
  const c = base(w[0]);
  // npm / pnpm / yarn / bun test scripts: `npm test`, `npm run test:coverage`, `yarn e2e` – targeted only with files after --
  if (/^(npm|pnpm|yarn|bun)$/.test(c)) {
    let i = 1;
    if (["run", "run-script"].includes(w[1])) i = 2;
    const script = w[i] ?? "";
    if (!/^(test|tests|e2e|coverage)([:_-].*)?$|^(test|e2e)$|^t$/.test(script) && !(c === "npm" && w[1] === "t")) return "";
    if (/lint|type|format|unit:changed/.test(script)) return "";
    const dd = w.indexOf("--");
    const after = dd >= 0 ? w.slice(dd + 1) : (c !== "npm" ? w.slice(i + 1) : []);
    if (after.some((a) => TARGETED_FLAGS.test(a.split("=")[0]))) return "";
    if (/coverage/.test(script)) return "a coverage run of the suite";
    return wholeTargets(positionals(after, JS_VALUE_FLAGS), "") ? (/e2e/.test(script) ? "the whole e2e suite" : "the whole test suite") : "";
  }
  // npx / pnpm exec / bunx vitest | jest | playwright test
  const runnerAt = w.findIndex((x) => ["vitest", "jest", "playwright", "cypress"].includes(base(x)));
  if (runnerAt >= 0) {
    const r = base(w[runnerAt]);
    let args = w.slice(runnerAt + 1);
    if (r === "playwright") { if (args[0] !== "test") return ""; args = args.slice(1); }
    if (r === "cypress") { if (args[0] !== "run") return ""; args = args.slice(1); }
    if (r === "vitest" && ["run", "watch", "related"].includes(args[0])) { if (args[0] === "related") return ""; args = args.slice(1); }
    if (args.some((a) => TARGETED_FLAGS.test(a.split("=")[0]) || a === "--spec")) return "";
    if (args.some((a) => /^--coverage(=|$)/.test(a))) return "a coverage run of the suite";
    return wholeTargets(positionals(args, JS_VALUE_FLAGS), raw) ? (r === "playwright" || r === "cypress" ? "the whole e2e suite" : "the whole test suite") : "";
  }
  if (c === "go" && w[1] === "test") {
    const args = w.slice(2);
    if (args.includes("-run")) return "";
    const pos = positionals(args, new Set(["-count", "-timeout", "-p", "-tags"]));
    return !pos.length || pos.some((a) => a.endsWith("/...")) ? "the whole test suite" : "";
  }
  if (c === "cargo" && w[1] === "test") return w.slice(2).some((a) => !a.startsWith("-")) ? "" : "the whole test suite";
  // 3.6.0-A (gap 19): the other common runners – whole suite unless the command names files / tests / a filter
  const rest = (from: number) => w.slice(from);
  const named = (args: string[]) => args.some((a) => !a.startsWith("-") && !/^[A-Z_]+=$/.test(a));
  if (c === "make" && /^(test|tests|check|unit|unittest|test-all|testall|ci)$/.test(w[1] ?? "")) return rest(2).some((a) => /^(TEST|TESTS|FILE|FILES|K|ARGS|PYTEST_ARGS)=./i.test(a)) ? "" : "the whole test suite";
  if (c === "tox" || c === "nox") { const dd = w.indexOf("--"); return dd >= 0 && named(w.slice(dd + 1)) ? "" : "the whole test suite"; }
  const pyIdx = w.findIndex((x) => base(x) === "manage.py");
  if (pyIdx >= 0 && w[pyIdx + 1] === "test") return named(rest(pyIdx + 2)) ? "" : "the whole test suite";
  if ((c === "mvn" || c === "mvnw" || c === "./mvnw") && w.some((a) => /^(test|verify)$/.test(a))) return w.some((a) => /^-Dtest=|^-Dit\.test=/.test(a)) ? "" : "the whole test suite";
  if ((c === "gradle" || c === "gradlew") && w.some((a) => /(^|:)(test|check)$/.test(a))) return w.includes("--tests") ? "" : "the whole test suite";
  if (c === "dotnet" && w[1] === "test") return w.includes("--filter") ? "" : "the whole test suite";
  const rspecAt = w.findIndex((x) => base(x) === "rspec");
  if (rspecAt >= 0) return named(rest(rspecAt + 1)) || w.includes("-e") ? "" : "the whole test suite";
  const phpAt = w.findIndex((x) => base(x) === "phpunit" || base(x) === "pest");
  if (phpAt >= 0) return named(rest(phpAt + 1)) || w.includes("--filter") ? "" : "the whole test suite";
  return "";
}

/** The deny text for a whole-suite run (the lead has ci_checks; a helper hands back to the lead). */
const WHOLE_SUITE_DENY = (what: string) => `Not allowed: this runs ${what}. The whole suite, coverage and the whole e2e suite run on GitHub's CI after the PR (the lead's ci_checks runs the quick checks here: lint / format / types, the change's tests and the guard tests). Run only the tests of the files you changed here (name the files, or -k). A helper: report to the lead that the change is ready for ci_checks.`;

/** 3.3.3: git commands that change the files or the commit a running ci_checks is checking. */
const CHANGES_CHECKOUT = new Set(["commit", "add", "rm", "mv", "checkout", "switch", "reset", "stash", "merge", "rebase", "restore", "cherry-pick", "revert", "am", "apply", "pull", "clean"]);
const BUSY_DENY = (wts: string[]) => `ci_checks is running on ${wts.join(", ")} right now: do not edit or commit there until its result arrives (a change now would make the result describe code that no longer exists). Work in the other repository, or on the review or the design document, meanwhile.`;
const pathForms = (p: string) => { const f = p.replace(/\\/g, "/").toLowerCase(); const m = /^([a-z]):\/(.*)$/.exec(f); return m ? [f, `/${m[1]}/${m[2]}`] : [f]; };
/** The busy worktrees a shell command may touch: those it names, or – naming no worktree of the ticket – the first (the session's folder). */
export function busyTouched(command: string, worktrees: string[], busy: string[]): string[] {
  if (!busy.length) return [];
  const c = command.replace(/\\/g, "/").toLowerCase();
  const named = worktrees.filter((w) => pathForms(w).some((f) => c.includes(f)));
  const touched = named.length ? named : worktrees.slice(0, 1);
  const b = new Set(busy.map((w) => pathForms(w)[0]));
  return touched.filter((w) => b.has(pathForms(w)[0]));
}

function checkBash(command: string, ctx: LeadGuardCtx): GuardResult {
  if (/\b(curl|wget|iwr|invoke-webrequest)\b[^\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(curl|wget|iwr|invoke-webrequest)\b[^\n]*\|\s*(iex|invoke-expression)\b/i.test(command))
    return deny("Piping a download into a shell is not allowed.");
  const segs = shellSegments(command);
  const busy = ctx.ciBusy?.() ?? [];
  if (busy.length && segs.some((s) => { const g = gitSub(stripPrefix(s)); return !!g && CHANGES_CHECKOUT.has(g.sub); })) {
    const hit = busyTouched(command, ctx.worktrees ?? [], busy);
    if (hit.length) return deny(BUSY_DENY(hit));
  }
  for (const s of segs) {
    const r = checkSegment(s, ctx);
    if (!r.allow) return r;
    if (ctx.wholeSuiteGuard) { const what = wholeSuiteRun(s); if (what) return deny(WHOLE_SUITE_DENY(what)); }
  }
  // a commit message from a heredoc (git commit -F - <<EOF … EOF) is not in the -m args: check the whole command
  if (/<</.test(command) && segs.some((s) => gitSub(stripPrefix(s))?.sub === "commit")) {
    const hits = attributionHits(command);
    if (hits.length) return deny(`The commit message mentions AI / tool attribution (${hits.slice(0, 2).join(", ")}): remove it and commit again.`);
  }
  return ALLOW;
}

// ------------------------------------------------------------------ file writes

const winLike = process.platform === "win32";
const norm = (p: string) => { const r = path.resolve(p.replace(/[\\/]+/g, path.sep)); return winLike ? r.toLowerCase() : r; };

/** True when `file` is inside one of the worktrees (relative paths resolve against the first worktree). */
export function insideWorktrees(file: string, worktrees: string[]): boolean {
  if (!file || !worktrees.length) return false;
  const abs = norm(path.isAbsolute(file) ? file : path.join(worktrees[0], file));
  return worktrees.some((w) => {
    const rel = path.relative(norm(w), abs);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function writtenText(toolName: string, input: any): string {
  if (toolName === "Write") return String(input?.content ?? "");
  if (toolName === "Edit") return String(input?.new_string ?? "");
  if (toolName === "MultiEdit") return (Array.isArray(input?.edits) ? input.edits : []).map((e: any) => String(e?.new_string ?? "")).join("\n");
  if (toolName === "NotebookEdit") return String(input?.new_source ?? "");
  return "";
}

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

// ------------------------------------------------------------------ the guard

export function leadGuard(toolName: string, input: any, ctx: LeadGuardCtx, meta: HookMeta = {}): GuardResult {
  const safety = safetyGuard(toolName, input, ctx);
  if (!safety.allow || !ctx.efficiency) return safety;
  // 3.2: the token rules come after the safety rules (a call refused for safety says so, not "use run_tests")
  const segs = toolName === "Bash" ? shellSegments(String(input?.command ?? "")) : [];
  const eff = efficiencyGuard(toolName, input, meta, ctx.efficiency, segs);
  return eff.allow ? ALLOW : deny(eff.reason);
}

/** The safety rules (push, merge, protected branches, attribution, writes outside the worktrees, whole-suite runs). */
function safetyGuard(toolName: string, input: any, ctx: LeadGuardCtx): GuardResult {
  const sec = secretGuard(toolName, input, ctx);
  if (!sec.allow) return sec;
  if (toolName === "Bash") return checkBash(String(input?.command ?? ""), ctx);
  // the compact run_tests tool with no files runs the project's whole test command
  if (ctx.wholeSuiteGuard && /__run_tests$/.test(toolName) && !(Array.isArray(input?.files) && input.files.length)) return deny(WHOLE_SUITE_DENY("the whole test suite"));
  if (WRITE_TOOLS.has(toolName)) {
    const file = String(input?.file_path ?? input?.notebook_path ?? "");
    if (!insideWorktrees(file, ctx.worktrees ?? []))
      return deny(`${file || "That file"} is outside the ticket's worktree${(ctx.worktrees ?? []).length > 1 ? "s" : ""} (${(ctx.worktrees ?? []).join(", ") || "none"}) – only change files there.`);
    const busy = ctx.ciBusy?.() ?? [];
    // a relative path is in the first worktree (as insideWorktrees reads it)
    const abs = path.isAbsolute(file) ? file : path.join((ctx.worktrees ?? [])[0] ?? "", file);
    const inBusy = busy.filter((w) => insideWorktrees(abs, [w]));
    if (inBusy.length) return deny(BUSY_DENY(inBusy));
    const hits = attributionHits(writtenText(toolName, input));
    if (hits.length) return deny(`The text mentions AI / tool attribution (${hits.slice(0, 2).join(", ")}): write it without that.`);
  }
  return ALLOW;
}

// ------------------------------------------------------------------ 3.8: secrets and the Mechanic's limits

/** A .env-style secrets file (values are never read: names only, through the doctor). */
export const SECRET_FILE = /(^|[\\/])\.env(\.[A-Za-z0-9_-]+)?$|(^|[\\/])(credentials|secrets?)\.(json|ya?ml|toml)$|\.(pem|key|p12|pfx)$/i;
const READ_SECRET_CMD = /\b(cat|type|get-content|gc|more|less|head|tail|bat|nl|strings|sed|awk|grep|rg|findstr|select-string|xxd|od)\b[^\n|;&]*(^|[\s\\/'"])\.env(\.[A-Za-z0-9_-]+)?(\s|$|['"])/i;

/**
 * 3.8 (D2): a Mechanic session repairs the environment – it never reads secret values and never changes the repository's
 * code. Every session: reading a .env file's values is refused (the names come from the doctor).
 */
export function secretGuard(toolName: string, input: any, ctx: LeadGuardCtx): GuardResult {
  if (!ctx.mechanic) return ALLOW;
  const file = String(input?.file_path ?? input?.notebook_path ?? input?.path ?? "");
  if ((toolName === "Read" || toolName === "Grep") && SECRET_FILE.test(file)) return deny("Secret files are not read (values stay private): use the doctor's list of needed key NAMES, and ask the user for a value only through ask_user if it is missing.");
  if (toolName === "Bash" && READ_SECRET_CMD.test(String(input?.command ?? ""))) return deny("Secret files are not read (values stay private): check key NAMES only, e.g. grep -c '^NAME=' is not allowed either – use the doctor's report.");
  if (WRITE_TOOLS.has(toolName)) {
    if (SECRET_FILE.test(file)) return deny("The Mechanic never edits secret files: ask the user (ask_user) for a missing value.");
    if (!/(^|[\\/])(\.venv[^\\/]*|venv|node_modules|\.ai-workforce|\.aiw[^\\/]*|\.cache|tmp|temp)([\\/]|$)/i.test(mechanicRel(file, ctx.worktrees ?? []))) return deny("The Mechanic repairs the environment only – it does not change the repository's code or config. Report what the code needs instead.");
  }
  if (toolName === "Bash" && /\bgit\s+(commit|push|checkout\s+--|reset|clean|stash|rebase|merge)\b/i.test(String(input?.command ?? ""))) return deny("The Mechanic does not change the repository (no commit, reset, clean or checkout of files).");
  return ALLOW;
}

/** 3.8 (A2): the source a tool call reads ("file:<path>" for instruction files), or undefined. */
export function sourceOfCall(toolName: string, input: any): string | undefined {
  if (toolName === "Read") {
    const f = String(input?.file_path ?? "");
    if (/(^|[\\/])(CLAUDE|AGENTS)\.md$/i.test(f)) return `file:${f.replace(/\\/g, "/").toLowerCase()}`;
  }
  return undefined;
}

/** The SDK `hooks` option for the lead session: PreToolUse enforces leadGuard, PostToolUse reports each tool call. */
/**
 * 2.6.6: one activity line for a finished tool call – what ran and how it ended (exit code, test counts, the first line
 * of an error), so "what is it doing?" can be answered from facts, not from "Running …".
 */
export function activityLine(tool: string, input: any, response?: any): string {
  const what = typeof input?.file_path === "string" ? input.file_path : typeof input?.command === "string" ? String(input.command).replace(/\s+/g, " ").slice(0, 80) : "";
  const out = typeof response === "string" ? response : response == null ? "" : JSON.stringify(response);
  // JUnit-style summary in any order: tests="337" … failures="0"
  const nTests = /\btests="?(\d+)/i.exec(out)?.[1];
  const nFailed = /\b(?:failures|failed)="?(\d+)/i.exec(out)?.[1];
  const counts = nTests !== undefined && nFailed !== undefined ? [ "", nTests, "", nFailed ] : undefined;
  const pytest = /(\d+) passed(?:, (\d+) failed)?/i.exec(out) ?? undefined;
  const exit = /exit[=: ]+(\d+)/i.exec(out)?.[1] ?? (typeof response === "object" && response && "exitCode" in response ? String((response as any).exitCode) : undefined);
  const bg = /moved to the background|running in background/i.test(out) ? "moved to the background" : "";
  const result = counts ? `${counts[1]} tests, ${counts[3]} failed`
    : pytest ? `${pytest[1]} passed${pytest[2] ? `, ${pytest[2]} failed` : ""}`
    : bg || (exit !== undefined ? `exit ${exit}` : /\b(error|failed|traceback)\b/i.test(out) ? `error: ${out.split(/\r?\n/).find((l) => /error|failed|traceback/i.test(l))?.slice(0, 80) ?? ""}` : "");
  return `${tool} ${what}`.trim() + (result ? ` → ${result}` : "");
}

export function leadHooks(ctx: LeadGuardCtx, onToolUse?: (toolName: string, input: any, response?: any, agent?: string) => void): any {
  const pre = async (input: any) => {
    let r: GuardResult;
    try { r = leadGuard(String(input?.tool_name ?? ""), input?.tool_input ?? {}, ctx, { agentId: input?.agent_id ? String(input.agent_id) : undefined, transcriptPath: input?.transcript_path ? String(input.transcript_path) : undefined }); }
    catch (e: any) { r = deny(`The tool call could not be checked (${String(e?.message ?? e).slice(0, 120)}).`); }
    if (r.allow) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: r.reason } };
  };
  const post = async (input: any) => {
    try { recordAudit(ctx, String(input?.tool_name ?? ""), input?.tool_input ?? {}, input?.agent_id ? String(input?.agent_type ?? "helper") : undefined); } catch { /* the audit never breaks a run */ }
    try { onToolUse?.(String(input?.tool_name ?? ""), input?.tool_input ?? {}, input?.tool_response, input?.agent_id ? String(input?.agent_type ?? "helper") : undefined); } catch { /* reporting never breaks the run */ }
    // 3.8 (B4): a helper's report that is too long is kept in a file; the lead gets its start and the path
    try {
      const tool = String(input?.tool_name ?? "");
      if (ctx.taskId && (tool === "Task" || tool === "Agent")) {
        // 3.10: a helper sent to the background reports later, past this hook – its report is held short when it stops
        const id = /agent_?id["':\s]+([\w-]{6,})/i.exec(responseText(input?.tool_response) + JSON.stringify(input?.tool_response ?? "").slice(0, 2000))?.[1];
        if (input?.tool_input?.run_in_background && id) background.add(id);
        const out = await capHelperReport(ctx.taskId, String(input?.tool_input?.subagent_type ?? input?.tool_input?.description ?? "helper"), input?.tool_response);
        if (out) return { hookSpecificOutput: { hookEventName: "PostToolUse" as const, updatedToolOutput: out } };
      }
    } catch { /* keep the original report */ }
    return {};
  };
  // 2.6.5 (R9): a call Claude Code CANCELLED (after a long command went to the background) comes back worded like a
  // person's refusal. Right after the failure the agent is told what it really was; and a helper or the lead that
  // stops "because the user declined" is sent straight back to work instead of waiting for the next nudge.
  // 3.10: "stopping, as the user asked" is only a misreading when a call really was cancelled in this turn – a session
  // that stops because the owner said so stays stopped
  const cancelled = new Set<string>();
  const background = new Set<string>();
  const longReport = async (input: any) => {
    const id = String(input?.agent_id ?? "");
    if (!v310On("toolMenu") || !ctx.taskId || !background.has(id) || input?.stop_hook_active) return undefined;
    background.delete(id);
    const cut = await capHelperReport(ctx.taskId, String(input?.agent_type ?? "helper"), String(input?.last_assistant_message ?? ""));
    const file = cut && /The full report is in (.+?) – Read/.exec(cut)?.[1];
    return file ? { decision: "block" as const, reason: `Your full report is saved in ${file}. Reply once more with a summary of at most 1,500 tokens (result, file:line, tests run, what is open) and that path – nothing else, no more tool calls.` } : undefined;
  };
  const failed = async (input: any) => {
    if (!isCancelledCall(input?.error)) return {};
    cancelled.add(input?.agent_id ? String(input.agent_id) : "lead");
    return { hookSpecificOutput: { hookEventName: "PostToolUseFailure" as const, additionalContext: CANCELLED_CONTEXT } };
  };
  const stop = async (input: any) => {
    try { const long = await longReport(input); if (long) return long; } catch { /* the report goes as it is */ }
    if (input?.stop_hook_active || !stoppedForCancel(input?.last_assistant_message)) return {};
    if (v310On("control")) {
      // a helper answers for its own calls; the lead also for its helpers' (it reports "the builder's run was declined")
      const own = input?.agent_id ? String(input.agent_id) : undefined;
      const seen = (own ? cancelled.has(own) || cancelled.has("lead") : cancelled.size > 0) || isCancelledCall(input?.last_assistant_message)
        || cancelledInTranscript(String(input?.agent_transcript_path ?? input?.transcript_path ?? ""));
      if (!seen) return {};
    }
    return { decision: "block" as const, reason: CONTINUE_AFTER_CANCEL };
  };
  // 3.8 (B2): a compaction is recorded, and right after it the state that must survive is given back from the stores
  // (ticket map, decisions, open findings, accepted failures, current step, files changed, last test result)
  const preCompact = async (input: any) => {
    try { if (ctx.taskId) (await import("../engine/sessionEvents.js")).recordEvent(ctx.taskId, "compacted", { phase: ctx.phase?.(), detail: String(input?.trigger ?? "") }); } catch { /* ignore */ }
    return {};
  };
  const sessionStart = async (input: any) => {
    if (input?.source !== "compact" || !ctx.afterCompact) return {};
    let text = "";
    try { text = await ctx.afterCompact(); } catch { text = ""; }
    return text ? { hookSpecificOutput: { hookEventName: "SessionStart" as const, additionalContext: text } } : {};
  };
  const v38 = !!ctx.taskId;
  // a new message starts a new turn: what was cancelled before no longer explains a stop
  const newTurn = async () => { cancelled.clear(); return {}; };
  return {
    UserPromptSubmit: [{ hooks: [newTurn] }],
    ...(v38 ? { PreCompact: [{ hooks: [preCompact] }], SessionStart: [{ hooks: [sessionStart] }] } : {}),
    PreToolUse: [{ hooks: [pre], onFailure: "block" as const }],
    PostToolUse: [{ hooks: [post] }],
    PostToolUseFailure: [{ hooks: [failed] }],
    SubagentStop: [{ hooks: [stop] }],
    Stop: [{ hooks: [stop] }],
  };
}

/** The text of a tool response (string, content blocks or an object). */
export function responseText(r: any): string {
  if (typeof r === "string") return r;
  if (Array.isArray(r)) return r.map((x) => (typeof x === "string" ? x : x?.text ?? "")).join("\n");
  if (r && Array.isArray(r.content)) return responseText(r.content);
  return r == null ? "" : JSON.stringify(r);
}

/**
 * 3.8 (B4): a helper report over HELPER_REPORT_MAX tokens is stored under the ticket's folder; the lead gets the first
 * part and the path (it reads the rest only if it needs it). Returns the replacement text, or undefined (keep it).
 */
export async function capHelperReport(taskId: string, helper: string, response: any, maxTokens = 3000): Promise<string | undefined> {
  const E = await import("../engine/sessionEvents.js");
  const text = responseText(response);
  const tokens = E.estTokens(text);
  const { v38On } = await import("../core/config.js");
  if (!v38On("helperReports") || tokens <= maxTokens) { if (text) E.recordEvent(taskId, "helper_report", { ref: helper, tokens }); return undefined; }
  const fs = await import("node:fs"); const p = await import("node:path");
  const { paths } = await import("../core/paths.js");
  const dir = p.join(paths.home(), "items", taskId, "context", "reports");
  fs.mkdirSync(dir, { recursive: true });
  const file = p.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${helper.replace(/[^a-z0-9-]/gi, "_").slice(0, 40)}.md`);
  fs.writeFileSync(file, text);
  E.recordEvent(taskId, "helper_report", { ref: helper, tokens, detail: file });
  const head = text.slice(0, maxTokens * 2);
  return `${head}\n\n[The helper's report was long (~${tokens} tokens). The full report is in ${file} – Read it only for the details you need.]`;
}

/** 3.8 (A1, A2, A3): a finished tool call that loads a skill or reads a required source goes into the context audit. */
function recordAudit(ctx: LeadGuardCtx, tool: string, input: any, agent?: string): void {
  if (!ctx.taskId) return;
  void import("../engine/sessionEvents.js").then((E) => {
    const phase = ctx.phase?.();
    if (tool === "Skill") { const name = String(input?.skill ?? input?.command ?? input?.name ?? ""); if (name) E.recordEvent(ctx.taskId!, "skill_loaded", { ref: E.normSkill(name), phase, detail: agent }); return; }
    const src = sourceOfCall(tool, input);
    if (src) E.recordEvent(ctx.taskId!, "source_read", { ref: src, phase, detail: agent });
    // 3.9 (T5/T6): opening one of the owner's Teams inputs (a file, a file in a given folder, a link) counts as read
    else void import("../engine/userInputs.js").then((UI) => { const r = UI.inputReadRef(ctx.taskId, tool, input); if (r) E.recordEvent(ctx.taskId!, "source_read", { ref: r, phase, detail: agent }); }).catch(() => undefined);
  }).catch(() => undefined);
}

/** The runtime's wording for a call it cancelled (the same text as a person's refusal in an interactive session). */
export const CANCELLED_CALL = /The user doesn't want to take this action right now|STOP what you are doing and wait for the user/i;
export const isCancelledCall = (text: unknown): boolean => CANCELLED_CALL.test(String(text ?? ""));
export const CANCELLED_CONTEXT = "That call was CANCELLED by the runtime (usually right after a long command was moved to the background) – nobody refused it; this session runs unattended and the owner answers only through ask_user / Teams (R9). Run the call again and carry on.";
export const CONTINUE_AFTER_CANCEL = "Nobody asked you to stop (R9): the \"declined\" call was cancelled by the runtime, not by the user. Run that call again and continue your brief; report back only when it is done or you truly need a decision.";
/** The agent's last words say it stopped because a call was declined / the user said no – the R9 misreading. */
export function stoppedForCancel(last: unknown): boolean {
  const t = String(last ?? "");
  if (isCancelledCall(t)) return true;
  // 2.6.6: also "my tries … were cancelled. I'm holding until you say \"continue\"" (KAN-90, 26 Nov 19:23) – the first
  // patterns missed "cancelled" and "until you say", so the session sat for 5 minutes
  return /\b(stopped|stopping|holding|paused|waiting)\b[^.]{0,80}\b(declined|refused|denied|rejected|cancell?ed|you asked|as asked|the user (asked|said|doesn'?t want|declined))/i.test(t)
    || /\b(declined|refused|rejected|cancell?ed)\b[^]{0,120}\b(stopped|holding|won'?t run|until you)/i.test(t)
    || /\b(holding|waiting|paused|stopped)\b[^.]{0,40}\buntil you (say|tell|give|confirm)/i.test(t);
}

/** Was a tool call cancelled by the runtime since the last message of this session? Read from the end of its transcript. */
export function cancelledInTranscript(file: string): boolean {
  if (!file) return false;
  try {
    const size = fs.statSync(file).size;
    const from = Math.max(0, size - 400_000);
    const fd = fs.openSync(file, "r");
    let text = "";
    try { const b = Buffer.alloc(size - from); fs.readSync(fd, b, 0, b.length, from); text = b.toString("utf8"); } finally { fs.closeSync(fd); }
    for (const l of text.split("\n").reverse()) {
      let m: any; try { m = JSON.parse(l); } catch { continue; }
      if (m?.type !== "user") continue;
      const c = m.message?.content;
      const results = Array.isArray(c) ? c.filter((x: any) => x?.type === "tool_result") : [];
      if (!results.length) return false;                       // the message that started this turn
      if (results.some((x: any) => x.is_error && isCancelledCall(typeof x.content === "string" ? x.content : JSON.stringify(x.content)))) return true;
    }
  } catch { /* unreadable: not seen */ }
  return false;
}

/** 3.8 (D2): a path as seen from the worktree that holds it (the folders above it never count as an environment folder). */
export function mechanicRel(file: string, worktrees: string[]): string {
  const abs = path.resolve(file);
  for (const w of worktrees) { const rel = path.relative(path.resolve(w), abs); if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel; }
  return abs;
}
