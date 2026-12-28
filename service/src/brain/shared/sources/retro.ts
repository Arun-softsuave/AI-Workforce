/**
 * 3.9 Shared Brain (M4/M8): ticket retrospectives as a source – the summary of each finished ticket's retrospective
 * since the cursor (team facts are also saved directly by engine/retro.ts applyRetro).
 */
import { listTasks } from "../../../engine/tasks.js";
import { getCursor, type SourceAdapter, type SourceItem } from "./types.js";

function retros(projectId: string, after?: string): { at: string; item: SourceItem }[] {
  return listTasks({ projectId, limit: 500 })
    .filter((t) => t.data?.retroDone?.summary && (!after || String(t.data.retroDone.at) > after))
    .map((t) => ({ at: String(t.data.retroDone.at), item: { id: t.id, text: String(t.data.retroDone.summary), said_at: String(t.data.retroDone.at), source_ref: `ticket:${t.source_ref ?? t.id}`, where: `retrospective of ${t.source_ref ?? t.id}` } }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

export const retroSource: SourceAdapter = {
  id: "retro", kind: "ticket",
  enabled: (projectId) => retros(projectId, getCursor(projectId, "retro")).length > 0,
  async listNew(projectId, since) {
    const r = retros(projectId, since).slice(0, 20);
    return { items: r.map((x) => x.item), cursor: r.length ? r[r.length - 1].at : since ?? "" };
  },
};
