/**
 * 3.9 (T2–T9): what the owner sends in Teams for a ticket – links, files, folders, notes – kept ON the ticket.
 *
 *  - stored twice: data.userInputs (what code uses) and items/<id>/context/your-instructions.md (readable by people and
 *    by Claude), the same link only once, folders as a path (never a copy), local files with a fingerprint;
 *  - checked at once (exists / reachable / frame found) so a problem is told in the reply, never found silently later;
 *  - the top of the brief and required sources (read, or skipped with a reason, before the plan and before finish);
 *  - pushed into a running session (context update kind user_input), kept through compaction and resume;
 *  - passed to the helpers that need them, and shown with their read state.
 * Generic: no project names. Secrets are never stored. Paths only inside allowed folders.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "../core/paths.js";
import { audit } from "../core/db.js";
import { loadProjects, v39On, v39List } from "../core/config.js";
import { redactSecrets } from "../core/util.js";
import { getTask, mergeData, type Task } from "./tasks.js";
import { eventsOf } from "./sessionEvents.js";

export type InputKind = "figma" | "jira" | "github_pr" | "github_file" | "confluence" | "notion" | "web_pdf" | "web_page"
  | "local_file" | "local_folder" | "image" | "text_note";
export const INPUT_KINDS: InputKind[] = ["figma", "jira", "github_pr", "github_file", "confluence", "notion", "web_pdf", "web_page",
  "local_file", "local_folder", "image", "text_note"];

export interface InputCheck { ok: boolean; detail: string; checked: boolean }
export interface UserInput {
  id: string;
  kind: InputKind;
  url?: string;
  path?: string;
  fileKey?: string;
  nodeId?: string;
  /** jira: the key; github_pr: "owner/repo#n" */
  ref?: string;
  /** what the owner said about it ("design", "spec") or, for text_note, the note itself */
  note?: string;
  from: "teams" | "dashboard" | "cli";
  messageId?: string;
  at: string;
  /** local files / folders: noticed when they change later */
  fingerprint?: { size: number; mtimeMs: number; files?: number };
  forTicket?: string;
  check?: InputCheck;
}
export type InputDraft = Omit<UserInput, "id" | "at" | "from"> & Partial<Pick<UserInput, "from" | "at">>;
export interface Refused { what: string; why: string }

const KEY_RE = /\b([A-Z][A-Z0-9]+-\d+)\b/g;
const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
// D:\a\b.pdf, \\server\share\x, /home/me/x, ~/x – a path must have at least one separator after its root
const WIN_PATH = /(?:^|[\s(,;:])((?:[A-Za-z]:\\|\\\\[\w.$-]+\\)[^\s,;"'<>|*?]+)/g;
const NIX_PATH = /(?:^|[\s(,;])((?:~\/|\/)[\w.@-]+(?:\/[\w.@ -]*[\w.@-])+\/?)/g;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

const trimUrl = (u: string) => u.replace(/[),.;:!?\]]+$/, "");
const norm = (s: string) => s.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
const normUrl = (u: string) => norm(u).replace(/^https?:\/\/(www\.)?/, "");
const expandHome = (p: string) => (p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

// ------------------------------------------------------------------ reading a message (the code fallback and the validator)

/** Classify one link into an input kind with its ids (Figma file + node, Jira key, GitHub PR). */
export function classifyUrl(url: string): InputDraft {
  const u = trimUrl(url);
  let m = /figma\.com\/(?:design|file|proto|board)\/([A-Za-z0-9]+)(?:\/[^?#]*)?(?:\?[^#]*?node-id=([0-9]+[-:%3A]+[0-9]+))?/i.exec(u);
  if (m) return { kind: "figma", url: u, fileKey: m[1], ...(m[2] ? { nodeId: decodeURIComponent(m[2]).replace("-", ":") } : {}) };
  m = /\/browse\/([A-Z][A-Z0-9]+-\d+)/i.exec(u);
  if (m) return { kind: "jira", url: u, ref: m[1].toUpperCase() };
  m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(u);
  if (m) return { kind: "github_pr", url: u, ref: `${m[1]}#${m[2]}` };
  if (/github\.com\/[\w.-]+\/[\w.-]+\/(blob|tree)\//i.test(u)) return { kind: "github_file", url: u };
  if (/atlassian\.net\/wiki\/|\/confluence\//i.test(u)) return { kind: "confluence", url: u };
  if (/notion\.(so|site)\//i.test(u)) return { kind: "notion", url: u };
  const bare = u.split(/[?#]/)[0];
  if (/\.pdf$/i.test(bare)) return { kind: "web_pdf", url: u };
  if (IMAGE_EXT.test(bare)) return { kind: "image", url: u };
  return { kind: "web_page", url: u };
}

/** Classify one local path: folder / file by what is on disk, else by its name. */
export function classifyPath(p: string): InputDraft {
  const full = expandHome(p.replace(/[),.;:!?]+$/, ""));
  let kind: InputKind = /[\\/]$/.test(p) || !path.extname(full) ? "local_folder" : IMAGE_EXT.test(full) ? "image" : "local_file";
  try { const st = fs.statSync(full); kind = st.isDirectory() ? "local_folder" : IMAGE_EXT.test(full) ? "image" : "local_file"; } catch { /* checked later */ }
  return { kind, path: full };
}

/**
 * The code reading of a message: every link and local path, the ticket each belongs to (the nearest ticket written
 * before it, else the first), and the owner's note (the words left after the command, the keys and the links).
 * Used when the model is not available, and to check what the model returned (it may not invent a link or path).
 */
export function extractInputs(text: string, focus?: string): { tickets: string[]; note: string; inputs: InputDraft[] } {
  const t = String(text ?? "");
  const keyAt = [...t.matchAll(KEY_RE)].map((m) => ({ key: m[1], at: m.index ?? 0 }));
  const tickets = [...new Set(keyAt.map((k) => k.key))];
  const owner = (at: number) => [...keyAt].reverse().find((k) => k.at < at)?.key ?? tickets[0] ?? focus;
  const inputs: InputDraft[] = [];
  const spans: [number, number][] = [];
  for (const m of t.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    const at = m.index ?? 0;
    spans.push([at, at + m[0].length]);
    const d = classifyUrl(url);
    // a Jira link to the very ticket being started is the ticket, not an extra input
    if (d.kind === "jira" && d.ref && tickets.includes(d.ref) && keyAt.filter((k) => k.key === d.ref).length <= 1) continue;
    inputs.push({ ...d, forTicket: owner(at) });
  }
  const outside = (at: number) => !spans.some(([a, b]) => at >= a && at < b);
  for (const re of [WIN_PATH, NIX_PATH]) {
    for (const m of t.matchAll(re)) {
      const raw = m[1];
      const at = (m.index ?? 0) + m[0].indexOf(raw);
      if (!outside(at)) continue;
      spans.push([at, at + raw.length]);
      inputs.push({ ...classifyPath(raw), forTicket: owner(at) });
    }
  }
  // the note: the message without the links, paths, keys and the leading command words
  let rest = t;
  for (const [a, b] of [...spans].sort((x, y) => y[0] - x[0])) rest = rest.slice(0, a) + " " + rest.slice(b);
  rest = rest.replace(KEY_RE, " ").replace(/^\s*(please\s+)?(start|pick up|work on|begin|run|do)\b[\s,:-]*/i, "")
    .replace(/\b(design|spec|figma|doc|document|pdf|link|file|folder)\s+(is|are|in|at)\s*$/gim, "")
    .replace(/\s+([,.;:])/g, "$1").replace(/[\s,;:]+$/g, "").replace(/^[\s,;:.-]+/, "").replace(/\s{2,}/g, " ").trim();
  const words = rest.split(/\s+/).filter((w) => /[a-z]{2,}/i.test(w));
  const note = words.length >= 3 ? rest : "";
  return { tickets, note, inputs: dedupe(inputs) };
}

/** The identity of an input: the same link / path twice is one input. */
export function inputKey(i: Pick<UserInput, "kind" | "url" | "path" | "note" | "fileKey" | "nodeId">): string {
  if (i.kind === "figma" && i.fileKey) return `figma:${i.fileKey}:${(i.nodeId ?? "").replace("-", ":")}`;
  if (i.url) return `url:${normUrl(i.url)}`;
  if (i.path) return `path:${norm(i.path)}`;
  return `note:${norm(String(i.note ?? "")).replace(/\s+/g, " ")}`;
}
function dedupe<T extends InputDraft>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((i) => { const k = `${i.forTicket ?? ""}|${inputKey(i)}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// ------------------------------------------------------------------ T2: safety

/** The folders a local path from Teams may be in: the project clones, ~/.ai-workforce and workflow.v39.inputRoots. */
export function allowedRoots(): string[] {
  const roots = [paths.home(), ...v39List("inputRoots")];
  try { for (const p of loadProjects()) if (p.local?.path) roots.push(p.local.path); } catch { /* no projects */ }
  return [...new Set(roots.map((r) => path.resolve(expandHome(r))))];
}

export function insideRoots(p: string, roots = allowedRoots()): boolean {
  const full = norm(path.resolve(expandHome(p)));
  return roots.some((r) => { const n = norm(r); return full === n || full.startsWith(`${n}/`); });
}

/** Text that looks like a secret (a key, token, password line, or a link that carries one). */
export function looksSecret(s: string): boolean {
  const t = String(s ?? "");
  if (!t) return false;
  if (redactSecrets(t) !== t) return true;
  if (/\b(AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(t)) return true;
  return /[?&](access_token|token|api[_-]?key|apikey|key|sig|signature|password|secret|client_secret|x-amz-signature)=[^&\s]{8,}/i.test(t);
}

/** T2: only safe inputs pass – secrets are refused, local paths must be inside the allowed folders. */
export function safeInputs<T extends InputDraft>(list: T[], o: { roots?: string[] } = {}): { ok: T[]; refused: Refused[] } {
  if (!v39On("safety")) return { ok: list, refused: [] };
  const ok: T[] = [];
  const refused: Refused[] = [];
  const roots = o.roots ?? allowedRoots();
  for (const i of list) {
    const what = i.url ?? i.path ?? (i.note ? `note "${i.note.slice(0, 40)}"` : i.kind);
    if (looksSecret(i.url ?? "") || looksSecret(i.note ?? "") || looksSecret(i.path ?? "")) { refused.push({ what: i.kind === "text_note" ? "a note" : redactSecrets(String(what)).slice(0, 80), why: "it looks like it carries a secret – not stored" }); continue; }
    if (i.path && !insideRoots(i.path, roots)) { refused.push({ what: i.path, why: "it is outside the folders I may read (the project clones, ~/.ai-workforce, workflow.v39.inputRoots)" }); continue; }
    ok.push(i);
  }
  return { ok, refused };
}

// ------------------------------------------------------------------ T3: check each input at once

export interface CheckDeps {
  /** Figma frame / file exists (metadata only). undefined = could not check. */
  figma?: (fileKey: string, nodeId?: string) => Promise<boolean | undefined>;
  jira?: (key: string) => Promise<boolean | undefined>;
  githubPr?: (repo: string, num: number) => Promise<boolean | undefined>;
  /** A HEAD request: the status code, or undefined when the web is not reachable from here. */
  head?: (url: string) => Promise<number | undefined>;
}
let checkDeps: CheckDeps | undefined;
/** Tests inject fake connectors here (the real ones use the connected accounts). */
export function setInputCheckDeps(d: CheckDeps | undefined): void { checkDeps = d; }

async function defaultDeps(): Promise<CheckDeps> {
  const out: CheckDeps = {};
  try {
    const { clients } = await import("../connectors/registry.js");
    out.jira = async (k) => { const c = clients.jira(); if (!c) return undefined; try { return !!(await c.getIssue(k)); } catch { return false; } };
    out.githubPr = async (repo, n) => { const c: any = (clients as any).github?.(); if (!c?.getPr) return undefined; try { return !!(await c.getPr(repo, n)); } catch { return false; } };
  } catch { /* no connectors */ }
  try {
    const L = await import("../intake/links.js");
    out.figma = async (fileKey, nodeId) => {
      const r = await L.resolveLink({ url: `https://www.figma.com/design/${fileKey}/${nodeId ? `?node-id=${nodeId.replace(":", "-")}` : ""}`, kind: "figma", fileKey, ...(nodeId ? { nodeId } : {}) });
      if (r.ok) return true;
      return /not found|no such|404|does not exist/i.test(r.error ?? "") ? false : undefined;
    };
  } catch { /* no Figma */ }
  if (process.env.AIW_NO_WEB_FETCH !== "1") {
    out.head = async (url) => { try { const r = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(8000) }); return r.status; } catch { return undefined; } };
  }
  return out;
}

const human = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n > 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** Count the files of a folder (stops at `cap`; never follows links or junctions). */
function countFiles(dir: string, cap = 5000): number {
  let n = 0;
  const walk = (d: string, depth: number) => {
    if (n >= cap || depth > 8) return;
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (n >= cap) return;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== ".git") walk(path.join(d, e.name), depth + 1); }
      else if (e.isFile()) n++;
    }
  };
  walk(dir, 0);
  return n;
}

export function fingerprintOf(p: string): UserInput["fingerprint"] | undefined {
  try {
    const st = fs.statSync(p);
    return st.isDirectory() ? { size: 0, mtimeMs: Math.round(st.mtimeMs), files: countFiles(p) } : { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch { return undefined; }
}

/** T3: open each input lightly. A problem is said at once; "could not check" is said as such (never as "fine"). */
export async function checkInputs<T extends InputDraft>(list: T[], deps?: CheckDeps): Promise<T[]> {
  if (!v39On("inputCheck")) return list;
  const d = deps ?? checkDeps ?? await defaultDeps();
  const out: T[] = [];
  for (const i of list) {
    let check: InputCheck = { ok: true, checked: false, detail: "not checked" };
    try {
      if (i.kind === "text_note") check = { ok: true, checked: true, detail: "note" };
      else if (i.path) {
        const fp = fingerprintOf(i.path);
        if (!fp) check = { ok: false, checked: true, detail: `I can't open ${path.basename(i.path) || i.path} – check the path` };
        else {
          (i as InputDraft).fingerprint = fp;
          check = { ok: true, checked: true, detail: fp.files !== undefined ? `folder, ${fp.files} file${fp.files === 1 ? "" : "s"}` : human(fp.size) };
        }
      } else if (i.kind === "figma" && i.fileKey) {
        const r = await d.figma?.(i.fileKey, i.nodeId);
        check = r === undefined ? { ok: true, checked: false, detail: "Figma not checked (not connected or not reachable)" }
          : r ? { ok: true, checked: true, detail: i.nodeId ? `frame ${i.nodeId.replace(":", "-")} found` : "file found" }
          : { ok: false, checked: true, detail: i.nodeId ? `Figma frame ${i.nodeId.replace(":", "-")} was not found in that file` : "that Figma file was not found" };
      } else if (i.kind === "jira" && i.ref) {
        const r = await d.jira?.(i.ref);
        check = r === undefined ? { ok: true, checked: false, detail: "Jira not checked" } : r ? { ok: true, checked: true, detail: "issue found" } : { ok: false, checked: true, detail: `${i.ref} was not found in Jira` };
      } else if (i.kind === "github_pr" && i.ref) {
        const [repo, num] = i.ref.split("#");
        const r = await d.githubPr?.(repo, Number(num));
        check = r === undefined ? { ok: true, checked: false, detail: "GitHub not checked" } : r ? { ok: true, checked: true, detail: "PR found" } : { ok: false, checked: true, detail: `PR ${i.ref} was not found` };
      } else if (i.url) {
        const s = await d.head?.(i.url);
        check = s === undefined ? { ok: true, checked: false, detail: "link not checked from here" }
          : s < 400 ? { ok: true, checked: true, detail: "reachable" }
          : s === 401 || s === 403 ? { ok: true, checked: true, detail: "needs a sign-in (the session opens it with the connected account)" }
          : { ok: false, checked: true, detail: `the link answers ${s} – check it` };
      }
    } catch (e: any) { check = { ok: true, checked: false, detail: `not checked (${String(e?.message ?? e).slice(0, 80)})` }; }
    out.push({ ...i, check });
  }
  return out;
}

// ------------------------------------------------------------------ T4: store on the ticket

const safeId = (id: string) => /^[A-Za-z0-9_.@-]{1,120}$/.test(id) && !id.includes("..");

/** The item that holds the inputs (a part's inputs live on its lead item). */
export function holderOf(t: Task | undefined): Task | undefined {
  if (!t) return undefined;
  return t.kind === "part" && t.data?.leadId ? getTask(t.data.leadId) ?? t : t;
}

export function inputsOf(t: Task | string | undefined): UserInput[] {
  const task = typeof t === "string" ? getTask(t) : t;
  const h = holderOf(task ?? undefined);
  return Array.isArray(h?.data?.userInputs) ? (h!.data.userInputs as UserInput[]) : [];
}

export function instructionsFile(itemId: string): string {
  return path.join(paths.home(), "items", itemId, "context", "your-instructions.md");
}

export function labelOf(i: Pick<UserInput, "kind" | "url" | "path" | "nodeId" | "ref" | "note">): string {
  if (i.kind === "figma") return `Figma ${i.nodeId ? `frame ${i.nodeId.replace(":", "-")}` : "file"}`;
  if (i.kind === "text_note") return `note "${String(i.note ?? "").slice(0, 50)}${String(i.note ?? "").length > 50 ? "…" : ""}"`;
  if (i.path) return i.kind === "local_folder" ? i.path : path.basename(i.path);
  if (i.ref) return `${i.kind === "jira" ? "Jira" : "PR"} ${i.ref}`;
  const u = String(i.url ?? "");
  const tail = u.split(/[?#]/)[0].replace(/\/+$/, "").split("/").pop() ?? u;
  return `${i.kind.replace("_", " ")} ${decodeURIComponent(tail).slice(0, 60)}`;
}

/** How Claude opens each kind (T5). */
export function howToOpen(i: UserInput): string {
  switch (i.kind) {
    case "figma": return i.nodeId ? `figma_get_design / figma(frame: "${i.nodeId}") on file ${i.fileKey}` : `figma (file ${i.fileKey})`;
    case "jira": return `jira_get_issue("${i.ref}")`;
    case "github_pr": return `github_get_pr("${i.ref}") or Read in the clone`;
    case "github_file": return `Read the file in the clone (or WebFetch ${i.url})`;
    case "confluence": return `doc_get_page("${i.url}")`;
    case "notion": return `notion_get_page("${i.url}")`;
    case "web_pdf": case "web_page": return `WebFetch ${i.url} (or doc_get_page)`;
    case "local_file": return /\.pdf$/i.test(i.path ?? "") ? `Read ${i.path} (large PDFs: page by page)` : `Read ${i.path}`;
    case "local_folder": return `Glob ${i.path}, then Read only the relevant files`;
    case "image": return i.path ? `Read ${i.path}` : `WebFetch ${i.url}`;
    default: return "";
  }
}

function fileText(itemId: string, list: UserInput[]): string {
  const notes = list.filter((i) => i.kind === "text_note");
  const links = list.filter((i) => i.kind !== "text_note");
  const key = getTask(itemId)?.source_ref ?? itemId;
  return [
    `# Your instructions for ${key} (from Teams)`,
    "These come first: where they differ from the ticket, your words win.",
    notes.length ? `## Your words\n${notes.map((n) => `> ${String(n.note ?? "").replace(/\n/g, "\n> ")}\n(${n.at})`).join("\n\n")}` : "",
    links.length ? `## Your links, files and folders\n${links.map((i) => `- ${labelOf(i)}: ${i.url ?? i.path}${i.note ? ` – "${i.note}"` : ""}${i.check ? ` (${i.check.ok ? "ok" : "PROBLEM"}: ${i.check.detail})` : ""}\n  open with: ${howToOpen(i)}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n") + "\n";
}

/**
 * T4: store inputs on an item (the lead item of a part). The same link / path / note twice is stored once. Writes the
 * readable file, and – when the session is running or will resume – pushes one context update (T6).
 */
export function addInputs(itemId: string, drafts: InputDraft[], meta: { from?: UserInput["from"]; messageId?: string; who?: string } = {}): { added: UserInput[]; all: UserInput[]; file?: string } {
  const item = holderOf(getTask(itemId));
  if (!item || !v39On("store")) return { added: [], all: item ? inputsOf(item) : [] };
  const have = inputsOf(item);
  const keys = new Set(have.map(inputKey));
  const now = new Date().toISOString();
  const added: UserInput[] = [];
  for (const d of drafts) {
    if (!INPUT_KINDS.includes(d.kind)) continue;
    const k = inputKey(d);
    if (keys.has(k)) continue;
    keys.add(k);
    const id = `in_${crypto.createHash("sha1").update(`${item.id}|${k}`).digest("hex").slice(0, 8)}`;
    const { from: _f, at: _a, ...rest } = d;
    added.push({ ...rest, id, from: meta.from ?? d.from ?? "teams", at: d.at ?? now, ...(meta.messageId ? { messageId: meta.messageId } : {}),
      ...(d.path && !d.fingerprint ? (() => { const fp = fingerprintOf(d.path!); return fp ? { fingerprint: fp } : {}; })() : {}) });
  }
  const all = [...have, ...added];
  let file: string | undefined;
  if (added.length) {
    mergeData(item.id, { userInputs: all });
    if (safeId(item.id)) {
      try { fs.mkdirSync(path.dirname(instructionsFile(item.id)), { recursive: true }); fs.writeFileSync(instructionsFile(item.id), fileText(item.id, all), "utf8"); file = instructionsFile(item.id); } catch { /* the data is the record */ }
    }
    audit(meta.who ? `user:${meta.who}` : "service", "inputs.added", item.id, { kinds: added.map((a) => a.kind), from: meta.from ?? "teams" });
    pushInputs(item, added, file);
  }
  return { added, all, file };
}

/** T6: a session that runs (or will resume) hears about new inputs once: "open it before you continue". */
export function pushInputs(item: Task, added: UserInput[], file?: string): void {
  if (!v39On("live") || !added.length) return;
  // a ticket that has not started yet gets them in its first brief – nothing to push
  if (["AWAITING_START", "QUEUED", "NEW"].includes(item.state) && !item.data?.lead?.sessionId) return;
  void import("./contextUpdates.js").then((CU) => {
    const what = added.map((a) => labelOf(a)).join(", ");
    CU.pushContextUpdate(item.id, "user_input", `The user added ${what} for this ticket – open ${added.length === 1 ? "it" : "each"} before you continue (they are required sources: finish is refused until each is read or skipped with source_skip). If the plan is approved and this changes the work, re-plan with request_plan_approval or ask one question – do not ignore it.`, file);
  }).catch(() => undefined);
}

// ------------------------------------------------------------------ T5 / T6: read state and the source gate

/** The required-source id of an input. */
export const sourceId = (i: UserInput) => `input:${i.id}`;

/** Is one input read, judged from the item's lookups and the session's recorded reads? */
export function inputWasRead(i: UserInput, lookups: string[], readRefs: string[]): boolean {
  const L = lookups.map((l) => l.toLowerCase());
  const R = readRefs.map((r) => norm(r));
  const n = (s: string) => s.toLowerCase().replace(/[-_\s:]+/g, "");
  if (i.kind === "text_note") return true;
  if (i.kind === "figma") {
    const node = n(i.nodeId ?? "");
    return L.some((l) => /^(figma|figma_get_design|figma_frame):/.test(l) && (node ? n(l).includes(node) : n(l).includes(n(i.fileKey ?? "")))) || R.includes(norm(`url:${i.url}`));
  }
  if (i.kind === "jira") return L.some((l) => /^(jira_get_issue|ticket|jira_search):/.test(l) && n(l).includes(n(i.ref ?? "")));
  if (i.kind === "github_pr") { const num = (i.ref ?? "").split("#")[1] ?? ""; return L.some((l) => /^github_(get_)?pr:/.test(l) && l.includes(num)) || R.some((r) => r === norm(`url:${i.url}`)); }
  if (i.path) {
    const p = norm(i.path);
    return R.some((r) => r.startsWith("file:") && (i.kind === "local_folder" ? r.slice(5) === p || r.slice(5).startsWith(`${p}/`) : r.slice(5) === p));
  }
  if (i.url) { const u = normUrl(i.url); return R.some((r) => r.startsWith("url:") && normUrl(r.slice(4)) === u) || L.some((l) => normUrl(l.replace(/^[a-z_]+:/, "")) === u); }
  return false;
}

export interface InputState { input: UserInput; state: "read" | "skipped" | "unread"; why?: string }

/** Every input of an item with its read state (T9). */
export function inputStates(itemId: string): InputState[] {
  const item = holderOf(getTask(itemId));
  if (!item) return [];
  const lookups: string[] = Array.isArray(item.data.lookups) ? item.data.lookups : [];
  const readRefs = eventsOf(item.id, "source_read").map((e) => e.ref ?? "");
  const skips = eventsOf(item.id, "source_skip");
  return inputsOf(item).map((i) => {
    const sk = skips.find((e) => norm(e.ref ?? "") === norm(sourceId(i)));
    if (sk) return { input: i, state: "skipped" as const, why: sk.detail ?? "" };
    return { input: i, state: inputWasRead(i, lookups, readRefs) ? "read" as const : "unread" as const };
  });
}

/** The inputs that still must be opened (not read, not skipped; notes are in the brief word for word). */
export function unreadInputs(itemId: string): UserInput[] {
  return inputStates(itemId).filter((s) => s.state === "unread" && s.input.kind !== "text_note").map((s) => s.input);
}

/** T6: finish (and the plan) are refused while an input of the user is unread – text, or undefined. */
export function inputGate(itemId: string, what: "plan" | "finish"): string | undefined {
  if (!v39On("live")) return undefined;
  const miss = unreadInputs(itemId);
  if (!miss.length) return undefined;
  return `Not ${what === "finish" ? "finished" : "sent"}: the user gave ${miss.length} input${miss.length === 1 ? "" : "s"} in Teams that you have not opened:\n${miss.map((i) => `- ${labelOf(i)} → ${howToOpen(i)}  [id ${sourceId(i)}]`).join("\n")}\nOpen each (they come first), or source_skip it with its id and the reason (the user sees it). Then call ${what === "finish" ? "finish" : "request_plan_approval"} again.`;
}

/**
 * T6: a Read / Glob / Grep / WebFetch call that opens one of the user's inputs – the ref to record as source_read
 * ("file:<path>" or "url:<url>"), or undefined.
 */
export function inputReadRef(itemId: string | undefined, tool: string, input: any): string | undefined {
  if (!itemId) return undefined;
  const list = inputsOf(itemId).filter((i) => i.kind !== "text_note");
  if (!list.length) return undefined;
  if (["Read", "Glob", "Grep", "NotebookRead"].includes(tool)) {
    const f = String(input?.file_path ?? input?.path ?? input?.notebook_path ?? "");
    if (!f) return undefined;
    const p = norm(path.resolve(f));
    const hit = list.find((i) => i.path && (norm(i.path) === p || (i.kind === "local_folder" && p.startsWith(`${norm(i.path)}/`))));
    return hit ? `file:${p}` : undefined;
  }
  if (tool === "WebFetch" || /doc_get_page|notion_get_page|web_get|fetch/i.test(tool)) {
    const u = String(input?.url ?? input?.page ?? "");
    const hit = u && list.find((i) => i.url && normUrl(i.url) === normUrl(u));
    return hit ? `url:${u}` : undefined;
  }
  return undefined;
}

// ------------------------------------------------------------------ T5 / T7 / T8 / T9: what the prompts and views show

/** T5: the top section of the brief. Highest priority in the size limit (never cut). */
export function inputsBlock(t: Task | string | undefined): string {
  if (!v39On("brief")) return "";
  const task = typeof t === "string" ? getTask(t) : t;
  const item = holderOf(task ?? undefined);
  const list = inputsOf(item);
  if (!item || !list.length) return "";
  const notes = list.filter((i) => i.kind === "text_note");
  const links = list.filter((i) => i.kind !== "text_note");
  return [
    "## Your instructions from Teams (they come first – required sources)",
    "The owner sent these for this ticket. Where they differ from the Jira ticket, say so plainly in the design document and the plan: \"Your instruction overrides the ticket on this point\" – the owner's words win.",
    notes.length ? `Your words:\n${notes.map((n) => `> ${String(n.note ?? "").replace(/\n/g, "\n> ")}`).join("\n")}` : "",
    links.length ? `Open each before the plan (the plan and finish are refused until each is read, or skipped with source_skip and a reason):\n${links.map((i) => `- ${labelOf(i)}${i.note ? ` ("${i.note}")` : ""} → ${howToOpen(i)}${i.check && !i.check.ok ? ` – NOTE: ${i.check.detail}` : ""}  [id ${sourceId(i)}]`).join("\n")}` : "",
    fs.existsSync(instructionsFile(item.id)) ? `The full text: ${instructionsFile(item.id)}` : "",
  ].filter(Boolean).join("\n");
}

const mark = (s: InputState) => (s.state === "read" ? "✓ read" : s.state === "skipped" ? `✗ skipped${s.why ? ` (${s.why})` : ""}` : "… not read yet");

/** T7: the short part of the kept-state block after a compaction. */
export function inputsKeptBlock(itemId: string): string {
  if (!v39On("keep")) return "";
  const states = inputStates(itemId);
  if (!states.length) return "";
  return `## Your instructions (from Teams – they come first)\n${states.map((s) => s.input.kind === "text_note" ? `- note: ${String(s.input.note ?? "").slice(0, 300)}` : `- ${labelOf(s.input)} (${s.input.url ?? s.input.path}) – ${mark(s)}`).join("\n")}`;
}

/** T9: one line for the report, the PR question and Teams. */
export function inputsLine(itemId: string): string {
  if (!v39On("visible")) return "";
  const states = inputStates(itemId).filter((s) => s.input.kind !== "text_note");
  if (!states.length) return "";
  return `Your links: ${states.map((s) => `${labelOf(s.input)} ${mark(s)}`).join(" · ")}`;
}

/** T9: the context view's rows. */
export function inputsView(itemId: string): { id: string; kind: InputKind; label: string; target: string; state: InputState["state"]; why?: string; note?: string; check?: InputCheck; at: string }[] {
  if (!v39On("visible")) return [];
  return inputStates(itemId).map((s) => ({ id: s.input.id, kind: s.input.kind, label: labelOf(s.input), target: String(s.input.url ?? s.input.path ?? ""), state: s.input.kind === "text_note" ? "read" : s.state,
    ...(s.why ? { why: s.why } : {}), ...(s.input.note ? { note: s.input.note } : {}), ...(s.input.check ? { check: s.input.check } : {}), at: s.input.at }));
}

/** T8: which inputs matter for which helper – frames to the UI builders and the design checker, documents to the planners and builders. */
export function inputsForHelper(name: string, list: UserInput[]): UserInput[] {
  const base = name.replace(/-strong$/, "");
  const ui = new Set(["frontend-dev", "design-checker"]);
  const docs = new Set(["planner", "backend-dev", "frontend-dev", "reviewer", "tester", "qa"]);
  return list.filter((i) => i.kind === "text_note" ? base !== "design-checker" || /design|colou?r|layout|spacing|font/i.test(i.note ?? "")
    : i.kind === "figma" || i.kind === "image" ? ui.has(base) || base === "planner"
    : docs.has(base));
}

export const HELPER_INPUTS_RULE = "Inputs from the user come first: where they differ from the ticket, follow the user's input and say so in your report.";

/** T8: the block added to one helper's prompt (empty when nothing applies). */
export function helperInputsBlock(name: string, list: UserInput[]): string {
  if (!v39On("helpers")) return "";
  const mine = inputsForHelper(name, list);
  if (!mine.length) return "";
  return `\n\n## Inputs from the user for this ticket\n${HELPER_INPUTS_RULE}\n${mine.map((i) => i.kind === "text_note" ? `- note: ${String(i.note ?? "").slice(0, 400)}` : `- ${labelOf(i)}: ${i.url ?? i.path} → ${howToOpen(i)}`).join("\n")}`;
}

/** T8: the user's own Figma frames, first in the list the design check uses. */
export function userFrames(t: Task | undefined): { name: string; nodeId: string; fileKey: string; link: string }[] {
  if (!v39On("helpers")) return [];
  return inputsOf(t).filter((i) => i.kind === "figma" && i.fileKey && i.nodeId).map((i) => {
    const id = i.nodeId!.replace("-", ":");
    return { name: `your frame ${id.replace(":", "-")}`, nodeId: id, fileKey: i.fileKey!, link: i.url ?? `https://www.figma.com/design/${i.fileKey}/?node-id=${id.replace(":", "-")}` };
  });
}

/** T8: the note for the checkers and the judge, so a check does not fail work the user asked for. */
export function checkerNoteBlock(t: Task | undefined): string {
  if (!v39On("helpers")) return "";
  const notes = inputsOf(t).filter((i) => i.kind === "text_note");
  const links = inputsOf(t).filter((i) => i.kind !== "text_note");
  if (!notes.length && !links.length) return "";
  return `## The user's own instructions for this ticket (from Teams – they override the ticket where they differ; do not fail work they asked for)\n${[...notes.map((n) => `- ${String(n.note ?? "").slice(0, 400)}`), ...links.map((i) => `- ${labelOf(i)}: ${i.url ?? i.path}`)].join("\n")}`;
}

/** T4: local files that changed since they were given (size / modified time) – the lead is told once per change. */
export function changedInputs(itemId: string): UserInput[] {
  const item = holderOf(getTask(itemId));
  if (!item) return [];
  const list = inputsOf(item);
  const changed: UserInput[] = [];
  const next = list.map((i) => {
    if (!i.path || !i.fingerprint) return i;
    const fp = fingerprintOf(i.path);
    if (!fp) return i;
    const same = fp.size === i.fingerprint.size && fp.mtimeMs === i.fingerprint.mtimeMs && fp.files === i.fingerprint.files;
    if (same) return i;
    changed.push(i);
    return { ...i, fingerprint: fp };
  });
  if (changed.length) mergeData(item.id, { userInputs: next });
  return changed;
}

// ------------------------------------------------------------------ inputs for a ticket that has no item yet

const PENDING_META = (key: string) => `v39.pendingInputs.${key.toUpperCase()}`;

/** Inputs given with a ticket whose item does not exist yet (the start creates it) – kept until then. */
export async function keepPending(key: string, drafts: InputDraft[]): Promise<void> {
  if (!drafts.length) return;
  const { getMeta, setMeta } = await import("../core/db.js");
  let have: InputDraft[] = [];
  try { have = JSON.parse(getMeta(PENDING_META(key)) ?? "[]"); } catch { have = []; }
  setMeta(PENDING_META(key), JSON.stringify(dedupe([...have, ...drafts]).slice(-40)));
}

/** Move a ticket's pending inputs onto its item (once it exists). Returns what was added. */
export async function flushPending(key: string, item: Task | undefined, meta: { who?: string; messageId?: string } = {}): Promise<UserInput[]> {
  if (!item) return [];
  const { getMeta, setMeta } = await import("../core/db.js");
  let have: InputDraft[] = [];
  try { have = JSON.parse(getMeta(PENDING_META(key)) ?? "[]"); } catch { have = []; }
  if (!have.length) return [];
  setMeta(PENDING_META(key), "[]");
  return addInputs(item.id, have, { from: "teams", ...meta }).added;
}
