/**
 * criteria_verify (1.3 F2) – every acceptance criterion proven before a PR is proposed, and every admitted gap fixed or
 * accepted by you.
 *
 * A developer's review found PRs that each "passed" but did not do what the ticket asked, while the agents' own
 * summaries admitted it ("only on xl for now"). Nothing read those words and nothing checked the criteria one by one.
 *
 *  1. criteria: the analyst's acceptance criteria, else the existing-work check's, else the ticket's bullets, else 2-6
 *     written by a small agent (a small change gets them too – ensureCriteria also runs in the plan step);
 *  2. 🔵 a read-only `criteria-verifier` gets the criteria, the plan's criteria → tests map, the diff, the tests that
 *     ran and passed (their ids) and the live click-through (F3), and returns a status + evidence per criterion;
 *  3. ⚙ code decides (engine/evidence.ts): `met` needs a passed test id from THIS run's results or a passed live step;
 *     a cited test that did not run, a live step that is not in the live results and a file:line that does not exist
 *     are dropped – the criterion becomes unverified (or partial / missing as judged);
 *  4. ⚙ gapsFrom (engine/gaps.ts) reads what the change admits; a small agent maps each gap to a criterion;
 *  5. open criteria and the gaps that touch them go back to the implementer (with greenOrFix after), up to 2 rounds;
 *  6. then "fix gaps KAN-1 / accept gaps KAN-1" – asked in BOTH modes (approval action accept_gaps).
 *
 * settings.workflow.evidenceGate = "list": steps 1-4 only; nothing is asked, the PR lists what is open.
 * A lead (several repositories) checks all parts together; fixes go back to the parts (rework), like integration_check.
 *
 * Data: data.criteria (Criterion[]), data.gaps (Gap[]), data.criteriaVerify {rounds, verdict, at, accepted?, approvalId?}.
 */
import { audit } from "../../core/db.js";
import { truncate } from "../../core/util.js";
import * as G from "../../git/git.js";
import { untrusted } from "../../agents/runner.js";
import { notify } from "../../notify/router.js";
import { getTask, jiraKey, listTasks, partsOf, type Task } from "../tasks.js";
import type { StepCtx, StepResult } from "../steps.js";
import { judgeCriterion, type Criterion, type CriterionState, type Evidence } from "../evidence.js";
import { criteriaFrom, verdictOf } from "./audit.js";
import { gapsFrom, keepKnown, classifyGaps, gapsOf, type Gap } from "../gaps.js";
import { evidenceGateMode, sameCriterion, reviewGapText } from "../../policy/evidenceGate.js";
import { refOf } from "./common.js";

const MAX_ROUNDS = 2;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$/i;
const json = (o: unknown) => JSON.stringify(o, null, 1);
const q = (s: string, max = 160) => `"${truncate(String(s ?? "").replace(/\s+/g, " ").trim(), max)}"`;

// ------------------------------------------------------------------ criteria

/** The acceptance criteria of an item (a part reads its lead's): analyst → existing-work check → ticket bullets. */
export function criteriaTexts(t: Pick<Task, "data">): string[] {
  const holder = t.data?.leadId ? getTask(t.data.leadId) ?? t : t;
  const d = holder.data ?? {};
  const clean = (xs: unknown): string[] => (Array.isArray(xs) ? xs : []).map((x) => String(x ?? "").trim()).filter((x) => x.length > 2).slice(0, 12);
  const req = clean(d.requirements?.acceptanceCriteria);
  if (req.length) return req;
  const ew: { criterion: string; status: string }[] = Array.isArray(d.existingWork?.criteria) ? d.existingWork.criteria : [];
  const left = ew.filter((c) => c.status !== "done").map((c) => c.criterion);
  const fromCheck = clean(left.length ? left : ew.map((c) => c.criterion));
  if (fromCheck.length) return fromCheck;
  return clean(criteriaFrom(`${d.ticket?.description ?? ""}`));
}

/**
 * The criteria for this item, written down once: requirements.acceptanceCriteria (when empty) and data.criteria (each
 * unverified until criteria_verify proves it). With none anywhere a small agent writes 2-6 from the ticket.
 */
export async function ensureCriteria(ctx: StepCtx): Promise<string[]> {
  let list = criteriaTexts(ctx.task);
  if (!list.length) {
    try {
      const { ticketBlock } = await import("../steps.js");
      const r = await ctx.agent("criteria-writer", ticketBlock(ctx.task));
      list = (Array.isArray(r.data?.criteria) ? r.data.criteria : []).map((x: unknown) => String(x ?? "").trim()).filter((x: string) => x.length > 2).slice(0, 6);
    } catch { /* no criteria: criteria_verify says so */ }
  }
  if (!list.length) return [];
  const req = ctx.task.data.requirements ?? {};
  if (!(Array.isArray(req.acceptanceCriteria) && req.acceptanceCriteria.length) && !ctx.task.data.leadId) ctx.save({ requirements: { ...req, acceptanceCriteria: list } });
  const had: Criterion[] = Array.isArray(ctx.task.data.criteria) ? ctx.task.data.criteria : [];
  if (!had.length || list.some((c) => !had.some((h) => sameCriterion(h.text, c)))) {
    ctx.save({ criteria: list.map((text) => had.find((h) => sameCriterion(h.text, text)) ?? { text, status: "unverified" as CriterionState, evidence: [] }) });
  }
  return list;
}

/** plan_review (code part): every criterion needs an entry in the plan's criteriaMap with a test or a live path. */
export function unmappedCriteria(plan: any, criteria: string[]): { severity: "major"; file: string; description: string }[] {
  if (!plan || !Array.isArray(plan.criteriaMap)) return [];   // an older plan without the map: the reviewer judges it
  const map: any[] = plan.criteriaMap;
  const out: { severity: "major"; file: string; description: string }[] = [];
  for (const c of criteria) {
    const e = map.find((x) => sameCriterion(String(x?.criterion ?? ""), c));
    const tests = (Array.isArray(e?.tests) ? e.tests : []).filter((x: unknown) => String(x ?? "").trim());
    if (!e) out.push({ severity: "major", file: "plan", description: `criteriaMap has no entry for ${q(c, 120)} – name the test(s) or the live click path that prove it` });
    else if (!tests.length && !String(e.live ?? "").trim()) out.push({ severity: "major", file: "plan", description: `No test and no live check prove ${q(c, 120)}` });
  }
  return out;
}

// ------------------------------------------------------------------ evidence (code decides)

const normPath = (s: string) => String(s ?? "").replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase();

/**
 * The tests that ran and passed in this item's last run: the test files the change touched and the tests the
 * implementer says it added – only when the run passed (a failing or unavailable run proves nothing).
 */
export function passedTestIds(d: Record<string, any>, changed: string[], prefix = ""): string[] {
  if (d.testsUnavailable || !d.tests?.ran || !d.tests?.passed) return [];
  const names = [...(Array.isArray(d.implementation?.testsAdded) ? d.implementation.testsAdded : []), ...(Array.isArray(d.criteriaVerify?.testsAdded) ? d.criteriaVerify.testsAdded : [])]
    .map((x: unknown) => String(x ?? "").trim()).filter(Boolean);
  const files = changed.filter((f) => TEST_FILE.test(f.replace(/\\/g, "/")));
  return [...new Set([...files.map((f) => `${prefix}${f}`), ...names])].slice(0, 60);
}

/** A cited test id is one that ran and passed: the same id, a test inside a passed file (file::name), or a named test. */
export function testRan(ref: string, ids: string[]): boolean {
  const r = normPath(ref);
  if (!r) return false;
  return ids.some((raw) => {
    const id = normPath(raw);
    if (!id) return false;
    if (r === id) return true;
    if (/\.[a-z0-9]+$/.test(id) || id.includes("/")) return r.startsWith(id) && /^($|::|[:#\s>(.])/.test(r.slice(id.length));
    return id.length >= 8 && r.includes(id);
  });
}

interface LiveCheck { criterion: string; path: string; ok: boolean; detail: string; readBack?: { path: string; ok: boolean; detail: string } }
const liveChecks = (d: Record<string, any>): LiveCheck[] => (d.liveVerify?.ran && Array.isArray(d.liveVerify.checks) ? d.liveVerify.checks : []);
const liveOk = (c: LiveCheck) => !!c.ok && c.readBack?.ok !== false;
const liveDetail = (c: LiveCheck) => truncate(`${c.detail ?? ""}${c.readBack ? ` · read back ${c.readBack.path}: ${c.readBack.detail}` : ""}`, 300);

/**
 * The verifier's answer, judged by code against what really ran. Each of OUR criteria gets one entry (the verifier's,
 * matched by text or position); test evidence must be a passed test id, live evidence a step of the live results (its
 * ok taken from there), and read evidence a file:line that exists (judgeCriterion). The live results for a criterion are
 * added even when the verifier did not cite them.
 */
export function judgeVerification(raw: any, criteria: string[], o: { passed: string[]; live: LiveCheck[]; dirs?: string[] | Record<string, string> }): { criteria: Criterion[]; dropped: number } {
  const entries: any[] = Array.isArray(raw?.criteria) ? raw.criteria : [];
  let dropped = 0;
  const out = criteria.map((text, i) => {
    const e = entries.find((x) => sameCriterion(String(x?.criterion ?? ""), text)) ?? (entries.length === criteria.length ? entries[i] : undefined);
    const ev: Evidence[] = [];
    for (const x of Array.isArray(e?.evidence) ? e.evidence : []) {
      const kind = String(x?.kind ?? "read"), ref = String(x?.ref ?? "").trim(), detail = truncate(String(x?.detail ?? "").trim(), 300);
      if (!ref) { dropped++; continue; }
      if (kind === "test") { if (testRan(ref, o.passed)) ev.push({ kind: "test", ref, ok: true, detail }); else dropped++; continue; }
      if (kind === "live") {
        const c = o.live.find((l) => normPath(l.path) === normPath(ref) || (l.readBack && normPath(l.readBack.path) === normPath(ref)));
        if (c) ev.push({ kind: "live", ref, ok: liveOk(c), detail: liveDetail(c) }); else dropped++;
        continue;
      }
      ev.push({ kind: kind === "static" ? "static" : "read", ref, ok: x?.ok !== false, detail });
    }
    for (const c of o.live.filter((l) => sameCriterion(l.criterion, text))) {
      if (!ev.some((x) => x.kind === "live" && normPath(x.ref) === normPath(c.path))) ev.push({ kind: "live", ref: c.path, ok: liveOk(c), detail: liveDetail(c) });
    }
    const before = ev.filter((x) => x.kind === "read" || x.kind === "static").length;
    const judged = judgeCriterion({ text, status: e?.status ?? "unverified", evidence: ev }, o.dirs);
    dropped += before - judged.evidence.filter((x) => x.kind === "read" || x.kind === "static").length;
    // judgeCriterion keeps the text it is given; ours is the source of truth
    return { ...judged, text: truncate(text, 300) };
  });
  return { criteria: out, dropped };
}

// ------------------------------------------------------------------ messages

const ICON: Record<string, string> = { met: "✅", partial: "🟡", missing: "⬜", unverified: "❔" };
const SOURCE: Record<string, string> = { summary: "the builder's summary", assumption: "an assumption", outsideWork: "outside work", review: "review finding", diff: "in the code" };

/** Why a criterion is not met, with its evidence quoted. */
export function whyNotMet(c: Criterion): string {
  const failed = c.evidence.find((e) => !e.ok);
  if (failed) return `${failed.kind} ${failed.ref} failed: ${q(failed.detail, 120)}`;
  const read = c.evidence.find((e) => e.kind === "read" || e.kind === "static");
  if (c.status === "unverified") return `no passed test or live step proves it${read ? ` (code seen at ${read.ref}: ${q(read.detail, 100)})` : ""}`;
  return read ? `${read.ref}: ${q(read.detail, 120)}` : "no evidence it is built";
}

const gapLine = (g: Gap) => `${q(g.text, 160)} (${SOURCE[g.source] ?? g.source}${g.ref ? `, ${g.ref}` : ""})`;

/** The "fix or accept?" message: each open criterion with why, each gap quoted, the two replies. */
export function gapsMessage(ref: string, criteria: Criterion[], gaps: Gap[], rounds: number, live = ""): string {
  const lines = [
    `Not everything is proven yet${rounds ? ` (after ${rounds} fix round${rounds > 1 ? "s" : ""})` : ""}. Nothing is raised until you choose.`,
    live ? `**Live check:** ${live}` : "",
    criteria.length ? `**Criteria**\n${criteria.slice(0, 8).map((c) => `${ICON[c.status] ?? "•"} ${truncate(c.text, 160)} – ${c.status}: ${whyNotMet(c)}`).join("\n")}` : "",
    gaps.length ? `**Gaps the change admits**\n${gaps.slice(0, 8).map((g) => `- ${gapLine(g)}`).join("\n")}${gaps.length > 8 ? `\n- … and ${gaps.length - 8} more` : ""}` : "",
    `Reply "fix gaps ${ref}" (add what to fix) or "accept gaps ${ref}" – accepted gaps are listed in the PR.`,
  ];
  return lines.filter(Boolean).join("\n\n");
}

const cell = (s: string) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

/** The PR body's "Acceptance criteria" table and "Accepted gaps" list (empty when there are no criteria / gaps). */
export function criteriaReportMarkdown(d: Record<string, any>): string {
  const criteria: Criterion[] = (Array.isArray(d.criteria) ? d.criteria : []).filter((c: any) => c && String(c.text ?? "").trim());
  const gaps: Gap[] = Array.isArray(d.gaps) ? d.gaps : [];
  const accepted: string[] = Array.isArray(d.criteriaVerify?.accepted) ? d.criteriaVerify.accepted : [];
  const out: string[] = [];
  if (criteria.length) {
    const rows = criteria.map((c, i) => {
      const ev = (Array.isArray(c.evidence) ? c.evidence : []).slice(0, 2).map((e) => `${e.kind} \`${cell(e.ref)}\`${e.ok ? "" : " (failed)"}${e.detail ? ` – ${cell(truncate(e.detail, 120))}` : ""}`).join("; ");
      const acc = c.status !== "met" && accepted.some((a) => sameCriterion(a, c.text)) ? " (accepted)" : "";
      return `| ${i + 1} | ${cell(truncate(c.text, 200))} | ${ICON[c.status] ?? ""} ${c.status}${acc} | ${ev || (c.status === "met" ? "" : cell(whyNotMet(c)))} |`;
    });
    out.push(`**Acceptance criteria**\n\n| # | Criterion | Status | Evidence |\n|---|---|---|---|\n${rows.join("\n")}`);
  }
  const acc = gaps.filter((g) => g.accepted);
  if (acc.length) out.push(`**Accepted gaps** (accepted before the PR)\n${acc.map((g) => `- ${gapLine(g)}`).join("\n")}`);
  const open = gaps.filter((g) => !g.accepted);
  if (open.length) out.push(`**Open gaps** (not fixed, not accepted)\n${open.map((g) => `- ${gapLine(g)}`).join("\n")}`);
  return out.join("\n\n");
}

// ------------------------------------------------------------------ your reply

export type GapChoice = { kind: "accept" } | { kind: "fix"; words: string };
const PREFIX = "gaps: ";

/** The choice an accept_gaps approval carries: "gaps: accept|fix …", a change ("change: …") is a fix, a plain approve accepts, a rejection fixes. */
export function gapChoiceOf(a: { state: string; reason: string | null }): GapChoice | undefined {
  const reason = String(a.reason ?? "");
  if (a.state === "approved") {
    if (reason.startsWith(`${PREFIX}fix`)) return { kind: "fix", words: reason.slice(`${PREFIX}fix`.length).trim() };
    if (reason.startsWith("change: ")) return { kind: "fix", words: reason.slice("change: ".length).trim() };
    return { kind: "accept" };
  }
  if (a.state === "rejected") return { kind: "fix", words: reason.trim() };
  return undefined;                                              // expired / superseded: asked again
}

/** "fix gaps KAN-1 also on phones" / "accept gaps" / "KAN-1 accept the gaps" → the choice, the key and your words. */
export function parseGapsReply(text: string): { choice: "accept" | "fix"; ref?: string; words: string } | undefined {
  const K = "([A-Za-z][\\w-]*-\\d+(?:@[\\w.-]+)?)";
  const K2 = "[A-Za-z][\\w-]*-\\d+";
  const m = new RegExp(`^\\s*(?:${K}\\s+)?(fix|accept)\\s+(?:the\\s+|all\\s+)?gaps?\\b(?:\\s+(?:for|on|in)(?=\\s+${K2}))?\\s*(?:${K}\\b)?\\s*[:,.–-]?\\s*([\\s\\S]*)$`, "i").exec(String(text ?? ""));
  if (!m) return undefined;
  const choice = m[2].toLowerCase() as "accept" | "fix";
  const words = m[4].replace(/[.!\s]+$/, "").trim();
  if (choice === "accept" && words && !/^(please|thanks?|thank you|ok|all)$/i.test(words)) return undefined;   // "accept gaps but …" is not a plain accept
  return { choice, ref: m[1] ?? m[3], words };
}

/**
 * "fix gaps KAN-1 …" / "accept gaps KAN-1" in Teams: the reply to a gaps question. Without a key it answers the ticket
 * you are looking at, or the only one that asks. Undefined when no such question is waiting.
 */
export async function gapsReply(choice: "accept" | "fix", ref: string | undefined, words: string, who: string, opts: { focus?: string; channel?: string } = {}): Promise<string | undefined> {
  const A = await import("../../approvals/approvals.js");
  const waiting = listTasks({ states: ["AWAITING_APPROVAL"] }).filter((x) => { const a = A.latestApproval(x.id); return a?.state === "pending" && a.action === "accept_gaps"; });
  const named = (r: string) => waiting.find((x) => (x.source_ref ?? "").toUpperCase() === r.toUpperCase() || x.id === r || jiraKey(x).toUpperCase() === r.toUpperCase());
  const t = ref ? named(ref) : (opts.focus ? named(opts.focus) : undefined) ?? (waiting.length === 1 ? waiting[0] : undefined);
  if (!t) {
    if (!ref && waiting.length > 1) return `Several tickets wait on gaps: ${waiting.map((x) => x.source_ref ?? x.id).join(", ")}. Say "${choice} gaps <ticket>".`;
    return undefined;
  }
  const { decideAndApply } = await import("../engine.js");
  const r = await decideAndApply(t.id, "approved", who, opts.channel ?? "teams-personal", choice === "accept" ? `${PREFIX}accept` : `${PREFIX}fix${words ? ` ${words}` : ""}`);
  if (!r.ok) return r.message;
  const name = t.source_ref ?? t.id;
  return choice === "accept" ? `👍 ${name}: gaps accepted – they are listed in the PR.` : `👍 ${name}: fixing the gaps${words ? " with your note" : ""} – I'll check every criterion again.`;
}

// ------------------------------------------------------------------ the step

interface Folder { id: string; dir: string; baseSha: string; task: Task }
interface Verified { criteria: Criterion[]; gaps: Gap[]; open: Criterion[]; openGaps: Gap[]; dropped: number }

const skip = (why: string): StepResult => ({ status: "ok", note: `criteria check skipped – ${why}` });

/** The folders to judge: this item's worktree, or every ready part of a lead. */
function foldersOf(t: StepCtx["task"]): Folder[] {
  if (t.playbook === "dev-lead") {
    return partsOf(t.id).filter((p) => p.state === "PART_READY" && p.worktree && p.data.baseSha).map((p) => ({ id: p.project_id, dir: p.worktree!, baseSha: p.data.baseSha, task: p }));
  }
  return t.worktree && t.data.baseSha ? [{ id: t.project_id, dir: t.worktree, baseSha: t.data.baseSha, task: t }] : [];
}

/** One verification: the verifier, code judgement, gaps. Saves data.criteria, data.gaps and data.criteriaVerify. */
async function verifyOnce(ctx: StepCtx, criteria: string[], folders: Folder[], rounds: number): Promise<Verified> {
  const { ticketBlock } = await import("../steps.js");
  const many = folders.length > 1;
  const passed: string[] = [];
  const diffs: string[] = [];
  let gaps: Gap[] = [];
  let unavailable = "";
  for (const f of folders) {
    const fd = f.task.id === ctx.task.id ? ctx.task.data : (getTask(f.task.id) ?? f.task).data;
    const diff = G.diffAgainst(f.dir, f.baseSha);
    passed.push(...passedTestIds(fd, G.changedFiles(f.dir, f.baseSha), many ? `${f.id}/` : ""));
    if (fd.testsUnavailable) unavailable = `${unavailable ? `${unavailable}; ` : ""}${many ? `${f.id}: ` : ""}${fd.testsUnavailable.reason}`;
    diffs.push(many ? `### ${f.id}\n${untrusted(`diff:${f.id}`, truncate(diff, Math.floor(30_000 / folders.length)))}` : untrusted("diff", truncate(diff, 30_000)));
    gaps.push(...gapsFrom({ data: { ...fd, gaps: [] } }, diff, many ? `${f.id}: ` : ""));
  }
  // a lead's own assumptions and outside work (its parts' are read above)
  if (!folders.some((f) => f.task.id === ctx.task.id)) gaps.push(...gapsFrom({ data: { assumptions: ctx.task.data.assumptions, plan: ctx.task.data.plan } }, "", ""));
  gaps = keepKnown(gaps, ctx.task.data.gaps);
  const d = ctx.task.data;
  const live = liveChecks(d);
  const tests = unavailable && !passed.length ? `NOT run on this computer (${unavailable}) – no test can prove a criterion`
    : passed.length ? passed.map((x) => `- ${x}`).join("\n") : "none (no test that ran and passed belongs to this change)";
  const liveText = d.liveVerify?.ran
    ? live.map((c) => `- ${c.ok ? "passed" : "FAILED"} ${c.path} (${c.criterion}): ${c.detail}${c.readBack ? ` · read back ${c.readBack.path}: ${c.readBack.ok ? "ok" : "FAILED"} ${c.readBack.detail}` : ""}`).join("\n") || "ran, no steps"
    : `did not run${d.liveVerify?.skipped ? ` (${d.liveVerify.skipped})` : ""}`;
  const map = Array.isArray(d.plan?.criteriaMap) ? d.plan.criteriaMap : [];
  const prompt = [
    ticketBlock(ctx.task),
    `## Acceptance criteria\n${criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`,
    map.length ? `## The plan's criteria → tests / live map\n${json(map)}` : "",
    `## Tests that ran and passed (cite these ids exactly; nothing else counts as a test)\n${tests}`,
    `## Live click-through\n${liveText}`,
    `## The change${many ? ` (current directory = ${folders[0].id}; additional folders: ${folders.slice(1).map((f) => `${f.id} = ${f.dir}`).join(", ")}; write read evidence as <repository id>/<path>:<line>)` : ""}\n${diffs.join("\n\n")}`,
    "Judge each criterion with evidence. Do not modify anything.",
  ].filter(Boolean).join("\n\n");
  const r = await ctx.agent("criteria-verifier", prompt, { cwd: folders[0].dir, dirs: folders.slice(1).map((f) => f.dir), tools: ["Read", "Grep", "Glob"], maxTurns: 15 });
  const dirs = many ? Object.fromEntries(folders.map((f) => [f.id, f.dir])) : [folders[0].dir];
  const j = judgeVerification(r.data, criteria, { passed, live, dirs });
  if (gaps.some((g) => g.criterion === undefined)) gaps = await classifyGaps(ctx, gaps, criteria);
  const accepted: string[] = Array.isArray(d.criteriaVerify?.accepted) ? d.criteriaVerify.accepted : [];
  const open = j.criteria.filter((c) => c.status !== "met" && !accepted.some((a) => sameCriterion(a, c.text)));
  const openGaps = gaps.filter((g) => !g.accepted);
  const verdict = !open.length && !openGaps.length ? (j.criteria.every((c) => c.status === "met") ? "complete" : "accepted") : verdictOf(j.criteria.map((c) => (c.status === "unverified" ? "partial" : c.status)));
  ctx.save({ criteria: j.criteria, gaps, criteriaVerify: { ...(ctx.task.data.criteriaVerify ?? {}), rounds, verdict, at: new Date().toISOString(), runNo: ctx.task.run_no, dropped: j.dropped } });
  audit("service", "criteria.verified", ctx.task.id, { criteria: j.criteria.map((c) => c.status), gaps: gaps.length, open: open.length, openGaps: openGaps.length, dropped: j.dropped, rounds });
  return { criteria: j.criteria, gaps, open, openGaps, dropped: j.dropped };
}

/** What goes back to the builder: the open criteria (with why) and the gaps that touch them (or, on your "fix", all gaps). */
function fixList(v: Verified, all: boolean, prefixFor?: string): string {
  const mine = (g: Gap) => !prefixFor || g.text.startsWith(`${prefixFor}: `) || (g.ref ?? "").startsWith(`${prefixFor}`) || (!g.ref && !/^[\w.-]+: /.test(g.text));
  const lines = v.open.map((c) => `- [${c.status}] ${c.text} – ${whyNotMet(c)}${gapsOf(v.openGaps, c.text).filter(mine).map((g) => `\n  - admitted: ${gapLine(g)}`).join("")}`);
  const loose = v.openGaps.filter((g) => (all || g.criterion) && !v.open.some((c) => sameCriterion(g.criterion, c.text)) && mine(g));
  if (loose.length) lines.push(...loose.map((g) => `- gap: ${gapLine(g)}`));
  return lines.join("\n");
}

const FIX_RULES = "Build what is missing and finish every shortcut you or an earlier round left (TODO, 'for now', 'only on …'). For each criterion add or fix a focused test that proves it – name it after the behaviour – and make sure it runs with the project's test command. Do not weaken, skip or delete existing tests or checks. Keep the change minimal. In your summary say per criterion which test proves it.";

/** A fix round in this item's own folder: the implementer, then the checks + tests (greenOrFix). A result stops the step. */
async function fixHere(ctx: StepCtx, wt: string, v: Verified, words: string, all: boolean): Promise<StepResult | undefined> {
  const S = await import("../steps.js");
  const { extraAgentCommands } = await import("../standardsGuard.js");
  const { FIX_TURNS } = await import("../attempts.js");
  const testCmd = ctx.task.data.testsUnavailable ? undefined : S.testCommandOf(ctx);
  const r = await ctx.agent("implementer", [
    S.ticketBlock(ctx.task),
    `## Acceptance criteria not proven yet – make each one true AND proven\n${fixList(v, all)}`,
    words ? `## What you asked for\n${untrusted("owner-note", words)}` : "",
    FIX_RULES,
    `## Plan\n${json(ctx.task.data.plan ?? {})}`,
  ].filter(Boolean).join("\n\n"), { cwd: wt, allow: S.implementerAllow(S.isSafeTestsOnly(ctx) ? undefined : testCmd, extraAgentCommands(ctx.project)), maxTurns: FIX_TURNS, softMaxTurns: true });
  if (G.git(wt, ["status", "--porcelain"], { allowFail: true }).trim()) S.commitWithConvention(ctx, wt, "complete the acceptance criteria");
  const added = (Array.isArray(r.data?.testsAdded) ? r.data.testsAdded : []).map((x: unknown) => String(x ?? "").trim()).filter(Boolean);
  const cv = ctx.task.data.criteriaVerify ?? {};
  ctx.save({ criteriaVerify: { ...cv, testsAdded: [...new Set([...(cv.testsAdded ?? []), ...added])].slice(0, 40) } });
  const g = await S.greenOrFix(ctx, wt, "After the criteria fixes");
  if (!g.ok && g.needsPerson) return undefined;                 // a person's check is asked about at the final check
  if (!g.ok) return S.stuckResult(ctx, { step: "criteria_verify", failed: S.failureSummary(g.failure), tried: `${g.rounds} fix rounds after the criteria fixes` });
  if (testCmd && !g.untested) ctx.save({ tests: { ...(ctx.task.data.tests ?? {}), ran: true, passed: true } });
  // review findings you asked to fix: one fresh combined review says which are still open
  if (all && v.openGaps.some((g) => g.source === "review")) await recheckReview(ctx, wt);
  return undefined;
}

/** After a fix of open review findings: one combined reviewer on the new diff; its blocker / major issues replace them. */
async function recheckReview(ctx: StepCtx, wt: string): Promise<void> {
  const { ticketBlock } = await import("../steps.js");
  const open = (ctx.task.data.unresolvedIssues ?? []).filter((x: any) => x?.severity === "blocker" || x?.severity === "major");
  try {
    const r = await ctx.agent("reviewer:combined", [
      "Check correctness, security and whether the ticket is fully implemented and tested. These findings were open before the last fix – report each one that is still not fixed, plus any new blocker or major problem.",
      ticketBlock(ctx.task),
      `## Findings that were open\n${open.map((x: any) => `- ${reviewGapText(x)}`).join("\n")}`,
      `## Diff\n${untrusted("diff", truncate(G.diffAgainst(wt, ctx.task.data.baseSha), 30_000))}`,
    ].join("\n\n"));
    const issues = (Array.isArray(r.data?.issues) ? r.data.issues : []).map((x: any) => ({ reviewer: "combined", ...x }));
    ctx.save({ unresolvedIssues: [...(ctx.task.data.unresolvedIssues ?? []).filter((x: any) => !(x?.severity === "blocker" || x?.severity === "major")), ...issues.filter((x: any) => x.severity === "blocker" || x.severity === "major")] });
  } catch { /* the findings stay open – asked again */ }
}

/** The last verification as saved (your "fix gaps" works on what you were shown – no new verifier call). */
function savedVerified(d: Record<string, any>): Verified {
  const criteria: Criterion[] = Array.isArray(d.criteria) ? d.criteria : [];
  const gaps: Gap[] = Array.isArray(d.gaps) ? d.gaps : [];
  const accepted: string[] = Array.isArray(d.criteriaVerify?.accepted) ? d.criteriaVerify.accepted : [];
  return { criteria, gaps, open: criteria.filter((c) => c.status !== "met" && !accepted.some((a) => sameCriterion(a, c.text))), openGaps: gaps.filter((g) => !g.accepted), dropped: 0 };
}

/** A lead: the fixes go back to the parts (each part re-builds with them, like the integration check). Undefined: nothing to send. */
async function fixParts(ctx: StepCtx, v: Verified, words: string, all: boolean): Promise<StepResult | undefined> {
  const S = await import("../steps.js");
  const parts = partsOf(ctx.task.id).filter((p) => p.state === "PART_READY");
  let sent = 0;
  for (const p of parts) {
    const list = fixList(v, all, p.project_id);
    if (!list) continue;
    S.reworkPart(p, `The criteria check of ${refOf(ctx.task)} found criteria not proven yet (fix your repository's side; skip what belongs to the other one):\n${list}${words ? `\nThe owner asked: ${words}` : ""}\n${FIX_RULES}`);
    sent++;
  }
  if (!sent) return undefined;
  return { status: "wait", state: "WAITING_PARTS", note: `sent criteria fixes to ${sent} part(s)` };
}

/** The live check's state when it failed or could not run (F3 data.liveVerify), quoted; "" otherwise or once accepted. */
function liveLine(d: Record<string, any>): string {
  const lv = d.liveVerify;
  if (!lv || lv.ok !== false || d.criteriaVerify?.liveAccepted) return "";
  const bad = (Array.isArray(lv.checks) ? lv.checks : []).filter((c: any) => c && !c.ok).slice(0, 3);
  return lv.ran ? `failed – ${bad.map((c: any) => `${c.path}: ${q(c.detail, 100)}`).join("; ") || "see the report"}` : `could not run${lv.cause ? ` – ${q(lv.cause, 120)}` : ""}`;
}

/** Ask "fix or accept?" – in both modes (auto mode never accepts a gap for you). */
async function askGaps(ctx: StepCtx, v: Verified, rounds: number): Promise<StepResult> {
  const A = await import("../../approvals/approvals.js");
  const t = ctx.task;
  const ap = A.requestApproval(t.id, "accept_gaps", {});
  ctx.save({ criteriaVerify: { ...(ctx.task.data.criteriaVerify ?? {}), approvalId: ap.id, askNext: false } });
  const ref = t.source_ref ?? t.id;
  await notify({ kind: "approval_needed", taskId: t.id, taskRef: ref, approvalId: ap.id, approvalAction: "accept_gaps", dedupeKey: ap.id,
    title: `🧩 ${ref} – fix or accept the gaps?`, body: gapsMessage(jiraKey(t) || ref, v.open, v.openGaps, rounds, liveLine(t.data)), url: t.data.ticket?.url });
  return { status: "await_approval", approvalId: ap.id };
}

/** You accepted: every open gap and criterion is recorded as accepted (listed in the PR). */
function acceptAll(ctx: StepCtx, who: string | null): StepResult {
  const d = ctx.task.data;
  const gaps: Gap[] = (Array.isArray(d.gaps) ? d.gaps : []).map((g: Gap) => ({ ...g, accepted: true }));
  const cv = d.criteriaVerify ?? {};
  const open = (Array.isArray(d.criteria) ? d.criteria : []).filter((c: Criterion) => c.status !== "met").map((c: Criterion) => c.text);
  const accepted = [...new Set([...(Array.isArray(cv.accepted) ? cv.accepted : []), ...open])];
  const liveAccepted = d.liveVerify?.ok === false ? true : cv.liveAccepted;
  ctx.save({ gaps, criteriaVerify: { ...cv, approvalId: null, askNext: false, accepted, acceptedAt: new Date().toISOString(), acceptedBy: who, verdict: "accepted", ...(liveAccepted ? { liveAccepted: true } : {}) } });
  audit("service", "criteria.accepted", ctx.task.id, { criteria: open.length, gaps: gaps.length, by: who });
  return { status: "ok", note: `you accepted ${open.length} open criteri${open.length === 1 ? "on" : "a"} and ${gaps.length} gap${gaps.length === 1 ? "" : "s"} – listed in the PR` };
}

export async function criteriaVerify(ctx: StepCtx): Promise<StepResult> {
  const lead = ctx.task.playbook === "dev-lead";
  if (lead) {
    const S = await import("../steps.js");
    const sup = await S.superviseParts(ctx);
    if (sup.status !== "ok") return sup;
  }
  const folders = foldersOf(ctx.task);
  if (!folders.length) return skip(lead ? "no finished parts" : "no workspace");
  let cv: Record<string, any> = ctx.task.data.criteriaVerify ?? {};
  // a new run (the PR approval sent it back with feedback): fresh fix rounds
  if (cv.runNo !== undefined && cv.runNo !== ctx.task.run_no) { cv = { ...cv, rounds: 0, askNext: false }; ctx.save({ criteriaVerify: cv }); }

  // your answer to "fix or accept?"
  let words = "";
  let userFix = false;
  if (cv.approvalId) {
    const A = await import("../../approvals/approvals.js");
    const a = A.getApproval(cv.approvalId);
    if (a?.state === "pending") return { status: "await_approval", approvalId: a.id };
    const choice = a ? gapChoiceOf(a) : undefined;
    ctx.save({ criteriaVerify: { ...cv, approvalId: null } });
    cv = ctx.task.data.criteriaVerify;
    if (choice?.kind === "accept") return acceptAll(ctx, a?.approver ?? null);
    if (choice?.kind === "fix") { words = choice.words; userFix = true; }
  }

  const criteria = await ensureCriteria(ctx);
  if (!criteria.length) return skip("no acceptance criteria could be found or written");
  const mode = evidenceGateMode(ctx.settings);
  const canTest = !ctx.task.data.testsUnavailable && !!(await import("../steps.js")).testCommandOf(ctx);
  let rounds = Number(cv.rounds) || 0;

  if (userFix) {
    // your "fix gaps": one round with everything you were shown (your words first), then judged again and – if anything
    // is still open – asked again (no automatic rounds after yours)
    const v0 = savedVerified(ctx.task.data);
    ctx.save({ criteriaVerify: { ...ctx.task.data.criteriaVerify, askNext: true } });
    audit("service", "criteria.fix_requested", ctx.task.id, { open: v0.open.length, gaps: v0.openGaps.length, words: truncate(words, 200) });
    if (lead) { const sent = await fixParts(ctx, v0, words, true); if (sent) return sent; }
    else { const stop = await fixHere(ctx, folders[0].dir, v0, words, true); if (stop) return stop; }
  }

  for (;;) {
    const v = await verifyOnce(ctx, criteria, lead ? foldersOf(ctx.task) : folders, rounds);
    // F3: a live check that failed or could not run (ok:false) is open too, until fixed or accepted
    const lv = ctx.task.data.liveVerify;
    const liveOpen = !!lv && lv.ok === false && !ctx.task.data.criteriaVerify?.liveAccepted;
    if (!v.open.length && !v.openGaps.length && !liveOpen) {
      ctx.save({ criteriaVerify: { ...ctx.task.data.criteriaVerify, askNext: false } });
      return { status: "ok", note: `${v.criteria.length} criteria proven${v.gaps.length ? `; ${v.gaps.length} gap(s) accepted` : ""}` };
    }
    const summary = `${v.open.length} criteri${v.open.length === 1 ? "on" : "a"} not proven, ${v.openGaps.length} gap(s) open${liveOpen ? ", live check not passed" : ""}`;
    if (mode === "list") return { status: "ok", note: `${summary} – listed in the PR` };
    // what a fix round can change: built-but-unproven needs a test that can run here
    const fixable = v.open.filter((c) => c.status !== "unverified" || canTest).length + v.openGaps.filter((g) => g.criterion).length;
    if (ctx.task.data.criteriaVerify?.askNext || rounds >= MAX_ROUNDS || !fixable) return askGaps(ctx, v, rounds);
    rounds++;
    ctx.save({ criteriaVerify: { ...ctx.task.data.criteriaVerify, rounds } });
    audit("service", "criteria.fix_round", ctx.task.id, { round: rounds, open: v.open.map((c) => c.status), gaps: v.openGaps.length });
    if (lead) { const sent = await fixParts(ctx, v, "", false); if (sent) return sent; return askGaps(ctx, v, rounds); }
    const stop = await fixHere(ctx, folders[0].dir, v, "", false);
    if (stop) return stop;
  }
}

export const CRITERIA_VERIFY_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  criteria_verify: (ctx) => criteriaVerify(ctx),
};
