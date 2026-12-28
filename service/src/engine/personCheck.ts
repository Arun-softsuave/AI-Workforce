/**
 * CI checks that only a person can decide – evals and recorded baselines ("is the new result right?").
 *
 * 20 Nov: KAN-54's "Regression replay" failed and the plugin said only "fails – a person decides". The real answer was
 * in the replay's own report: 224 differences, ALL three new empty fields the change adds, not one verdict changed –
 * and the repository documents how an intended change is accepted (`run_regression.py baseline`). Nobody was told.
 *
 * Now:
 *   - explainPersonCheck: a read-only agent reads the failing output, the report files the run wrote and the
 *     repository's OWN documentation for that check (script help, README, workflow comments) and says, plainly, what
 *     changed, whether any result flipped, and the repository's documented command to accept an intended change.
 *   - the person decides in Teams: "accept results KAN-54@nue-backend Regression replay".
 *   - acceptResultsHere: runs that command exactly as the CI job runs (its services, its settings), checks the job now
 *     passes, and commits only the files the command rewrote. Never on the plugin's own initiative.
 */
import fs from "node:fs";
import path from "node:path";
import * as G from "../git/git.js";
import { audit } from "../core/db.js";
import { logger } from "../core/log.js";
import { truncate, truncateMiddle, sha256 } from "../core/util.js";
import { getTask, mergeData, type Task } from "./tasks.js";
import type { StepCtx } from "./steps.js";

export interface PersonCheckInfo {
  check: string;
  /** Plain words: what changed and why it fails. */
  summary: string;
  /** Did any pass / fail verdict change (the thing that matters), as far as the output says. */
  resultsChanged: "none" | "some" | "unknown";
  /** Every difference is something the change ADDS (new fields, new lines) – nothing existing changed. */
  additiveOnly: boolean;
  /** The repository's documented command that accepts an intended change (rewrites the expected results). */
  acceptCommand?: string;
  /** What the agent proposed when it was not a single safe command (shown, never run). */
  acceptProposed?: string;
  /** Where the repository documents it (file:line). */
  acceptSource?: string;
  /** Accepting calls a paid AI model / external service (then a person runs it). */
  acceptCallsModel: boolean;
  recommendation: string;
  head?: string;
  /** The explanation saw the run's full report (not only its log). */
  hadReport?: boolean;
  /** A second look at the same commit was already taken. */
  lookedAgain?: boolean;
  at: string;
}

/** A command that is safe to run when a person accepts: one program with arguments – no chaining, pipes or redirects, no deletes or pushes. */
export function safeAcceptCommand(cmd: string | undefined): string | undefined {
  const c = (cmd ?? "").trim();
  if (!c || c.length > 400) return undefined;
  if (/[;&|`<>]|\$\(|\r|\n/.test(c.replace(/="?\$\{?[A-Za-z_][A-Za-z0-9_]*\}?"?/g, ""))) return undefined;   // NAME="$OTHER" prefixes are fine
  if (/\b(rm|del|rmdir|curl|wget|git|gh|sudo|ssh|scp|docker|kubectl|aws|az|gcloud|npm\s+publish|pip\s+install)\b/i.test(c.replace(/^([A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s+)*/, "").split(/\s+/).slice(0, 2).join(" "))) return undefined;
  return c;
}

/**
 * A long result report made readable: its opening (the summary) and EVERY difference row of its tables grouped by kind
 * – `| path | before | after |` rows with list positions removed – with counts. 20 Nov: the replay report was 197 KB;
 * cut to its first 14 KB the explainer saw one scenario. Grouped it is three lines: 166× `…edit_reason` <absent> → null,
 * 29× `…edit_result` <absent> → null, 29× `…suggestions` <absent> → []. Reports without such tables keep their opening.
 */
export function reportDigest(text: string, head = 5000, maxKinds = 40): string {
  const kinds = new Map<string, number>();
  let rows = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\|\s*`?([^|`]+?)`?\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/.exec(line);
    if (!m || /^[-:\s]+$/.test(m[1]) || /^(path|field|key|name)$/i.test(m[1].trim())) continue;
    if (!/[.[\]/]/.test(m[1])) continue;                                     // a path-like first column only (not a summary table)
    rows++;
    const k = `\`${m[1].trim().replace(/\[\d+\]/g, "[]")}\`: ${m[2] || "∅"} → ${m[3] || "∅"}`;
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  const top = text.slice(0, head);
  if (!rows) return top;
  const grouped = [...kinds].sort((a, b) => b[1] - a[1]);
  return `${top}${text.length > head ? "\n…" : ""}\n\n## Every difference row in this report, grouped (${rows} rows, ${grouped.length} kinds)\n${grouped.slice(0, maxKinds).map(([k, n]) => `- ${n}× ${truncate(k, 260)}`).join("\n")}${grouped.length > maxKinds ? `\n- … ${grouped.length - maxKinds} more kinds` : ""}`;
}

// ------------------------------------------------------------------ planned: the recorded results a change touches

export interface RecordedCheck { repo: string; check: string; why: string }

/** Test, documentation and CI files – a change to only these leaves an eval's recorded results alone. */
const NOT_RUN_CODE = /(^|\/)(tests?|__tests__|spec|docs?|\.github|e2e)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|\.(md|txt|rst)$/i;

/**
 * The repository's own CI checks that compare against RECORDED results (evals, replays, golden files – the person's
 * checks) and that the planned files can change: a workflow `paths:` filter that matches them, or – no filter – any
 * planned change to the code it runs. Read from the repository's workflows; nothing per project. 20 Nov: KAN-54 added
 * three fields to the assistant's output; the plan never said its regression replay would then need new expected
 * results, and the PR failed in CI. Named in the plan now, so you decide it up front.
 */
export async function recordedChecksFor(project: { id: string; local: { path: string } }, files: string[]): Promise<RecordedCheck[]> {
  const { detectCiPipeline, globToRegExp } = await import("../brain/ciPipeline.js");
  let ci: Awaited<ReturnType<typeof detectCiPipeline>>;
  try { ci = detectCiPipeline(project.local.path); } catch { return []; }
  const code = files.map((f) => String(f).replace(/\\/g, "/").replace(/^\[[^\]]+\]\s*/, "").split(/\s+[–-]\s+|\s+\(/)[0].trim()).filter((f) => f && !NOT_RUN_CODE.test(f));
  const out: RecordedCheck[] = [];
  for (const j of ci?.jobs ?? []) {
    if (!j.onPullRequest || j.fixable !== "human") continue;
    const hit = j.paths?.length ? code.filter((f) => j.paths!.some((p) => globToRegExp(p).test(f))) : code;
    if (!hit.length) continue;
    out.push({ repo: project.id, check: j.name, why: j.paths?.length ? `its workflow runs for ${hit.slice(0, 3).join(", ")}${hit.length > 3 ? ", …" : ""}` : "it runs the application code this change edits" });
  }
  return out;
}

/** The plan text for them (a step and a section). */
export function recordedChecksPlanStep(rc: RecordedCheck[]): string {
  return `Run the recorded-results check${rc.length > 1 ? "s" : ""} ${rc.map((r) => `"${r.check}"`).join(", ")} here before the PR. If this change only ADDS to their results (no pass/fail changes), the new expected results are re-recorded with the repository's own command and committed in this PR when you approve it; anything else stops and asks you.`;
}

/** This check was named in the plan (the item's own plan or its ticket's). */
export function plannedRecordedCheck(itemId: string, check: string): boolean {
  const t = getTask(itemId);
  const lead = t?.data?.leadId ? getTask(t.data.leadId) : undefined;
  const n = check.trim().toLowerCase();
  return [t, lead].some((x) => ((x?.data?.plan?.recordedChecks ?? []) as RecordedCheck[]).some((r) => r.check.trim().toLowerCase() === n && (!t || r.repo === t.project_id)));
}

/** Results a person can approve WITH the PR: no verdict changed, only additions, the repository's own one-line accept command, no paid model. */
export function acceptableWithPr(info: PersonCheckInfo | undefined): info is PersonCheckInfo & { acceptCommand: string } {
  return !!info && info.resultsChanged === "none" && info.additiveOnly && !!info.acceptCommand && !info.acceptCallsModel;
}

/**
 * After you approved the PR (which also accepted the planned new results): re-record them now, just before the push –
 * the job is run as CI runs it, must pass, and only the rewritten files are committed. The PR text says so. A failure
 * stops before anything is pushed. Undefined = nothing to do / done.
 */
export async function acceptWithPrNow(ctx: StepCtx, wt: string, by: string): Promise<{ status: "pause"; reason: string } | undefined> {
  const p = ctx.task.data?.acceptWithPr as { check: string; command: string } | undefined;
  if (!p || ctx.task.data?.acceptWithPrDone) return undefined;
  const from = G.headSha(wt);
  const a = await acceptResultsHere(ctx, wt, p.check, p.command, by);
  const ref = ctx.task.source_ref ?? ctx.task.id;
  if (!a.ok) return { status: "pause", reason: `You approved the PR, which also accepts the new results for "${p.check}" – but re-recording them here did not work: ${a.why}\nNothing is pushed. Re-record them as your team does and say "resume ${ref}", or say what is wrong and I fix the code.` };
  const note = `**Recorded results:** the expected results of "${p.check}" were re-recorded with the repository's own \`${p.command}\` (only additions, no pass/fail change – accepted by ${by} with this PR). Files: ${a.files.slice(0, 8).map((f) => `\`${f}\``).join(", ")}${a.files.length > 8 ? ` (+${a.files.length - 8})` : ""}.`;
  const report = ctx.task.data?.report;
  ctx.save({ acceptWithPrDone: { from, to: G.headSha(wt), files: a.files, by, at: new Date().toISOString() }, ...(report ? { report: { ...report, body: `${report.body ?? ""}\n\n${note}` } } : {}) });
  return undefined;
}

/** The commit after the approval is exactly the re-recorded results that approval covered (not a change after it). */
export function onlyAcceptedSinceApproval(t: Pick<Task, "data">, approvedHead: string | null | undefined, wt: string): boolean {
  const d = t.data?.acceptWithPrDone;
  return !!d && !!approvedHead && d.from === approvedHead && G.headSha(wt) === d.to;
}

/**
 * 2.7: every commit since the approval is one the plugin itself made for that approval – the latest base merged in right
 * before the push (data.baseAfterApproval) and/or the re-recorded results (data.acceptWithPrDone), in either order.
 * Any other change after the approval is still stale.
 */
export function onlyOursSinceApproval(t: Pick<Task, "data">, approvedHead: string | null | undefined, wt: string): boolean {
  if (!approvedHead) return false;
  const links = [t.data?.baseAfterApproval, t.data?.acceptWithPrDone, t.data?.gitLayerAfterApproval].filter((x): x is { from: string; to: string } => !!x?.from && !!x?.to);
  let at = approvedHead;
  for (let pass = 0; pass < 2; pass++) for (const l of links) if (l.from === at) at = l.to;
  return at !== approvedHead && G.headSha(wt) === at;
}

/** The saved explanations of a ticket part (or its parts). */
export function personChecksOf(itemId: string): Record<string, PersonCheckInfo> {
  return (getTask(itemId)?.data?.personChecks ?? {}) as Record<string, PersonCheckInfo>;
}

/**
 * Explain a failing person's check (cached per check and commit). Undefined when no agent could look (then the plain
 * failure is shown).
 */
/** The ticket's acceptance criteria as lines ("" when none). */
function criteriaLines(t: Task): string {
  const c: string[] = t.data?.requirements?.acceptanceCriteria ?? [];
  return c.length ? `\nAcceptance criteria:\n${c.map((x) => `- ${x}`).join("\n")}` : "";
}

export async function explainPersonCheck(ctx: StepCtx, o: { check: string; output: string; cwd: string; head?: string; itemId?: string; report?: string }): Promise<PersonCheckInfo | undefined> {
  const itemId = o.itemId ?? ctx.task.id;
  const saved = personChecksOf(itemId)[o.check];
  // the same commit: reuse – unless that explanation had no report and one is here now
  // …and one more look when it found no way to accept the results at all (a dropped proposal must not stick)
  const sameHead = !!(saved && o.head && saved.head === o.head);
  // 2.4 (C5): the same failure text (whatever commit the caller sees – PR head or local head) is the same explanation
  const outHash = sha256(String(o.output ?? "")).slice(0, 16);
  const sameFailure = !!(saved && (saved as any).outHash === outHash);
  if ((sameHead || sameFailure) && (saved!.hadReport || !o.report) && (saved!.acceptCommand || saved!.acceptProposed || saved!.lookedAgain)) return saved!;
  // report files the run wrote (paths named in the output, e.g. "report: evals/…/x.md") – read before the folder is cleaned
  const reports: string[] = [];
  for (const m of o.output.matchAll(/(?:^|\s)([\w./\\-]+\.(?:md|json|txt|html))\b/gm)) {
    const p = path.isAbsolute(m[1]) ? m[1] : path.join(o.cwd, m[1]);
    if (reports.length < 2 && fs.existsSync(p) && fs.statSync(p).size < 2_000_000 && !reports.includes(p)) reports.push(p);
  }
  const reportText = o.report || reports.map((p) => { try { return `### ${path.relative(o.cwd, p).replace(/\\/g, "/")}\n${truncate(fs.readFileSync(p, "utf8"), 12_000)}`; } catch { return ""; } }).filter(Boolean).join("\n\n");
  const { untrusted } = await import("../agents/runner.js");
  const prompt = [
    `## The CI check "${o.check}" fails on this change. It compares against recorded / expected results, so a PERSON decides whether the new results are right – you only explain.`,
    // 2.4 (P5): what the ticket asked for, so an INTENDED difference can be told from a wrong one
    `## Ticket\n${ctx.task.source_ref ?? ""} ${ctx.task.title ?? ""}\n${truncate(String(ctx.task.data?.plan?.summary ?? ""), 800)}\n${truncateMiddle(String(ctx.task.data?.ticket?.description ?? ""), 1500, 0.6)}${criteriaLines(ctx.task)}`,
    `## The check's output (start and end)\n${untrusted("check-output", truncateMiddle(o.output, 8000, 0.25))}`,
    reportText ? `## Report files the run wrote\n${untrusted("check-report", reportText)}` : "",
    [
      "Do this (read only – change nothing):",
      "1. From the output and report: what exactly differs, grouped by kind (e.g. \"166× new field edit_reason = null\"). Did any pass/fail verdict change? Is every difference something this change ADDS (new fields, new lines), or did existing values change?",
      "2. Find how THIS repository says an intended change is accepted for this check: the script's own help/docstring, README / docs, comments in .github/workflows. Give that exact command as it would run from the repository root (with the same arguments the CI job passes, e.g. --root / --scenarios / --label), and where it is documented (file:line). Say whether it calls a paid AI model or an external service.",
      "3. A short recommendation for the person (one or two sentences), e.g. \"accept – only new empty fields\" or \"look first – 2 verdicts flipped\".",
      "If something can't be told from what you can read, say so – never guess a command.",
    ].join("\n"),
  ].filter(Boolean).join("\n\n");
  let r: any;
  try {
    r = await ctx.agent("ci-explainer", prompt, { cwd: o.cwd, maxTurns: 25, tools: ["Read", "Grep", "Glob"], allow: ["Read", "Grep", "Glob"] });
  } catch (e: any) { logger.warn("person check explanation failed", { check: o.check, error: e.message }); return undefined; }
  const d = r?.data ?? {};
  if (!d.summary) return undefined;
  const info: PersonCheckInfo = {
    check: o.check, summary: truncate(String(d.summary), 1200),
    resultsChanged: ["none", "some", "unknown"].includes(d.resultsChanged) ? d.resultsChanged : "unknown",
    additiveOnly: d.additiveOnly === true,
    acceptCommand: safeAcceptCommand(d.acceptCommand),
    acceptProposed: d.acceptCommand && !safeAcceptCommand(d.acceptCommand) ? truncate(String(d.acceptCommand), 400) : undefined,
    acceptSource: d.acceptSource ? truncate(String(d.acceptSource), 200) : undefined,
    acceptCallsModel: d.acceptCallsModel === true,
    recommendation: truncate(String(d.recommendation ?? ""), 400),
    head: o.head, hadReport: !!reportText, lookedAgain: sameHead || sameFailure || undefined, at: new Date().toISOString(),
    ...({ outHash } as any),
  };
  mergeData(itemId, { personChecks: { ...personChecksOf(itemId), [o.check]: info } });
  audit("service", "ci.person_check_explained", itemId, { check: o.check, resultsChanged: info.resultsChanged, additiveOnly: info.additiveOnly, accept: info.acceptCommand });
  return info;
}

/** The Teams text for a person's check: what changed, the recommendation, and how to accept. */
export function personCheckText(ref: string, info: PersonCheckInfo | undefined, check: string, raw: string): string {
  if (!info) return `${truncate(raw, 1500)}\nIf the new results are right, re-record that check's expected results and say "resume ${ref}"; if not, say what is wrong and I fix the code.`;
  const verdicts = info.resultsChanged === "none" ? "no pass/fail result changed" : info.resultsChanged === "some" ? "⚠️ some pass/fail results CHANGED" : "whether results changed could not be told";
  const how = info.acceptCommand && !info.acceptCallsModel
    ? `If the new results are right, reply **accept results ${ref} ${check}** – I run the repository's own \`${info.acceptCommand}\`${info.acceptSource ? ` (documented in ${info.acceptSource})` : ""} exactly as CI runs it, check that "${check}" passes, and commit only the files it rewrote.`
    : info.acceptCommand
      ? `Accepting calls a paid model / external service, so a person runs it: \`${info.acceptCommand}\`${info.acceptSource ? ` (${info.acceptSource})` : ""}, then say "resume ${ref}".`
      : info.acceptProposed
        ? `The repository's way to accept them is not one command I can run safely, so please run it yourself: \`${info.acceptProposed}\`${info.acceptSource ? ` (${truncate(info.acceptSource, 200)})` : ""} – then say "resume ${ref}".`
        : `I could not find this repository's documented way to accept new results – re-record them as your team does, then say "resume ${ref}".`;
  return [
    `**What changed:** ${info.summary}`,
    `**Results:** ${verdicts}${info.additiveOnly ? " · every difference is something this change adds" : ""}`,
    info.recommendation ? `**My read:** ${info.recommendation}` : "",
    how,
    `If they are NOT right, say what is wrong and I fix the code.`,
  ].filter(Boolean).join("\n");
}

/** A person's accept for this check (saved by the Teams reply), or undefined. */
export function acceptFor(itemId: string, check: string): { check: string; command: string; by: string; at: string } | undefined {
  const a = getTask(itemId)?.data?.acceptResults;
  return a && String(a.check).trim().toLowerCase() === check.trim().toLowerCase() ? a : undefined;
}

/**
 * The files an accept command rewrote: tracked files it changed, and new files beside them (not anything elsewhere –
 * reports, caches). By name lists, never by slicing `git status` lines: 20 Nov, the helper trims its output, the first
 * line lost its leading space and every path lost its first letter ("vals/regression/…") – the commit failed after
 * 18 minutes of re-recording.
 */
export function rewrittenFiles(wt: string): string[] {
  const list = (args: string[]) => G.git(wt, args, { allowFail: true }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const tracked = list(["diff", "--name-only", "HEAD"]);
  const dirs = new Set(tracked.map((f) => path.posix.dirname(f)));
  const fresh = list(["ls-files", "--others", "--exclude-standard"]).filter((f) => dirs.has(path.posix.dirname(f)));
  return [...tracked, ...fresh];
}

/**
 * Run the accepted command the way the CI job runs (its service containers and settings; the job's steps before the
 * comparing one prepare the data), then the job again to prove it now passes. Commits only the files the command
 * rewrote that git tracks or that sit beside tracked ones it changed. Never pushes – the caller's normal push does.
 */
export async function acceptResultsHere(ctx: StepCtx, wt: string, check: string, command: string, by: string): Promise<{ ok: true; files: string[] } | { ok: false; why: string }> {
  const cmd = safeAcceptCommand(command);
  if (!cmd) return { ok: false, why: `the command \`${truncate(command, 120)}\` is not a single safe command` };
  const { localCiJobs, detectCiPipeline, envPrefix, localCommand } = await import("../brain/ciPipeline.js");
  const { findPython, startCiServices, ensureLockedEnv, lockedPython } = await import("./localStack.js");
  await ensureLockedEnv(wt);                                    // the branch's lockfile packages, like CI's install step
  const python = lockedPython(wt) ?? findPython(ctx.project.local.path);
  const job = localCiJobs(detectCiPipeline(wt), python, { withServices: true }).find((j) => j.job.trim().toLowerCase() === check.trim().toLowerCase());
  if (!job) return { ok: false, why: `the CI job "${check}" is not in this branch's workflows` };
  const { env: preEnv, rest } = envPrefix(cmd, job.env);
  const run = localCommand(rest, python);
  if (!run) return { ok: false, why: `\`${cmd}\` needs a Python this computer does not have` };
  let services: Awaited<ReturnType<typeof startCiServices>> | undefined;
  if (job.services.length) {
    services = await startCiServices(job.services, `${ctx.task.id}-accept`.slice(0, 40));
    if ("error" in services) return { ok: false, why: `the job's services could not start: ${services.error}` };
  }
  const envOf = (extra: Record<string, string>) => ({ PYTHONPATH: wt, CI: "true", ...(services && "env" in services ? services.env({ ...job.env, ...extra }) : { ...job.env, ...extra }) });
  try {
    G.cleanCheckOutputs(wt);
    // the job's steps up to the one that compares (it fails): they prepare the data the accept command reads
    let failing = -1;
    for (const [i, s] of job.steps.entries()) {
      const r = await G.runCommand(s.command, wt, 45 * 60_000, envOf(s.env));
      if (r.code !== 0) { failing = i; break; }
    }
    if (failing < 0) return { ok: true, files: [] };                                   // passes already: nothing to accept
    const acc = await G.runCommand(run, wt, 45 * 60_000, envOf({ ...job.steps[failing].env, ...preEnv }));
    if (acc.code !== 0) return { ok: false, why: `\`${cmd}\` failed: ${truncate(acc.output.split(/\r?\n/).filter(Boolean).slice(-6).join(" | "), 600)}` };
    // the files it rewrote: tracked ones, and new ones beside them
    const files = rewrittenFiles(wt);
    if (!files.length) return { ok: false, why: `\`${cmd}\` ran but changed no tracked file` };
    // proof: the whole job passes now, on the rewritten results
    for (const s of job.steps) {
      const r = await G.runCommand(s.command, wt, 45 * 60_000, envOf(s.env));
      if (r.code !== 0) return { ok: false, why: `after accepting, "${check}" still fails at \`${s.command}\`: ${truncate(r.output.split(/\r?\n/).filter(Boolean).slice(-6).join(" | "), 600)}` };
    }
    G.git(wt, ["add", "--", ...files]);
    // anything else the runs left behind (reports, caches) is not part of the change
    G.git(wt, ["stash", "push", "--include-untracked", "--keep-index", "-q"], { allowFail: true });
    G.git(wt, ["stash", "drop", "-q"], { allowFail: true });
    const { commitWithConvention } = await import("./steps.js");
    commitWithConvention(ctx, wt, `re-record "${check}" expected results (accepted by ${by})`, "chore");
    audit(`user:${by}`, "ci.results_accepted", ctx.task.id, { check, command: cmd, files });
    // 21 Nov (lessons): this check compares against recorded results and how they are re-recorded – proven (the job passes now)
    try { (await import("../brain/lessons.js")).lessonFromAcceptedResults(ctx.project, { check, command: cmd, source: ctx.task.source_ref ?? ctx.task.id }); } catch { /* best effort */ }
    return { ok: true, files };
  } catch (e: any) {
    // a clear reason for you, never a crashed step that is retried without your decision
    return { ok: false, why: truncate(String(e?.message ?? e), 600) };
  } finally {
    if (services && "stop" in services) services.stop();
    try { G.cleanCheckOutputs(wt); } catch { /* best effort */ }
  }
}
