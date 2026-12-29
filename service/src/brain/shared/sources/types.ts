/**
 * 3.9 Shared Brain (M4): the source adapter interface. A source lists what is new since its cursor; the reader session
 * (M5) turns that into notes. New sources are added by dropping in an adapter – nothing else changes.
 *
 * Two shapes:
 *  - code-read sources (transcript, retro, slack) return the items themselves;
 *  - session-read sources (teams-mcp) return no items but an `mcp` grant: the server, the ONLY tool names the reader
 *    may call (read/search), the denied ones, and a guard that refuses any call outside the chosen chats.
 */
import { db } from "../../../core/db.js";

export interface SourceItem { id: string; text: string; said_by?: string; said_at?: string; source_ref?: string; where?: string }

export interface McpGrant {
  /** The server name used in mcpServers (tools are mcp__<server>__<tool>). */
  server: string;
  config: Record<string, unknown>;
  /** Full tool names the reader may call (read/search only). */
  allow: string[];
  /** Full tool names that must never be called (send/post/reply/delete/update …). */
  deny: string[];
  /** Called before every tool call of the session: a reason refuses the call (e.g. a chat that was not chosen). */
  guard: (tool: string, input: Record<string, unknown>) => string | undefined;
  /** What the reader should read, for the prompt. */
  instructions: string;
  /** 3.9.1: a note is kept only when its source_ref names one of these (the chosen chats) – checked in code. */
  refsWithin?: string[];
  /** 3.9.7: called after the session; throws when the source stopped answering (its messages count as unread). */
  check?: () => Promise<void>;
}

export interface SourceBatch { items: SourceItem[]; cursor: string; mcp?: McpGrant }

export interface SourceAdapter {
  id: string;                                   // "teams", "slack", "transcript", "retro"
  kind: "teams" | "slack" | "transcript" | "ticket";
  /** Is this source set up for the project? */
  enabled(projectId: string): boolean;
  listNew(projectId: string, sinceCursor: string | undefined): Promise<SourceBatch>;
}

// ---------------------------------------------------------------------------- cursors (brain_cursors)

export function getCursor(project: string, source: string): string | undefined {
  const r = db().prepare("SELECT cursor FROM brain_cursors WHERE project=? AND source=?").get(project, source) as { cursor?: string } | undefined;
  return r?.cursor ?? undefined;
}

export function setCursor(project: string, source: string, cursor: string | undefined, ok: boolean, detail = ""): void {
  db().prepare(`INSERT INTO brain_cursors (project, source, cursor, last_run, last_ok, detail) VALUES (?,?,?,?,?,?)
    ON CONFLICT(project, source) DO UPDATE SET cursor=COALESCE(excluded.cursor, brain_cursors.cursor), last_run=excluded.last_run, last_ok=excluded.last_ok, detail=excluded.detail`)
    .run(project, source, cursor ?? null, new Date().toISOString(), ok ? 1 : 0, detail.slice(0, 500));
}

export function cursorRows(project?: string): { project: string; source: string; cursor: string | null; last_run: string | null; last_ok: number | null; detail: string | null }[] {
  return (project ? db().prepare("SELECT * FROM brain_cursors WHERE project=?").all(project) : db().prepare("SELECT * FROM brain_cursors").all()) as any;
}
