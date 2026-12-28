/** 3.9 Shared Brain (M4): every source adapter. Add a new source by adding its adapter here. */
import { teamsSource } from "./teamsMcp.js";
import { slackSource } from "./slack.js";
import { transcriptSource } from "./transcript.js";
import { retroSource } from "./retro.js";
import type { SourceAdapter } from "./types.js";

export const SOURCES: SourceAdapter[] = [teamsSource, slackSource, transcriptSource, retroSource];

/** The sources set up for a project (enabled() true). */
export function sourcesFor(projectId: string): SourceAdapter[] {
  return SOURCES.filter((s) => { try { return s.enabled(projectId); } catch { return false; } });
}

export * from "./types.js";
