import { db, getCursor, setCursor, getMeta, setMeta, audit } from "../core/db.js";
import { loadProjects, loadSettings, engineVersion, type ProjectConfig } from "../core/config.js";
import { isDeveloper } from "../core/roles.js";
import { newId, nowIso, sha256, inTimeWindow, localHourMinute } from "../core/util.js";
import { logger } from "../core/log.js";
import { clients, isConnected, markConnection } from "../connectors/registry.js";
import { PRIORITY_RANK, type WorkItem } from "../connectors/types.js";
import { figmaKeyFromText } from "../connectors/docs.js";
import { createTask, activeTasksForIssue, transition, mergeData, canTransition, getTask, jiraKey, type Task } from "../engine/tasks.js";
import { groupMembers, isGroupLead } from "../engine/routing.js";
import { pollPrActivity, pollReviewedPrs, noticeOutsidePrs } from "./prActivity.js";
import { cancelTask } from "../engine/engine.js";
import { notify } from "../notify/router.js";
import { runTimed } from "../core/timers.js";

/**
 * Event Gate (zero tokens): polls trackers, diffs against stored snapshots, emits idempotent events
 * and turns only the actionable ones into tasks. Everything else just updates snapshots.
 */
export type EventType = "assigned" | "unassigned" | "description_changed" | "status_changed" | "closed" | "ready_for_qa" | "epic_created" | "deleted";
export interface GateEvent { type: EventType; item: WorkItem; idemKey: string }

interface Snapshot { issue_id: string; desc_hash: string; fields_hash: string; assignee: string | null; status: string | null; issue_key: string; summary: string; updated_at?: string | null }

// 3.6.0-A (gap 3): an edit of the acceptance-criteria field is a ticket change too (unchanged hash when there is none)
const descHash = (i: WorkItem) => sha256(i.description.trim() + (i.acceptanceCriteria ? `\n\n#AC\n${String(i.acceptanceCriteria).trim()}` : ""));
const fieldsHash = (i: WorkItem) => sha256(JSON.stringify([i.title, i.description.trim(), i.priority, i.labels, i.status, i.assignee]));

/** Pure diff: snapshot + current item -> events. Exported for unit tests. */
export function diffItem(prev: Snapshot | undefined, item: WorkItem, me: string, project: ProjectConfig): GateEvent[] {
  const ev: GateEvent[] = [];
  const k = (t: EventType) => `jira:${item.id}:${t}:${item.updated}`;
  const mine = item.assignee === me;
  // Finished tickets never start work, even if they are (re)assigned to me.
  if (mine && item.statusCategory !== "done" && (!prev || prev.assignee !== me)) ev.push({ type: "assigned", item, idemKey: k("assigned") });
  if (prev && prev.assignee === me && !mine) ev.push({ type: "unassigned", item, idemKey: k("unassigned") });
  // 2.4: a real edit also moves Jira's `updated`. A different hash with the same `updated` means OUR text conversion
  // changed (richer links, tables, images) – the snapshot is refreshed, nothing is re-triaged or re-planned.
  const edited = !prev?.updated_at || !item.updated || prev.updated_at !== item.updated;
  if (prev && prev.desc_hash !== descHash(item) && edited) ev.push({ type: "description_changed", item, idemKey: k("description_changed") });
  if (prev && prev.status !== item.status) {
    ev.push({ type: item.statusCategory === "done" ? "closed" : "status_changed", item, idemKey: k(item.statusCategory === "done" ? "closed" : "status_changed") });
  }
  const qa = project.jira?.qaStatus;
  if (qa && project.roles.includes("qa-engineer") && item.status.toLowerCase() === qa.toLowerCase() && (!prev || prev.status?.toLowerCase() !== qa.toLowerCase()))
    ev.push({ type: "ready_for_qa", item, idemKey: k("ready_for_qa") });
  if (!prev && project.roles.includes("business-analyst") && /epic/i.test(item.issueType ?? "") && item.statusCategory !== "done")
    ev.push({ type: "epic_created", item, idemKey: `jira:${item.id}:epic_created` });
  return ev;
}

function getSnapshot(id: string): Snapshot | undefined {
  return db().prepare("SELECT * FROM issue_snapshots WHERE issue_id=?").get(id) as Snapshot | undefined;
}

/** 3.4.6 (B7): put back the snapshot an event was diffed against (none: forget the issue, so it is new again). */
function restoreSnapshot(issueId: string, prev: Snapshot | undefined): void {
  db().prepare("DELETE FROM issue_snapshots WHERE issue_id=?").run(issueId);
  if (!prev) return;
  const cols = Object.keys(prev);
  db().prepare(`INSERT INTO issue_snapshots (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => (prev as any)[c]));
}

function saveSnapshot(projectId: string, i: WorkItem): void {
  db().prepare(`INSERT INTO issue_snapshots (issue_id, provider, project_id, issue_key, fields_hash, desc_hash, assignee, status, priority, summary, updated_at, seen_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(issue_id) DO UPDATE SET project_id=excluded.project_id, issue_key=excluded.issue_key,
    fields_hash=excluded.fields_hash, desc_hash=excluded.desc_hash, assignee=excluded.assignee, status=excluded.status,
    priority=excluded.priority, summary=excluded.summary, updated_at=excluded.updated_at, seen_at=excluded.seen_at`)
    .run(i.id, "jira", projectId, i.key, fieldsHash(i), descHash(i), i.assignee ?? null, i.status, i.priority ?? null, i.title, i.updated, nowIso());
}

/** Store the event; returns false if it was already processed (idempotency). */
function recordEvent(e: GateEvent, projectId: string): boolean {
  const r = db().prepare("INSERT OR IGNORE INTO events (id, idem_key, type, project_id, source_ref, payload, received_at) VALUES (?,?,?,?,?,?,?)")
    .run(newId("e"), e.idemKey, e.type, projectId, e.item.key, JSON.stringify({ key: e.item.key, status: e.item.status }), nowIso());
  return r.changes > 0;
}

const ticketData = (i: WorkItem) => ({ key: i.key, id: i.id, title: i.title, description: i.description, url: i.url, status: i.status, priority: i.priority, labels: i.labels, comments: i.comments ?? [], ...(i.parentKey ? { parentKey: i.parentKey, parentType: i.parentType } : {}), ...(i.links?.length ? { links: i.links } : {}),
  // 2.4: everything else the ticket says reaches the agents (ticketText)
  ...(i.parentTitle ? { parentTitle: i.parentTitle } : {}), ...(i.linkedIssues?.length ? { linkedIssues: i.linkedIssues } : {}),
  ...(i.acceptanceCriteria ? { acceptanceCriteria: i.acceptanceCriteria } : {}), ...(i.attachments?.length ? { attachments: i.attachments } : {}),
  ...(i.subtasks?.length ? { subtasks: i.subtasks } : {}), ...(i.fixVersions?.length ? { fixVersions: i.fixVersions } : {}), issueType: i.issueType });
const priorityOf = (i: WorkItem) => PRIORITY_RANK[i.priority ?? "Medium"] ?? 3;

/** Route a project's items into tasks. Returns tasks created in this pass. */
export async function processItems(project: ProjectConfig, items: WorkItem[], me: string): Promise<Task[]> {
  const created: Task[] = [];
  for (const item of items) {
    const prev = getSnapshot(item.id);
    const events = diffItem(prev, item, me, project);
    saveSnapshot(project.id, item);
    for (const e of events) {
      if (!recordEvent(e, project.id)) continue;
      try {
        const t = await handleEvent(project, e, prev);
        if (t) created.push(t);
      } catch (err: any) {
        // 3.4.6 (B7): the event did not take effect (database busy, a bug) – forget it and the new snapshot, so the next
        // poll sees the same change again (an assignment is never lost for good)
        db().prepare("DELETE FROM events WHERE idem_key=?").run(e.idemKey);
        restoreSnapshot(item.id, prev);
        logger.error("intake: event not handled – retried on the next poll", { key: item.key, type: e.type, error: err?.message });
        break;
      }
    }
    if (prev) await newJiraComments(item, me).catch(() => {});
  }
  return created;
}

/**
 * K6: a comment on a ticket being worked on (a PM or BA clarifying something) – information, never an order (§11a):
 * the ticket's comments are refreshed for the next step, and you get one line with "adapt KAN-x" if it changes the work.
 * Your own comments and the plugin's are not news.
 */
async function newJiraComments(i: WorkItem, me: string): Promise<void> {
  const list = i.comments ?? [];
  if (!list.length) return;
  const key = `jira.comments.${i.id}`;
  const seen = getMeta(key);
  const latest = list.map((c) => c.created).sort().at(-1) ?? "";
  if (!seen) { setMeta(key, latest); return; }                       // first look: nothing is "new"
  const fresh = list.filter((c) => c.created > seen && c.author !== me && !/AI Workforce/i.test(c.body ?? ""));
  setMeta(key, latest);
  if (!fresh.length) return;
  for (const t of activeTasksForIssue(i.id)) {
    const c = fresh.at(-1)!;
    // 3.6.0-A (gap 4): a Claude-led ticket gets EVERY new comment, in its running session (or at its next start)
    const CU = await import("../engine/contextUpdates.js");
    if (CU.isClaudeLed(t)) {
      const ticket = { ...(t.data.ticket ?? {}), comments: list };
      mergeData(t.id, { ticket });
      const file = CU.writeContextFile(t.id, "ticket", CU.ticketFileText(ticket));
      CU.pushContextUpdate(t.id, "jira_comments", `${fresh.length} new Jira comment${fresh.length === 1 ? "" : "s"}: ${fresh.map((x) => `${x.author || "someone"}: "${String(x.body ?? "").replace(/\s+/g, " ").slice(0, 160)}"`).join(" | ")}`, file);
      await notify({ kind: "info", taskId: t.id, taskRef: i.key, dedupeKey: `jira-comment:${i.id}:${c.created}`, title: `💬 ${c.author || "Someone"} commented on ${i.key}`,
        body: `"${String(c.body ?? "").replace(/\s+/g, " ").slice(0, 220)}"\n\nPassed to the ticket's session now – it tells you if this changes the work.` });
      continue;
    }
    mergeData(t.id, { ticket: { ...(t.data.ticket ?? {}), comments: list }, lastJiraComment: { author: c.author, body: String(c.body ?? "").slice(0, 1500), created: c.created } });
    await notify({ kind: "info", taskId: t.id, taskRef: i.key, dedupeKey: `jira-comment:${i.id}:${c.created}`, title: `💬 ${c.author || "Someone"} commented on ${i.key}`,
      body: `"${String(c.body ?? "").replace(/\s+/g, " ").slice(0, 220)}"\n\nI'll take it into account from the next step. If it changes what to build, say "adapt ${i.key}".` });
  }
}

async function handleEvent(project: ProjectConfig, e: GateEvent, prev: Snapshot | undefined): Promise<Task | undefined> {
  const i = e.item;
  const base = { projectId: project.id, source: "jira", sourceId: i.id, sourceRef: i.key, title: i.title, priority: priorityOf(i), data: { ticket: ticketData(i) } };
  switch (e.type) {
    case "assigned": {
      if (activeTasksForIssue(i.id).some((t) => t.kind === "assigned")) return undefined;   // already handled (incl. multi-repo halves)
      if (isDeveloper(project.roles)) return createTask({ ...base, kind: "assigned", role: project.roles.find((r) => /developer$/.test(r)) });
      if (project.roles.includes("uiux-designer") && figmaKeyFromText(`${i.title}\n${i.description}`)) return createTask({ ...base, kind: "design_review", role: "uiux-designer" });
      return undefined;
    }
    case "ready_for_qa": return createTask({ ...base, kind: "ready_for_qa", role: "qa-engineer" });
    case "epic_created": return createTask({ ...base, kind: "epic_created", role: "business-analyst" });
    case "status_changed": {
      // the dashboard shows each ticket's Jira status – keep it current
      for (const t of activeTasksForIssue(i.id)) mergeData(t.id, { ticket: { ...(t.data.ticket ?? {}), status: i.status } });
      return undefined;
    }
    case "unassigned": case "closed": {
      for (const t of activeTasksForIssue(i.id)) {
        // never built (waiting for Start or triage – 3.4.6 (B6): also one you started that has not run yet): nothing to
        // pause – it simply leaves your list
        if (NOT_RUN_YET.includes(t.state)) {
          transition(t.id, "CANCELLED", e.type === "closed" ? "done in Jira before it was started" : "reassigned in Jira before it was started");
          continue;
        }
        // engine v2: a raised PR is looked after until it is merged or closed – the ticket moving on does not cancel it
        if (engineVersion() === "v2" && AFTER_PR.includes(t.state)) continue;
        // the PR is being raised right now (you approved it): it finishes and is then looked after like any PR
        if (t.state === "PUBLISHING") continue;
        // C8: paused (never thrown away) – you decide: carry on, or cancel and clean up
        const why = e.type === "closed" ? "moved to Done / closed in Jira" : "reassigned to someone else in Jira";
        try { const { stopItemJobs } = await import("../kernel/runner.js"); stopItemJobs(t.id, why); } catch { /* v1 */ }
        const cur = getTask(t.id);
        // 3.4.6 (B6): "paused" is said only when the work really stopped. A question for your approval is withdrawn (its
        // answer could still start the PR): the ticket goes on hold as an expired approval – "resume" checks and asks again
        let held = false;
        if (cur && canTransition(cur, "PAUSED")) { transition(t.id, "PAUSED", `ticket ${why}`); held = true; }
        else if (cur && (cur.state === "AWAITING_APPROVAL" || cur.state === "STALE")) {
          db().prepare("UPDATE approvals SET state='expired' WHERE task_id=? AND state='pending'").run(t.id);
          if (cur.state === "AWAITING_APPROVAL") transition(t.id, "STALE", `approval withdrawn: ticket ${why}`);
          held = true;
        }
        mergeData(t.id, { pausedByJira: { why, at: new Date().toISOString() } });
        // a repository part waits with its lead (the lead's message covers it)
        if (!held && t.kind === "part") continue;
        await notify({ kind: "paused", taskId: t.id, taskRef: i.key, dedupeKey: `jira-${e.type}:${t.id}`, title: `⏸️ ${i.key} was ${why}`,
          body: held
            ? `I paused my work on it${cur?.state === "AWAITING_APPROVAL" ? " and withdrew the open approval" : ""} – nothing is lost.\n\n- "resume ${i.key}" – carry on anyway\n- "cancel ${i.key}" – stop and clean up (the branch is kept for 7 days)`
            : `I stopped its running work, but it could not be paused while ${String(cur?.state ?? t.state).toLowerCase().replace(/_/g, " ")}.\n\n- "cancel ${i.key}" – stop and clean up (the branch is kept for 7 days)\n- "resume ${i.key}" – carry on anyway` });
      }
      return undefined;
    }
    case "description_changed": {
      const major = isMajorChange(prev, i);
      for (const t of activeTasksForIssue(i.id)) {
        // engine v2: the PR is already raised – the kernel reacts to the change (reactions: ticket_changed)
        if (engineVersion() === "v2" && AFTER_PR.includes(t.state)) {
          const { emit } = await import("../kernel/events.js");
          mergeData(t.id, { pendingTicket: ticketData(i) });
          emit({ type: "ticket_changed", idemKey: `${e.idemKey}:${t.id}`, itemId: t.id, payload: { key: i.key, major } });
          continue;
        }
        await applyDescriptionChange(t, i, major, e.idemKey);
      }
      return undefined;
    }
    default: return undefined;
  }
}

/** Item states after the PR was raised (engine v2 only). */
const AFTER_PR = ["PR_OPEN", "BLOCKED", "MERGED", "CLOSED"];
/** 3.4.6 (B6): states in which nothing was built yet – reassigning or closing the ticket in Jira simply drops it. */
const NOT_RUN_YET = ["DETECTED", "TRIAGED", "AWAITING_START"];

async function applyDescriptionChange(t: Task, i: WorkItem, major: boolean, idemKey: string): Promise<void> {
  {
    {
      if (t.state === "NEEDS_INFO" && (!major || (t.data.needInfoFrom && t.data.needInfoFrom !== "triage"))) {
        // 2.4: a typo fix (or an edit while a step or the lead waits for your answers) keeps the open questions –
        // only the ticket text is refreshed; nothing is re-triaged or asked again
        mergeData(t.id, { ticket: ticketData(i) });
      } else if (t.state === "NEEDS_INFO" || t.state === "DETECTED" || t.state === "TRIAGED") {
        mergeData(t.id, { ticket: ticketData(i), questions: null });
        if (t.state === "NEEDS_INFO") transition(t.id, "DETECTED", "ticket updated – re-triage");
      } else if (t.state === "AWAITING_APPROVAL" && major) {
        mergeData(t.id, { ticketChange: "major", pendingTicket: ticketData(i) });
        transition(t.id, "STALE", "ticket changed after approval request");
        await notify({ kind: "stale", taskId: t.id, taskRef: t.source_ref ?? i.key, dedupeKey: idemKey, title: `${i.key}: ticket changed after approval was requested`, body: "The prepared change may no longer match. Run `/aiw resume` to re-run from analysis or `/aiw cancel`." });
      } else {
        // 3.6.0-A (gaps 1–2): a Claude-led ticket takes the new text AT ONCE and its session decides what it means
        // (never a silent restart from the first step)
        const CU = await import("../engine/contextUpdates.js");
        const acChanged = String(t.data.ticket?.acceptanceCriteria ?? "").trim() !== String(i.acceptanceCriteria ?? "").trim();
        if (!CU.ticketEdited(t, ticketData(i), major, acChanged)) mergeData(t.id, { ticketChange: major ? "major" : "minor", pendingTicket: ticketData(i) });
      }
    }
  }
}

/** "Major" = the description changed substantially (not just a typo or formatting). */
export function isMajorChange(prev: Snapshot | undefined, i: WorkItem): boolean {
  if (!prev) return false;
  const oldTask = getTask(i.key);
  const before: string = `${oldTask?.data.ticket?.description ?? ""} ${oldTask?.data.ticket?.acceptanceCriteria ?? ""}`.trim();
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  const a = words(before), b = words(`${i.description} ${i.acceptanceCriteria ?? ""}`);
  if (!a.size) return b.size > 5;
  let same = 0; for (const w of b) if (a.has(w)) same++;
  const jaccard = same / (a.size + b.size - same);
  return jaccard < 0.7;
}

// ------------------------------------------------------------------ polling

/** Minutes to look back: since the last successful poll plus a 2-minute overlap; first run looks back 1 day. */
function lookbackMinutes(name: string): number {
  const c = getCursor(name);
  if (!c) return 24 * 60;
  return Math.min(30 * 24 * 60, Math.ceil((Date.now() - new Date(c).getTime()) / 60_000) + 2);
}

export async function pollJira(): Promise<{ items: number; tasks: Task[] }> {
  const jira = clients.jira();
  const projects = loadProjects().filter((p) => p.jira && p.status !== "paused" && isGroupLead(p));
  if (!jira || !projects.length) return { items: 0, tasks: [] };
  let me: string;
  try {
    const cached = getMeta("jira.accountId") || undefined;   // "" = cleared on reconnect (3.6.0-A)
    me = cached ?? (await jira.myself()).accountId;
    if (!cached) setMeta("jira.accountId", me);
  } catch (e: any) {
    if (/\b401\b|\b403\b/.test(e.message)) {
      markConnection("jira", "expired", e.message);
      // the health loop marks Jira down at once: one reconnect message, work that needs Jira waits (no second notice here)
      try { const { reportConnectorError } = await import("./health.js"); await reportConnectorError("jira", e); } catch { /* best effort */ }
    }
    throw e;
  }
  const started = nowIso();
  let count = 0;
  const createdAll: Task[] = [];
  for (const p of projects) {
    const cursor = `jira:${p.id}`;
    const mins = lookbackMinutes(cursor);
    const ids = groupMembers(p).map((m) => m.id);
    const active = [...new Set((db().prepare(`SELECT json_extract(data,'$.ticket.key') AS k, source_ref FROM tasks WHERE project_id IN (${ids.map(() => "?").join(",")}) AND source='jira' AND state NOT IN ('DONE','CANCELLED','FAILED')`)
      .all(...ids) as any[]).map((r) => r.k ?? String(r.source_ref).split("@")[0]).filter(Boolean))];
    const ors = ["assignee = currentUser()"];
    if (active.length) ors.push(`issuekey in (${active.join(",")})`);
    if (p.roles.includes("qa-engineer")) ors.push(`status = "${p.jira!.qaStatus}"`);
    if (p.roles.includes("business-analyst")) ors.push("issuetype = Epic");
    const jql = `project in (${p.jira!.keys.join(",")}) AND updated >= "-${mins}m" AND (${ors.join(" OR ")})${p.jira!.jqlExtra ? ` AND (${p.jira!.jqlExtra})` : ""} ORDER BY updated ASC`;
    const items = await jira.search(jql, 200);
    count += items.length;
    createdAll.push(...(await processItems(p, items, me)));
    setCursor(cursor, started);                      // advance only after events are stored
    // Every open ticket assigned to you shows on the dashboard, in whatever Jira status, however long since it last
    // changed – the query above only sees recent changes. They wait for your Start (workflow.startTickets).
    if (fullSyncDue(p.id)) {
      const all = await jira.search(fullSyncJql(p.jira!.keys, p.jira!.jqlExtra), 200);
      count += all.length;
      createdAll.push(...(await processItems(p, all, me)));
      setMeta(`jira.fullSync.${p.id}`, started);
    }
  }
  await handleBurst(createdAll);
  await checkDeletedIssues();
  return { items: count, tasks: createdAll };
}

/** Full sync of the tickets assigned to you: at start and then every 10 minutes. */
const FULL_SYNC_MS = 10 * 60_000;
function fullSyncDue(projectId: string): boolean {
  const last = getMeta(`jira.fullSync.${projectId}`);
  return !last || Date.now() - new Date(last).getTime() >= FULL_SYNC_MS;
}
/** Every not-done ticket assigned to you in the project's Jira keys. Exported for unit tests. */
export function fullSyncJql(keys: string[], extra?: string): string {
  return `project in (${keys.join(",")}) AND assignee = currentUser() AND statusCategory != Done${extra ? ` AND (${extra})` : ""} ORDER BY updated DESC`;
}

/** Sprint start: many tickets at once -> one batched message, user chooses. */
async function handleBurst(created: Task[]): Promise<void> {
  const s = loadSettings();
  const fresh = created.filter((t) => t.state === "DETECTED");
  if (fresh.length <= s.limits.burstThreshold) return;
  for (const t of fresh) mergeData(t.id, { burst: true });
  await notify({
    kind: "burst", dedupeKey: fresh.map((t) => t.id).join(","),
    title: `${fresh.length} tickets assigned to you are waiting for your start`,
    body: `${fresh.map((t) => `• ${t.source_ref} ${t.title}${t.data.ticket?.status ? ` (${t.data.ticket.status})` : ""}`).join("\n").slice(0, 1500)}\n\nNothing starts by itself. Say "start <ticket>" (or "start all") here, or press Start on the dashboard.`,
  });
}

/** Every ~30 minutes: verify that tickets behind active tasks still exist. */
async function checkDeletedIssues(): Promise<void> {
  const last = getMeta("deleted_check");
  if (last && Date.now() - new Date(last).getTime() < 30 * 60_000) return;
  setMeta("deleted_check", nowIso());
  const jira = clients.jira();
  if (!jira) return;
  const active = (db().prepare("SELECT id FROM tasks WHERE source='jira' AND state NOT IN ('DONE','CANCELLED','FAILED')").all() as any[]).map((r) => getTask(r.id)!).filter(Boolean);
  // 2.6 (E3): ONE search for all active keys (was one Jira call per task); only a key the search does not return is
  // looked up on its own before it is treated as deleted – a search hiccup never cancels work
  const keys = [...new Set(active.map((t) => jiraKey(t)).filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k)))];
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += 80) {
    const chunk = keys.slice(i, i + 80);
    try { for (const it of await jira.search(`key in (${chunk.join(",")})`, chunk.length)) found.add(it.key); }
    catch { for (const k of chunk) found.add(k); }      // search failed: treat them as present this round
  }
  for (const t of active) {
    if (found.has(jiraKey(t))) continue;
    const issue = await jira.getIssue(jiraKey(t));
    if (!issue) {
      await cancelTask(t.id, "ticket deleted");
      await notify({ kind: "info", taskId: t.id, taskRef: t.source_ref ?? undefined, title: `${jiraKey(t)} was deleted`, body: "The ticket no longer exists, so the work was cancelled." });
    }
  }
}

export async function pollCi(): Promise<Task[]> {
  const gh = clients.github();
  if (!gh) return [];
  const created: Task[] = [];
  for (const p of loadProjects().filter((x) => x.github && x.roles.some((r) => r === "devops-engineer" || /developer$/.test(r)))) {
    const cursor = `ci:${p.id}`;
    const since = getCursor(cursor) ?? new Date(Date.now() - 6 * 3_600_000).toISOString();
    // engine v2: failures on the plugin's own PR branches are the kernel's ci_fix job (never a second DevOps task)
    const v2 = engineVersion() === "v2";
    const own = v2 ? [] : ["aiw/*"];
    const devops = p.roles.includes("devops-engineer");
    // N5: the DevOps role watches EVERY branch (not only the base); on v2 the plugin's own PR branches stay with the
    // kernel's CI fix job, and a branch with an open PR is that PR's business (G2–G6), not a DevOps task
    const branches = devops ? [] : own;
    if (!devops && !branches.length) continue;
    const started = nowIso();
    let runs = await gh.failedRuns(p.github!.repo, since, branches);
    if (devops && v2) {
      const prBranches = new Set((db().prepare("SELECT json_extract(data,'$.prHeadRef') AS b FROM tasks WHERE project_id=? AND state IN ('PR_OPEN','RUNNING','AWAITING_APPROVAL')").all(p.id) as any[]).map((r) => r.b).filter(Boolean));
      runs = runs.filter((r) => !/^aiw[/-]/.test(r.branch) && !prBranches.has(r.branch));
    }
    for (const run of runs) {
      const idem = `ci:${run.id}:failed`;
      const r = db().prepare("INSERT OR IGNORE INTO events (id, idem_key, type, project_id, source_ref, payload, received_at) VALUES (?,?,?,?,?,?,?)")
        .run(newId("e"), idem, "ci_failed", p.id, run.id, JSON.stringify(run), nowIso());
      if (!r.changes) continue;
      created.push(createTask({ projectId: p.id, source: "github", sourceId: `ci:${run.id}`, sourceRef: `CI-${run.id}`, title: `${run.workflow} failed on ${run.branch}`, kind: "ci_failed", role: "devops-engineer", priority: 2, data: { ciRun: run } }));
    }
    setCursor(cursor, started);
  }
  return created;
}

/** Project Manager digest once per working day at the configured time. */
export function scheduleDigests(now = new Date()): Task[] {
  const s = loadSettings();
  const [h, m] = localHourMinute(now, s.profile.timezone);
  const [dh, dm] = s.notifications.digestTime.split(":").map(Number);
  if (h * 60 + m < dh * 60 + dm) return [];
  const today = now.toISOString().slice(0, 10);
  const created: Task[] = [];
  // One digest per product: for a multi-repo group only the lead project produces it.
  for (const p of loadProjects().filter((x) => x.roles.includes("project-manager") && x.jira && isGroupLead(x))) {
    const key = `digest:${p.id}`;
    if (getMeta(key) === today) continue;
    setMeta(key, today);
    created.push(createTask({ projectId: p.id, source: "schedule", sourceId: `digest:${p.id}:${today}`, sourceRef: `DIGEST-${today}`, title: `Daily digest ${today}`, kind: "daily_digest", role: "project-manager", priority: 4 }));
  }
  return created;
}

/** Manual trigger: `/aiw run PAY-142`. */
/** N1–N3 from Teams: which task kind a role request becomes. */
export const ROLE_KINDS: Record<string, string> = { qa_plan: "ready_for_qa", stories: "epic_created", design_review: "design_review" };

/** N2 / N3 without a ticket: "write stories for this PRD <link>", "review this Figma frame <link>" – the link is the input. */
export function startRoleRequest(role: "stories" | "design_review" | "qa_plan", text: string, projectId?: string): Task {
  const project = (projectId ? loadProjects().find((p) => p.id === projectId) : undefined) ?? loadProjects().find((p) => isGroupLead(p)) ?? loadProjects()[0];
  if (!project) throw new Error("No project is set up yet – add one with `aiw project add`.");
  const kind = ROLE_KINDS[role];
  const n = Number(getMeta("role.requests") ?? 0) + 1;
  setMeta("role.requests", String(n));
  const ref = `${role === "stories" ? "STORIES" : role === "design_review" ? "DESIGN" : "QA"}-${n}`;
  const title = role === "stories" ? "User stories from the linked document" : role === "design_review" ? "Design review of the linked frame" : "Test plan";
  return createTask({ projectId: project.id, source: "chat", sourceId: `role:${ref}`, sourceRef: ref, title, kind, data: { ticket: { key: ref, title, description: text }, manual: true } });
}

export async function runTicket(key: string, opts: { role?: string } = {}): Promise<Task> {
  const jira = clients.jira();
  if (!jira) throw new Error("Jira is not connected");
  const item = await jira.getIssue(key);
  if (!item) throw new Error(`Ticket ${key} not found`);
  const project = loadProjects().find((p) => p.jira?.keys.includes(item.projectKey) && isGroupLead(p));
  if (!project) throw new Error(`No project is configured for Jira key ${item.projectKey}. Add one with \`aiw project add\`.`);
  saveSnapshot(project.id, item);
  const roleKind = opts.role ? ROLE_KINDS[opts.role] : undefined;
  const kind = roleKind ?? (isDeveloper(project.roles) ? "assigned" : project.roles.includes("qa-engineer") ? "ready_for_qa" : project.roles.includes("business-analyst") ? "epic_created" : "assigned");
  // a role task beside the ticket's build (a test plan for a ticket being built) is its own item
  const t = createTask({ projectId: project.id, source: "jira", sourceId: roleKind ? `${item.id}:${opts.role}` : item.id, sourceRef: roleKind ? `${item.key}-${opts.role === "qa_plan" ? "QA" : opts.role === "stories" ? "STORIES" : "DESIGN"}` : item.key, title: item.title, kind, priority: priorityOf(item), data: { ticket: ticketData(item), manual: true } });
  audit("user", "task.manual_run", t.id, { key });
  // 3.4.6 (B8): the ticket was already waiting for your Start – this IS the start (as "start KAN-x" in Teams)
  if (t.state === "AWAITING_START") { const { startAwaiting } = await import("../engine/engine.js"); startAwaiting(t.id); return getTask(t.id) ?? t; }
  return t;
}

export function isWorkingHours(now = new Date()): boolean {
  const s = loadSettings();
  return inTimeWindow(s.profile.workingHours, now, s.profile.timezone);
}

/**
 * L4: a tracker said "too many requests" (429, or GitHub's 403 rate limit): its polls wait – the time it asked for
 * (retry-after), else 15 minutes – and nothing is lost: the next poll reads everything since the last good one.
 */
export function backingOff(source: "jira" | "github", now = Date.now()): boolean {
  const until = Number(getMeta(`backoff.${source}`) ?? 0);
  return until > now;
}
export function noteRateLimited(source: "jira" | "github", e: any, now = Date.now()): boolean {
  const status = Number(e?.status ?? e?.statusCode ?? 0);
  const msg = String(e?.message ?? e ?? "");
  if (!(status === 429 || (status === 403 && /rate limit|secondary rate|abuse/i.test(msg)) || /\b429\b|rate limit exceeded/i.test(msg))) return false;
  const wait = Math.min(60 * 60_000, Math.max(60_000, Number(e?.retryAfterMs ?? 0) || 15 * 60_000));
  setMeta(`backoff.${source}`, String(now + wait));
  logger.warn(`${source} rate limited – polling waits`, { minutes: Math.round(wait / 60_000) });
  return true;
}

/** 3.10.2: tickets built outside the plugin – every 10 minutes. */
function outsideDue(now = Date.now()): boolean {
  if (now - Number(getMeta("outside.checked") ?? 0) < 10 * 60_000) return false;
  setMeta("outside.checked", String(now));
  return true;
}

export async function pollAll(): Promise<{ items: number; tasks: number; errors: string[] }> {
  const errors: string[] = [];
  let items = 0, tasks = 0;
  if (isConnected("jira") && !backingOff("jira")) {
    try { const r = await pollJira(); items += r.items; tasks += r.tasks.length; } catch (e: any) { noteRateLimited("jira", e); errors.push(`jira: ${e.message}`); logger.warn("jira poll failed", { error: e.message }); }
  }
  if (isConnected("github") && !backingOff("github")) {
    // one "PR watcher" row on the dashboard for the PR polls; each poll keeps its own error handling
    await runTimed("PR watcher", async () => {
      try { tasks += (await pollCi()).length; } catch (e: any) { noteRateLimited("github", e); errors.push(`github: ${e.message}`); logger.warn("ci poll failed", { error: e.message }); }
      if (backingOff("github")) return;
      try { const { checkOutside } = await import("../engine/outsideWork.js"); if (outsideDue()) await runTimed("Work done outside", () => checkOutside()); } catch (e: any) { noteRateLimited("github", e); logger.warn("outside work check failed", { error: e.message }); }
      try { await noticeOutsidePrs(); } catch (e: any) { logger.warn("outside PR check failed", { error: e.message }); }
      try { await pollPrActivity(); } catch (e: any) { noteRateLimited("github", e); logger.warn("PR activity poll failed", { error: e.message }); }
      try { await pollReviewedPrs(); } catch (e: any) { noteRateLimited("github", e); logger.warn("reviewed PR poll failed", { error: e.message }); }
    }).catch(() => {});
    // engine v2: GitHub producers (conditional requests) -> kernel events -> reactions; a no-op on v1, which keeps the polls above
    if (!backingOff("github")) {
      try { const { runGitHubProducers } = await import("./github.js"); const r = await runGitHubProducers(); if (r?.errors?.length) { errors.push(...r.errors.map((x) => `github: ${x}`)); if (r.errors.some((x) => /\b429\b|rate limit/i.test(String(x)))) noteRateLimited("github", { status: 429, message: r.errors.join(" ") }); } }
      catch (e: any) { noteRateLimited("github", e); logger.warn("GitHub events failed", { error: e.message }); }
    }
    try { const { pollCiWatches } = await import("../engine/prFix.js"); await runTimed("CI watch", () => pollCiWatches()); } catch (e: any) { logger.warn("CI watch failed", { error: e.message }); }
  }
  if (isConnected("jira")) {
    // open tickets by name, for Teams messages like "start the invite email task" (one search every 15 minutes)
    try { const { refreshTicketIndex } = await import("./ticketIndex.js"); await runTimed("Ticket index", () => refreshTicketIndex()); } catch (e: any) { logger.warn("ticket index refresh failed", { error: e.message }); }
  }
  tasks += scheduleDigests().length;
  setMeta("last_poll", JSON.stringify({ at: nowIso(), items, tasks, errors }));
  return { items, tasks, errors };
}

export { canTransition };
