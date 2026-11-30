import { truncate } from "../core/util.js";
import { audit, db } from "../core/db.js";
import { getTask, mergeData, partsOf } from "../engine/tasks.js";
import { getProject } from "../core/config.js";
import { untrusted } from "../agents/runner.js";

/**
 * 3.1 (A1): the lead says what it is missing (request_info) and CODE tries to fetch it – a link, another ticket, a PR,
 * a product document or a code question – with the readers the plugin already has. Found: the text goes back to the
 * session and is kept for the next sessions (data.infoFound). Not found: a blocking need becomes a concrete question
 * for you; a non-blocking one is kept as a gap (data.missingInfo) and shown in the plan message, the report and the PR.
 */

export type InfoKind = "url" | "ticket" | "pr" | "document" | "code" | "other";
export const INFO_KINDS: InfoKind[] = ["url", "ticket", "pr", "document", "code", "other"];

export interface InfoRequest { what: string; why?: string; source?: string; kind?: InfoKind; blocking?: boolean }
export interface InfoResult { found: boolean; kind: InfoKind; text?: string; via?: string; why?: string }

/** The readers fetchInfo uses (injected by tests; the defaults use the real link reader, lookups and broker). */
export interface InfoDeps {
  resolveUrl?: (url: string) => Promise<{ ok: boolean; text?: string; title?: string; error?: string; via?: string }>;
  lookup?: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
}

/** Most an answer may hold before it is cut (the session can ask again more narrowly). */
export const INFO_MAX_CHARS = 12_000;
/** Found answers kept for the next sessions (the newest win). */
export const INFO_KEEP = 8;

const URL_IN = /https?:\/\/[^\s<>"'`)\]]+/i;
const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const PR_REF = /^(?:#?\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)$/;
const SECRET = /(sk-|ghp_|github_pat_|xox[bp]-|AKIA)[A-Za-z0-9_-]{8,}|password\s*[:=]/i;

/** The kind the lead named, or what the source looks like (a link, a ticket key, a PR number); otherwise "other". */
export function kindOf(source: string | undefined, asked?: string): InfoKind {
  if (asked && (INFO_KINDS as string[]).includes(asked)) return asked as InfoKind;
  const s = String(source ?? "").trim();
  if (!s) return "other";
  if (/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(s) || /^#\d+$/.test(s)) return "pr";
  if (URL_IN.test(s)) return "url";
  if (TICKET_KEY.test(s.toUpperCase())) return "ticket";
  return "other";
}

/** A reader's text that says "nothing here" (the lookups answer with text, not errors, for a miss). */
const MISS = /^(no (jira ticket|tickets match|matching code|section|product document|documents?)|lookup failed|lookup budget|.* is not available|not a pr number|which repository\?|the code graph could not answer)/i;

/** Try to fetch what the lead asked for. Never throws: a failure is a not-found with the reason. */
export async function fetchInfo(req: InfoRequest, deps: InfoDeps): Promise<InfoResult> {
  const source = String(req.source ?? "").trim();
  const kind = kindOf(source, req.kind);
  const look = async (name: string, args: Record<string, unknown>, via: string): Promise<InfoResult> => {
    if (!deps.lookup) return { found: false, kind, why: "no lookup available in this session" };
    try {
      const r = await deps.lookup(name, args);
      const t = String(r.text ?? "").trim();
      if (r.isError || !t || MISS.test(t.replace(/^<[^>]*>\s*/, ""))) return { found: false, kind, why: truncate(t || "nothing found", 300) };
      return { found: true, kind, text: truncate(t, INFO_MAX_CHARS), via };
    } catch (e: any) { return { found: false, kind, why: truncate(String(e?.message ?? e), 300) }; }
  };
  try {
    if (kind === "url") {
      const url = URL_IN.exec(source)?.[0] ?? source;
      if (!deps.resolveUrl) return { found: false, kind, why: "links can't be opened in this session" };
      const r = await deps.resolveUrl(url);
      if (r.ok && r.text?.trim()) return { found: true, kind, text: untrusted(`link:${url}`, `### ${r.title ?? url}\n${truncate(r.text, INFO_MAX_CHARS)}`), via: r.via ?? "link" };
      return { found: false, kind, why: r.error ?? "the page has no readable text" };
    }
    if (kind === "ticket") return look("jira_get_issue", { key: source.toUpperCase() }, "Jira");
    if (kind === "pr") {
      if (!PR_REF.test(source)) return { found: false, kind, why: "not a PR number or link" };
      return look("github_get_pr", { pr: source }, "GitHub");
    }
    if (kind === "document") {
      const q = source || req.what;
      const prd = await look("prd", { query: q }, "product documents");
      if (prd.found) return prd;
      const outline = await look("doc_outline", { doc: source }, "product documents");
      return outline.found ? outline : { ...prd, why: prd.why ?? outline.why };
    }
    if (kind === "code") return look("code_query", { question: source || req.what, budget: 2500 }, "code graph");
    // "other": the Brain and earlier decisions may know it (ask checks the decisions, the Brain and the code first)
    return look("ask", { question: `${req.what}${source ? ` (${source})` : ""}` }, "Brain / earlier decisions");
  } catch (e: any) {
    return { found: false, kind, why: truncate(String(e?.message ?? e), 300) };
  }
}

/** The real readers for one ticket: the link reader, and the lead's lookups (same scope the lead session gets). */
export async function defaultInfoDeps(taskId: string): Promise<InfoDeps> {
  const L = await import("../intake/links.js");
  const lead = getTask(taskId);
  const parts = lead ? partsOf(lead.id).filter((p) => p.worktree) : [];
  const project = lead ? getProject(lead.project_id) : undefined;
  const scope: any = { repo: project?.github?.repo, codeRepos: parts.map((p) => p.project_id), itemId: lead?.id, projectId: lead?.project_id,
    repos: Object.fromEntries(parts.map((p) => [p.project_id, p.worktree!])), maxCalls: 40 };
  const Lk = await import("../agents/lookup.js");
  return {
    async resolveUrl(url) {
      const got = await L.resolveLinks([L.classifyLink(url)], { timeoutMs: 20_000 } as any);
      const r = got.get(url) ?? [...got.values()][0];
      return { ok: !!r?.ok, text: r?.text, title: r?.title, error: r?.error, via: (r as any)?.via };
    },
    lookup: (name, args) => Lk.runLookup(name, args, scope),
  };
}

/** Text the next sessions get: what was fetched for the lead and what is still missing (empty when nothing). */
export function infoBlock(data: Record<string, any>): string {
  const found: any[] = Array.isArray(data?.infoFound) ? data.infoFound : [];
  const missing: any[] = Array.isArray(data?.missingInfo) ? data.missingInfo : [];
  const out: string[] = [];
  if (found.length) out.push(`## Information fetched on request (data)\n${found.map((f) => `### ${f.what}${f.source ? ` (${f.source})` : ""}\n${f.text}`).join("\n\n")}`);
  if (missing.length) out.push(`## Still missing (built without it – say so in the PR)\n${missing.map((m) => `- ${m.what}${m.why ? ` – needed for: ${m.why}` : ""}${m.reason ? ` (${m.reason})` : ""}`).join("\n")}`);
  return out.join("\n\n");
}

/** One line per still-missing item, for the plan message, the report and the PR text. */
export function missingLines(data: Record<string, any>): string[] {
  const missing: any[] = Array.isArray(data?.missingInfo) ? data.missingInfo : [];
  return missing.map((m) => `${m.what}${m.reason ? ` (${m.reason})` : ""}`);
}

export type RequestInfoOutcome =
  | { kind: "found"; reply: string }
  | { kind: "gap"; reply: string }
  | { kind: "ask"; question: { question: string; options: string[] }; reply: string }
  | { kind: "refused"; reply: string };

/**
 * The whole request_info turn for a ticket: fetch, keep, audit, and say what the session does next. The lead tool
 * calls this; "ask" means the tool records an ask outcome (the turn ends, the question goes to you).
 */
export async function handleInfoRequest(taskId: string, req: InfoRequest, deps?: InfoDeps): Promise<RequestInfoOutcome> {
  const what = String(req.what ?? "").trim();
  if (!what) return { kind: "refused", reply: "request_info needs what is missing. Nothing was done." };
  if (SECRET.test(`${what} ${req.why ?? ""} ${req.source ?? ""}`)) return { kind: "refused", reply: "Not done: the request looks like it contains a secret." };
  const t = getTask(taskId);
  if (!t) return { kind: "refused", reply: "No ticket." };
  const r = await fetchInfo(req, deps ?? await defaultInfoDeps(taskId));
  const source = String(req.source ?? "").trim() || undefined;
  try { audit("claude_lead", "info.requested", t.id, { project: t.project_id, kind: r.kind, found: r.found, what: truncate(what, 120), blocking: !!req.blocking }); } catch { /* best effort */ }
  const now = new Date().toISOString();
  const fresh = getTask(t.id)!;
  if (r.found && r.text) {
    const kept = (Array.isArray(fresh.data.infoFound) ? fresh.data.infoFound : []).filter((f: any) => f.what !== what);
    // the answer is no longer missing
    const missing = (Array.isArray(fresh.data.missingInfo) ? fresh.data.missingInfo : []).filter((m: any) => m.what !== what);
    mergeData(t.id, { infoFound: [...kept, { what, source, kind: r.kind, text: truncate(r.text, INFO_MAX_CHARS), via: r.via, at: now }].slice(-INFO_KEEP), missingInfo: missing });
    return { kind: "found", reply: `Found via ${r.via}. Kept for the next sessions too.\n\n${r.text}` };
  }
  const reason = r.why ? truncate(r.why, 200) : "not found";
  if (req.blocking) {
    const where = source ? ` (${source})` : "";
    const question = `I need ${what}${where} for ${String(req.why ?? "this ticket").trim()} – I couldn't get it: ${reason}. Paste it here, give access, or say "go without it".`;
    mergeData(t.id, { missingInfo: [...(Array.isArray(fresh.data.missingInfo) ? fresh.data.missingInfo : []).filter((m: any) => m.what !== what), { what, why: req.why, source, kind: r.kind, reason, blocking: true, at: now }] });
    return { kind: "ask", question: { question, options: ["Go without it", "I'll paste it"] }, reply: "Not found – the question is recorded for the user. End your turn now; you will be resumed with the answer." };
  }
  mergeData(t.id, { missingInfo: [...(Array.isArray(fresh.data.missingInfo) ? fresh.data.missingInfo : []).filter((m: any) => m.what !== what), { what, why: req.why, source, kind: r.kind, reason, blocking: false, at: now }] });
  return { kind: "gap", reply: `Not found (${reason}). Recorded as a gap – it is shown in the plan, the report and the PR. Carry on without it and state your assumption in the design document.` };
}

/**
 * 3.1 (A3): what earlier tickets of this project had to ask for (the audit log), as one line for the brief, and the
 * kinds asked for on 2+ tickets (gatherLeadInputs reads more of those links up front).
 */
export function pastNeeds(projectId: string, limit = 20): { line: string; kinds: InfoKind[] } {
  try {
    const rows = db().prepare("SELECT target AS task_id, details FROM audit_log WHERE action='info.requested' ORDER BY id DESC LIMIT 200").all() as any[];
    const perTicket = new Map<string, { what: string; kind: InfoKind }[]>();
    for (const r of rows) {
      let d: any; try { d = JSON.parse(r.details ?? "{}"); } catch { continue; }
      if (d.project !== projectId) continue;
      if (!perTicket.has(r.task_id) && perTicket.size >= limit) continue;
      const list = perTicket.get(r.task_id) ?? [];
      list.push({ what: String(d.what ?? ""), kind: d.kind });
      perTicket.set(r.task_id, list);
    }
    const kindTickets = new Map<InfoKind, number>();
    const whats: string[] = [];
    for (const list of perTicket.values()) {
      for (const k of new Set(list.map((x) => x.kind))) kindTickets.set(k, (kindTickets.get(k) ?? 0) + 1);
      for (const x of list) if (x.what && !whats.includes(x.what)) whats.push(x.what);
    }
    const kinds = [...kindTickets.entries()].filter(([, n]) => n >= 2).map(([k]) => k);
    return { line: whats.length ? `Earlier tickets in this project had to ask for: ${whats.slice(0, 5).join("; ")}.` : "", kinds };
  } catch { return { line: "", kinds: [] }; }
}
