/**
 * 3.10.2: the marker "this ticket is handled outside AI Workforce" (data.outside, written by engine/outsideWork.ts).
 *
 * It lies ON TOP of the ticket's own state: nothing is cancelled or deleted, so "Continue in AIW" puts the ticket back
 * exactly where it was. While it is set, the ticket asks nothing, reminds nobody, starts nothing and resumes nothing.
 */
import { audit } from "../core/db.js";
import { v310On } from "../core/config.js";
import { publish } from "../live/bus.js";
import { getTask, mergeData, type Task } from "./tasks.js";

/**
 * done: finished elsewhere · in_review: its PRs are open · partly: some merged, some open – these three are "handled".
 * left: merged work that does not cover the ticket · unclear: Jira says it is past building, but no work was found.
 * none: looked at, and the pull requests that name it are not its work (kept so the same evidence is not judged again).
 */
export type OutsideStatus = "done" | "in_review" | "partly" | "left" | "unclear" | "none";
export interface OutsidePr { repo: string; number: number; title: string; url: string; state: "open" | "merged" | "closed"; head: string; base: string; author: string; updated: string }
export interface Outside {
  status: OutsideStatus; why: string; left?: string[]; prs: Pick<OutsidePr, "repo" | "number" | "url" | "state">[];
  jira?: string; jiraDone?: boolean; at: string; seen: string; by?: "you";
  /** You said "continue here": respected until Jira itself closes the ticket. */
  released?: { at: string; by: string; jiraDone: boolean };
}
const HANDLED: OutsideStatus[] = ["done", "in_review", "partly"];

export const outsideOn = (s?: any): boolean => v310On("outsideWork", s);
export const outsideOf = (t: Pick<Task, "data"> | undefined): Outside | undefined => (t?.data?.outside?.status ? t.data.outside as Outside : undefined);

/** Is this ticket (or the ticket this part belongs to) handled outside AI Workforce right now? */
export function handledOutside(t: Pick<Task, "data"> | undefined): boolean {
  let o = outsideOf(t);
  if (!o && t?.data?.leadId) o = outsideOf(getTask(t.data.leadId));
  return !!o && !o.released && HANDLED.includes(o.status) && outsideOn();
}
export const notOutside = (t: Pick<Task, "data">): boolean => !handledOutside(t);

export const OUTSIDE_LABEL: Record<OutsideStatus, string> = {
  done: "Completed outside AIW", in_review: "In review outside AIW", partly: "Partly merged outside AIW",
  left: "Partly done outside AIW", unclear: "Done elsewhere?", none: "",
};
/** "api #12, #15 · web #30" – per repository, newest first, a long list as its newest three and a count. */
export function prNames(prs: { repo: string; number: number }[]): string {
  const by = new Map<string, number[]>();
  for (const p of prs) { const r = p.repo.split("/").pop() ?? p.repo; by.set(r, [...(by.get(r) ?? []), p.number]); }
  return [...by].map(([r, n]) => { n.sort((a, b) => b - a); return `${r} ${n.slice(0, 3).map((x) => `#${x}`).join(", ")}${n.length > 3 ? ` and ${n.length - 3} more` : ""}`; }).join(" · ");
}

/** One plain line: "In review outside AIW – web #12, api #30". */
export function outsideLine(t: Pick<Task, "data">): string {
  const o = outsideOf(t) ?? (t.data?.leadId ? outsideOf(getTask(t.data.leadId)) : undefined);
  return o ? `${OUTSIDE_LABEL[o.status]} – ${o.why}` : "";
}

/** Why an action on a handled ticket is not done, and how to do it anyway. */
export function outsideRefusal(t: Task): string {
  const ref = t.source_ref ?? t.id;
  return `${ref}: ${outsideLine(t)} So I'm not working on it. Say "resume ${ref}" to continue it here anyway.`;
}

/** "Continue in AIW": the ticket is back exactly where it was, and stays until Jira itself closes it. */
export function releaseOutside(id: string, by: string): Task | undefined {
  const t = getTask(id), o = outsideOf(t);
  if (!t || !o) return t;
  mergeData(t.id, { outside: { ...o, released: { at: new Date().toISOString(), by, jiraDone: !!o.jiraDone } } });
  audit(by === "service" ? "service" : `user:${by}`, "outside.released", t.id, { status: o.status });
  try { publish("item", { taskId: t.id, ref: t.source_ref, from: t.state, to: t.state }); } catch { /* live view only */ }
  return getTask(t.id);
}
