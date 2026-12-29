/**
 * 3.9.3 One shared brain per project. The hosted brain (the project's space on the team memory server) is THE brain;
 * this computer keeps only a read cache + outbox. This module is the bridge between AIW's project knowledge and it:
 *
 *  G1 write-through – Handbook facts / narratives, lessons, confirmed rules, the user's answers, proven project profile
 *     entries, conventions and non-private product documents are also saved as notes (background; outbox when offline).
 *     Every note has a STABLE subject: two teammates saving the same thing dedupe, and a new version replaces the old
 *     one as history (the server replaces by subject). A usefulness rule drops noise.
 *  G2 materialize – after each cache sync, notes from the shared brain are written into the local files (Handbook,
 *     lessons, rules, docs) so every existing reader serves the team's knowledge. Answers are looked up in the cache.
 *  G3 onboarding reuse – the commit the Handbook was studied at is a note; a teammate's AIW imports and only refreshes.
 *  G4 migration – the existing local knowledge of a project is uploaded once (backup copy first).
 *  G6 links – every note gets [[topic-…]], ticket, [[person-…]] and [[doc-…]] links (hubs are made by the server).
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { v39On, v311On, getProject, loadProjects, type ProjectConfig } from "../../core/config.js";
import { db, getMeta, setMeta } from "../../core/db.js";
import { paths } from "../../core/paths.js";
import { logger } from "../../core/log.js";
import { brainOf, spaceOf, whoAmI } from "./backend.js";
import { cacheNotes } from "./cache.js";
import { norm, tokens, HEADER_RE, PLAIN_LABEL, type Candidate, type Note } from "./notes.js";
import { fireShare, withoutShare } from "./hook.js";
import { gateRead } from "./gate.js";

export const h8 = (s: string): string => createHash("sha256").update(norm(s)).digest("hex").slice(0, 8);
const ascii = (s: string) => norm(s).replace(/[^a-z0-9 ]/g, "").trim().replace(/ +/g, "-").slice(0, 60).replace(/-+$/, "");

// ---------------------------------------------------------------------------- who shares

/** Does this project write through to a shared brain (switch on, project known, a server or git backend)? */
export function sharesProject(projectId: string | undefined): projectId is string {
  if (!projectId || !v39On("brainWriteThrough")) return false;
  const p = getProject(projectId);
  // 3.9.4 (B5): a project with no team server (no GitHub remote, no server URL) uses the LOCAL backend through the same
  // code – its brain is a vault on this computer; only the storage differs
  return !!p && (brainOf(projectId).backend !== "local" || v39On("brainLocalFallback"));
}

/** The project whose clone is exactly this folder (a ticket worktree is not the project: its knowledge is proposed, not shared). */
export function projectOfRepo(repo: string): string | undefined {
  const want = path.resolve(repo).toLowerCase();
  try { return loadProjects().find((p) => p.local?.path && path.resolve(p.local.path).toLowerCase() === want)?.id; } catch { return undefined; }
}

// ---------------------------------------------------------------------------- usefulness (G1)

const NOISE = /^(ok(ay)?|thanks?( you)?|done|yes|no|test(ing)?|fine|noted|lgtm|\+1|tbd|n\/a|none)[.! ]*$/i;
/**
 * Only project-useful items reach the shared brain: a real sentence (≥ 12 characters, ≥ 3 words), not small talk, not
 * just a link or a path. Kind-specific rules live at the call sites (only confirmed rules, only proven profile entries,
 * only answers the user gave). Duplicates are deduped by the server.
 */
export function isUseful(c: Pick<Candidate, "kind" | "claim">): { ok: boolean; reason?: string } {
  const claim = String(c.claim ?? "").trim();
  if (c.kind === "doc") return claim.length >= 3 ? { ok: true } : { ok: false, reason: "empty document" };
  if (claim.length < 12) return { ok: false, reason: "too short" };
  if (tokens(claim).length < 3) return { ok: false, reason: "too few words" };
  if (NOISE.test(claim)) return { ok: false, reason: "small talk" };
  if (/^(https?:\/\/\S+|[\w.~-]*[\\/][\w.\\/-]+)$/.test(claim)) return { ok: false, reason: "only a link or path" };
  return { ok: true };
}

// ---------------------------------------------------------------------------- links (G6)

const STOP = new Set(("the and for with that this from are was were will should must have has not but you your our can all any into when then " +
  "than there their what which who how why use used using also only more most such each other new add page user users able need needs make " +
  "made like just very some them they its been being does done get set handbook lesson rule answer doc convention profile fact facts narrative " +
  "decision decisions standards overview architecture glossary lessons in on of to a an is it be by at as or if do we").split(" "));
const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g;

/** The topic of a note: its topic:<x> tag, else the first two meaningful words of the subject (or claim). */
export function topicOf(c: Pick<Candidate, "subject" | "claim" | "tags">): string {
  const t = (c.tags ?? []).find((x) => x.startsWith("topic:"));
  if (t) return ascii(t.slice(6)) || "general";
  const words = tokens(c.subject || c.claim).filter((w) => w.length > 2 && !STOP.has(w) && !/^[0-9a-f]{6,}$/.test(w) && !/^\d+$/.test(w) && /^[a-z0-9]+$/.test(w));
  return words.slice(0, 2).join("-") || "general";
}

/** The [[link]] targets of a note: topic hub, ticket keys, the person, the source document. */
export function linkTargets(c: Candidate): string[] {
  const out = new Set<string>([`topic-${topicOf(c)}`]);
  for (const k of `${c.claim ?? ""}\n${c.body ?? ""}\n${c.source_ref ?? ""}\n${(c.tags ?? []).join(" ")}`.match(TICKET) ?? []) out.add(k);
  const who = ascii(c.said_by || whoAmI());
  if (who) out.add(`person-${who}`);
  for (const t of c.tags ?? []) if (t.startsWith("doc:") && ascii(t.slice(4))) out.add(`doc-${ascii(t.slice(4))}`);
  return [...out];
}

/** Add a "Links:" line to the note body (once). */
export function withLinks(c: Candidate): Candidate {
  if (!v39On("brainLinks")) return c;
  const body = String(c.body ?? c.claim);
  if (/\n\nLinks: \[\[/.test(body)) return c;
  return { ...c, body: `${body}\n\nLinks: ${linkTargets(c).map((t) => `[[${t}]]`).join(" ")}` };
}

/** The note body without the lines the brain adds (links, replaces, conflicts). */
export function stripMeta(body: string): string {
  return String(body ?? "").replace(HEADER_RE, "").replace(/(\n\n(Links: \[\[.*|Replaces \[\[[^\]]+\]\]\.|Replaced by \[\[[^\]]+\]\]\.|Conflicts with \[\[[^\]]+\]\] \(not agreed\)\.))+\s*$/s, "").trimEnd();
}

// ---------------------------------------------------------------------------- send (background)

/** Save project notes to the shared brain in the background (useful ones only). Returns how many were sent off. */
export function shareNotes(projectId: string | undefined, cands: Candidate[]): number {
  if (!sharesProject(projectId)) return 0;
  const useful = cands.filter((c) => isUseful(c).ok).map((c) => ({ ...c, project: projectId }));
  if (!useful.length) return 0;
  fireShare(async () => {
    const { saveTeamNotes } = await import("./index.js");
    const r = await saveTeamNotes(projectId, useful);
    if (r.error) logger.info("shared brain: project notes kept in the outbox", { project: projectId, count: useful.length });
  });
  return useful.length;
}

// ---------------------------------------------------------------------------- candidate builders (stable subjects)

export type HandbookFileName = "overview" | "architecture" | "standards" | "decisions" | "glossary" | "lessons";
const kindOfFile = (file: string): string => (file === "decisions" ? "decision" : file === "standards" ? "convention" : file === "lessons" ? "lesson" : "fact");

export function factCandidate(file: string, text: string, source: string, status = "unverified", subjectText = text): Candidate {
  return { project: "", kind: kindOfFile(file), subject: `handbook ${file} ${h8(subjectText)}`, claim: text.trim().slice(0, 2000), source: "handbook", source_ref: String(source ?? "").slice(0, 200),
    tags: [`handbook:${file}`, `topic:${file}`, ...(status === "verified" ? ["verified"] : status === "disputed" ? ["disputed"] : [])] };
}

export function narrativeCandidate(file: string, narrative: string): Candidate {
  const t = narrative.trim();
  return { project: "", kind: "fact", subject: `handbook narrative ${file}`, claim: t.slice(0, 3000), body: t.slice(0, 12_000), source: "handbook", source_ref: `Handbook ${file}`,
    tags: [`handbook:${file}`, "narrative", `topic:${file}`] };
}

export function lessonCandidate(l: { kind: string; key: string; text: string; source: string; status: string }): Candidate {
  return { project: "", kind: "lesson", subject: `lesson ${l.kind} ${String(l.key).slice(0, 120)}`, claim: l.text, source: "aiw", source_ref: l.source,
    tags: [`lesson:${l.kind}`, `topic:${l.kind.replace(/_/g, "-")}`, ...(l.status === "verified" ? ["verified"] : [])] };
}

export function ruleCandidate(rule: string, from: string, ticket?: string): Candidate {
  return { project: "", kind: "rule", subject: `rule ${h8(rule)}`, claim: rule, source: "aiw", source_ref: [ticket, from].filter(Boolean).join(" ").slice(0, 200), tags: ["rule:confirmed"] };
}

export function answerCandidate(d: { question_key: string; question: string; answer: string; scope: string; ticket?: string }): Candidate {
  return { project: "", kind: "answer", subject: `answer ${d.question_key}`, claim: `${d.question.trim()} → ${d.answer.trim()}`.slice(0, 2000), source: "aiw", source_ref: d.ticket ?? `${d.scope} answer`,
    tags: [`qk:${d.question_key}`, `scope:${d.scope}`, `topic:${topicOf({ claim: d.question })}`, ...(d.ticket ? [d.ticket] : [])] };
}

export function conventionCandidate(name: string, text: string, ref = "convention detection"): Candidate {
  return { project: "", kind: "convention", subject: `convention ${name}`, claim: text, source: "aiw", source_ref: ref, tags: ["topic:conventions"] };
}

// ---------------------------------------------------------------------------- hooks the local writers call

export function shareFact(repo: string, file: string, text: string, source: string, status = "unverified", subjectText?: string): void {
  if (file === "lessons") return;                                       // lessons go through shareLesson (stable key)
  shareNotes(projectOfRepo(repo), [factCandidate(file, text, source, status, subjectText ?? text)]);
}
export function shareNarrative(repo: string, file: string, narrative: string): void {
  if (!narrative.trim()) return;
  shareNotes(projectOfRepo(repo), [narrativeCandidate(file, narrative)]);
}
export function shareLesson(projectId: string | undefined, l: { kind: string; key: string; text: string; source: string; status: string }): void {
  shareNotes(projectId, [lessonCandidate(l)]);
}
export function shareRule(projectId: string, r: { rule: string; from: string; ticket?: string }): void {
  shareNotes(projectId, [ruleCandidate(r.rule, r.from, r.ticket)]);
}
/** A confirmed rule the user rejected or deleted: its shared note is marked wrong (found by subject in the cache). */
export function retireRule(projectId: string, rule: string): void {
  if (!sharesProject(projectId)) return;
  const subj = norm(`rule ${h8(rule)}`);
  const n = cacheNotes(projectId).find((x) => norm(x.subject) === subj && x.status === "active");
  if (!n) return;
  fireShare(async () => { const { backendFor } = await import("./backend.js"); await backendFor(projectId).markWrong(n.id, whoAmI(), "rule removed by the user"); });
}

/** The user's answer → the project(s) it belongs to (global answers: every sharing project of a different space). */
export function shareAnswer(d: { scope: string; scope_id: string | null; question_key: string; question: string; answer: string; source: string }): void {
  if (!["user", "delegated"].includes(String(d.source))) return;                   // only what the user decided
  let projects: string[] = [];
  let ticket: string | undefined;
  if (d.scope === "global" || !d.scope_id) {
    const seen = new Set<string>();
    try { for (const p of loadProjects()) { if (!sharesProject(p.id)) continue; const s = spaceOf(p.id); if (!seen.has(s)) { seen.add(s); projects.push(p.id); } } } catch { /* none */ }
  } else {
    try {
      const row: any = db().prepare("SELECT project_id, source_id, source_ref, title FROM tasks WHERE id=?").get(d.scope_id);
      if (row?.project_id) projects = [row.project_id];
      ticket = String(`${row?.source_id ?? ""} ${row?.source_ref ?? ""} ${row?.title ?? ""}`).match(TICKET)?.[0];
    } catch { /* no task */ }
  }
  for (const pid of projects) shareNotes(pid, [answerCandidate({ ...d, ticket })]);
}
/** A cached answer from a teammate for the same question (exact key), not tied to another ticket. */
export function cachedAnswer(projectIds: string[], questionKeyValue: string, ticket?: string): { question: string; answer: string; note: Note } | undefined {
  if (!v39On("brainCacheRead") || !questionKeyValue) return undefined;
  for (const pid of projectIds) {
    let notes: Note[] = [];
    try { notes = cacheNotes(pid); } catch { continue; }
    const hit = notes.filter((n) => n.kind === "answer" && n.status === "active" && (n.tags ?? []).includes(`qk:${questionKeyValue}`))
      .filter((n) => !(n.tags ?? []).includes("scope:item") || (!!ticket && (n.tags ?? []).includes(ticket)))
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    if (hit) { const [q, ...a] = String(hit.claim).split(" → "); return { question: q, answer: a.join(" → "), note: hit }; }
  }
  return undefined;
}

/** Proven project profile entries (install / test / lint … commands that really ran). */
export function shareProfileEntry(projectId: string, key: string, value: string, ok: boolean): void {
  if (!ok || !value) return;
  shareNotes(projectId, [{ project: "", kind: "convention", subject: `profile ${key}`, claim: `Proven ${key} command in this project: ${value}`, source: "aiw", source_ref: "project profile", tags: ["topic:project-profile", "verified"] }]);
}

/** Detected conventions (base branch, branch / commit style, checks). */
export function shareConventions(projectId: string, c: { baseBranch?: string; branchTemplate?: string; commitTemplate?: string; checks?: string[] } | undefined): void {
  if (!c) return;
  const out: Candidate[] = [];
  if (c.baseBranch) out.push(conventionCandidate("base-branch", `Pull requests target the ${c.baseBranch} branch.`));
  if (c.branchTemplate) out.push(conventionCandidate("branch-name", `Branch names follow the pattern ${c.branchTemplate}.`));
  if (c.commitTemplate) out.push(conventionCandidate("commit-message", `Commit messages follow the pattern ${c.commitTemplate}.`));
  if (c.checks?.length) out.push(conventionCandidate("checks", `Checks to run before finishing: ${c.checks.join(", ")}.`));
  shareNotes(projectId, out);
}

// ---------------------------------------------------------------------------- documents (G1)

export interface DocSectionLike { heading: string; body: string }
const DOC_RULES: { kind: string; re: RegExp }[] = [
  { kind: "open", re: /\?\s*$|\b(TBD|TBC|to be decided|open question|unclear)\b/i },
  { kind: "decision", re: /\b(decided|agreed|we chose|decision)\b/i },
  { kind: "rule", re: /\b(always|never|must not|shall not|is not allowed|are not allowed)\b/i },
  { kind: "requirement", re: /\b(must|shall|required|requires|should|needs to|has to)\b/i },
];

/** Requirements / rules / decisions / open questions of a document, one note per (section, kind) – no model call. */
export function docNoteCandidates(title: string, slug: string, sections: DocSectionLike[]): Candidate[] {
  const out: Candidate[] = [];
  for (const s of sections) {
    const heading = s.heading.replace(/\s+/g, " ").trim().slice(0, 100);
    const byKind = new Map<string, string[]>();
    for (const raw of s.body.split(/\n+|(?<=[.!?])\s+(?=[A-Z])/)) {
      const line = raw.replace(/^[\s*\-•\d.)]+/, "").trim();
      if (line.length < 12 || line.length > 600) continue;
      const k = DOC_RULES.find((r) => r.re.test(line))?.kind;
      if (!k) continue;
      byKind.set(k, [...(byKind.get(k) ?? []), line]);
    }
    for (const [kind, lines] of byKind) {
      const claim = [...new Set(lines)].slice(0, 25).map((l) => `- ${l}`).join("\n").slice(0, 3000);
      out.push({ project: "", kind, subject: `${slug} §${heading} ${kind}`, claim, source: "document", source_ref: `${title} §${heading}`.slice(0, 200),
        tags: [`doc:${slug}`, `topic:${topicOf({ subject: heading, claim: heading }) === "general" ? slug : topicOf({ subject: heading, claim: heading })}`] });
    }
  }
  return out;
}

/** The whole document (kind doc, so teammates can open it) plus its extracted notes. A new version replaces both. */
export function docCandidates(title: string, slug: string, text: string, sections: DocSectionLike[]): Candidate[] {
  const full: Candidate = { project: "", kind: "doc", subject: `doc ${slug}`, claim: `${title} (product document, version ${h8(text)})`, body: text.slice(0, 850_000),
    source: "document", source_ref: title.slice(0, 200), tags: [`doc:${slug}`, `title:${title.slice(0, 120)}`, `topic:${slug}`] };
  return [full, ...docNoteCandidates(title, slug, sections)];
}

/** "Password: must be …" is a sentence, not a password – but the shared brain refuses a text that looks like one. */
export const softenLabels = (t: string) => t.replace(PLAIN_LABEL, "$1 – ");

const waitKey = (pid: string) => `docs.sharing.${pid}`;
/** Documents changed here whose new state has not reached the shared brain yet (with the titles of older versions). */
function waitingDocs(pid: string): Record<string, string[]> { try { return JSON.parse(getMeta(waitKey(pid)) ?? "{}"); } catch { return {}; } }
export const docIsWaiting = (pid: string, slug: string): boolean => !!waitingDocs(pid)[slug];
function setWaiting(pid: string, slug: string, titles: string[] | undefined): void {
  const w = waitingDocs(pid);
  if (titles) w[slug] = [...new Set([...(w[slug] ?? []), ...titles])]; else delete w[slug];
  try { setMeta(waitKey(pid), JSON.stringify(w)); } catch { /* no db */ }
}

/**
 * 3.11: bring the shared brain to this computer's version of one document: save the version in use (nothing for a private
 * or removed one), then retire every shared note of older versions that it no longer says. Offline: finished later.
 */
export async function shareDocVersion(projectId: string, slug: string, oldTitles: string[] = []): Promise<void> {
  if (!sharesProject(projectId)) return;
  const D = await import("../docs.js");
  setWaiting(projectId, slug, oldTitles);
  const cands = await docState(D, projectId, slug);
  const { saveTeamNotes } = await import("./index.js");
  if (cands.length) { const r = await saveTeamNotes(projectId, cands); if (r.error) return; }
  await settleDoc(projectId, slug);
}
/** The notes the version in use stands for ([] when it is private or removed). */
async function docState(D: typeof import("../docs.js"), projectId: string, slug: string): Promise<Candidate[]> {
  const cur = D.currentDoc(projectId, slug);
  if (!cur || cur.private) return [];
  const text = softenLabels(D.docText(cur.file));
  return docCandidates(cur.meta.title, slug, text, D.splitSections(text)).filter((c) => isUseful(c).ok);
}
async function settleDoc(projectId: string, slug: string): Promise<void> {
  const D = await import("../docs.js"), H = await import("../handbook.js");
  const { backendFor } = await import("./backend.js"), { syncCache } = await import("./cache.js");
  const be = backendFor(projectId);
  const say = (x: { subject?: string; claim?: string }) => `${norm(x.subject)}|${norm(x.claim)}`;
  const keep = new Set((await docState(D, projectId, slug)).map(say));
  const titles = waitingDocs(projectId)[slug] ?? [];
  const repo = getProject(projectId)?.local?.path;
  const facts = new Set(repo ? H.HANDBOOK_FILES.flatMap((f) => H.readDoc(repo, f).facts).filter((f) => f.status !== "replaced").map((f) => norm(f.text)) : []);
  try {
    await syncCache(projectId, be);
    const version = D.currentDoc(projectId, slug)?.meta.version;
    for (const n of cacheNotes(projectId)) {
      if (n.id.startsWith("pending-") || (n.status !== "active" && n.status !== "open") || n.kind === "hub") continue;
      const tags = n.tags ?? [];
      const ofDoc = tags.includes(`doc:${slug}`) && !keep.has(say(n));
      const ofFacts = tags.some((t) => t.startsWith("handbook:")) && !tags.includes("verified") && titles.some((t) => n.source_ref === `document: ${t}`) && !facts.has(norm(n.claim));
      if (ofDoc || ofFacts) await be.markWrong(n.id, whoAmI(), version ? `replaced by version ${version} of the document` : "the document is not shared any more");
    }
    await syncCache(projectId, be);
    setWaiting(projectId, slug, undefined);
  } catch (e: any) { logger.info("shared brain: an older document version is retired later", { project: projectId, slug, error: e?.message }); }
}
/** Documents that could not be finished while the brain was away (every sync, once the waiting notes were sent). */
export async function settleDocs(projectId: string): Promise<void> { for (const slug of Object.keys(waitingDocs(projectId))) await settleDoc(projectId, slug); }

/** The team removed a document: it leaves this computer's use too, when it is still the very text the note had. */
function dropDoc(D: typeof import("../docs.js"), p: ProjectConfig, n: Note, all: Note[]): boolean {
  const slug = tagVal(n, "doc:");
  if (!slug || !v311On("docVersions") || waitingDocs(p.id)[slug]) return false;
  if (all.some((x) => x.kind === "doc" && (x.status === "active" || x.status === "open") && tagVal(x, "doc:") === slug)) return false;
  const cur = D.currentDoc(p.id, slug);
  if (!cur || cur.private || norm(softenLabels(D.docText(cur.file)).slice(0, 850_000)) !== norm(stripMeta(n.body))) return false;
  D.keepVersion(p, slug, "removed by the team");
  return true;
}

export function shareDoc(projectId: string, title: string, slug: string, text: string, sections: DocSectionLike[], privateDoc: boolean): number {
  if (privateDoc) return 0;                                                 // private documents never leave this computer
  return shareNotes(projectId, docCandidates(title, slug, text, sections));
}

// ---------------------------------------------------------------------------- G2: local files as views of the cache

const matKey = (pid: string) => `brain.mat.${pid}`;
const tagVal = (n: Note, prefix: string) => (n.tags ?? []).find((t) => t.startsWith(prefix))?.slice(prefix.length);
export interface MaterializeResult { facts: number; narratives: number; lessons: number; rules: number; docs: number; retired: number }

/**
 * Write the shared brain's notes (newer than the last run) into this computer's knowledge files, with the write-through
 * hooks muted: Handbook facts and narratives, lessons, confirmed rules, documents. Replaced / wrong notes retire the
 * matching local fact or lesson. Existing readers then serve the team's knowledge.
 */
export async function materialize(projectId: string, o: { all?: boolean } = {}): Promise<MaterializeResult> {
  const res: MaterializeResult = { facts: 0, narratives: 0, lessons: 0, rules: 0, docs: 0, retired: 0 };
  if (!v39On("brainCacheRead")) return res;
  const p = getProject(projectId);
  const repo = p?.local?.path;
  if (!p || !repo || !fs.existsSync(repo)) return res;
  const H = await import("../handbook.js");
  const R = await import("../projectRules.js");
  const D = await import("../docs.js");
  const mark = o.all ? "" : (getMeta(matKey(projectId)) ?? "");
  const notes = cacheNotes(projectId).filter((n) => !n.id.startsWith("pending-") && n.kind !== "hub" && String(n.updated_at ?? "") > mark)
    .sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
  if (!notes.length) return res;
  let newest = mark;
  withoutShare(() => {
    for (const n of notes) {
      if (String(n.updated_at ?? "") > newest) newest = String(n.updated_at);
      const live = n.status === "active" || n.status === "open";
      const file = tagVal(n, "handbook:") as HandbookFileName | undefined;
      try {
        if (!live && n.kind === "doc") { if (n.status === "wrong" && dropDoc(D, p, n, notes)) res.retired++; continue; }
        if (!live) { res.retired += retireLocal(H, repo, n); continue; }
        if (file && (n.tags ?? []).includes("narrative")) {
          const text = stripMeta(n.body);
          if (H.readDoc(repo, file).narrative.trim() !== text.trim()) { H.setNarrative(repo, file, text); res.narratives++; }
        } else if (n.kind === "lesson") {
          if (importLesson(H, repo, n)) res.lessons++;
        } else if (file && file !== "lessons") {
          const st = (n.tags ?? []).includes("verified") ? "verified" : (n.tags ?? []).includes("disputed") ? "disputed" : "unverified";
          const before = H.readDoc(repo, file).facts.length;
          const f = H.addFact(repo, file, n.claim, n.source_ref || "shared brain", st as any);
          if (H.readDoc(repo, file).facts.length > before) res.facts++;
          else if (st === "verified" && f.status === "unverified") H.setFactStatus(repo, [f.id], "verified");
        } else if (n.kind === "rule") {
          const r = R.proposeRule(projectId, { rule: n.claim, from: `shared brain (${n.said_by || "team"})` });
          if (r.state !== "confirmed") { R.decideRule(projectId, r.id, "confirmed"); res.rules++; }
        } else if (n.kind === "doc") {
          if (importDoc(D, p, n)) res.docs++;
        }
      } catch (e: any) { logger.warn("shared brain: could not apply a note locally", { project: projectId, id: n.id, error: e?.message }); }
    }
  });
  try { setMeta(matKey(projectId), newest); } catch { /* no db */ }
  return res;
}

function retireLocal(H: typeof import("../handbook.js"), repo: string, n: Note): number {
  const want = norm(n.claim);
  let k = 0;
  for (const file of H.HANDBOOK_FILES) {
    const doc = H.readDoc(repo, file);
    let changed = false;
    for (const f of doc.facts) {
      if (f.status === "replaced" || norm(f.text) !== want) continue;
      if (n.status === "replaced") { f.status = "replaced"; f.until = new Date().toISOString().slice(0, 10); } else f.status = "disputed";
      changed = true; k++;
    }
    if (changed) H.writeDoc(repo, doc);
  }
  return k;
}

function importLesson(H: typeof import("../handbook.js"), repo: string, n: Note): boolean {
  const kind = tagVal(n, "lesson:") ?? "review";
  const key = String(n.subject ?? "").replace(/^lesson \S+ /, "") || norm(n.claim);
  const doc = H.readDoc(repo, "lessons");
  const same = doc.facts.find((f) => f.status !== "replaced" && (((f.extra as any)?.kind === kind && String((f.extra as any)?.key ?? "") === key) || norm(f.text) === norm(n.claim)));
  const verified = (n.tags ?? []).includes("verified");
  if (same) {
    if (verified && same.status === "unverified") { same.status = "verified"; H.writeDoc(repo, doc); }
    return false;
  }
  const today = new Date().toISOString().slice(0, 10);
  doc.facts.push({ id: `l_${n.id.slice(-8)}`, file: "lessons", text: n.claim, source: n.source_ref || "shared brain", status: verified ? "verified" : "unverified", since: String(n.said_at ?? today).slice(0, 10),
    extra: { kind, key, seen: 1 + (n.seen_in?.length ?? 0), last: String(n.updated_at ?? today).slice(0, 10), refs: [n.source_ref || "shared brain"], shared: n.id } });
  H.writeDoc(repo, doc);
  return true;
}

function importDoc(D: typeof import("../docs.js"), p: ProjectConfig, n: Note): boolean {
  const slug = tagVal(n, "doc:");
  if (!slug || !/^[a-z0-9-]{1,80}$/.test(slug)) return false;
  const title = tagVal(n, "title:") ?? slug;
  const dir = D.docsDir(p, false);
  const file = path.join(dir, `${slug}.md`);
  const text = stripMeta(n.body);
  if (waitingDocs(p.id)[slug]) return false;                                // this computer has a newer version on its way
  // 3.11: the whole text counts – before, an update whose start was the same was taken for the version already here
  if (fs.existsSync(file) && norm(softenLabels(D.docText(file)).slice(0, 850_000)) === norm(text)) return false;
  fs.mkdirSync(dir, { recursive: true });
  const version = v311On("docVersions") ? D.keepVersion(p, slug, `replaced by a version from ${n.said_by || "the team"}`) + 1 : 1;
  fs.writeFileSync(file, D.docFileText({ title, source: "shared brain", added: n.updated_at, private: false, shared: n.id, version, ...(n.said_by ? { by: n.said_by } : {}) }, text));
  D.indexDocument(p.id, file, title);
  return true;
}

// ---------------------------------------------------------------------------- G3: onboarding reuse

export const STUDIED_SUBJECT = "handbook studied-commit";
export const STUDIED_BY = "aiw-onboarding";

/** The commit a teammate (or this computer) last studied the Handbook at, from the shared brain. */
export function studiedCommit(projectId: string): string | undefined {
  const n = cacheNotes(projectId).filter((x) => norm(x.subject) === norm(STUDIED_SUBJECT) && x.status === "active")
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
  return n ? tagVal(n, "sha:") : undefined;
}

export function shareStudiedCommit(projectId: string, sha: string): void {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return;
  // one fixed author: a newer study always REPLACES the older one (two people within a day would otherwise be "not agreed")
  shareNotes(projectId, [{ project: "", kind: "fact", subject: STUDIED_SUBJECT, claim: `The Handbook was studied at commit ${sha}`, source: "aiw", source_ref: "onboarding", said_by: STUDIED_BY, tags: [`sha:${sha}`, "topic:onboarding"] }]);
}

// ---------------------------------------------------------------------------- G7: web graph link

/** The web graph page of the project's space with a fresh view token (≤ 12 h, read-only, this space only). Never logged. */
export async function graphUrl(projectId: string): Promise<{ url: string; space: string; expires: string }> {
  if (!v39On("brainGraph")) throw new Error("the web graph is switched off (workflow.v39.brainGraph)");
  if (!getProject(projectId)) throw new Error(`no project ${projectId}`);
  const { backendFor, ServerBackend } = await import("./backend.js");
  const be = backendFor(projectId);
  if (!(be instanceof ServerBackend)) throw new Error(`${projectId} has no team memory server – the web graph needs one (open the vault in Obsidian instead)`);
  const r = await be.viewToken();
  return { url: be.baseUrl + r.path, space: r.space, expires: r.expires };
}

// ---------------------------------------------------------------------------- G4: one-time migration

const migKey = (pid: string) => `brain.migrated.${pid}`;
export function migrationDone(pid: string): string | undefined { try { return getMeta(migKey(pid)) ?? undefined; } catch { return undefined; } }

/** Every project-level item of the project's local knowledge, as shared-brain candidates (useful ones only). */
export async function localKnowledge(projectId: string): Promise<Candidate[]> {
  const p = getProject(projectId);
  if (!p?.local?.path) return [];
  const repo = p.local.path;
  const H = await import("../handbook.js");
  const out: Candidate[] = [];
  for (const d of gateRead(() => H.readHandbook(repo))) {
    if (d.narrative.trim() && d.file !== "lessons") out.push(narrativeCandidate(d.file, d.narrative));
    for (const f of d.facts) {
      if (f.status === "replaced") continue;
      if (d.file === "lessons") {
        const x = (f.extra ?? {}) as any;
        out.push(lessonCandidate({ kind: x.kind ?? "review", key: String(x.key ?? norm(f.text)), text: f.text, source: f.source, status: f.status }));
      } else out.push(factCandidate(d.file, f.text, f.source, f.status, String((f.extra as any)?.shareKey ?? f.text)));
    }
  }
  const { readRules } = await import("../projectRules.js");
  for (const r of gateRead(() => readRules(projectId))) if (r.state === "confirmed") out.push(ruleCandidate(r.rule, r.from, r.ticket));
  try {
    const rows = db().prepare(`SELECT d.* , t.source_id, t.source_ref AS tref, t.title FROM decisions d LEFT JOIN tasks t ON t.id = d.scope_id
      WHERE d.source IN ('user','delegated') AND (t.project_id = ? OR d.scope = 'global')`).all(projectId) as any[];
    for (const r of rows) out.push(answerCandidate({ question_key: r.question_key, question: r.question, answer: r.answer, scope: r.scope,
      ticket: String(`${r.source_id ?? ""} ${r.tref ?? ""} ${r.title ?? ""}`).match(TICKET)?.[0] }));
  } catch { /* no decisions table */ }
  const D = await import("../docs.js");
  for (const d of gateRead(() => D.listDocuments(projectId))) {
    if (d.private) continue;
    const raw = fs.readFileSync(d.file, "utf8");
    const text = raw.replace(/<!-- aiw-doc:.*?-->\n?/, "").replace(/^# .*\n+/, "").trim();
    const slug = path.basename(d.file, ".md");
    out.push(...docCandidates(d.title, slug, text, D.splitSections(text)));
  }
  return out.filter((c) => isUseful(c).ok);
}

/** Copy the knowledge folder and rules file aside (copy only – nothing is deleted or moved). Returns the backup folder. */
export function backupKnowledge(projectId: string): string | undefined {
  const p = getProject(projectId);
  const dest = path.join(paths.home(), "backups", `knowledge-${projectId}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  let any = false;
  const src = p?.local?.path ? paths.knowledgeDir(p.local.path) : undefined;
  if (src && fs.existsSync(src)) { fs.cpSync(src, path.join(dest, "knowledge"), { recursive: true, dereference: false, verbatimSymlinks: true }); any = true; }
  for (const f of ["rules.json", "rules.md"]) {
    const s = path.join(paths.projectDir(projectId), f);
    if (fs.existsSync(s)) { fs.mkdirSync(dest, { recursive: true }); fs.copyFileSync(s, path.join(dest, f)); any = true; }
  }
  return any ? dest : undefined;
}

export interface MigrationResult { project: string; skipped?: string; backup?: string; sent: number; queued: number; byKind: Record<string, number>; error?: string }

/** Upload a project's existing local knowledge once (idempotent: the server dedupes; done is recorded per project). */
export async function migrateProject(projectId: string, o: { force?: boolean } = {}): Promise<MigrationResult> {
  const res: MigrationResult = { project: projectId, sent: 0, queued: 0, byKind: {} };
  if (!v39On("brainMigrate")) return { ...res, skipped: "switched off (workflow.v39.brainMigrate)" };
  if (!getProject(projectId)) return { ...res, skipped: "no such project" };
  if (brainOf(projectId).backend === "local" && !v39On("brainLocalFallback")) return { ...res, skipped: "no shared brain (local only)" };
  if (migrationDone(projectId) && !o.force) return { ...res, skipped: `already migrated ${migrationDone(projectId)}` };
  res.backup = backupKnowledge(projectId);
  const cands = (await localKnowledge(projectId)).map((c) => ({ ...c, project: projectId }));
  for (const c of cands) res.byKind[c.kind] = (res.byKind[c.kind] ?? 0) + 1;
  const { saveTeamNotes } = await import("./index.js");
  const r = await saveTeamNotes(projectId, cands);
  if (r.saved) res.sent = cands.length; else { res.queued = r.queued; res.error = r.error; }
  if (r.saved || !cands.length) { try { setMeta(migKey(projectId), new Date().toISOString()); } catch { /* no db */ } }
  logger.info("shared brain: local knowledge migrated", { project: projectId, sent: res.sent, queued: res.queued, backup: res.backup });
  return res;
}

/** Migrate every sharing project that has not been migrated yet (service start). */
export async function migrateAll(): Promise<MigrationResult[]> {
  const out: MigrationResult[] = [];
  if (!v39On("brainMigrate")) return out;
  let ps: ProjectConfig[] = [];
  try { ps = loadProjects(); } catch { return out; }
  for (const p of ps) if ((brainOf(p.id).backend !== "local" || v39On("brainLocalFallback")) && !migrationDone(p.id)) out.push(await migrateProject(p.id).catch((e: any) => ({ project: p.id, sent: 0, queued: 0, byKind: {}, error: String(e?.message ?? e) })));
  return out;
}
