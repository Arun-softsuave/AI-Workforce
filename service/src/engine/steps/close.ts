/**
 * W14 – close-out after the PR is merged (recipes/close.yaml), and the "drop or reopen?" question when it is closed
 * without a merge. Code only, no model calls. Never merges anything itself.
 *
 * close_item runs LAST: it moves the item PR_OPEN → MERGED → DONE (the runner stops a job once its item has ended), so
 * dependents, stacked PRs and the worktree are handled first.
 */
import fs from "node:fs";
import { audit, db } from "../../core/db.js";
import { getProject, loadSettings } from "../../core/config.js";
import { clients } from "../../connectors/registry.js";
import * as G from "../../git/git.js";
import { notify, markInboxRead } from "../../notify/router.js";
import { mergeData, updateTask, canTransition, jiraKey } from "../tasks.js";
import { getItem, edgesOf, setItemState, openDependencies, mergeOrderOf } from "../../kernel/items.js";
import { emit } from "../../kernel/events.js";
import { endCiWatch } from "./ci_watch.js";
import type { StepCtx, StepResult } from "../steps.js";
import { prOf, refOf } from "./common.js";
import { verifyLessons } from "../../brain/lessons.js";
import { reviewHold } from "./selfReview.js";

const FINISHED = ["MERGED", "DONE", "CANCELLED"];

/** "KAN-46 (PR #12)" */
function label(id: string): string {
  const it = getItem(id);
  if (!it) return id;
  const pr = prOf(it);
  return `${it.source_ref ?? it.id}${pr ? ` (PR #${pr.num})` : ""}`;
}

/**
 * O2: an epic worked ticket by ticket (no scope plan) – when the last of its tickets is merged or done, ONE summary: what
 * shipped (with the PRs), what is still open in it, and what it cost. Sent once per epic.
 */
export async function epicSummaryIfDone(it: { id: string; data: Record<string, any>; source_ref: string | null }): Promise<boolean> {
  const epic = it.data.ticket?.parentType === "Epic" || /epic/i.test(String(it.data.ticket?.parentType ?? "")) ? String(it.data.ticket.parentKey) : undefined;
  if (!epic) return false;
  if (db().prepare("SELECT 1 FROM meta WHERE key=?").get(`epic.summary.${epic}`)) return false;
  // planned as a scope: the scope's own close-out sends the summary
  if (db().prepare("SELECT 1 FROM tasks WHERE kind='scope' AND source_ref=? LIMIT 1").get(epic)) return false;
  const jira = clients.jira();
  if (!jira) return false;
  const { epicChildrenFor } = await import("../../connectors/jira.js");
  const kids = await epicChildrenFor(jira, epic, 100);
  if (!kids.length) return false;
  const ours = new Map((db().prepare("SELECT source_ref, state, cost_usd, data FROM tasks WHERE source='jira' AND json_extract(data,'$.ticket.parentKey')=?").all(epic) as any[])
    .map((r) => [String(r.source_ref).split("@")[0], r]));
  const doneHere = (k: string) => ["DONE", "MERGED"].includes(ours.get(k)?.state ?? "");
  const open = kids.filter((k) => k.statusCategory !== "done" && !doneHere(k.key));
  if (open.length) return false;
  const cost = (db().prepare("SELECT COALESCE(SUM(cost_usd),0) AS c FROM tasks WHERE json_extract(data,'$.ticket.parentKey')=? OR source_ref LIKE ?").get(epic, `${epic}%`) as any).c;
  const shipped = kids.map((k) => { const r = ours.get(k.key); const pr = r ? JSON.parse(r.data ?? "{}").pr : undefined; return `- ${k.key} ${k.title}${pr?.url ? ` – ${pr.url}` : r ? "" : " (done outside the plugin)"}`; });
  db().prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(`epic.summary.${epic}`, new Date().toISOString());
  await notify({ kind: "info", dedupeKey: `epic-done:${epic}`, title: `🎉 Epic ${epic} is complete`, body: `${shipped.join("\n")}\n\nCost of the work I did on it: $${Number(cost).toFixed(2)}. Say "is the ${epic} epic complete?" for a check of every acceptance criterion against the code.` });
  audit("service", "epic.summary", epic, { tickets: kids.length });
  return true;
}

/**
 * 2.6.7: the next PR in the merge order after `selfId` – never the item itself in another form: its own ticket lead, or
 * anything whose PR is this item's PR. 26 Nov: "KAN-79 merged – done … Next to merge: KAN-79 (PR #177)" – the lead still
 * said PR open and carried the part's PR. Exported for tests.
 */
export function pickNextToMerge(order: string[], selfId: string, self: { data?: any } | undefined, get: (id: string) => { state: string; data?: any } | undefined, prOfItem: (x: any) => { repo?: string; num?: number } | undefined): string | undefined {
  const mine = self ? prOfItem(self) : undefined;
  const ownLead = self?.data?.leadId as string | undefined;
  return order.find((id) => {
    if (id === selfId || id === ownLead) return false;
    const x = get(id);
    if (!x || FINISHED.includes(x.state)) return false;
    const p = prOfItem(x);
    if (!p) return false;
    return !(mine && p.repo === mine.repo && p.num === mine.num);
  });
}

export const CLOSE_STEPS: Record<string, (ctx: StepCtx) => Promise<StepResult>> = {
  /** Items waiting for this one may start once it is done; the next PR in the merge order is named. */
  async unblock_dependents(ctx) {
    const waiting = edgesOf(ctx.task.id, "in").filter((e) => e.type === "depends_on").map((e) => getItem(e.from)).filter((x) => x && !FINISHED.includes(x.state));
    const unblocked = waiting.filter((x) => openDependencies(x!.id).every((d) => d.id === ctx.task.id)).map((x) => x!.id);
    const it = getItem(ctx.task.id);
    let next: string | undefined;
    try {
      const order = mergeOrderOf(it?.root_id ?? ctx.task.id);
      // 2.6.7: never the item itself in another form – its own ticket lead, or anything whose PR is this item's PR (26 Nov:
      // "KAN-79 merged – done … Next to merge: KAN-79 (PR #177)": the lead still said PR open and carried the part's PR)
      next = pickNextToMerge(order, ctx.task.id, it, (id) => getItem(id), (x) => prOf(x));
    } catch { /* no merge order */ }
    // merged out of order: something this item depended on is still open
    const early = openDependencies(ctx.task.id).map((d) => d.source_ref ?? d.id);
    ctx.save({ closeOut: { unblocked, next: next ?? null, early } });
    return { status: "ok", note: `${unblocked.length} unblocked` };
  },

  /** PRs stacked on this one: their base moved – re-target them to the base branch and bring it in (a rebase job each). */
  async retarget_stacked(ctx) {
    const stacked = edgesOf(ctx.task.id, "in").filter((e) => e.type === "stacks_on").map((e) => getItem(e.from)).filter((x) => x && !FINISHED.includes(x.state));
    const base = ctx.project.github?.baseBranch ?? "main";
    const gh = clients.github() as any;
    const done: string[] = [], manual: string[] = [];
    for (const s of stacked) {
      const pr = prOf(s!);
      if (!pr) continue;
      try {
        if (typeof gh?.retargetPr === "function") { await gh.retargetPr(pr.repo, pr.num, base); done.push(label(s!.id)); }
        else manual.push(label(s!.id));
      } catch { manual.push(label(s!.id)); }
      emit({ type: "new_base", idemKey: `new_base:${s!.id}:${ctx.task.id}`, itemId: s!.id, payload: { base, parent: ctx.task.id, repo: pr.repo, num: pr.num, ours: true } });
    }
    ctx.save({ closeOut: { ...(ctx.task.data.closeOut ?? {}), retargeted: done, retargetManual: manual } });
    return { status: "ok", note: `${done.length} re-targeted` };
  },

  /** The item's folder and local branch are removed (the merged branch is on GitHub). */
  async clean_worktree(ctx) {
    const it = getItem(ctx.task.id);
    const wt = it?.worktree;
    if (wt && fs.existsSync(wt)) {
      try { G.removeWorktree(ctx.project.local.path, wt); } catch { /* best effort */ }
      // a finished branch of yours (W16 adopt) is your own: only our folder goes, never your branch
      if (it?.branch && !it.data?.adopt) G.git(ctx.project.local.path, ["branch", "-D", it.branch], { allowFail: true });
    }
    if (it?.worktree) updateTask(ctx.task.id, { worktree: null });
    endCiWatch(ctx.task.id);
    // the plugin's own screenshot branch (pr-screenshots/<ticket>) goes with the merged PR
    if (it) { const { removeScreenshotBranch } = await import("../screenshots.js"); await removeScreenshotBranch(it as any, ctx.project); }
    return { status: "ok", note: wt ? "folder removed" : "no folder" };
  },

  /** MERGED → DONE; a Jira note when allowed; one short message with what is next. Runs last. */
  async close_item(ctx) {
    const it = getItem(ctx.task.id);
    if (!it) return { status: "done", note: "item gone" };
    // 2.6.3: the PR is merged / closed – the item's other jobs still waiting (a CI fix waiting for an answer, a queued
    // rebase) have nothing left to do: end them so they never hold the item or ask you again
    try {
      const ended = db().prepare("UPDATE jobs SET state='cancelled', error=?, updated_at=? WHERE item_id=? AND type<>'close' AND state IN ('waiting','queued')")
        .run("the PR was merged or closed – nothing left to do", new Date().toISOString(), it.id);
      if (Number(ended.changes)) audit("service", "jobs.ended_on_close", it.id, { n: Number(ended.changes) });
    } catch { /* best effort */ }
    const pr = prOf(it, ctx.project);
    const ref = refOf(it);
    const s = loadSettings();
    // O1: the ticket moves on in Jira when you allowed it ("move tickets to Done when merged" – setting jira.moveOnMerge)
    const moveTo = (s as any).jira?.moveOnMerge as string | undefined;
    // a two-repo ticket moves once ALL its parts are merged (never on the first one)
    const lead = it.data.leadId as string | undefined;
    const openParts = lead ? (db().prepare("SELECT COUNT(*) AS n FROM tasks WHERE id<>? AND json_extract(data,'$.leadId')=? AND state NOT IN ('MERGED','DONE','CANCELLED','CLOSED')").get(it.id, lead) as any).n : 0;
    // 1.3 F5: never moved on while the ticket's self-review still lists blockers (said once instead)
    const hold = reviewHold(it);
    if (moveTo && hold?.verdict === "blocked" && it.source === "jira" && pr && jiraKey(it) && !(it.data as any).jiraMoved) {
      await notify({ kind: "info", taskId: it.id, taskRef: it.source_ref ?? undefined, dedupeKey: `jira-move-held:${it.id}`, title: `${jiraKey(it)}: not moved to "${moveTo}" in Jira`,
        body: `The self-review before the PR listed ${hold.blockers} blocker${hold.blockers === 1 ? "" : "s"} (${hold.path}). Move it yourself when they are handled.` }).catch(() => {});
    } else if (moveTo && it.source === "jira" && pr && jiraKey(it) && !(it.data as any).jiraMoved && !openParts) {
      try {
        const r = await clients.jira()?.moveTo?.(jiraKey(it), moveTo);
        if (r?.moved) { mergeData(it.id, { jiraMoved: r.status }); audit("service", "jira.moved", it.id, { to: r.status }); }
        else if (r) await notify({ kind: "info", taskId: it.id, taskRef: it.source_ref ?? undefined, dedupeKey: `jira-move:${it.id}`, title: `${jiraKey(it)}: couldn't move it to "${moveTo}" in Jira`, body: `Its workflow allows: ${(r.options ?? []).join(", ") || "no moves from here"}. Say "move tickets to <status> when merged" to change it.` }).catch(() => {});
      } catch { /* Jira optional */ }
    }
    if (s.notifications.jiraComments && it.source === "jira" && pr) {
      try { await clients.jira()?.addComment(jiraKey(it), `PR merged (${pr.repo}): ${pr.url ?? `#${pr.num}`}`); } catch { /* optional */ }
    }
    if (it.state === "PR_OPEN" || it.state === "CLOSED" || it.state === "BLOCKED") { try { setItemState(it.id, "MERGED", "PR merged"); } catch { /* not legal from here */ } }
    const now = getItem(it.id)!;
    if (canTransition(now, "DONE")) setItemState(it.id, "DONE", "close-out finished");
    mergeData(it.id, { mergedAt: new Date().toISOString() });
    // 2.3: the handoff note is short-term – gone once the whole ticket is merged (durable facts are in the Brain)
    if (!openParts) { try { const { clearHandoff } = await import("../../knowledge/handoff.js"); clearHandoff(lead ?? it.id); } catch { /* best effort */ } }
    // 2.6.7: the ticket's lead is done once every repository part is (26 Nov: KAN-54 / KAN-79 leads still showed "PR open"
    // with both parts merged – and were named as the next PR to merge)
    if (lead && !openParts) {
      try {
        const L = getItem(lead);
        if (L && !FINISHED.includes(L.state)) {
          if (canTransition(L, "MERGED") && L.state !== "MERGED") { try { setItemState(L.id, "MERGED", "every repository part merged"); } catch { /* not legal from here */ } }
          const L2 = getItem(lead);
          if (L2 && canTransition(L2, "DONE")) setItemState(L2.id, "DONE", "every repository part merged");
        }
      } catch { /* best effort */ }
    }
    // 21 Nov (lessons): the merged PR proves what its work learned (the ticket, its lead's ticket and the PR itself)
    try {
      const leadRef = lead ? getItem(lead)?.source_ref : undefined;
      verifyLessons(ctx.project, { source: [ref, it.source_ref ?? it.id, ...(leadRef ? [leadRef] : []), ...(pr ? [`PR ${pr.repo}#${pr.num}`] : [])] });
    } catch { /* best effort */ }
    markInboxRead(it.id);
    const c = ctx.task.data.closeOut ?? {};
    const lines = [
      c.unblocked?.length ? `Unblocked: ${c.unblocked.map(label).join(", ")}.` : "",
      c.next ? `Next to merge: ${label(c.next)}.` : "",
      c.early?.length ? `⚠️ Merged before ${c.early.join(", ")} – check the order of the rest.` : "",
      c.retargeted?.length ? `Re-targeted to ${getProject(it.project_id)?.github?.baseBranch ?? "the base"}: ${c.retargeted.join(", ")}.` : "",
      c.retargetManual?.length ? `Please re-target to the base branch: ${c.retargetManual.join(", ")}.` : "",
    ].filter(Boolean);
    await notify({ kind: "done", taskId: it.id, taskRef: ref, dedupeKey: `merged:${it.id}`, title: `✅ ${ref} merged – done`, body: lines.join("\n") || "Nothing else waits on it.", url: pr?.url });
    audit("service", "item.closed", it.id, { pr: pr?.num, ...c });
    await epicSummaryIfDone(it).catch(() => {});
    return { status: "done", note: "merged → done" };
  },
};

/** G18: the PR was closed without a merge – ask once (the item is CLOSED; "cancel" drops it, a reopened PR picks it up). */
export async function askDropOrReopen(itemId: string): Promise<void> {
  const it = getItem(itemId);
  if (!it) return;
  const pr = prOf(it);
  const ref = refOf(it);
  await notify({ kind: "info", taskId: it.id, taskRef: ref, dedupeKey: `pr-closed:${it.id}:${pr?.num ?? ""}`, urgent: true,
    title: `❓ PR${pr ? ` #${pr.num}` : ""} for ${ref} was closed without merging`,
    body: `Drop the work or reopen?\n1. Drop it – say "cancel ${ref}" (the branch stays on GitHub)\n2. Reopen – reopen the PR on GitHub and I look after it again`, url: pr?.url });
}
