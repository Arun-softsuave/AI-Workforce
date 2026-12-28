/**
 * 3.9 Shared Brain (M10): the correctness controls – Teams commands ("brain wrong <id|text>", "brain undo last",
 * "brain show <topic>", "brain share yes|no <project>"), the check-up line, and the status the dashboard / CLI show
 * (recent changes, open notes, wrong notes, source health).
 */
import { v39On, getProject, loadProjects } from "../../core/config.js";
import { getMeta } from "../../core/db.js";
import { backendFor, brainOf, whoAmI, spaceOf } from "./backend.js";
import { brainProjects, brainStats, isDown, syncProject } from "./index.js";
import { cacheNotes, readCache } from "./cache.js";
import { outboxSize } from "./outbox.js";
import { formatNotes } from "./reader.js";
import { sourcesFor, cursorRows, SOURCES } from "./sources/index.js";

export const BRAIN_COMMAND = /^\s*(?:aiw\s+)?brain\s+(wrong|undo|show|share)\b\s*(.*)$/is;

/** "… for <project>" / "… in <project>" at the end, else the only (or first) project with a shared brain. */
function pickProject(rest: string): { project?: string; rest: string } {
  const ids = new Set(loadProjects().map((p) => p.id.toLowerCase()));
  const m = /\s+(?:for|in)\s+(\S+)\s*$/i.exec(rest);
  if (m && ids.has(m[1].toLowerCase())) return { project: loadProjects().find((p) => p.id.toLowerCase() === m[1].toLowerCase())!.id, rest: rest.slice(0, m.index).trim() };
  const shared = brainProjects();
  return { project: shared[0] ?? loadProjects()[0]?.id, rest: rest.trim() };
}

/** Handle a brain command from Teams (or the CLI). Undefined when the text is not one. */
export async function brainCommand(text: string, who = whoAmI()): Promise<string | undefined> {
  const m = BRAIN_COMMAND.exec(text);
  if (!m) return undefined;
  if (!v39On("brainControls")) return "Shared brain controls are switched off (workflow.v39.brainControls).";
  const verb = m[1].toLowerCase();
  if (verb === "share") {
    const s = /^(yes|no)\s+(\S+)/i.exec(m[2].trim());
    if (!s || !getProject(s[2])) return `Say "brain share yes <project>" or "brain share no <project>".`;
    const GL = await import("./gitLayer.js");
    GL.setGitShare(s[2], s[1].toLowerCase() === "yes");
    return s[1].toLowerCase() === "yes"
      ? `OK – ${s[2]}'s confirmed facts and rules go into .claude/aiw/ with each ticket PR. I won't ask again.`
      : `OK – ${s[2]}'s project knowledge stays on this computer. I won't ask again.`;
  }
  const { project, rest } = pickProject(m[2]);
  if (!project) return "No project is set up yet.";
  const be = backendFor(project);
  if (verb === "show") {
    if (!rest) return `Say what to show, e.g. "brain show login".`;
    await syncProject(project, be).catch(() => {});
    const notes = await (await import("./knowledge.js")).searchTeam(project, rest, 8);
    return notes.length ? `**What the team decided about "${rest}" (${project})**\n${formatNotes(notes)}` : `Nothing in ${project}'s team notes about "${rest}".`;
  }
  if (verb === "undo") {
    if (!/^last\b/i.test(rest)) return `Say "brain undo last".`;
    const commit = getMeta(`brain.lastCommit.${project}`);
    if (!commit) return `I have saved nothing to ${project}'s brain that could be undone.`;
    const r = await be.undo(commit);
    if (r.error) return `Could not undo ${commit.slice(0, 8)}: ${r.error}`;
    await syncProject(project, be).catch(() => {});
    return `Undone: my last save to ${project}'s brain (${commit.slice(0, 8)}) – ${(r.changed ?? []).length} note(s) restored, ${(r.removed ?? []).length} removed.`;
  }
  // wrong
  if (!rest) return `Say "brain wrong <note id>" or "brain wrong <words from the note>".`;
  const byId = cacheNotes(project).find((n) => n.id === rest.trim());
  const target = byId ?? (await (await import("./knowledge.js")).searchTeam(project, rest, 1))[0];
  if (!target) return `No note in ${project} matches "${rest}".`;
  const r = await be.markWrong(target.id, who, `marked wrong in Teams: ${rest}`.slice(0, 300));
  if (!r) return `Note ${target.id} is not on the server any more.`;
  await syncProject(project, be).catch(() => {});
  return `Marked wrong: "${target.claim}" [${target.id}]. It is no longer used in briefs.`;
}

/** The daily check-up line ("" when no project has a shared brain or the switch is off). */
export function checkupLine(): string {
  if (!v39On("brainControls")) return "";
  const ids = brainProjects();
  if (!ids.length) return "";
  let fresh = 0, updated = 0, open = 0;
  for (const id of ids) { const s = brainStats(id); fresh += s.fresh; updated += s.updated; open += s.open; }
  const down = ids.filter((id) => isDown(id, "server")).length;
  const queued = ids.reduce((n, id) => n + outboxSize(id), 0);
  return `🧠 Brain: ${fresh} new, ${updated} updated, ${open} open${down ? ` – server unreachable for ${down} project(s), ${queued} note(s) kept locally` : ""}`;
}

export interface BrainProjectStatus {
  project: string; backend: string; url?: string; space?: string; auth?: string; health: { ok: boolean; notes?: number; error?: string };
  outbox: number; cached: number; syncedAt?: string; stats: ReturnType<typeof brainStats>;
  recent: { id: string; claim: string; status: string; said_by: string; source: string; updated_at?: string }[];
  open: { id: string; claim: string; said_by: string }[]; wrong: { id: string; claim: string; wrong_by?: string }[];
  sources: { id: string; enabled: boolean; lastRun?: string | null; ok?: boolean; detail?: string | null; down?: string }[];
  gitShare?: boolean;
  /** 3.9.3: when the local knowledge was uploaded (G4), and the cached notes by kind */
  migrated?: string; byKind?: Record<string, number>;
  /** 3.9.4 (O3): this computer is the memory server host and the space has a vault folder (the "Open in Obsidian" button) */
  obsidian?: boolean;
}

/** Everything the dashboard Brain section and `aiw brain shared status` show. */
export async function brainStatus(projectIds = brainProjects(), o: { health?: boolean } = { health: true }): Promise<BrainProjectStatus[]> {
  const out: BrainProjectStatus[] = [];
  for (const project of projectIds) {
    const b = brainOf(project);
    const notes = cacheNotes(project).filter((n) => !n.id.startsWith("pending-"));
    const byTime = [...notes].sort((a, c) => String(c.updated_at).localeCompare(String(a.updated_at)));
    const health = o.health ? await backendFor(project).health().catch((e: any) => ({ ok: false, error: String(e?.message ?? e) })) : { ok: !isDown(project, "server") };
    const enabled = new Set(sourcesFor(project).map((s) => s.id));
    const rows = cursorRows(project);
    out.push({
      project, backend: b.backend, url: b.url, space: spaceOf(project, b), auth: b.backend === "server" ? b.auth ?? "key" : undefined, health, outbox: outboxSize(project), cached: notes.length, syncedAt: readCache(project).syncedAt,
      stats: brainStats(project),
      recent: byTime.slice(0, 10).map((n) => ({ id: n.id, claim: n.claim, status: n.status, said_by: n.said_by, source: n.source, updated_at: n.updated_at })),
      open: notes.filter((n) => n.status === "open").slice(0, 20).map((n) => ({ id: n.id, claim: n.claim, said_by: n.said_by })),
      wrong: notes.filter((n) => n.status === "wrong").slice(0, 20).map((n) => ({ id: n.id, claim: n.claim, wrong_by: n.wrong_by })),
      sources: SOURCES.map((s) => { const r = rows.find((x) => x.source === s.id); return { id: s.id, enabled: enabled.has(s.id), lastRun: r?.last_run, ok: r ? r.last_ok === 1 : undefined, detail: r?.detail, down: isDown(project, s.id) }; }),
      gitShare: b.gitShare,
      migrated: (() => { try { return getMeta(`brain.migrated.${project}`) ?? undefined; } catch { return undefined; } })(),
      byKind: notes.filter((n) => n.status !== "replaced" && n.status !== "wrong").reduce((a, n) => ((a[n.kind] = (a[n.kind] ?? 0) + 1), a), {} as Record<string, number>),
      obsidian: await import("./obsidian.js").then((O) => v39On("brainObsidianOpen") && !!O.spaceDir(project)).catch(() => false),
    });
  }
  return out;
}
