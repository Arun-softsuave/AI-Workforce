/**
 * Contracts across repositories AND across tickets (1.3 F1).
 *
 * 22 Nov: a backend ticket put its new logic on an action route while the frontend ticket – another ticket in another
 * repository – saved edits through a plain PATCH route, so the new logic never ran; the frontend also read fields and
 * listened for an event the backend never produced. Each PR was fine on its own; nothing compared the two.
 *
 *  ⚙ staticAcross()        the static scan (contractScan.ts) between every pair of sides, each finding with the side
 *                           that must change: the side whose plan names it, else the consumer;
 *  ⚙ cross_contract_check  after the reviews (and the lead's integration check): related tickets in the paired
 *                           repositories (overlap.ts relatedAcross) are compared with this branch – the scan, then the
 *                           integration reviewer on both changes. Our side → fixed here (the implementer, then the
 *                           checks again; a lead sends it back to its part). Their side → a request to that ticket (its PR
 *                           gets a fix with the request, else its next build reads it); a teammate's ticket → asked in
 *                           Teams. Then this ticket waits until the related ticket's code moves (event wake, wake.ts),
 *                           and checks again. Nothing related → passes at once, without a model call.
 */
import fs from "node:fs";
import { audit } from "../../core/db.js";
import { truncate } from "../../core/util.js";
import { getProject, type ProjectConfig } from "../../core/config.js";
import { clients } from "../../connectors/registry.js";
import * as G from "../../git/git.js";
import { untrusted } from "../../agents/runner.js";
import { notify } from "../../notify/router.js";
import { getTask, mergeData, partsOf, type Task } from "../tasks.js";
import { relatedAcross, linkRelated, type RelatedHit } from "../overlap.js";
import { compareSides, scanRepo, diffHunks, changedRoutes, pathsMatch, type ContractIssue, type SideInput } from "../contractScan.js";
import type { StepCtx, StepResult } from "../steps.js";

// ------------------------------------------------------------------ the static check between sides

/** A scan finding with the side (label = project id) that must change. */
export interface SideIssue extends ContractIssue { repo: string; producer?: string; consumer?: string }

const labelOf = (ref?: string) => (ref ? ref.split(":")[0] : undefined);
const planText = (p: unknown) => (p ? JSON.stringify(p) : "");

/**
 * Who must change: the side whose plan names the field / event / route (the plan decided it), else the default from
 * the scan (the consumer: switch the call, or remove what nothing produces).
 */
export function fixSide(x: ContractIssue, plans: Record<string, unknown> = {}): string {
  const consumer = labelOf(x.consumerRef), producer = labelOf(x.producerRef);
  const def = (x.side === "producer" ? producer : consumer) ?? consumer ?? producer ?? "";
  const token = x.kind === "orphan_field" || x.kind === "orphan_event" ? x.name : x.name.split("/").filter((s) => s && s !== "{}").pop() ?? "";
  if (!token || token.length < 3) return def;
  const re = new RegExp(`(^|[^\\w$])${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w$])`, "i");
  const naming = [consumer, producer].filter((l): l is string => !!l && re.test(planText(plans[l])));
  return naming.length === 1 ? naming[0] : def;
}

/** The scan between every pair of sides; snapshots are stored per project + commit (the broker's contract() reads them). */
export function staticAcross(sides: SideInput[], plans: Record<string, unknown> = {}): { issues: SideIssue[] } {
  const out: SideIssue[] = [];
  const ok = sides.filter((s) => s.dir && fs.existsSync(s.dir));
  for (let i = 0; i < ok.length; i++) {
    for (let j = i + 1; j < ok.length; j++) {
      try {
        const r = compareSides(ok[i], ok[j]);
        for (const x of r.issues) out.push({ ...x, repo: fixSide(x, plans), producer: labelOf(x.producerRef) ?? r.producer, consumer: labelOf(x.consumerRef) ?? r.consumer });
      } catch { /* a scan never stops the work */ }
    }
  }
  return { issues: out };
}

/** The scan's blockers in the integration reviewer's issue shape (they block without the model). */
export function blockingIssues(issues: SideIssue[]): { repo: string; severity: string; description: string; fix: string; source: string }[] {
  return issues.filter((x) => x.severity === "blocker").map((x) => ({ repo: x.repo, severity: "blocker", description: x.message, fix: fixHint(x), source: "static scan" }));
}

/** One short instruction per finding kind. */
export function fixHint(x: ContractIssue): string {
  if (x.fix) return x.fix;
  switch (x.kind) {
    case "route_mismatch": return "use ONE route for this behaviour: call the route that has the new logic, or put the logic on the route the UI calls";
    case "orphan_field": return `build "${x.name}" on the producer or stop reading it in the consumer`;
    case "orphan_event": return `emit "${x.name}" on the producer or remove the listener`;
    case "method_mismatch": return "use the method the route declares";
    case "no_route": return "call an existing route, or add the route on the producer";
    case "semantic": return "make both sides agree";
  }
}

export const staticLines = (issues: SideIssue[]) => issues.filter((x) => x.severity !== "minor").map((x) => `- [${x.severity}] (${x.repo} must change) ${x.message} Evidence: ${x.evidence.join(" | ")}`);

// ------------------------------------------------------------------ the related ticket's code

interface TheirSide { side: SideInput; head: string; cleanup: () => void; how: string }

/** The related ticket's code at its newest commit: its folder (read-only), else its PR head or branch in a detached folder. */
async function theirCode(hit: RelatedHit, itemId: string): Promise<TheirSide | undefined> {
  const project = getProject(hit.projectId);
  if (!project) return undefined;
  const t = getTask(hit.id);
  const baseOf = (dir: string) => hit.baseSha ?? t?.data.baseSha ?? (() => { try { return G.resolveBase(project.local.path, project.github?.baseBranch ?? "main").sha; } catch { return undefined; } })() ?? G.git(dir, ["merge-base", "HEAD", "HEAD"], { allowFail: true });
  if (hit.worktree && fs.existsSync(hit.worktree) && G.isGitRepo(hit.worktree)) {
    return { side: { dir: hit.worktree, label: hit.projectId, baseSha: baseOf(hit.worktree), projectId: hit.projectId }, head: G.headSha(hit.worktree), cleanup: () => {}, how: `its folder (${hit.branch ?? "branch"})` };
  }
  if (!G.isGitRepo(project.local.path)) return undefined;
  let sha: string | undefined, how = "";
  const pr = hit.pr?.number ? hit.pr.number : await prFor(hit, project);
  if (pr && project.github?.repo) {
    try { sha = G.fetchPrHead(project.local.path, project.github.repo, pr, clients.github()?.gitAuthHeader?.()); how = `PR #${pr}`; } catch { /* offline: try the branch */ }
  }
  if (!sha && hit.branch && G.branchExists(project.local.path, hit.branch)) { sha = G.git(project.local.path, ["rev-parse", hit.branch]); how = `branch ${hit.branch}`; }
  if (!sha) return undefined;
  const dir = G.createDetachedWorktree(project.local.path, project.id, `${itemId}-contract-${hit.projectId}`.slice(0, 80), sha);
  return { side: { dir, label: hit.projectId, baseSha: baseOf(dir), projectId: hit.projectId }, head: sha, how, cleanup: () => { try { G.removeWorktree(project.local.path, dir); } catch { /* left for the cleanup job */ } } };
}

async function prFor(hit: RelatedHit, project: ProjectConfig): Promise<number | undefined> {
  try {
    const { findTicketPrs } = await import("../targets.js");
    return (await findTicketPrs(hit.key)).find((p) => p.project.id === project.id)?.num;
  } catch { return undefined; }
}

/** The scan's hint that two tickets touch the same route (used only for candidates with no other reason). */
function sameRouteHint(ours: SideInput[]) {
  return (hit: RelatedHit): string | undefined => {
    if (!hit.worktree || !hit.baseSha || !fs.existsSync(hit.worktree)) return undefined;
    try {
      const them = scanRepo(hit.worktree, hit.projectId);
      const theirChanged = changedRoutes(them, diffHunks(hit.worktree, hit.baseSha));
      const theirFiles = new Set(diffHunks(hit.worktree, hit.baseSha).keys());
      for (const o of ours) {
        if (!o.baseSha) continue;
        const us = scanRepo(o.dir, o.label);
        const ourFiles = new Set(diffHunks(o.dir, o.baseSha).keys());
        const ourChanged = changedRoutes(us, diffHunks(o.dir, o.baseSha));
        const prefixes = [...us.prefixes, ...them.prefixes];
        const a = us.calls.find((c) => ourFiles.has(c.file) && them.routes.some((r) => pathsMatch(c.path, r.path, prefixes) && (theirChanged.includes(r) || theirFiles.has(r.file))));
        if (a) return `this change calls ${a.method} ${a.path}, which ${hit.ref} changes`;
        const b = them.calls.find((c) => theirFiles.has(c.file) && ourChanged.some((r) => pathsMatch(c.path, r.path, prefixes)));
        if (b) return `${hit.ref} calls ${b.method} ${b.path}, which this change changes`;
      }
    } catch { /* best effort */ }
    return undefined;
  };
}

// ------------------------------------------------------------------ the step

const ok = (note: string): StepResult => ({ status: "ok", note });
const WAIT_MS = 60 * 60_000;
const MAX_WAIT_MS = 24 * 60 * 60_000;
const OUR_ROUNDS = 2;

/** The sides this item builds: its own folder, or (a lead) every ready part's folder. */
function ourSides(t: Task): { sides: SideInput[]; parts: Task[] } {
  if (t.playbook === "dev-lead" || t.playbook === "dev-claude") {
    const parts = partsOf(t.id).filter((p) => p.worktree && fs.existsSync(p.worktree) && p.data.baseSha);
    return { sides: parts.map((p) => ({ dir: p.worktree!, label: p.project_id, baseSha: p.data.baseSha, projectId: p.project_id })), parts };
  }
  return t.worktree && fs.existsSync(t.worktree) && t.data.baseSha ? { sides: [{ dir: t.worktree, label: t.project_id, baseSha: t.data.baseSha, projectId: t.project_id }], parts: [] } : { sides: [], parts: [] };
}

/** "our side" / "accept" / anything else (= wait for them) from your answer to the Teams question. */
export function answerChoice(answer: string): "ours" | "accept" | "wait" {
  const a = String(answer ?? "").trim().toLowerCase();
  if (/^2\b|our side|change it here|on our side|we change|fix (it )?here/.test(a)) return "ours";
  if (/^3\b|accept|leave it|ignore|as it is|skip/.test(a)) return "accept";
  return "wait";
}

export async function crossContractCheck(ctx: StepCtx): Promise<StepResult> {
  const t = ctx.task;
  if (t.kind === "part" || t.data.leadId) return ok("its lead checks the related tickets");
  const lead = t.playbook === "dev-lead" || t.playbook === "dev-claude";
  if (lead) {
    const S = await import("../steps.js");
    const sup = await S.superviseParts(ctx);
    if (sup.status !== "ok") return sup;
  }
  const { sides, parts } = ourSides(getTask(t.id) ?? t);
  if (!sides.length) return ok("no workspace to compare");
  const prior: Record<string, any> = t.data.crossContract ?? {};
  const related = relatedAcross(t, { routes: sameRouteHint(sides) });
  if (!related.length) {
    ctx.save({ crossContract: { ...prior, related: [], open: [], at: new Date().toISOString() } });
    return ok("no related tickets in the paired repositories");
  }
  for (const h of related) linkRelated(t.id, h);
  const S = await import("../steps.js");
  const plans: Record<string, unknown> = lead ? Object.fromEntries(((t.data.plan?.parts ?? []) as any[]).map((p) => [p.repo, p])) : { [t.project_id]: t.data.plan };
  const checked: Record<string, any> = { ...(prior.checked ?? {}) };
  const ourHeads = sides.map((s) => G.headSha(s.dir).slice(0, 12)).join(",");
  const all: (SideIssue & { with: string; withId: string; withOwner: string; withPr?: number })[] = [];
  const seen: any[] = [];
  for (const hit of related.slice(0, 3)) {
    const their = await theirCode(hit, t.id);
    if (!their) { seen.push({ ref: hit.ref, key: hit.key, project: hit.projectId, why: hit.why, note: "its code is not reachable from here (no folder, PR or branch)" }); continue; }
    try {
      const key = `${ourHeads}|${their.head.slice(0, 12)}`;
      let found: SideIssue[];
      if (checked[hit.id]?.key === key) found = checked[hit.id].issues ?? [];
      else {
        const theirTask = getTask(hit.id);
        const st = staticAcross([...sides, their.side], { ...plans, [hit.projectId]: theirTask?.data.plan });
        // only what is between us and them (between our own parts is the integration check's job)
        const between = st.issues.filter((x) => (x.producer === hit.projectId) !== (x.consumer === hit.projectId));
        const reviewed = await review(ctx, t, sides, their, hit, between);
        found = [...between.filter((x) => x.severity !== "minor"), ...reviewed];
        checked[hit.id] = { key, issues: found, at: new Date().toISOString() };
      }
      for (const x of found) all.push({ ...x, with: hit.ref, withId: hit.id, withOwner: hit.owner, withPr: hit.pr?.number });
      seen.push({ ref: hit.ref, key: hit.key, project: hit.projectId, why: hit.why, head: their.head.slice(0, 12), via: their.how, issues: found.length });
    } finally { their.cleanup(); }
  }
  const ourLabels = new Set(sides.map((s) => s.label));
  const accepted = new Set<string>(prior.accepted ?? []);
  const id = (x: SideIssue) => `${x.kind}|${x.name}|${x.repo}`;
  const live = all.filter((x) => !accepted.has(id(x)));
  const ours = live.filter((x) => ourLabels.has(x.repo));
  const theirs = live.filter((x) => !ourLabels.has(x.repo));
  const state = { ...prior, related: seen, checked, open: live, at: new Date().toISOString(), ...(theirs.length ? {} : { waitingSince: null }) };
  ctx.save({ crossContract: state });
  audit("service", "cross_contract.checked", t.id, { related: seen.map((s) => s.ref), ours: ours.length, theirs: theirs.length });
  try { const { lessonsFromIntegration } = await import("../../brain/lessons.js"); if (live.length) lessonsFromIntegration([...ourLabels], live.map((x) => ({ repo: x.repo, description: x.message, fix: fixHint(x), severity: x.severity })), t.source_ref ?? t.id); } catch { /* a lesson never breaks the step */ }

  // our side: fix it here (a lead: its part) – at most OUR_ROUNDS rounds, then it is shown at the PR approval
  if (ours.length) {
    const rounds = Number(prior.rounds ?? 0);
    if (rounds < OUR_ROUNDS) {
      const lines = ours.map((x) => `${x.message} → ${fixHint(x)} (with ${x.with}; evidence: ${x.evidence.join(" | ")})`);
      ctx.save({ crossContract: { ...state, rounds: rounds + 1 } });
      if (lead) {
        const items = parts.map((p) => ({ part: p, mine: ours.filter((x) => x.repo === p.project_id) })).filter((x) => x.mine.length)
          .map((x) => ({ part: x.part, msg: `The contract check against related tickets found problems in this repository:\n${x.mine.map((y) => `- ${y.message} → ${fixHint(y)}`).join("\n")}` }));
        const sent = await S.sendFixes(t, items, `Contract check round ${rounds + 1}`);
        if (sent) return sent;
      }
      const f = await S.fixFindings(ctx, sides[0].dir, `The contract with ${[...new Set(ours.map((x) => x.with))].join(", ")} does not match on this side – fix these`, lines, "contract fixes");
      if (!f.green) return S.stuckResult(ctx, { step: "cross_contract_check", failed: f.failure ?? "the checks fail after the contract fixes", tried: `round ${rounds + 1} of contract fixes` });
      return crossContractCheck({ ...ctx, task: getTask(t.id) ?? t });
    }
    keepOpen(ctx, ours);
  }

  // their side: a request to their ticket (ours) or a question in Teams (a teammate's)
  if (theirs.length) {
    const r = await askTheirSide(ctx, t, theirs, state);
    if (r) return r;
  }
  if (!live.length) {
    try { const { verifyLessons } = await import("../../brain/lessons.js"); if (prior.open?.length) for (const l of ourLabels) verifyLessons(l, { source: t.source_ref ?? t.id, kinds: ["integration"] }); } catch { /* best effort */ }
    return ok(`matches ${seen.map((s) => s.ref).join(", ")}`);
  }
  return ok(`${live.length} contract issue(s) with ${[...new Set(live.map((x) => x.with))].join(", ")} remain – shown at the PR approval`);
}

/** The integration reviewer on both changes, with the scan's findings as evidence (one call per related ticket and commit pair). */
async function review(ctx: StepCtx, t: Task, sides: SideInput[], their: TheirSide, hit: RelatedHit, stat: SideIssue[]): Promise<SideIssue[]> {
  const S = await import("../steps.js");
  const diffOf = (s: SideInput) => { try { return truncate(G.diffAgainst(s.dir, s.baseSha!), 20_000); } catch { return ""; } };
  const r = await ctx.agent("integration-reviewer", [
    S.ticketBlock(t),
    // 2.4 (P7): this ticket's decisions and contract – what the two changes are measured against
    S.designDocFor(t, "review"),
    `## Related ticket ${hit.ref} in ${hit.projectId} (another ticket – related because: ${hit.why.join("; ")})`,
    `## Acceptance criteria of this ticket\n${JSON.stringify(t.data.requirements?.acceptanceCriteria ?? [], null, 1)}`,
    stat.length ? `## Static findings from a code scan (they already count – confirm or refute each, then look for what a scan cannot see)\n${staticLines(stat).join("\n")}` : "",
    `## Repositories (current directory = ${sides[0].label}; additional folders: ${[...sides.slice(1), their.side].map((s) => `${s.label} = ${s.dir}`).join(", ")})`,
    ...sides.map((s) => `### This ticket's change in ${s.label}\n${untrusted(`diff:${s.label}`, diffOf(s))}`),
    `### ${hit.ref}'s change in ${hit.projectId} (${their.how})\n${untrusted(`diff:${hit.projectId}`, diffOf(their.side))}`,
    "Judge only whether THIS ticket's change and the related ticket's change fit together (routes, fields, types, events, errors). Criteria are this ticket's; covered=false only when neither side implements one. Read the code where needed. Do not modify anything.",
  ].filter(Boolean).join("\n\n"), { cwd: sides[0].dir, dirs: [...sides.slice(1).map((s) => s.dir), their.side.dir], tools: ["Read", "Grep", "Glob"], maxTurns: 25 });
  const labels = new Set([...sides.map((s) => s.label), hit.projectId]);
  return ((r.data?.issues ?? []) as any[]).filter((x) => x && x.severity !== "minor" && String(x.description ?? "").trim()).map((x) => ({
    kind: "semantic" as const, severity: x.severity === "blocker" ? "blocker" as const : "major" as const, name: truncate(String(x.description), 80),
    message: truncate(String(x.description), 400), side: "consumer" as const, evidence: [`integration reviewer on ${[...labels].join(" + ")}`],
    fix: String(x.fix ?? "").trim() || undefined, repo: labels.has(x.repo) ? String(x.repo) : hit.projectId,
  }));
}

/** Issues on our side that could not be fixed: listed with the review's unresolved issues (they show at the PR approval). */
function keepOpen(ctx: StepCtx, issues: SideIssue[]): void {
  const cur: any[] = ctx.task.data.unresolvedIssues ?? [];
  const add = issues.filter((x) => !cur.some((c) => c.reviewer === "contract" && c.description === x.message)).map((x) => ({ reviewer: "contract", severity: x.severity, file: x.consumerRef ?? x.producerRef ?? "", description: x.message }));
  if (add.length) ctx.save({ unresolvedIssues: [...cur, ...add] });
}

/**
 * Their side must change: the plugin's own ticket gets a request (its PR → a fix with the request; still building → its
 * next build reads it); a teammate's ticket → you are asked once in Teams (wait / change it on our side / accept).
 * Then this ticket waits for their code to move (woken at once by their next build or commit), at most a day.
 */
async function askTheirSide(ctx: StepCtx, t: Task, theirs: (SideIssue & { with: string; withId: string; withOwner: string; withPr?: number })[], state: Record<string, any>): Promise<StepResult | undefined> {
  const S = await import("../steps.js");
  const sent: string[] = [...(state.sent ?? [])];
  const byTicket = new Map<string, typeof theirs>();
  for (const x of theirs) byTicket.set(x.withId, [...(byTicket.get(x.withId) ?? []), x]);
  const ref = t.source_ref ?? t.id;
  for (const [otherId, xs] of byTicket) {
    const other = getTask(otherId);
    const text = xs.map((x) => `${x.message} → ${fixHint(x)}`);
    const sig = `${otherId}:${xs.map((x) => `${x.kind}|${x.name}`).sort().join(",")}`;
    if (xs[0].withOwner !== "me") {
      // a teammate's ticket: ask you once – wait for them, change it on our side, or accept
      const asked = state.asked?.[otherId];
      const answer = asked ? (t.data.clarifications ?? []).filter((c: any) => c.at > asked.at).at(-1)?.answer : undefined;
      if (answer !== undefined) {
        const choice = answerChoice(String(answer));
        if (choice === "accept") { ctx.save({ crossContract: { ...state, accepted: [...new Set([...(state.accepted ?? []), ...xs.map((x) => `${x.kind}|${x.name}|${x.repo}`)])] } }); continue; }
        if (choice === "ours") {
          const f = await S.fixFindings(ctx, ctx.task.worktree!, `The contract with ${xs[0].with} does not match – you chose to change it on this side`, text, "contract fixes");
          if (!f.green) return S.stuckResult(ctx, { step: "cross_contract_check", failed: f.failure ?? "the checks fail after the contract fixes", tried: "contract fixes on our side" });
          ctx.save({ crossContract: { ...state, accepted: [...new Set([...(state.accepted ?? []), ...xs.map((x) => `${x.kind}|${x.name}|${x.repo}`)])] } });
          continue;
        }
      } else if (!asked && S.clarifyRoundsLeft(t, ctx.settings) > 0) {
        ctx.save({ crossContract: { ...state, asked: { ...(state.asked ?? {}), [otherId]: { at: new Date().toISOString() } } } });
        return { status: "need_info", context: `Checking this change against ${xs[0].with} (a teammate's ticket in ${other?.project_id ?? "another repository"})`,
          questions: [{ mustAsk: true, question: `${xs[0].with} does not match this change: ${truncate(text.join(" · "), 500)}. What now?`, options: [`Wait for ${xs[0].with} to change it`, "Change it on our side", "Accept it as it is"] }] };
      }
    } else if (!sent.includes(sig)) {
      // the plugin's own ticket: its PR gets a fix with the request (like a fix in another repository, prFix.ts); else its next build reads it
      const project = other ? getProject(other.project_id) : undefined;
      const prNum = xs[0].withPr ?? other?.data.pr?.number;
      let how = "";
      if (project?.github?.repo && prNum) {
        try {
          const { startFixTask } = await import("../prFix.js");
          const { task } = startFixTask(project, project.github.repo, Number(prNum), "the contract check", "teams-personal", { mode: "requests", requests: text.map((x) => `From the contract check of ${ref}: ${x}`) });
          how = `a fix on PR #${prNum} (${task.source_ref})`;
        } catch { /* fall back to the ticket's own feedback */ }
      }
      if (!how && other) { mergeData(other.id, { feedback: [...(other.data.feedback ?? []), `The contract check of ${ref} found that this repository must change:\n${text.map((x) => `- ${x}`).join("\n")}`] }); how = `its next build (${other.source_ref ?? other.id})`; }
      sent.push(sig);
      ctx.save({ crossContract: { ...(getTask(t.id)?.data.crossContract ?? state), sent } });
      await notify({ kind: "info", taskId: t.id, taskRef: ref, dedupeKey: `contract-request:${t.id}:${sig}`,
        title: `🔗 ${ref} – ${xs[0].with} must change to match`, body: `${text.map((x) => `- ${x}`).join("\n")}\n\nSent to ${how}. I check again when its code changes.` }).catch(() => {});
    }
  }
  // still open on their side: wait for their code to move (their next build / state change wakes this one), at most a day
  const left = theirs.filter((x) => !(getTask(t.id)?.data.crossContract?.accepted ?? []).includes(`${x.kind}|${x.name}|${x.repo}`));
  if (!left.length) return undefined;
  const since = Date.parse(state.waitingSince ?? "") || Date.now();
  if (!state.waitingSince) ctx.save({ crossContract: { ...(getTask(t.id)?.data.crossContract ?? state), waitingSince: new Date(since).toISOString() } });
  if (Date.now() - since > MAX_WAIT_MS) { keepOpen(ctx, left); return undefined; }
  return { status: "later", reason: `Waiting for ${[...new Set(left.map((x) => x.with))].join(", ")} to match the contract (${left.length} open)`, retryAt: new Date(Date.now() + WAIT_MS).toISOString(), waitsOn: left[0].withId };
}

export const CROSS_CONTRACT_STEPS = { cross_contract_check: crossContractCheck };

// ------------------------------------------------------------------ one route per behaviour (the plan)

/**
 * plan_review's code check: when existing routes do the same job and have callers, the plan must name the route it
 * puts the behaviour on (routeChoice.chosen), and every caller of another such route must be in callersMoved – unless
 * the plan puts the behaviour on that route too (it is named in the steps). Each issue quotes the route and its callers.
 */
export function routeChoiceIssues(plan: any, routes: { method: string; path: string; file: string; line: number; job: string; callers: string[] }[]): { severity: "major"; file: string; description: string }[] {
  const withCallers = routes.filter((r) => r.callers?.length);
  if (routes.length < 2 || !withCallers.length) return [];
  const rc = plan?.routeChoice ?? {};
  const chosen = String(rc.chosen ?? "").trim();
  const desc = (r: { method: string; path: string; file: string; line: number }) => `${r.method} ${r.path} (${r.file}:${r.line})`;
  if (!chosen) return [{ severity: "major", file: withCallers[0].file, description: `Several existing routes do this job (${routes.map(desc).join("; ")}) but the plan does not say which one gets the behaviour (routeChoice).` }];
  const m = /^(GET|POST|PUT|PATCH|DELETE)?\s*(\S+)/i.exec(chosen);
  const cMethod = (m?.[1] ?? "").toUpperCase(), cPath = m?.[2] ?? chosen;
  const isChosen = (r: { method: string; path: string }) => pathsMatch(r.path, cPath) && (!cMethod || !r.method || r.method.toUpperCase() === cMethod);
  const moved = ((rc.callersMoved ?? []) as unknown[]).map((x) => String(x).replace(/\\/g, "/").toLowerCase());
  const steps = JSON.stringify([plan?.steps ?? [], plan?.parts ?? []]).toLowerCase();
  const out: { severity: "major"; file: string; description: string }[] = [];
  for (const r of withCallers) {
    if (isChosen(r)) continue;
    const pathWord = r.path.split("/").filter((s) => s && !/[{}:<[]/.test(s)).pop() ?? "";
    if (pathWord && steps.includes(`${r.method.toLowerCase()} `) && steps.includes(pathWord.toLowerCase()) && steps.includes(r.file.toLowerCase())) continue;   // the behaviour goes there too
    const left = r.callers.filter((c) => { const f = c.replace(/\\/g, "/").toLowerCase().replace(/:\d+$/, ""); return !moved.some((x) => x.includes(f) || f.includes(x.replace(/:\d+$/, ""))); });
    if (!left.length) continue;
    out.push({ severity: "major", file: r.file, description: `The plan puts the behaviour on ${chosen}, but ${desc(r)} does the same job and is still called by ${left.join(", ")} – move those callers (routeChoice.callersMoved) or put the behaviour on that route too.` });
  }
  return out;
}
