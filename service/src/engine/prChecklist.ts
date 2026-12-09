/**
 * 2.2 (B) – the PR template's checkboxes are ticked from PROOF, by code.
 *
 * Before: a small model was told "tick only boxes that are true" but never saw most of the proof (checks, scans,
 * screenshots; on the Claude path not even the tests), so most boxes stayed empty and the PR looked untested.
 * Now: every box is matched to a piece of evidence (rules first, then one small model call for lines no rule knows,
 * cached per repository), and code writes `[x]`, or `[ ]` with the reason – "not run: …" or "failed: …".
 * Nothing is ticked without evidence. Works for any repository's template: nothing here names a project.
 */
import { createHash } from "node:crypto";
import { getMeta, setMeta } from "../core/db.js";
import type { Task } from "./tasks.js";
import { criterionProven } from "../policy/evidenceGate.js";

/** What a piece of evidence says: proven, failed, or not run (with why). */
export interface Fact { state: "pass" | "fail" | "none"; why: string }
export type EvidenceKey =
  | "lint" | "format" | "types" | "tests_pass" | "tests_added" | "coverage" | "secrets" | "attribution" | "reviews_code"
  | "reviews_security" | "reviews_qa" | "screenshots" | "live_check" | "criteria" | "migrations" | "docs" | "self_review" | "none";

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|Test\.(java|kt)$/i;
const MIGRATION_FILE = /(^|\/)(migrations?|alembic\/versions|prisma\/migrations|db\/migrate)\//i;
const DOC_FILE = /\.(md|mdx|rst|adoc)$|(^|\/)docs?\//i;

const pass = (why: string): Fact => ({ state: "pass", why });
const fail = (why: string): Fact => ({ state: "fail", why });
const none = (why: string): Fact => ({ state: "none", why });

/**
 * The evidence of one repository's change. `lead` = the ticket (for a Claude-led ticket its session's evidence lives
 * there: criteria proof, the tests it ran).
 */
export function evidenceFor(t: Task, lead?: Task): Record<EvidenceKey, Fact> {
  const d = t.data ?? {};
  const L = lead?.data ?? {};
  const fc = d.finalChecks;
  const ran: string[] = [...(fc?.checks ?? []), ...(d.checks ?? [])].map((x: string) => String(x).toLowerCase());
  const has = (re: RegExp) => ran.some((x) => re.test(x));
  const files: string[] = d.changedFiles ?? [];
  const testsAdded = [...(d.implementation?.testsAdded ?? []), ...files.filter((f) => TEST_FILE.test(f))];
  const untested = d.testsUnavailable?.reason;
  const tests = d.tests ?? {};
  const testsFact = untested ? none(`not run on this computer (${untested}) – CI runs them`)
    : fc?.passed && fc.tests === "passed" ? pass("the full test suite passed, compared with the base branch")
    : tests.ran && tests.passed ? pass(`tests passed${tests.scope ? ` (${tests.scope})` : ""}`)
    : tests.ran && tests.passed === false ? fail("tests failing")
    : none("no test run recorded");
  const rv = (k: string): Fact => { const r = d.reviews?.[k]; return r ? (r.pass ? pass(`${k} review passed`) : fail(`${k} review found issues`)) : (L.leadResult ? pass(`reviewed by the ticket's reviewer`) : none(`no ${k} review ran`)); };
  const criteria: any[] = d.criteriaEvidence ?? L.criteriaEvidence ?? L.leadResult?.criteria ?? [];
  const gaps: string[] = L.leadResult?.gaps ?? [];
  const unproven = criteria.filter((c: any) => c && c.status !== "met" && !criterionProven(c.evidence ?? (Array.isArray(c.evidenceList) ? c.evidenceList.join(" ") : "")));
  const shots = d.screenshots;
  const live = d.liveVerify ?? L.liveVerify;
  return {
    lint: has(/lint|eslint|ruff|flake8|pylint|biome|clippy|golangci|rubocop/) ? pass("lint passed") : fc?.passed ? pass("the project's checks passed") : none("no lint check ran"),
    format: has(/format|prettier|black|isort|gofmt|rustfmt/) ? pass("format check passed") : fc?.passed && has(/lint|check/) ? pass("the project's checks passed") : none("no format check ran"),
    types: has(/type|tsc|mypy|pyright|typecheck/) ? pass("type check passed") : none("no type check ran"),
    tests_pass: testsFact,
    tests_added: testsAdded.length ? pass(`${new Set(testsAdded).size} test file(s) added or changed`) : none("no test file in the change"),
    coverage: has(/cov/) ? pass("coverage check passed") : none("coverage was not measured"),
    secrets: d.scans?.secrets === "clean" ? pass("secret scan clean") : none("secret scan not run yet"),
    attribution: d.scans?.attribution === "clean" ? pass("no AI authorship in code or commits") : none("not checked yet"),
    reviews_code: rv("code"), reviews_security: rv("security"), reviews_qa: rv("qa"),
    screenshots: shots?.taken ? (shots.stubbed ? none("pictures use test data, not the live app") : pass("screenshots from the running app")) : none(shots?.reason ? `no screenshots: ${shots.reason}` : "screenshots are added when the PR is raised"),
    live_check: live ? (live.ok ? pass("clicked through in the running app") : live.ran ? fail(`live check failed: ${live.cause ?? live.summary ?? ""}`.trim()) : none(`live check not run${live.cause ? `: ${live.cause}` : ""}`)) : none("no live check ran"),
    // 3.4.6 (B1): "proven" only for criteria whose evidence names a test or check that ran (not the lead's free text alone)
    criteria: criteria.length ? (gaps.length ? fail(`${gaps.length} criterion gap(s): ${gaps.slice(0, 2).join("; ")}`)
      : unproven.length ? none(`${criteria.length - unproven.length} of ${criteria.length} acceptance criteria proven by a test or check that ran`)
      : pass(`${criteria.length} acceptance criteria proven`)) : none("criteria proof not recorded"),
    migrations: files.some((f) => MIGRATION_FILE.test(f)) ? pass("migration included in the change") : none("no migration in this change"),
    docs: files.some((f) => DOC_FILE.test(f)) ? pass("documentation updated") : none("no documentation change"),
    self_review: d.selfReview?.verdict ? (d.selfReview.verdict === "ready" ? pass("self-review: ready") : fail(`self-review: ${d.selfReview.verdict}`)) : none("no self-review"),
    none: none("no step checks this – please confirm by hand"),
  };
}

/** Rules: a checkbox line → the evidence that proves it (by meaning, any team's wording). Undefined = no rule knows it. */
const RULES: [RegExp, EvidenceKey][] = [
  [/secret|credential|api key|token|password|\.env/i, "secrets"],
  [/screenshot|screen ?shot|gif|recording|visual/i, "screenshots"],
  [/coverage/i, "coverage"],
  [/(tests?|specs?)\b.*\b(added|written|new|cover)|\b(add(ed)?|wrote|write|new)\b.*\b(tests?|specs?)\b|unit tests? (added|for)/i, "tests_added"],
  [/tests?\b.*\b(pass|green|run)|ci\b.*\b(pass|green)|all (tests|checks) pass/i, "tests_pass"],
  [/type ?check|typescript|tsc\b|mypy|pyright|types? (pass|ok)/i, "types"],
  [/lint|eslint|ruff|flake8|pylint|biome/i, "lint"],
  [/format|prettier|black\b|isort/i, "format"],
  [/migration/i, "migrations"],
  [/docs?\b|documentation|readme|changelog/i, "docs"],
  [/security|owasp|xss|injection|sanitiz|auth(entication|orization)?\b/i, "reviews_security"],
  [/acceptance criteria|requirements? (met|covered)|ticket (requirements|criteria)/i, "criteria"],
  [/manual(ly)? test|tested (locally|manually)|smoke test|e2e|end.to.end|click(ed)? through/i, "live_check"],
  [/self.review|reviewed (my|own) code|code review/i, "reviews_code"],
  [/attribution|co-authored|generated (by|with)/i, "attribution"],
];

export function ruleFor(line: string): EvidenceKey | undefined {
  for (const [re, k] of RULES) if (re.test(line)) return k;
  return undefined;
}

const CHECKBOX = /^(\s*[-*]\s*)\[( |x|X)\](\s+)(.*)$/;

/** The checkbox lines of a body or template (their text, without the box). */
export function checklistLines(body: string): string[] {
  return body.split(/\r?\n/).map((l) => CHECKBOX.exec(l)?.[4]?.replace(/\s+[—–-]\s+(not run|failed):.*$/, "").trim()).filter((x): x is string => !!x);
}

const lineHash = (s: string) => createHash("sha1").update(s.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex").slice(0, 12);
const cacheKey = (repo: string) => `prchecklist.${repo}`;

/** The saved mapping for a repository (line hash → evidence key). */
export function savedMap(repo: string): Record<string, EvidenceKey> {
  try { return JSON.parse(getMeta(cacheKey(repo)) ?? "{}"); } catch { return {}; }
}
export function saveMap(repo: string, map: Record<string, EvidenceKey>): void {
  setMeta(cacheKey(repo), JSON.stringify({ ...savedMap(repo), ...map }));
}

/**
 * The evidence key of every checkbox line: saved mapping → rules → `ask` (one small model call for the lines left,
 * cited keys only) → "none". New mappings are saved for this repository, so the next PR needs no model for them.
 */
export async function mapChecklist(repo: string, lines: string[], ask?: (lines: string[], keys: string[]) => Promise<Record<string, string>>): Promise<Record<string, EvidenceKey>> {
  const saved = savedMap(repo);
  const out: Record<string, EvidenceKey> = {};
  const unknown: string[] = [];
  for (const l of lines) {
    const h = lineHash(l);
    const k = saved[h] ?? ruleFor(l);
    if (k) out[l] = k; else unknown.push(l);
  }
  if (unknown.length && ask) {
    const keys = Object.keys(evidenceFor({ data: {} } as any)) as EvidenceKey[];
    try {
      const got = await ask(unknown, keys);
      for (const l of unknown) { const k = got[l]; if (k && keys.includes(k as EvidenceKey)) out[l] = k as EvidenceKey; }
    } catch { /* unmapped lines stay "none" */ }
  }
  for (const l of lines) out[l] ??= "none";
  saveMap(repo, Object.fromEntries(lines.map((l) => [lineHash(l), out[l]])));
  return out;
}

/**
 * Re-tick a body with fresh evidence (e.g. after the screenshots were taken at publish) – saved mapping and rules
 * only, no model call. `repo` is the project id the mapping was saved under.
 */
export function refillChecklist(body: string, repo: string, part: Task, lead?: Task): string {
  const saved = savedMap(repo);
  const map: Record<string, EvidenceKey> = {};
  for (const l of checklistLines(body)) map[l] = saved[lineHash(l)] ?? ruleFor(l) ?? "none";
  return fillChecklist(body, map, evidenceFor(part, lead)).body;
}

/**
 * Write every checkbox from the evidence: `[x]` when proven, `[ ] — not run: …` / `[ ] — failed: …` otherwise.
 * Lines that are not checkboxes are untouched. Returns the body and how many boxes were ticked / left.
 */
export function fillChecklist(body: string, map: Record<string, EvidenceKey>, ev: Record<EvidenceKey, Fact>): { body: string; ticked: number; open: number } {
  let ticked = 0, open = 0;
  const lines = body.split(/\r?\n/).map((l) => {
    const m = CHECKBOX.exec(l);
    if (!m) return l;
    const text = m[4].replace(/\s+[—–-]\s+(not run|failed):.*$/, "").trim();
    const fact = ev[map[text] ?? "none"] ?? ev.none;
    if (fact.state === "pass") { ticked++; return `${m[1]}[x]${m[3]}${text}`; }
    open++;
    return `${m[1]}[ ]${m[3]}${text} — ${fact.state === "fail" ? "failed" : "not run"}: ${fact.why}`;
  });
  return { body: lines.join("\n"), ticked, open };
}
