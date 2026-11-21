/**
 * 1.3 F5 – the self-review: the reviewer's report, written by the plugin itself before it asks to raise the PR.
 *
 * Code only (no model call): every line comes from what the earlier steps recorded on the task –
 *   data.criteria / criteriaVerify / gaps (criteria evidence), data.liveVerify / responsive (live click-through and screen
 *   widths), data.crossContract (contracts across repositories and related tickets), data.scans / testBaseline / specGaps
 *   (quality scans, the base-branch comparison of the tests, open questions), data.tests / testsUnavailable / reviews /
 *   unresolvedIssues / integration / designGate (the older checks).
 * Whatever is absent did not run, and is listed under "Not tested" – the report never claims more than ran.
 *
 * Verdict: "blocked" when a blocker is open (a failing test or live check, a missing criterion, a blocker finding);
 * "needs_you" when something must be decided or did not run (a major finding, an admitted gap, an unproven criterion,
 * no live check, no criteria evidence, related tickets not compared); "ready" otherwise.
 *
 * Saved to <project>/reports/<ref>-review.md (next to the PR description, reports/<ref>.md), summarised at "Raise PR?",
 * appended to the PR body and shown on the knowledge page. While the verdict is not "ready" the ticket is shown as
 * "In review" (dashboard), auto mode asks instead of raising the PR when it is blocked, and no Jira move to a done
 * status is made with blockers open.
 */
import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../../core/paths.js";
import { audit } from "../../core/db.js";
import { truncate } from "../../core/util.js";
import * as G from "../../git/git.js";
import { getProject } from "../../core/config.js";
import { getTask, partsOf, mergeData, type Task } from "../tasks.js";
import { criteriaStatus } from "../evidence.js";
import { fixHint } from "./crossContract.js";
import { gapId, reviewGapText, sameCriterion } from "../../policy/evidenceGate.js";
import type { StepCtx, StepResult } from "../steps.js";

export type Verdict = "ready" | "blocked" | "needs_you";
export type Severity = "blocker" | "major" | "minor";
/** What kind of mistake a finding is – the lesson the next ticket in the repository is shown. */
export type Topic = "contract" | "route" | "responsive" | "silent" | "money" | "criteria" | "tests" | "review" | "gap" | "question" | "design";
export interface Finding { severity: Severity; finding: string; evidence: string; fix: string; topic: Topic; repo?: string }
export interface SelfReviewData { verdict: Verdict; blockers: number; path: string; at: string; notTested?: string[]; summary?: string; fixes?: string[] }
export type ReviewTask = Pick<Task, "id" | "data"> & Partial<Pick<Task, "source_ref" | "title" | "project_id" | "branch" | "kind" | "playbook">>;
export interface ReviewOptions {
  /** The head commit of each repository ("<project>": sha) – the step reads it from the worktrees. */
  heads?: Record<string, string>;
  /** CI jobs the repository runs that cannot run on this computer (brain/ciPipeline.ts ciNotCheckedLocally). */
  ciNotRun?: string[];
  at?: string;
}
export interface SelfReview {
  verdict: Verdict; blockers: number; markdown: string; findings: Finding[]; notTested: string[]; essentialMissing: string[];
  works: string[]; fixes: string[]; summary: string;
}

const cell = (s: unknown, max = 260) => truncate(String(s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim(), max) || "–";
const short = (s: unknown, max = 200) => truncate(String(s ?? "").replace(/\s+/g, " ").trim(), max);
const sev = (s: unknown): Severity => { const v = String(s ?? "").toLowerCase(); return v === "blocker" || v === "critical" || v === "high" ? "blocker" : v === "major" || v === "medium" ? "major" : "minor"; };
const arr = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const label = (t: ReviewTask) => t.project_id ?? t.id;
/** Review entries whose checks have their own section (money scan → data.scans, live check → data.liveVerify) – listed once. */
const OWN_SECTION = new Set(["money-scan", "live"]);
/** The design gate's area for a responsive blocker (design_check.ts responsiveDifferences). */
const RESPONSIVE_AREA = /^Responsive ›/;

/** The words in a finding that say what kind of mistake it is (generic; the topic picks the lesson). */
function topicOf(text: string, fallback: Topic): Topic {
  if (/\b(float|double|decimal|money|currency|amount|price|rounding|cents?)\b/i.test(text)) return "money";
  if (/\b(silently|ignored|dropped|no[- ]op|nothing (is|was) (saved|written|stored)|not (saved|written|persisted))\b/i.test(text)) return "silent";
  if (/\b(route|endpoint|path|method|PATCH|PUT|POST|DELETE|GET)\b/.test(text)) return "route";
  if (/\b(viewport|breakpoint|mobile|tablet|overflow|clip(s|ped)?|responsive|\d{3,4}px)\b/i.test(text)) return "responsive";
  if (/\b(field|event|payload|response|request body|contract|schema)\b/i.test(text)) return "contract";
  return fallback;
}

/** The ticket-level value of a key: the task's own, else the first part that has it. */
function pick(task: ReviewTask, parts: ReviewTask[], key: string): any {
  if (task.data?.[key] !== undefined && task.data?.[key] !== null) return task.data[key];
  return parts.map((p) => p.data?.[key]).find((v) => v !== undefined && v !== null);
}

/** Build the report from the task (and, for a ticket across repositories, its parts). Deterministic – no model call. */
export function buildSelfReview(task: ReviewTask, parts: ReviewTask[] = [], opts: ReviewOptions = {}): SelfReview {
  const d = task.data ?? {};
  const sides = parts.length ? parts : [task];
  const ref = task.source_ref ?? task.id;
  const findings: Finding[] = [];
  const notTested: string[] = [];
  const essentialMissing: string[] = [];
  const works: string[] = [];
  const how: string[] = [];
  const missing = (text: string, essential: boolean) => { notTested.push(text); if (essential) essentialMissing.push(text); };
  // what you accepted at "fix or accept the gaps?" (F2): gaps (a review finding is a gap of source "review"), criteria, a failed live check
  const allGaps = arr(pick(task, parts, "gaps"));
  const acceptedReview = new Set(allGaps.filter((g) => g?.accepted && g.source === "review").map((g) => String(g.id)));
  const acceptedReviewText = allGaps.filter((g) => g?.accepted && g.source === "review").map((g) => String(g.text ?? ""));
  const cvData = pick(task, parts, "criteriaVerify") ?? {};
  const acceptedCriteria: string[] = arr(cvData.accepted).map(String);
  const prefixOf = (s: ReviewTask) => (parts.length && s !== task ? `${label(s)}: ` : "");

  // ---------------------------------------------------------------- tests (per repository)
  for (const s of sides) {
    const sd = s.data ?? {};
    const who = parts.length ? `${label(s)}: ` : "";
    if (sd.testsUnavailable) missing(`${who}the tests could not run on this computer (${short(sd.testsUnavailable.reason, 160)})`, true);
    else if (!sd.tests) missing(`${who}no test run is recorded`, true);
    else if (!sd.tests.ran) missing(`${who}no test command ran${sd.tests.unavailable ? ` (${short(sd.tests.unavailable, 120)})` : ""}`, true);
    else if (!sd.tests.passed) findings.push({ severity: "blocker", finding: `${who}the tests fail`, evidence: short(sd.tests.lastFailure ?? "test run failed", 240), fix: "Make the failing tests pass", topic: "tests", repo: s.project_id });
    else {
      const scope = String(sd.tests.scope ?? "");
      how.push(`${who}tests passed${sd.tests.attempts ? ` (attempt ${sd.tests.attempts})` : ""}${scope ? ` – ${scope}` : ""}${sd.tests.where ? ` on ${sd.tests.where}` : ""}`);
      works.push(`${who}tests pass${scope ? ` (${scope})` : ""}`);
      if (/^targeted/i.test(scope)) missing(`${who}the full test suite – only ${scope.replace(/^targeted:?\s*/i, "") || "the targeted tests"} ran here; the full suite runs in CI`, false);
      if (sd.tests.flaky) findings.push({ severity: "minor", finding: `${who}a test failed once and passed on the re-run (flaky)`, evidence: "test re-run", fix: "Look at the flaky test", topic: "tests", repo: s.project_id });
    }
    const base = sd.testBaseline;
    if (!base) missing(`${who}the test suite was not compared with the base branch`, false);
    else {
      for (const p of arr(base.preexisting).slice(0, 5)) findings.push({ severity: "minor", finding: `${who}already failing on the base branch (not caused by this change)`, evidence: short(p, 200), fix: "None here – fails on the base branch too", topic: "tests", repo: s.project_id });
      for (const p of arr(base.flaky).slice(0, 5)) findings.push({ severity: "minor", finding: `${who}flaky test`, evidence: short(p, 200), fix: "Look at the flaky test", topic: "tests", repo: s.project_id });
    }
    for (const [k, v] of Object.entries(sd.reviews ?? {}) as [string, any][]) if (v?.pass) works.push(`${who}${k} review passed`);
    const numeric = sd.scans?.numeric;
    if (!sd.scans) missing(`${who}number and money handling was not scanned`, false);
    else for (const x of arr(numeric).filter((n) => !acceptedReviewText.some((g) => n?.detail && g.includes(String(n.detail).slice(0, 80))))) findings.push({ severity: x.severity ? sev(x.severity) : "major", finding: `${who}${short(x.detail, 240)}`, evidence: `${short(x.file, 160)}${x.line ? `:${x.line}` : ""}`, fix: "Use exact decimal types for money and quantities", topic: "money", repo: s.project_id });
    // the responsive check's blockers join the design gate as "Responsive › <view>" – they are listed from data.responsive
    if (sd.designGate?.blockers?.length && !sd.designAccepted) for (const b of arr(sd.designGate.blockers).filter((x) => !RESPONSIVE_AREA.test(String(x)))) findings.push({ severity: "major", finding: `${who}design differs: ${short(b, 220)}`, evidence: "design check (Figma frame vs app)", fix: "Match the design or accept it (\"accept design\")", topic: "design", repo: s.project_id });
    if (sd.designAccepted?.blockers?.length) notTested.push(`${who}design differences accepted by ${short(sd.designAccepted.by ?? "you", 60)}: ${arr(sd.designAccepted.blockers).length} (listed in the PR)`);
    if (sd.baseSha || opts.heads?.[label(s)]) how.push(`${who}branch ${s.branch ?? "(local)"}${opts.heads?.[label(s)] ? ` at ${opts.heads[label(s)].slice(0, 7)}` : ""}${sd.baseSha ? `, base ${String(sd.baseSha).slice(0, 7)}` : ""}`);
  }
  // open review findings: each repository's, and the lead's own (contract issues that could not be fixed are kept there)
  for (const s of parts.length ? [task, ...parts] : [task]) {
    const who = parts.length && s !== task ? `${label(s)}: ` : "";
    for (const x of arr(s.data?.unresolvedIssues)) {
      if (OWN_SECTION.has(String(x?.reviewer)) || (x?.reviewer === "design" && RESPONSIVE_AREA.test(String(x.file ?? "")))) continue;
      if (acceptedReview.has(gapId("review", `${prefixOf(s)}${reviewGapText(x)}`)) || acceptedReview.has(gapId("review", reviewGapText(x)))) continue;
      const text = short(x.description, 300);
      if (!text) continue;
      findings.push({ severity: sev(x.severity), finding: `${who}${text}`, evidence: `${x.reviewer ?? "review"} review${x.file ? ` – ${short(x.file, 120)}` : ""}`, fix: short(x.fix ?? `Fix: ${text}`, 240), topic: topicOf(text, x.reviewer === "contract" ? "contract" : "review"), repo: s === task && parts.length ? undefined : s.project_id });
    }
  }
  const ci = [...new Set(arr(opts.ciNotRun).map(String))];
  if (ci.length) missing(`CI jobs that run on GitHub only: ${ci.join(", ")}`, false);

  // ---------------------------------------------------------------- the integration check of a ticket across repositories
  const integ = d.integration;
  if (integ && !integ.single) {
    for (const x of arr(integ.issues).filter((i) => i && i.severity !== "minor")) {
      const text = short(x.description, 300);
      if (text && !findings.some((f) => f.finding.endsWith(text))) findings.push({ severity: sev(x.severity), finding: text, evidence: `integration check${x.repo ? ` – ${x.repo}` : ""}`, fix: short(x.fix ?? `Fix in ${x.repo ?? "the repository named"}`, 240), topic: topicOf(text, "contract"), repo: x.repo });
    }
    if (integ.pass) works.push("the repositories fit together (integration check)");
  }

  // ---------------------------------------------------------------- contracts across repositories and related tickets (F1)
  const cc = pick(task, parts, "crossContract");
  if (!cc) missing("related tickets in the paired repositories were not compared", true);
  else {
    const related = arr(cc.related);
    for (const r of related) {
      if (r.note) missing(`related ticket ${r.ref ?? r.key ?? "?"}: ${short(r.note, 160)}`, false);
      else if (!r.issues) works.push(`contract matches related ticket ${r.ref ?? r.key}${r.head ? ` at ${String(r.head).slice(0, 7)}` : ""}`);
    }
    for (const x of arr(cc.open)) {
      if (!x || x.severity === "minor") continue;
      const text = short(x.message ?? x.name, 300);
      // our own side's leftovers are also kept as unresolved issues (reviewer "contract") – listed once
      if (!text || findings.some((f) => f.finding.endsWith(text))) continue;
      findings.push({ severity: sev(x.severity), finding: `${text}${x.with ? ` (with ${x.with})` : ""}`, evidence: short(arr(x.evidence).join(" | ") || x.consumerRef || x.producerRef || "contract scan", 260),
        fix: short(x.fix ?? `${x.repo ? `${x.repo} must change: ` : ""}${(x.kind && x.name ? fixHint(x) : undefined) ?? "make both sides use the same route, fields and events"}`, 240), topic: topicOf(text, "contract"), repo: x.repo });
    }
    if (arr(cc.accepted).length) notTested.push(`contract differences you accepted: ${arr(cc.accepted).length}`);
    if (!related.length) works.push("no related tickets in the paired repositories");
  }

  // ---------------------------------------------------------------- live click-through with both branches (F3)
  const lv = pick(task, parts, "liveVerify");
  const liveAccepted = !!cvData.liveAccepted;
  // the live step's convention: ran=false + ok=true → not applicable (e.g. no web frontend); ran=false + ok=false → could not run
  if (!lv) missing("the live click-through (both branches running, save and read back) did not run", true);
  else if (!lv.ran && lv.ok) how.push(`live click-through: not applicable${lv.skipped ? ` (${short(lv.skipped, 200)})` : ""}`);
  else if (!lv.ran) missing(`the live click-through could not run${lv.cause ? ` (${short(lv.cause, 200)})` : ""} – the criteria stay unverified by it${liveAccepted ? " (you accepted this)" : ""}`, !liveAccepted);
  else {
    const pr = lv.pairing;
    if (pr) how.push(`live: frontend at ${String(pr.frontendSha ?? "?").slice(0, 7)}${pr.backendProject ? ` with ${pr.backendProject}` : ""}${pr.backendSha ? ` at ${String(pr.backendSha).slice(0, 7)}` : ""}${pr.how ? ` (${short(pr.how, 120)})` : ""}`);
    if (lv.db) how.push(`database: ${short(typeof lv.db === "string" ? lv.db : JSON.stringify(lv.db), 160)}`);
    if (lv.ports) how.push(`ports: ${short(typeof lv.ports === "string" ? lv.ports : JSON.stringify(lv.ports), 120)}`);
    const checks = arr(lv.checks);
    for (const c of checks) {
      const net = arr(c.net).slice(0, 4).map((n: any) => `${n.method} ${n.url} → ${n.status}`).join(", ");
      const rb = c.readBack ? ` read back ${c.readBack.path}: ${c.readBack.ok ? "ok" : short(c.readBack.detail, 120)}` : "";
      const ev = short(`${c.path ?? ""}${net ? ` – ${net}` : ""}${rb ? `;${rb}` : ""}`, 300);
      if (c.ok && (!c.readBack || c.readBack.ok)) works.push(`live: ${short(c.criterion ?? c.path, 160)} (${ev})`);
      else if (liveAccepted) notTested.push(`live check failure you accepted: ${short(c.criterion ?? c.path, 160)} – ${short(c.readBack && !c.readBack.ok ? c.readBack.detail : c.detail, 160)}`);
      else findings.push({ severity: "blocker", finding: `live check failed: ${short(c.criterion ?? c.path, 160)} – ${short(c.readBack && !c.readBack.ok ? c.readBack.detail : c.detail, 200)}`, evidence: ev || "live check", fix: "Make the screen's action reach the route that holds the logic and save what it reads back", topic: topicOf(`${c.detail ?? ""} ${c.readBack?.detail ?? ""}`, "silent") });
    }
    if (!lv.ok && !liveAccepted && !checks.some((c: any) => !c.ok || (c.readBack && !c.readBack.ok))) findings.push({ severity: "blocker", finding: `the live click-through failed${lv.cause ? `: ${short(lv.cause, 200)}` : ""}`, evidence: "live verify", fix: "Fix what the live run reports", topic: "silent" });
    how.push(`live checks: ${checks.filter((c: any) => c.ok).length} of ${checks.length} passed`);
    missing("other user roles – only the test account's role was used", false);
  }
  missing("real concurrency (two people saving the same thing at once) was not exercised", false);

  // ---------------------------------------------------------------- screen widths (F3)
  // data.responsive = { ran, issues[{view, kind: "missing_control" | "overflow", detail, accepted?}] } (design_check.ts); every
  // open issue is a blocker there too (same gate). Accepted: by the plan's risks or an accepted gap, or "accept design".
  const rs = pick(task, parts, "responsive");
  const designAccepted = !!(d.designAccepted ?? sides.find((s) => s.data?.designAccepted)?.data?.designAccepted);
  if (!rs || !rs.ran) missing("screen widths (phone, tablet, desktop) were not checked", false);
  else {
    const open = designAccepted ? [] : arr(rs.issues).filter((x) => !x.accepted);
    for (const x of open) findings.push({ severity: "blocker", finding: `${short(x.view, 40)}: ${short(x.kind, 40)} – ${short(x.detail, 200)}`, evidence: `responsive check at ${short(x.view, 40)}`, fix: "Make the layout work at that width (wrap, scroll or stack; keep every control)", topic: "responsive" });
    if (!open.length) works.push("no overflow or missing controls at the checked widths");
  }

  // ---------------------------------------------------------------- acceptance criteria and admitted gaps (F2)
  const cs = criteriaStatus({ data: { criteria: pick(task, parts, "criteria") ?? [] } });
  const asked: string[] = arr(d.requirements?.acceptanceCriteria ?? d.agreedRequirements?.acceptanceCriteria).map(String);
  const rows: { text: string; status: string; evidence: string }[] = cs.criteria.length
    ? cs.criteria.map((c) => ({ text: c.text, status: c.status, evidence: c.evidence.map((e) => `${e.kind} ${e.ok ? "✓" : "✗"} ${e.ref}${e.detail ? ` – ${e.detail}` : ""}`).join("; ") }))
    : asked.map((text) => ({ text, status: "unverified", evidence: "" }));
  if (!cs.criteria.length) missing("no acceptance criterion has evidence (the criteria check did not run)", true);
  for (const c of cs.criteria) {
    if (c.status !== "met" && acceptedCriteria.some((a) => sameCriterion(a, c.text))) { notTested.push(`criterion you accepted without proof (${c.status}): ${short(c.text, 160)}`); continue; }
    if (c.status === "met") works.push(`criterion met: ${short(c.text, 160)}`);
    else if (c.status === "missing") findings.push({ severity: "blocker", finding: `criterion not met: ${short(c.text, 200)}`, evidence: short(c.evidence.map((e) => e.ref).join(", ") || "criteria check", 200), fix: `Build: ${short(c.text, 160)}`, topic: "criteria" });
    else if (c.status === "partial") findings.push({ severity: "major", finding: `criterion partly met: ${short(c.text, 200)}`, evidence: short(c.evidence.map((e) => `${e.ref}${e.detail ? ` (${e.detail})` : ""}`).join(", ") || "criteria check", 240), fix: `Finish: ${short(c.text, 160)}`, topic: "criteria" });
    else missing(`criterion not proven by a test or a live step: ${short(c.text, 160)}`, true);
  }
  const verify = pick(task, parts, "criteriaVerify");
  if (verify) how.push(`criteria checked${verify.rounds ? ` in ${verify.rounds} round${verify.rounds === 1 ? "" : "s"}` : ""}${verify.verdict ? ` – ${verify.verdict}` : ""}`);
  if (allGaps.some((g) => g?.accepted)) notTested.push(`gaps you accepted: ${allGaps.filter((g) => g?.accepted).length} (listed in the PR)`);
  // review findings are gaps too (source "review") – they are listed once, above, from the open review findings
  for (const g of allGaps.filter((x) => x && !x.accepted && x.source !== "review")) {
    findings.push({ severity: "major", finding: `admitted gap: ${short(g.text, 220)}`, evidence: short(`${g.source ?? "summary"}${g.ref ? ` – ${g.ref}` : ""}`, 200), fix: `Fix it, or say "accept gaps ${ref}"`, topic: topicOf(String(g.text), "gap") });
  }
  const answered = (q: string) => [task, ...parts].some((s) => arr(s.data?.clarifications).some((c) => arr(c?.questions).map(String).includes(q)));
  for (const q of arr(pick(task, parts, "specGaps")).filter((x) => x && !x.answer && !answered(String(x.question)))) {
    findings.push({ severity: "major", finding: `open question: ${short(q.question, 220)}`, evidence: short(q.impact ?? "not in the ticket", 200), fix: "Answer it, or decide the behaviour", topic: "question" });
  }

  // ---------------------------------------------------------------- verdict, fixes, markdown
  const order: Severity[] = ["blocker", "major", "minor"];
  findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const blockers = findings.filter((f) => f.severity === "blocker").length;
  const majors = findings.filter((f) => f.severity === "major").length;
  const verdict: Verdict = blockers ? "blocked" : majors || essentialMissing.length ? "needs_you" : "ready";
  const fixes = [
    ...findings.filter((f) => f.severity !== "minor").map((f) => `${f.repo ? `[${f.repo}] ` : ""}${f.fix} – ${short(f.finding, 160)}`),
    ...essentialMissing.map((m) => `Test it: ${m}`),
  ];
  const summary = verdict === "ready" ? "ready – nothing open"
    : `${verdict === "blocked" ? "blocked" : "needs you"} – ${blockers} blocker${blockers === 1 ? "" : "s"}, ${majors} major, ${notTested.length} not tested`;
  const V = verdict === "ready" ? "✅ Ready" : verdict === "blocked" ? `⛔ Blocked – ${blockers} blocker${blockers === 1 ? "" : "s"}` : "⚠️ Needs you";
  const list = (xs: string[], none: string) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : `- ${none}`);
  const markdown = [
    `# Self-review – ${ref}${task.title ? `: ${short(task.title, 120)}` : ""}`,
    `_Written by the plugin from what ran (${opts.at ?? new Date().toISOString()}). Anything not listed under "How it was tested" did not run._`,
    `## Verdict\n${V}${verdict === "ready" ? "" : ` – ${summary}`}`,
    `## How it was tested\n${list(how, "nothing ran that the plugin can show")}`,
    `## Not tested\n${list(notTested, "nothing known")}`,
    `## What works\n${list(works, "nothing proven yet")}`,
    `## Findings\n${findings.length ? `| Severity | Finding | Evidence |\n|---|---|---|\n${findings.map((f) => `| ${f.severity} | ${cell(f.finding)} | ${cell(f.evidence)} |`).join("\n")}` : "None."}`,
    `## Acceptance criteria\n${rows.length ? `| # | Criterion | Status | Evidence |\n|---|---|---|---|\n${rows.map((r, i) => `| ${i + 1} | ${cell(r.text)} | ${r.status} | ${cell(r.evidence || "none")} |`).join("\n")}` : "No acceptance criteria were given."}`,
    `## Recommended fixes, in order\n${fixes.length ? fixes.map((f, i) => `${i + 1}. ${f}`).join("\n") : "None."}`,
  ].join("\n\n") + "\n";
  return { verdict, blockers, markdown, findings, notTested, essentialMissing, works, fixes, summary };
}

/** <project folder>/reports/<ref>-review.md – the same folder as the PR description the report step writes. */
export function reviewReportPath(projectId: string, ref: string): string {
  return path.join(ensureDir(path.join(paths.projectDir(projectId), "reports")), `${String(ref).replace(/[\\/:*?"<>|]+/g, "_")}-review.md`);
}

/** The ticket's self-review (a part reads its lead's). */
export function selfReviewOf(t: Pick<Task, "data">): SelfReviewData | undefined {
  const own = t.data?.selfReview;
  if (own?.verdict) return own;
  const lead = t.data?.leadId ? getTask(t.data.leadId) : undefined;
  return lead?.data?.selfReview?.verdict ? lead.data.selfReview : undefined;
}

/** Not "ready": the ticket stays in review (dashboard), auto mode asks, and Jira is not moved to done. */
export function reviewHold(t: Pick<Task, "data">): SelfReviewData | undefined {
  const r = selfReviewOf(t);
  return r && r.verdict !== "ready" ? r : undefined;
}

/** The short self-review section of the "Raise PR?" message. */
export function selfReviewSection(r: SelfReviewData | undefined, fixes: string[] = []): string {
  if (!r) return "";
  const head = r.verdict === "ready" ? "🧾 Self-review: ready ✅"
    : `🧾 Self-review: ${r.verdict === "blocked" ? "⛔" : "⚠️"} ${r.summary ?? (r.verdict === "blocked" ? `blocked – ${r.blockers} blocker${r.blockers === 1 ? "" : "s"}` : "needs you")}`;
  return [`**${head}**`, ...fixes.slice(0, 5).map((f, i) => `${i + 1}. ${f}`), `Full report: ${r.path}`].join("\n");
}

/** The PR body's self-review lines (once – a body that has them already is returned as it is). */
export function selfReviewAppendix(body: string, t: Pick<Task, "data">): string {
  const r = selfReviewOf(t);
  if (!r || /\*\*Self-review:\*\*/.test(body)) return body;
  // the warnings line may carry the list already (prepublish adds "Not tested: …")
  const nt = /Not tested: /.test(body) ? [] : (r.notTested ?? []).slice(0, 8);
  return `${body}\n**Self-review:** ${r.verdict === "ready" ? "ready" : r.summary ?? r.verdict}${nt.length ? `\n**Not tested:**\n${nt.map((x) => `- ${x}`).join("\n")}` : ""}`;
}

/** The self_review step: build the report, save it, record lessons. It never stops the work – the PR approval shows it. */
export async function selfReviewStep(ctx: StepCtx): Promise<StepResult> {
  const t = getTask(ctx.task.id) ?? ctx.task;
  if (t.kind === "part" || t.data.leadId) return { status: "ok", note: "its lead writes the self-review" };
  const parts = t.playbook === "dev-lead" ? partsOf(t.id) : [];
  const sides = parts.length ? parts : [t];
  const heads: Record<string, string> = {};
  const ciNotRun: string[] = [];
  for (const s of sides) {
    if (!s.worktree || !fs.existsSync(s.worktree)) continue;
    try { heads[s.project_id] = G.headSha(s.worktree); } catch { /* not a repository */ }
    // the money scan runs at prepublish too (after this step) – scan here when nothing recorded it yet, so it is not "not scanned"
    if (!s.data.scans && s.data.baseSha) {
      try {
        const { scanMoney } = await import("../../git/numericScan.js");
        const m = scanMoney(G.diffAgainst(s.worktree, s.data.baseSha), s.worktree, s.data.baseSha);
        const scans = { numeric: m.findings.map(({ file, line, detail, severity }) => ({ file, line, detail, severity })) };
        if (s.id === t.id) ctx.save({ scans }); else mergeData(s.id, { scans });
        s.data = { ...s.data, scans };
      } catch { /* a scan never breaks the step */ }
    }
    try {
      const { ciNotCheckedLocally, detectCiPipeline } = await import("../../brain/ciPipeline.js");
      const changed = s.data.baseSha ? G.changedFiles(s.worktree, s.data.baseSha) : undefined;
      ciNotRun.push(...ciNotCheckedLocally(detectCiPipeline(s.worktree) ?? getProject(s.project_id)?.conventions?.ci, changed).map((j) => (parts.length ? `${s.project_id}: ${j}` : j)));
    } catch { /* no CI description */ }
  }
  const ref = t.source_ref ?? t.id;
  const r = buildSelfReview(t, parts, { heads, ciNotRun });
  const file = reviewReportPath(ctx.project.id, ref);
  fs.writeFileSync(file, r.markdown);
  ctx.save({ selfReview: { verdict: r.verdict, blockers: r.blockers, path: file, at: new Date().toISOString(), notTested: r.notTested.slice(0, 20), summary: r.summary, fixes: r.fixes.slice(0, 10) } });
  audit("service", "self_review.written", t.id, { verdict: r.verdict, blockers: r.blockers, findings: r.findings.length, notTested: r.notTested.length });
  try {
    const { lessonsFromSelfReview } = await import("../../brain/lessons.js");
    lessonsFromSelfReview(sides.map((s) => s.project_id), r.findings, ref, fixedFindings(t, parts));
  } catch { /* a lesson never breaks the step */ }
  return { status: "ok", note: `self-review: ${r.summary}` };
}

/**
 * Findings the plugin had to fix before this point (proven: the check that found them passes now): contract fix rounds
 * that left nothing open, live checks that failed in an earlier round and pass now (data.liveVerify.fixed, when the live
 * step records it), responsive issues marked fixed.
 */
export function fixedFindings(t: ReviewTask, parts: ReviewTask[] = []): Finding[] {
  const out: Finding[] = [];
  const cc = pick(t, parts, "crossContract");
  if (cc && Number(cc.rounds) > 0 && !arr(cc.open).length) {
    out.push({ severity: "major", finding: "the contract with a related ticket did not match and was fixed before the PR", evidence: `${cc.rounds} contract fix round${Number(cc.rounds) === 1 ? "" : "s"}`, fix: "", topic: "contract" });
  }
  const lv = pick(t, parts, "liveVerify");
  for (const x of arr(lv?.fixed)) out.push({ severity: "major", finding: short(x.detail ?? x.criterion ?? x, 240), evidence: short(x.path ?? "live verify", 160), fix: "", topic: topicOf(String(x.detail ?? x), "silent") });
  for (const x of arr(pick(t, parts, "responsive")?.issues).filter((i) => i?.fixed)) out.push({ severity: "major", finding: `${short(x.view, 40)}: ${short(x.detail, 200)}`, evidence: "responsive check", fix: "", topic: "responsive" });
  return out;
}

export const SELF_REVIEW_STEPS = { self_review: selfReviewStep };
