/**
 * 2.2 (A3) – the Ask desk's read-only tools: live facts about every ticket, so any question in Teams ("status of kan
 * 79 and kan 80", "why did CI fail on KAN-79", "what is blocked", "what is KAN-80 doing right now") is answered from
 * the plugin's own state – never from memory or a guess. Plain code over existing data; each returns short markdown.
 * Nothing here changes anything.
 */
import { getTask, listTasks, partsOf, type Task } from "../engine/tasks.js";
import { latestApproval } from "../approvals/approvals.js";
import { normaliseQuestions } from "../core/questions.js";
import { truncate } from "../core/util.js";
import { db } from "../core/db.js";

const refOf = (t: Task) => t.source_ref ?? t.id;
const OPEN_STATES = ["DETECTED", "TRIAGED", "QUEUED", "RUNNING", "PUBLISHING", "WAITING_PARTS", "PART_READY", "ASKING_LEAD", "NEEDS_INFO", "AWAITING_APPROVAL", "AWAITING_START", "PAUSED", "STALE", "FAILED", "FAILED_PUBLISH", "PR_OPEN"];
const BLOCKED = new Set(["NEEDS_INFO", "AWAITING_APPROVAL", "PAUSED", "STALE", "FAILED", "FAILED_PUBLISH"]);
const RUNNING = new Set(["QUEUED", "RUNNING", "PUBLISHING", "WAITING_PARTS", "PART_READY", "ASKING_LEAD"]);

/** The tickets a filter means: explicit keys, or running / blocked / waiting / open / all. Top-level items only. */
export function ticketsFor(filter: string | string[] | undefined): Task[] {
  const keys = Array.isArray(filter) ? filter : typeof filter === "string" && /[A-Z]+-\d+/i.test(filter) ? filter.split(/[\s,]+/).filter(Boolean) : [];
  if (keys.length) return keys.map((k) => getTask(k.toUpperCase())).filter((t): t is Task => !!t);
  const f = String(filter ?? "open").toLowerCase();
  const all = listTasks({ states: OPEN_STATES as any, limit: 300 }).filter((t) => t.kind !== "part");
  if (f === "running") return all.filter((t) => RUNNING.has(t.state));
  if (f === "blocked") return all.filter((t) => BLOCKED.has(t.state));
  if (f === "waiting") return all.filter((t) => t.state === "AWAITING_START");
  if (f === "pr" || f === "pr_open") return all.filter((t) => t.state === "PR_OPEN");
  return all;
}

/** PR links of an item and its parts: [{repo, number, url}]. */
export function prsOf(t: Task): { repo: string; number: number; url: string }[] {
  const out: { repo: string; number: number; url: string }[] = [];
  const add = (p: any) => {
    const url = String(p?.url ?? "");
    const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
    if (m && !out.some((x) => x.url === url)) out.push({ repo: p.repo && String(p.repo).includes("/") ? p.repo : m[1], number: Number(m[2]), url });
  };
  add(t.data.pr); for (const p of t.data.prs ?? []) add(p);
  for (const p of partsOf(t.id)) { add(p.data.pr); for (const x of p.data.prs ?? []) add(x); }
  return out;
}

/** One ticket's live status block (the same facts the dashboard shows). */
export async function ticketStatus(t: Task): Promise<string> {
  const { taskNow } = await import("../api/ops.js");
  const { stageOf, stateLabel, heldReason } = await import("../api/dashboardData.js");
  const { now, waitingFor } = taskNow(t);
  const lines = [`**${refOf(t)}** – ${t.title ?? ""}`, `- **State:** ${stateLabel(t)} (column: ${stageOf(t)})`, `- **Now:** ${now}`];
  if (waitingFor) lines.push(`- **Waiting for:** ${waitingFor}`);
  const held = heldReason(t.id);
  if (held) lines.push(`- **Held:** ${held}`);
  const lead = t.data.lead;
  if (lead?.livePhase || lead?.phase) lines.push(`- **Claude session:** phase ${lead.livePhase ?? lead.phase}${Number.isFinite(lead.livePct) ? `, about ${lead.livePct}%` : ""}${lead.turns ? `, ${lead.turns} turns` : ""}`);
  const qs = normaliseQuestions(t.data.questions, 10);
  if (t.state === "NEEDS_INFO" && qs.length) lines.push(`- **Asks you:** ${qs.map((q, i) => `${i + 1}. ${q.question}`).join(" ")}`);
  const a = latestApproval(t.id);
  if (a?.state === "pending") lines.push(`- **Waiting for your approval:** ${a.action.replace(/_/g, " ")}`);
  for (const p of partsOf(t.id).filter((x) => x.state !== "CANCELLED")) lines.push(`- **${p.project_id}:** ${taskNow(p).now}${p.branch ? ` (branch ${p.branch})` : ""}`);
  for (const pr of prsOf(t)) lines.push(`- **PR:** ${pr.repo} #${pr.number} ${pr.url}`);
  if (t.error) lines.push(`- **Last error:** ${truncate(t.error, 300)}`);
  if (t.tokens_used) lines.push(`- **Tokens so far:** ${t.tokens_used.toLocaleString("en-US")}`);
  return lines.join("\n");
}

export async function ticketsOverview(filter: string | string[] | undefined): Promise<string> {
  const list = ticketsFor(filter);
  if (!list.length) return `No ticket matches "${Array.isArray(filter) ? filter.join(", ") : filter ?? "open"}".`;
  const blocks: string[] = [];
  for (const t of list.slice(0, 15)) blocks.push(await ticketStatus(t));
  return `${blocks.join("\n\n")}${list.length > 15 ? `\n\n(+${list.length - 15} more – ask for a narrower filter)` : ""}`;
}

/** Plan, decisions, criteria evidence, gaps and the timeline of one ticket. */
export async function ticketDetail(key: string): Promise<string> {
  const t = getTask(key.toUpperCase());
  if (!t) return `No ticket ${key} here.`;
  const out = [await ticketStatus(t)];
  try {
    const DD = await import("../knowledge/designDoc.js");
    const id = t.data?.leadId ?? t.id;
    const s = DD.summary(id);
    if (s) out.push(`**Design document (summary)**\n${s}`);
    // 2.4 (T3): the decisions themselves, not only how many there are
    const decisions = DD.readDoc(id)?.sections.Decisions.trim();
    if (decisions) out.push(`**Decisions**\n${truncate(decisions, 2500)}`);
  } catch { /* no document */ }
  const ev: any[] = t.data.criteriaEvidence ?? t.data.leadResult?.criteria ?? [];
  if (ev.length) out.push(`**Acceptance criteria – evidence**\n${ev.map((e) => `- ${e.criterion}: ${truncate(e.evidence, 200)}`).join("\n")}`);
  const gaps: string[] = t.data.leadResult?.gaps ?? [];
  if (gaps.length) out.push(`**Not done or not proven**\n${gaps.map((g) => `- ${g}`).join("\n")}`);
  try {
    const { itemTimeline } = await import("../api/dashboardData.js");
    const tl: any = itemTimeline(t.id);
    const rows: any[] = Array.isArray(tl) ? tl : tl?.events ?? tl?.timeline ?? [];
    if (rows.length) out.push(`**Recent steps**\n${rows.slice(-10).map((r: any) => `- ${String(r.at ?? "").slice(5, 16)} ${r.title ?? r.label ?? ""}${r.mark && r.mark !== "done" ? ` (${r.mark})` : ""}`).join("\n")}`);
  } catch { /* timeline optional */ }
  return out.join("\n\n");
}

/** CI of a ticket's PRs: each check's state; for a failed one its first real error lines and what the plugin did about it. */
export async function ciStatus(key: string, repo?: string): Promise<string> {
  const t = getTask(key.toUpperCase());
  if (!t) return `No ticket ${key} here.`;
  const prs = prsOf(t).filter((p) => !repo || p.repo.toLowerCase().includes(repo.toLowerCase()));
  if (!prs.length) return `${refOf(t)} has no pull request yet, so there is no CI to read. ${(await ticketStatus(t)).split("\n").find((l) => l.startsWith("- **Now:**")) ?? ""}`;
  const { clients } = await import("../connectors/registry.js");
  const gh: any = clients.github();
  if (!gh?.prForReview || !gh?.prChecks) return "GitHub is not connected – say \"aiw connect github\" to read CI.";
  const out: string[] = [];
  for (const pr of prs) {
    try {
      const info = await gh.prForReview(pr.repo, pr.number);
      const checks: any[] = await gh.prChecks(pr.repo, info.headSha);
      const failed = checks.filter((c) => c.state === "failed");
      const pending = checks.filter((c) => c.state === "pending");
      const lines = [`### ${pr.repo} PR #${pr.number}${info.merged ? " (merged)" : info.state === "closed" ? " (closed)" : ""}`,
        `- **Checks:** ${checks.length - failed.length - pending.length} passed, ${failed.length} failed, ${pending.length} running`];
      for (const c of failed.slice(0, 3)) {
        let why = "";
        try { why = String(await gh.checkFailure(pr.repo, c)).split(/\r?\n/).filter((l) => /error|fail|assert|exception|✖|×/i.test(l)).slice(0, 6).join("\n"); } catch { /* log expired */ }
        lines.push(`- ❌ **${c.name}**${c.url ? ` – ${c.url}` : ""}${why ? `\n\`\`\`\n${truncate(why, 900)}\n\`\`\`` : " (no log available – open the link)"}`);
      }
      out.push(lines.join("\n"));
    } catch (e: any) { out.push(`### ${pr.repo} PR #${pr.number}\nCould not read its checks: ${truncate(e?.message ?? String(e), 200)}`); }
  }
  // what the plugin already did about CI on this ticket (fix rounds, notes)
  const jobs = db().prepare("SELECT type, state, error, updated_at FROM jobs WHERE item_id IN (SELECT id FROM tasks WHERE id=? OR json_extract(data,'$.leadId')=?) AND type IN ('ci_fix','ci_watch') ORDER BY updated_at DESC LIMIT 4").all(t.id, t.id) as any[];
  if (jobs.length) out.push(`**What the plugin did**\n${jobs.map((j) => `- ${j.type.replace("_", " ")}: ${j.state}${j.error ? ` – ${truncate(j.error, 160)}` : ""} (${String(j.updated_at).slice(5, 16)})`).join("\n")}`);
  return out.join("\n\n");
}

/** Reviewer, integration and self-review findings of a ticket (open first). */
export function reviewFindings(key: string): string {
  const t = getTask(key.toUpperCase());
  if (!t) return `No ticket ${key} here.`;
  const out: string[] = [];
  for (const x of [t, ...partsOf(t.id)]) {
    const where = x.kind === "part" ? x.project_id : refOf(x);
    for (const [k, v] of Object.entries<any>(x.data.reviews ?? {})) out.push(`- [${where}] ${k} review: ${v?.pass ? "passed" : "issues"}${(v?.issues ?? []).length ? ` – ${v.issues.slice(0, 3).map((i: any) => truncate(i.description ?? i, 140)).join("; ")}` : ""}`);
    for (const u of x.data.unresolvedIssues ?? []) out.push(`- [${where}] OPEN: ${truncate(u.description ?? u, 200)}`);
  }
  const integ = t.data.integration;
  if (integ && !integ.single) out.push(`- Integration check: ${integ.pass ? "the repositories fit together" : `${(integ.issues ?? []).length} issue(s)`}${(integ.issues ?? []).slice(0, 4).map((i: any) => `\n  - [${i.repo || "both"}] ${truncate(i.description, 160)}`).join("")}`);
  const sr = t.data.selfReview;
  if (sr?.verdict) out.push(`- Self-review: ${sr.verdict}${sr.blockers ? ` (${sr.blockers} blocker(s))` : ""}`);
  return out.length ? out.join("\n") : `No review findings recorded for ${refOf(t)} yet.`;
}

/** What a ticket's agents are doing right now (latest live lines). */
export async function sessionActivity(key: string): Promise<string> {
  const t = getTask(key.toUpperCase());
  if (!t) return `No ticket ${key} here.`;
  const ids = [t.id, ...partsOf(t.id).map((p) => p.id)];
  const rows = db().prepare(`SELECT task_id, agent, step, line, progress, at FROM activity WHERE task_id IN (${ids.map(() => "?").join(",")}) ORDER BY at DESC LIMIT 8`).all(...ids) as any[];
  if (!rows.length) return `Nothing is running for ${refOf(t)} right now. ${(await ticketStatus(t)).split("\n").find((l) => l.startsWith("- **Now:**")) ?? ""}`;
  return rows.map((r) => `- ${String(r.at).slice(11, 16)} ${r.agent ?? ""}${r.step ? ` · ${r.step}` : ""}: ${truncate(r.line ?? "", 160)}${r.progress != null ? ` (${r.progress}%)` : ""}`).join("\n");
}

/** A design / code question for one ticket's own Claude session (a chat turn); "" when it answered in Teams itself. */
export async function askSession(key: string, question: string): Promise<string> {
  const t = getTask(key.toUpperCase());
  if (!t) return `No ticket ${key} here.`;
  const CL = await import("../engine/steps/claudeLead.js");
  if (!CL.leadOf(t.id)?.data?.lead?.sessionId) return `${refOf(t)} has no Claude session (it runs on the fixed steps) – answer from ticket_detail instead.`;
  const r = await CL.leadTurn(t.id, question, "chat", { answerAsText: true });
  if (r.busy) { const { queueLeadMessage } = await import("../agents/tools/leadTools.js"); queueLeadMessage(t.id, question); return `${refOf(t)}'s session is working right now – the question was passed to it and it will answer in Teams.`; }
  if (!r.ok) return `Could not reach ${refOf(t)}'s session: ${truncate(r.error ?? "unknown", 200)}`;
  return r.text?.trim() ? truncate(r.text.trim(), 3000) : `${refOf(t)}'s session answered in Teams directly.`;
}
