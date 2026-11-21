import fs from "node:fs";
import { audit } from "../core/db.js";
import { loadProjects, type ProjectConfig } from "../core/config.js";
import { truncate } from "../core/util.js";
import { getTask, mergeData, transition, canTransition, type Task } from "../engine/tasks.js";
import { startNow, startTogether, tick } from "../engine/engine.js";
import { runTicket } from "../intake/intake.js";
import { setFocus } from "../notify/chatLog.js";
import { untrusted } from "../agents/runner.js";
import { parseLinkMessage, resolveLinks, linkLine, urlsIn, type LinkRef, type ResolvedLink, type ResolveDeps, type TicketLinks } from "../intake/links.js";
import { attachLinks } from "../knowledge/itemLinks.js";
import { itemForKey, projectForKey } from "./find.js";
import { setAwaiting } from "./state.js";
import { BATCH_WORDS, SEPARATE_WORDS } from "./tools.js";

/**
 * 21 Nov – a Teams message with links. Runs before the word rules and the Conductor (teamsIntent.handleChatMessage).
 *
 *  - Tickets in the message (Jira links or keys): every link is opened (intake/links.ts), each ticket gets ITS links
 *    and Figma frame (knowledge/itemLinks.ts), and the tickets start – at once when there is one, or when you said
 *    "together" / "side by side"; otherwise one question: together (one ordered batch) or side by side.
 *    A ticket that is already being worked on gets the links, and "adapt KEY" re-plans it with them.
 *  - Links without a ticket: they are read and handed to the Conductor as data, with the message.
 *  - Messages that ask for something else (review / fix / QA / status / cancel …) are left to the usual paths.
 */

/** Words that ask for something other than starting or adding links – the usual paths read those messages. */
const OTHER_ACTION = /\b(review|reviews|fix|resolve|qa|test plan|test cases|user stories|stories for|design review|bug|status|cancel|stop|pause|resume|retry|report|pdf|explain|why|approve|reject|adopt|finish my branch|rebase|merge|qa token)\b/i;
const ACTIVE_DONE = ["DONE", "CANCELLED", "CLOSED", "MERGED"];

export interface LinkTurn { reply?: string; resolvedLinks?: string }

/** How links are read by default (tests inject a fake Figma / web fetch). */
let linkDeps: ResolveDeps = {};
export function setLinkDeps(d: ResolveDeps | undefined): void { linkDeps = d ?? {}; }

/** Turn a message with links into a reply (tickets found) or link summaries for the Conductor (no ticket). */
export async function linkTurn(text: string, who: string, deps: ResolveDeps = linkDeps): Promise<LinkTurn | undefined> {
  const urls = urlsIn(text);
  if (!urls.length) return undefined;
  const words = text.replace(/https?:\/\/\S+/gi, " ");
  if (OTHER_ACTION.test(words)) return undefined;
  const plan = parseLinkMessage(text);
  // one ticket and nothing but its own Jira link: the usual start (B3) – there is nothing extra to read
  if (plan.tickets.length === 1 && !plan.tickets[0].noDesign && plan.all.every((l) => l.kind === "jira")) return undefined;
  if (!plan.tickets.length) {
    // links without a ticket: read them, the Conductor decides (e.g. "build this <PRD link>" → a new request)
    const read = await resolveLinks(plan.all.filter((l) => l.kind !== "github-pr"), deps);
    const blocks = [...read.values()].map((r) => `- ${linkLine(r)} (${r.url})${r.ok && r.text ? `\n${untrusted(`link:${r.url}`, truncate(r.text, 3000))}` : ""}`);
    return blocks.length ? { resolvedLinks: blocks.join("\n") } : undefined;
  }
  return { reply: await startFromLinks(plan.tickets, plan.loose, text, who, deps) };
}

interface Row { t: TicketLinks; jira?: ResolvedLink; links: ResolvedLink[]; task?: Task; line: string; startable: boolean; note?: string }

/** Missing local clones of a ticket's repositories (they are cloned on "start KEY", with your OK). */
function missingClones(p: ProjectConfig): ProjectConfig[] {
  const members = p.group ? loadProjects().filter((x) => x.group === p.group && x.status !== "paused") : [p];
  return members.filter((m) => !m.local?.path || !fs.existsSync(m.local.path));
}

export async function startFromLinks(tickets: TicketLinks[], loose: LinkRef[], text: string, who: string, deps: ResolveDeps = {}): Promise<string> {
  // open every link at once (each ticket's Jira link too, for its title and owner)
  const jiraRefs: LinkRef[] = tickets.map((t) => t.links.find((l) => l.kind === "jira" && l.key === t.key) ?? { url: `jira:${t.key}`, kind: "jira", key: t.key });
  const read = await resolveLinks([...jiraRefs, ...tickets.flatMap((t) => t.links), ...loose], deps);
  const rows: Row[] = [];
  for (const [i, t] of tickets.entries()) {
    const jira = read.get(jiraRefs[i].url);
    const links = t.links.filter((l) => !(l.kind === "jira" && l.key === t.key)).map((l) => read.get(l.url)!).filter(Boolean);
    const label = t.label ? ` (${t.label})` : "";
    const project = projectForKey(t.key);
    if (!project) { rows.push({ t, jira, links, startable: false, line: `⚠️ **${t.key}**${label} – its Jira project isn't set up here (\`aiw project add\`).` }); continue; }
    if (jira && !jira.ok) { rows.push({ t, jira, links, startable: false, line: `⚠️ **${t.key}**${label} – ${jira.error}` }); continue; }
    const missing = missingClones(project);
    if (missing.length) { rows.push({ t, jira, links, startable: false, line: `⚠️ **${t.key}**${label} – ${missing[0].github?.repo ?? missing[0].id} isn't on this computer. Say "start ${t.key}" and I'll offer to clone it.` }); continue; }
    const existing = itemForKey(t.key);
    const live = existing && !ACTIVE_DONE.includes(existing.state) ? existing : undefined;
    rows.push({ t, jira, links, task: live, startable: !live || live.state === "AWAITING_START", line: "" });
  }

  // tickets that start: make sure each has an item WAITING for its start, so its links can be attached now and the
  // start below (or your answer) releases exactly these – side by side or as one batch
  for (const r of rows.filter((x) => x.startable && !x.line)) {
    if (!r.task) {
      try {
        const created = await runTicket(r.t.key);
        if (created.state === "DETECTED" && canTransition(created, "AWAITING_START")) {
          transition(created.id, "AWAITING_START", "waits for your start (links from Teams)");
          mergeData(created.id, { untriagedStart: true });
        }
        r.task = getTask(created.id);
      } catch (e: any) { r.startable = false; r.line = `⚠️ **${r.t.key}** – could not read it from Jira: ${truncate(e.message, 160)}`; continue; }
    }
  }

  // attach each ticket's links and design
  for (const r of rows.filter((x) => x.task && !x.line)) {
    const a = attachLinks(r.task!.id, r.links, { noDesign: r.t.noDesign, who, label: r.t.label });
    const label = r.t.label ? ` (${r.t.label})` : "";
    const title = truncate(r.jira?.title ?? r.task!.title ?? "", 60);
    const figma = r.links.filter((l) => l.kind === "figma");
    const design = figma.length
      ? figma.map((l) => l.ok ? `Figma "${truncate(l.title ?? l.nodeId ?? "", 50)}" ✅` : `Figma ⚠️ ${truncate(l.error ?? "", 140)}${l.frame ? " (frame kept – read again when it can be)" : ""}`).join("; ")
      : r.t.noDesign ? "no UI design (you said so)" : "no Figma link – I look in the project's design file";
    const others = r.links.filter((l) => l.kind !== "figma").map(linkLine);
    const owner = r.jira?.assignee ? ` – ⚠️ assigned to ${r.jira.assignee}` : "";
    let line = `• **${r.t.key}**${label} ${title}${owner}\n   ${design}${others.length ? `\n   ${others.join("\n   ")}` : ""}`;
    if (!r.startable) {
      line += a.needsAdapt
        ? `\n   Already being worked on (${r.task!.state.toLowerCase().replace(/_/g, " ")}) – links added. Say "adapt ${r.t.key}" to re-plan with them.`
        : `\n   Already being worked on – links added; its next steps use them.`;
    }
    r.line = line;
  }

  const starting = rows.filter((r) => r.startable && r.task && r.task.state === "AWAITING_START");
  const keys = starting.map((r) => r.t.key);
  const words = text.replace(/https?:\/\/\S+/gi, " ");
  const together = BATCH_WORDS.test(words) && !SEPARATE_WORDS.test(words);
  const separately = SEPARATE_WORDS.test(words);
  const someoneElses = starting.filter((r) => r.jira?.assignee);
  const looseLines = loose.map((l) => read.get(l.url)).filter(Boolean).map((l) => `• ${linkLine(l!)} – not matched to a ticket (${l!.url})`);
  const head = `🔗 **I read your links – ${rows.length} ticket${rows.length === 1 ? "" : "s"}:**\n\n${rows.map((r) => r.line).join("\n")}${looseLines.length ? `\n\n${looseLines.join("\n")}` : ""}`;
  if (keys[0]) setFocus(keys[0]);
  audit(`user:${who}`, "teams.links", keys[0], { tickets: rows.length, starting: keys.length, links: read.size });

  if (!keys.length) return head;
  // ask once: several tickets without "together" / "side by side", or someone else's ticket
  if ((keys.length > 1 && !together && !separately) || someoneElses.length) {
    const take = someoneElses.length ? `\n\n${someoneElses.map((r) => r.t.key).join(", ")} ${someoneElses.length === 1 ? "is" : "are"} assigned to someone else – starting takes ${someoneElses.length === 1 ? "it" : "them"} over.` : "";
    if (keys.length > 1) {
      setAwaiting({ type: "conductor", at: Date.now(), question: "together or side by side?", options: [
        { label: "together", key: "together", calls: [{ tool: "start", args: { refs: keys, together: true, takeOver: true } }] },
        { label: "side by side", key: "side by side", calls: [{ tool: "start", args: { refs: keys, separately: true, takeOver: true } }] },
      ] });
      return `${head}${take}\n\nHow should I build ${keys.join(", ")}?\n1. **together** – I work out the order first (dependencies, shared files), you approve it once, then each is built in that order\n2. **side by side** – each on its own, each plan comes here for approval\nReply "together" or "side by side" (or 1 / 2).`;
    }
    setAwaiting({ type: "conductor", at: Date.now(), question: `start ${keys[0]}?`, calls: [{ tool: "start", args: { refs: keys, separately: true, takeOver: true } }] });
    return `${head}${take}\n\nReply "yes" to start ${keys[0]}.`;
  }
  const tasks = starting.map((r) => r.task!);
  if (together && tasks.length > 1) {
    startTogether(tasks);
    await tick();
    return `${head}\n\n🧭 Building ${keys.join(", ")} together: I work out the order first (dependencies, shared files) and send it here for your approval; then each is built in that order.`;
  }
  for (const t of tasks) startNow(t, "started from your links in Teams");
  await tick();
  return `${head}\n\n▶️ Started ${keys.join(", ")}${keys.length > 1 ? " side by side" : ""}. Your usual approvals (plan, PR) come here as each one gets there.`;
}
