/**
 * 3.9.5: the team chats the shared-brain reader reads – the "chats" onboarding step and `aiw chats`.
 * Only the stored choice changes here (brain.teamsChats, brain.slackChannels, brain.teamsMcpUrl, brain.chatsPaused);
 * reading stays in reader.ts (read-only tools, only the chosen chats, saved automatically with no prompts).
 */
import { v39On, getProject, upsertProject, loadProjects, type ProjectBrain } from "../../core/config.js";
import { spaceOf } from "./backend.js";
import { teamsMcpUrl, teamsLoginService } from "./sources/teamsMcp.js";
import { hasMcpLogin } from "../../connectors/mcpOAuth.js";
import { cursorRows } from "./sources/types.js";

export const CHATS_OFF = "Team chats reading is switched off (workflow.v39.brainChatsStep).";
export const CHATS_ALREADY = "Your team's chats are already being read into the brain";
export const CHATS_LATER = "You can choose the team chats to read later with /aiw-chats.";

export const chatsOn = (): boolean => v39On("brainChatsStep");

const empty = (): ProjectBrain => ({ backend: "local", teamsChats: [], slackChannels: [] });
const hasChats = (b: ProjectBrain | undefined) => !!b && ((b.teamsChats ?? []).length > 0 || (b.slackChannels ?? []).length > 0);

/** Does the project's brain space already have chosen chats (set up for this project, or for another project of the same space)? */
export function chatsConfiguredFor(projectId: string, projects = loadProjects()): boolean {
  const space = spaceOf(projectId);
  return projects.some((p) => hasChats(p.brain) && (p.id === projectId || spaceOf(p.id) === space));
}

export interface ChatsCheck { /** 3.9.7: signed in to the Teams chat service on this computer (undefined: no service set) */ teamsSignedIn?: boolean; disabled: boolean; configured: boolean; projects: string[]; missing: string[]; message: string }

/** The onboarding step's first look: switched off, already set up (every project's space has chosen chats), or to ask. */
export function chatsCheck(): ChatsCheck {
  const projects = loadProjects().map((p) => p.id);
  if (!chatsOn()) return { disabled: true, configured: false, projects, missing: [], message: CHATS_OFF };
  const missing = projects.filter((id) => !chatsConfiguredFor(id));
  const configured = projects.length > 0 && missing.length === 0;
  const url = teamsMcpUrl();
  return { disabled: false, configured, ...(url ? { teamsSignedIn: hasMcpLogin(teamsLoginService(url)) } : {}), projects, missing,
    message: configured ? CHATS_ALREADY : projects.length ? `Chats are not chosen yet for: ${missing.join(", ")}.` : "No project yet – chats are chosen per project." };
}

export interface ChatsRow { project: string; teamsChats: string[]; slackChannels: string[]; paused: boolean; teamsMcp: boolean; reader: string; lastRun?: string; lastDetail?: string }

/** Per project: what is read, the reader's state and its last run. */
export function chatsList(): ChatsRow[] {
  return loadProjects().map((p) => {
    const b = p.brain ?? empty();
    const rows = cursorRows(p.id).filter((r) => r.source === "teams" || r.source === "slack").sort((a, c) => String(c.last_run ?? "").localeCompare(String(a.last_run ?? "")));
    const reader = !v39On("brainReader") || !v39On("brainSources") ? "off (switched off)" : b.chatsPaused ? "paused" : hasChats(b) ? "on" : "nothing chosen";
    return { project: p.id, teamsChats: b.teamsChats ?? [], slackChannels: b.slackChannels ?? [], paused: !!b.chatsPaused, teamsMcp: !!teamsMcpUrl(p.id), reader,
      ...(rows[0]?.last_run ? { lastRun: rows[0].last_run, lastDetail: `${rows[0].source}: ${rows[0].last_ok ? "ok" : "failed"}${rows[0].detail ? ` – ${rows[0].detail}` : ""}` } : {}) };
  });
}

export function formatChats(rows: ChatsRow[]): string {
  if (!rows.length) return "No projects yet – add one, then choose its chats with: aiw chats add <project>";
  return rows.map((r) => [`${r.project}: reader ${r.reader}${r.lastRun ? `, last run ${r.lastRun.slice(0, 16).replace("T", " ")} (${r.lastDetail})` : ", not run yet"}`,
    `  Teams chats: ${r.teamsChats.length ? r.teamsChats.join(", ") : "none"}${r.teamsChats.length && !r.teamsMcp ? " (no Teams Personal MCP address set)" : ""}`,
    `  Slack channels: ${r.slackChannels.length ? r.slackChannels.join(", ") : "none"}`].join("\n")).join("\n\n");
}

const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

/** Add chosen chats / channels (and the Teams MCP address) to a project; everything else in its brain settings stays. */
export function addChats(projectId: string, o: { teams?: string[]; slack?: string[]; teamsMcpUrl?: string }): ProjectBrain {
  const p = getProject(projectId);
  if (!p) throw new Error(`No project ${projectId}.`);
  const b = p.brain ?? empty();
  const brain: ProjectBrain = { ...b, teamsChats: uniq([...(b.teamsChats ?? []), ...(o.teams ?? [])]), slackChannels: uniq([...(b.slackChannels ?? []), ...(o.slack ?? [])]),
    ...(o.teamsMcpUrl ? { teamsMcpUrl: o.teamsMcpUrl } : {}) };
  upsertProject({ ...p, brain });
  return brain;
}

/** Stop reading one chat or channel (matched by id, case ignored). */
export function removeChat(projectId: string, chat: string): { removed: boolean; brain: ProjectBrain } {
  const p = getProject(projectId);
  if (!p) throw new Error(`No project ${projectId}.`);
  const b = p.brain ?? empty();
  const key = chat.trim().toLowerCase();
  const keep = (xs: string[] = []) => xs.filter((x) => x.trim().toLowerCase() !== key);
  const brain: ProjectBrain = { ...b, teamsChats: keep(b.teamsChats), slackChannels: keep(b.slackChannels) };
  const removed = brain.teamsChats!.length + brain.slackChannels!.length < (b.teamsChats ?? []).length + (b.slackChannels ?? []).length;
  if (removed) upsertProject({ ...p, brain });
  return { removed, brain };
}

/** Pause / resume reading a project's chats (the choice is kept). */
export function setChatsPaused(projectId: string, paused: boolean): ProjectBrain {
  const p = getProject(projectId);
  if (!p) throw new Error(`No project ${projectId}.`);
  const { chatsPaused: _old, ...b } = p.brain ?? empty();
  const brain: ProjectBrain = { ...b, ...(paused ? { chatsPaused: true } : {}) };
  upsertProject({ ...p, brain });
  return brain;
}
