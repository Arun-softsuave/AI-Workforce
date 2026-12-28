import fs from "node:fs";
import path from "node:path";
import { getProject, type ProjectConfig } from "../core/config.js";
import { git } from "../git/git.js";
import { getMeta, setMeta } from "../core/db.js";
import { logger } from "../core/log.js";
import { newId, redactSecrets as redactKnown, truncate } from "../core/util.js";
import { redactSecrets as redactChat } from "../notify/chatLog.js";
import { readDoc, writeDoc, type Fact } from "./handbook.js";
import { fireShare } from "./shared/hook.js";
import { noteRead } from "./shared/gate.js";

/** 3.9.3 (G1): a recorded / proven lesson also goes to the project's shared brain (stable subject: kind + key). */
function shareLessonOut(project: ProjectConfig | string, l: Lesson): void {
  const pid = typeof project === "string" ? project : project.id;
  fireShare(async () => (await import("./shared/project.js")).shareLesson(pid, l));
}

/**
 * 21 Nov: Lessons – what the plugin learned while working in a repository, remembered automatically in that project's
 * Brain so the next ticket there does not repeat the mistake (measured: the same wire-name mismatch, the same lint
 * check and the same recorded-results check came back ticket after ticket, and each time the agents started from zero).
 *
 * Stored as facts in the Handbook's own "lessons" file: <repo>/.ai-workforce/knowledge/lessons.md (local, never
 * committed into a PR – git.commitAll excludes .ai-workforce). Each line's marker keeps the lesson's kind, a stable key
 * (dedupe), in how many tickets / PRs it was seen, when last, the tickets / PRs it came from and short redacted evidence:
 *   - In this repo, … <!-- aiw:{"id":"l_…","source":"KAN-12","status":"unverified","since":"…","kind":"ci","key":"…","seen":2,"last":"…","refs":["KAN-12"]} -->
 * A lesson is "verified" only when proven (CI green after the fix, the PR merged, the integration check passing after
 * the fix round, screenshots taken after the change, the environment check passing again); a later unverified
 * duplicate never downgrades it. Each repository keeps at most MAX_LESSONS; the oldest unverified ones go first.
 * Every hook is wrapped so a lesson can never break the step that learned it.
 */

export type LessonKind = "integration" | "ci" | "accepted_results" | "conflict" | "screenshots" | "environment" | "flaky_test" | "review" | "self_review" | "guard_test";
export interface LessonInput {
  kind: LessonKind;
  /** One plain-English sentence, generic ("In this repo, …"); cut to 300 characters, secrets hidden. */
  text: string;
  /** Short proof (a log line, a check name); cut to 200 characters, secrets hidden. */
  evidence?: string;
  /** The ticket or PR it came from ("KAN-12", "PR acme/web#7"). */
  source: string;
  /** Other references that may later prove it (the PR as well as the ticket). */
  refs?: string[];
  /** A stable dedupe key per kind and subject (e.g. the conflicted file); default: the normalised text. */
  key?: string;
  verified?: boolean;
  /** How many times it was seen already when first recorded (a review finding counted across tickets). */
  seen?: number;
}
export interface Lesson { id: string; kind: LessonKind; key: string; text: string; evidence?: string; source: string; refs: string[]; status: Fact["status"]; seen: number; last: string; since: string }

export const MAX_LESSONS = 200;
const TEXT_MAX = 300;
const EVIDENCE_MAX = 200;
const today = () => new Date().toISOString().slice(0, 10);

/** The repository folder of a project (id or config); undefined when it is unknown. */
function repoOf(project: ProjectConfig | string): string | undefined {
  const p = typeof project === "string" ? getProject(project) : project;
  return p?.local?.path || undefined;
}

/** Safe to keep in a lesson: no code blocks, secrets, e-mail addresses or NAME=value settings; one line; short. */
export function lessonSafe(s: string, max: number): string {
  const t = redactChat(redactKnown(String(s ?? "")))
    .replace(/```[\s\S]*?(```|$)/g, " ")                                   // never a code block
    .replace(/<!--|-->/g, " ")                                              // never breaks the marker
    .replace(/\b(ASIA|AKIA)[A-Z0-9]{12,}\b/g, "[key hidden]")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email hidden]")
    .replace(/\b([A-Z][A-Z0-9_]{2,})=("[^"]*"|'[^']*'|\S+)/g, "$1=[hidden]")  // .env style values
    .replace(/\s+/g, " ").trim();
  return truncate(t, max);
}

const normText = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

function toLesson(f: Fact): Lesson {
  const x = (f.extra ?? {}) as Record<string, any>;
  return { id: f.id, kind: x.kind, key: String(x.key ?? normText(f.text)), text: f.text, evidence: x.evidence, source: f.source, refs: Array.isArray(x.refs) ? x.refs : [f.source],
    status: f.status, seen: Number(x.seen) || 1, last: String(x.last ?? f.since), since: f.since };
}

/**
 * The lessons file stays out of the repository's git status: it is added to the repository's LOCAL exclude list
 * (.git/info/exclude – never the team's .gitignore), so the developer's working copy and every "is the folder clean?"
 * check stay as they were. Only this one file – Handbook files the team chose to commit are not hidden.
 */
const LESSONS_PATH = ".ai-workforce/knowledge/lessons.md";
function excludeLocally(repo: string): void {
  try {
    if (!fs.existsSync(path.join(repo, ".git"))) return;
    const rel = git(repo, ["rev-parse", "--git-path", "info/exclude"], { allowFail: true }).trim();
    if (!rel) return;
    const file = path.isAbsolute(rel) ? rel : path.join(repo, rel);
    const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (now.split(/\r?\n/).some((l) => l.trim() === `/${LESSONS_PATH}`)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${now && !now.endsWith("\n") ? "\n" : ""}/${LESSONS_PATH}\n`);
  } catch { /* best effort */ }
}

/** Remember a lesson in the project's Brain (or count it again). Returns the lesson, or undefined when it could not be kept. */
export function recordLesson(project: ProjectConfig | string, input: LessonInput): Lesson | undefined {
  try {
    const repo = repoOf(project);
    const text = lessonSafe(input.text, TEXT_MAX);
    if (!repo || !text) return undefined;
    const key = truncate(input.key ? String(input.key) : normText(text), 160);
    const evidence = input.evidence ? lessonSafe(input.evidence, EVIDENCE_MAX) : undefined;
    const refs = [...new Set([input.source, ...(input.refs ?? [])].filter(Boolean).map((r) => lessonSafe(r, 80)))];
    excludeLocally(repo);
    const doc = readDoc(repo, "lessons");
    const same =doc.facts.find((f) => f.status !== "replaced" && (f.extra as any)?.kind === input.kind && String((f.extra as any)?.key ?? normText(f.text)) === key);
    if (same) {
      const x = { ...(same.extra ?? {}) } as Record<string, any>;
      const before: string[] = Array.isArray(x.refs) ? x.refs : [same.source];
      // seen = how many tickets / PRs it came up in: a re-run or a later round of the same work is not counted again
      if (!refs[0] || !before.includes(refs[0])) x.seen = (Number(x.seen) || 1) + 1;
      x.last = today();
      x.refs = [...new Set([...before, ...refs])].slice(-5);
      if (evidence) x.evidence = evidence;
      same.extra = x;
      // proven now: verified; a later unproven duplicate never downgrades a verified (or a person's disputed) lesson
      const wasUnverified = same.status === "unverified";
      if (input.verified && same.status === "unverified") { same.status = "verified"; x.verifiedAt = today(); }
      writeDoc(repo, doc);
      if (wasUnverified && same.status === "verified") shareLessonOut(project, toLesson(same));
      return toLesson(same);
    }
    const fact: Fact = { id: newId("l"), file: "lessons", text, source: refs[0] ?? "", status: input.verified ? "verified" : "unverified", since: today(),
      extra: { kind: input.kind, key, seen: Math.max(1, Math.floor(input.seen ?? 1)), last: today(), refs: refs.slice(-5), ...(evidence ? { evidence } : {}), ...(input.verified ? { verifiedAt: today() } : {}) } };
    doc.facts.push(fact);
    capLessons(doc.facts);
    writeDoc(repo, doc);
    shareLessonOut(project, toLesson(fact));
    return toLesson(fact);
  } catch (e: any) {
    logger.warn("lesson not recorded", { kind: input.kind, error: e?.message });
    return undefined;
  }
}

/** At most MAX_LESSONS lessons: the oldest unverified ones are dropped first; verified ones are never dropped. */
function capLessons(facts: Fact[]): void {
  const live = facts.filter((f) => f.status !== "replaced");
  let over = live.length - MAX_LESSONS;
  if (over <= 0) return;
  const drop = live.filter((f) => f.status === "unverified").map(toLesson)
    .sort((a, b) => a.last.localeCompare(b.last) || a.seen - b.seen || a.since.localeCompare(b.since));
  for (const l of drop) {
    if (over-- <= 0) break;
    const i = facts.findIndex((f) => f.id === l.id);
    if (i >= 0) facts.splice(i, 1);
  }
}

/** Proven: mark the unverified lessons that came from `source` (a ticket, a PR) as verified. Returns how many. */
export function verifyLessons(project: ProjectConfig | string, opts: { source: string | string[]; kinds?: LessonKind[] }): number {
  try {
    const repo = repoOf(project);
    if (!repo) return 0;
    const sources = new Set((Array.isArray(opts.source) ? opts.source : [opts.source]).filter(Boolean));
    if (!sources.size) return 0;
    const doc = readDoc(repo, "lessons");
    let n = 0;
    for (const f of doc.facts) {
      if (f.status !== "unverified") continue;
      const l = toLesson(f);
      if (opts.kinds && !opts.kinds.includes(l.kind)) continue;
      if (!sources.has(f.source) && !l.refs.some((r) => sources.has(r))) continue;
      f.status = "verified";
      f.extra = { ...(f.extra ?? {}), verifiedAt: today() };
      n++;
      shareLessonOut(project, toLesson(f));
    }
    if (n) writeDoc(repo, doc);
    return n;
  } catch (e: any) {
    logger.warn("lessons not verified", { error: e?.message });
    return 0;
  }
}

/** The project's lessons, most useful first: verified, then seen most often, then seen most recently. */
export function listLessons(project: ProjectConfig | string, opts: { all?: boolean } = {}): Lesson[] {
  noteRead("listLessons");                                    // 3.9.4 (B3): readers go through brain/shared/knowledge.ts
  const repo = repoOf(project);
  if (!repo) return [];
  const rank = (s: string) => (s === "verified" ? 0 : s === "unverified" ? 1 : 2);
  return readDoc(repo, "lessons").facts.filter((f) => opts.all || (f.status !== "replaced" && f.status !== "disputed")).map(toLesson)
    .sort((a, b) => rank(a.status) - rank(b.status) || b.seen - a.seen || b.last.localeCompare(a.last));
}

/** The prompt block every agent of the repository reads (context pack, reviewers): top lessons, verified first. */
export function lessonsBlock(project: ProjectConfig | string, opts: { maxChars?: number; max?: number } = {}): string {
  try {
    const all = listLessons(project);
    if (!all.length) return "";
    const head = "## Lessons from earlier work in this repo (learned on earlier tickets – avoid repeating these)";
    const lines: string[] = [];
    let size = head.length;
    for (const l of all.slice(0, opts.max ?? 12)) {
      const line = `- ${l.text}${l.status === "verified" ? "" : " (unverified)"}${l.seen > 1 ? ` (seen ${l.seen}×)` : ""}`;
      if (size + line.length + 1 > (opts.maxChars ?? 1500)) break;
      lines.push(line);
      size += line.length + 1;
    }
    return lines.length ? `${head}\n${lines.join("\n")}` : "";
  } catch { return ""; }
}

// ------------------------------------------------------------------ the events that teach a lesson (all best effort)

const quote = (s: string) => `"${lessonSafe(s, 80)}"`;

/** (1) The cross-repository check found concrete mismatches – each one, in the repository it is about (or all of them). */
export function lessonsFromIntegration(projectIds: string[], issues: { repo?: string; description?: string; fix?: string; severity?: string }[], source: string): number {
  let n = 0;
  for (const x of issues.filter((i) => i.severity !== "minor" && i.description).slice(0, 5)) {
    const desc = lessonSafe(String(x.description), 170);
    const where = x.repo && projectIds.includes(x.repo) ? [x.repo] : projectIds;
    for (const id of where) {
      if (recordLesson(id, { kind: "integration", text: `In this repo, the check across the repositories found: ${desc.replace(/\.$/, "")} – keep names and shapes identical to the contract on every side.`,
        evidence: x.fix, source, key: `integration:${normText(desc).slice(0, 120)}` })) n++;
    }
  }
  return n;
}

/** What to do next time, per kind of self-review finding (1.3 F5); other kinds are not kept as lessons. */
const SELF_REVIEW_ADVICE: Record<string, string> = {
  contract: "keep fields, events and types identical on every side and check the other repository's code before the PR",
  route: "find which route the screen really calls and put the new logic there (or move the screen to the new route)",
  responsive: "check phone and tablet widths too – no clipped tables, every control reachable",
  silent: "an action that changes nothing must say so – never drop a save silently; read the result back",
  money: "keep money and quantities in exact decimal types, never floats",
};

/**
 * (9) 1.3 F5: findings of the self-review before the PR. One the plugin had to fix (the check passes now) is a verified
 * lesson; one still open is kept unverified (the next ticket's planners see both). Only contract, route, screen-width,
 * silent no-op and money findings – the mistakes that pass each repository's own tests.
 */
export function lessonsFromSelfReview(projectIds: string[], open: { severity?: string; finding?: string; evidence?: string; topic?: string; repo?: string }[], source: string,
  fixed: { severity?: string; finding?: string; evidence?: string; topic?: string; repo?: string }[] = []): number {
  let n = 0;
  const one = (x: { severity?: string; finding?: string; evidence?: string; topic?: string; repo?: string }, verified: boolean) => {
    const advice = SELF_REVIEW_ADVICE[String(x.topic)];
    if (!advice || !x.finding || x.severity === "minor") return;
    const desc = lessonSafe(String(x.finding), 150).replace(/\.$/, "");
    for (const id of x.repo && projectIds.includes(x.repo) ? [x.repo] : projectIds) {
      if (recordLesson(id, { kind: "self_review", source, verified, evidence: x.evidence, key: `self_review:${x.topic}:${normText(desc).slice(0, 110)}`,
        text: `In this repo, the self-review before the PR found: ${desc} – ${advice}.` })) n++;
    }
  };
  for (const x of fixed.slice(0, 5)) one(x, true);
  for (const x of open.slice(0, 5)) one(x, false);
  return n;
}

/** (2) A failing CI check was fixed after the PR: the check, what it said, and what fixed it (verified when CI goes green). */
export function lessonFromCiFix(project: ProjectConfig | string, o: { check: string; word?: string; command?: string; instruction?: string; evidence?: string; source: string; refs?: string[] }): Lesson | undefined {
  const label = `${quote(o.check)}${o.word && o.word.toLowerCase() !== o.check.toLowerCase() ? ` (${lessonSafe(o.word, 30)})` : ""}`;
  if (o.command) {
    const cmd = lessonSafe(o.command, 100);
    return recordLesson(project, { kind: "ci", text: `In this repo, CI check ${label} fails when \`${cmd}\` was not run – run it before pushing.`, evidence: o.evidence, source: o.source, refs: o.refs, key: `ci:${normText(o.check)}:cmd:${normText(cmd)}` });
  }
  if (!o.instruction) return undefined;
  return recordLesson(project, { kind: "ci", text: `In this repo, CI check ${label} failed after the PR; what fixed it: ${lessonSafe(o.instruction, 180)}`, evidence: o.evidence, source: o.source, refs: o.refs });
}

/** (3) A person accepted new recorded results for a check (proven: the whole job passes on them). */
export function lessonFromAcceptedResults(project: ProjectConfig | string, o: { check: string; command: string; source: string }): Lesson | undefined {
  return recordLesson(project, { kind: "accepted_results", verified: true, source: o.source, key: `accept:${normText(o.check)}`,
    text: `In this repo, CI check ${quote(o.check)} compares against recorded results; a behaviour change needs \`${lessonSafe(o.command, 100)}\` to re-record them, and a person decides that.` });
}

/** (4) Files that conflicted with the base branch (one lesson per file – the seen count says how often). */
export function lessonsFromConflict(project: ProjectConfig | string, o: { files: string[]; base: string; source: string }): number {
  let n = 0;
  for (const f of [...new Set(o.files)].slice(0, 5)) {
    const file = lessonSafe(f, 120);
    if (recordLesson(project, { kind: "conflict", source: o.source, key: `conflict:${file}`,
      text: `In this repo, ${file} has conflicted with the latest ${lessonSafe(o.base, 40)} – bring the base branch in early and keep edits to that file small.` })) n++;
  }
  return n;
}

const SHOT_CAUSES: Record<string, string> = {
  throttled: "the sign-in service throttled repeated sign-ins – space sign-ins out and try again later; new cloud keys do not help",
  keys_expired: "the backend's cloud keys had expired – fresh keys were needed",
  keys_invalid: "the backend's cloud keys were missing or not valid",
  totp_reused: "the sign-in needs an authenticator (MFA) code, and one code cannot be used twice in the same 30-second window",
  account: "the test account was refused – check the test login before taking screenshots",
  service_down: "the backend's sign-in service did not answer – the local backend (with its database migrations applied) must be up first",
};

/** (5) Screenshots of the live app failed with a classified cause (verified once screenshots succeed after it). */
export function lessonFromScreenshots(project: ProjectConfig | string, o: { cause?: string; evidence?: string; source: string }): Lesson | undefined {
  const why = o.cause ? SHOT_CAUSES[o.cause] : undefined;
  if (!why) return undefined;
  return recordLesson(project, { kind: "screenshots", source: o.source, key: `screenshots:${o.cause}`, evidence: o.evidence, text: `In this repo, screenshots of the live app failed because ${why}.` });
}

/** (6) The tests could not run on this computer: what was missing (verified when the environment check passes again). */
export function lessonsFromEnvironment(project: ProjectConfig | string, o: { checks: { name: string; detail?: string; fix?: string }[]; source: string }): number {
  let n = 0;
  for (const c of o.checks.slice(0, 3)) {
    const what = lessonSafe(c.detail || c.name, 150).replace(/\.$/, "");
    if (recordLesson(project, { kind: "environment", source: o.source, key: `env:${normText(c.name)}`, evidence: c.fix,
      text: `In this repo, the tests need a working ${lessonSafe(c.name, 40)} on this computer (it was missing: ${what})${c.fix ? ` – fix: ${lessonSafe(c.fix, 90).replace(/\.$/, "")}` : ""}.` })) n++;
  }
  return n;
}

/** (7) A test file failed once and passed on the re-run. */
export function lessonsFromFlaky(project: ProjectConfig | string, o: { files: string[]; source: string }): number {
  let n = 0;
  for (const f of [...new Set(o.files)].slice(0, 5)) {
    const file = lessonSafe(f, 140);
    if (recordLesson(project, { kind: "flaky_test", source: o.source, key: `flaky:${file}`,
      text: `In this repo, the test file ${file} failed once and passed on a re-run (flaky) – re-run it before treating a failure there as caused by the change.` })) n++;
  }
  return n;
}

/** Review topics recognised in a finding (generic words reviewers use); an unrecognised finding is not counted. */
const REVIEW_TOPICS: [string, RegExp][] = [
  ["missing tests", /\b(no|missing|lacks?|without|add)\b[^.]{0,40}\btests?\b|\buntested\b|test coverage/i],
  ["injection or unescaped input", /injection|unescaped|\bxss\b|\bsql\b/i],
  ["authorisation checks", /\bauthz\b|authori[sz]|permission|access control/i],
  ["secrets or personal data", /secret|password|credential|\bpii\b|personal data/i],
  ["input validation", /validat|sanitis|sanitiz|unchecked input/i],
  ["error handling", /error handling|unhandled|exception|swallow|\bcatch\b/i],
  ["null or empty values", /\bnull\b|\bundefined\b|\bnone\b|empty (list|array|string|value|response)/i],
  ["duplicated code instead of reuse", /duplicat|already exists|reuse/i],
  ["edge cases", /edge case|boundary|off[- ]by[- ]one/i],
  ["type safety", /\bany\b type|type safety|type mismatch|wrong type/i],
  ["performance", /performance|n\+1|inefficient|\bslow\b/i],
  ["naming", /\bnaming\b|\brename\b|misleading name/i],
];
const REVIEW_KEY = (projectId: string) => `lessons.review.${projectId}`;

/** The folder part of a file a finding names ("src/api" for "src/api/users.ts"); "the code" when none. */
function areaOf(file?: string): string {
  const parts = String(file ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length < 2) return parts[0] ? parts[0] : "the code";
  return parts.slice(0, Math.min(2, parts.length - 1)).join("/");
}

/**
 * (8) Review findings that come back across tickets: each (reviewer, topic, folder) is counted once per ticket in meta;
 * a lesson is recorded only from the 2nd ticket on. Returns the lessons recorded or counted again.
 */
export function noteReviewFindings(project: ProjectConfig, source: string, results: Record<string, { issues?: { severity?: string; file?: string; description?: string }[] }>): number {
  try {
    let seen: Record<string, string[]> = {};
    try { seen = JSON.parse(getMeta(REVIEW_KEY(project.id)) ?? "{}"); } catch { seen = {}; }
    const found = new Map<string, { reviewer: string; topic: string; area: string; description: string }>();
    for (const [reviewer, r] of Object.entries(results ?? {})) {
      for (const x of r?.issues ?? []) {
        if (x.severity === "minor" || !x.description) continue;
        const topic = REVIEW_TOPICS.find(([, re]) => re.test(String(x.description)))?.[0];
        if (!topic) continue;
        const area = areaOf(x.file);
        // the same finding from several reviewers (code, security, qa) is one finding
        const key = `review:${topic}:${area}`;
        if (!found.has(key)) found.set(key, { reviewer, topic, area, description: String(x.description) });
      }
    }
    let n = 0;
    for (const [key, f] of found) {
      const refs = seen[key] ?? [];
      if (refs.includes(source)) continue;                         // this ticket was counted already (a re-run)
      seen[key] = [...refs, source].slice(-10);
      if (seen[key].length < 2) continue;
      const first = seen[key].length === 2;
      if (recordLesson(project, { kind: "review", source, refs: seen[key].slice(-5), key, evidence: f.description, seen: first ? 2 : undefined,
        text: `In this repo, reviews keep finding ${f.topic} problems in ${f.area} – check this before asking for review.` })) n++;
    }
    const keys = Object.keys(seen);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete seen[k];
    setMeta(REVIEW_KEY(project.id), JSON.stringify(seen));
    return n;
  } catch (e: any) {
    logger.warn("review findings not counted", { error: e?.message });
    return 0;
  }
}
