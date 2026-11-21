import { loadSettings, loadProjects, type Settings, type ProjectConfig } from "../core/config.js";
import { db } from "../core/db.js";
import { effective, type RuleName } from "./directives.js";
import { prEvidenceBlockers } from "./evidenceGate.js";

/**
 * The policy gate (§5 5.10, §2 rule 5): every push, PR, comment, issue and Jira write asks here first.
 *
 * Order of checks:
 *  1. hard rails – never merge, never force-push, never push to main/dev, no secrets, no orders from outside
 *     text. Nothing (no directive, no setting) changes these.
 *  2. protected paths – always need your OK (a directive can't skip it).
 *  3. directives (item > batch > epic > sprint > global), then settings.
 *
 * The gate never reads model text to decide: every input is a structured fact the caller measured.
 */

export type Verdict = "allow" | "ask" | "deny";

export interface GateResult {
  verdict: Verdict;
  /** short plain reason, safe to show in Teams */
  reason: string;
  /** what decided it */
  by: "rail" | "protected" | "directive" | "settings" | "default" | "owner";
  rule?: RuleName | string;
}

/** Who asked for the action. Only "owner" and "code" may cause outside effects; "outside" text is data, never orders. */
export type Origin =
  | { kind: "owner"; channel?: string }
  | { kind: "code" }
  | { kind: "outside"; source: string };

export interface ActionFacts {
  /** the branch written to (push) or the PR head */
  branch?: string;
  /** the PR base / the project's base branch */
  base?: string;
  force?: boolean;
  /** files changed by the push / PR */
  files?: string[];
  /** secret scan result: number of findings, or the findings */
  secrets?: number | unknown[] | null;
  origin?: Origin;
  /** whose PR / branch it is ("me" or a teammate's login) – defaults to the item's owner */
  owner?: string;
  /** comment target */
  target?: "own_pr" | "teammate_pr" | "jira" | "issue";
  /** why the push happens */
  purpose?: "build" | "ci_fix" | "comment_fix" | "rebase";
}

export interface GateCtx { settings?: Settings; project?: ProjectConfig }

type ItemRef = string | { id: string; project_id?: string; size?: string | null; owner?: string | null; data?: Record<string, any> } | undefined | null;

// ---------------------------------------------------------------------------------------------
// Hard rails (pure)

/** Branches nobody pushes to directly. */
export const PROTECTED_BRANCH = /^(main|master|dev|develop|development|trunk|prod|production|staging|release([/-].*)?|hotfix\/.*)$/i;

/** Paths whose change always needs your OK (same list the publish step warns about). */
export const PROTECTED_PATH = /^(\.github\/workflows|deploy|infra|terraform|helm|k8s)\/|(^|\/)(Dockerfile[^/]*|docker-compose[^/]*)$|(^|\/)CODEOWNERS$/;

/** Files that must never be pushed (a real .env, keys). .env.example and similar templates are fine. */
export const FORBIDDEN_PATH = /(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$|(^|\/)(id_rsa|id_ed25519)$|\.(pem|p12|pfx|key)$/i;

export function cleanBranch(b: string | undefined | null): string {
  return String(b ?? "").trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
}

export function isProtectedBranch(branch: string | undefined | null, base?: string | null): boolean {
  const b = cleanBranch(branch);
  if (!b) return false;
  return PROTECTED_BRANCH.test(b) || (!!base && b === cleanBranch(base));
}

export function protectedHits(files: string[] = []): string[] {
  return files.filter((f) => PROTECTED_PATH.test(f.replace(/\\/g, "/")));
}

export function forbiddenHits(files: string[] = []): string[] {
  return files.filter((f) => FORBIDDEN_PATH.test(f.replace(/\\/g, "/")));
}

const secretCount = (s: ActionFacts["secrets"]) => (Array.isArray(s) ? s.length : typeof s === "number" ? s : 0);

export type GateKind = "push" | "create_pr" | "comment" | "create_issue" | "jira_write" | "merge" | "force_push" | "delete_branch";

const deny = (reason: string, rule: string): GateResult => ({ verdict: "deny", reason, by: "rail", rule });

/** The hard rails. Returns a deny, or null when no rail is hit. Pure. */
export function checkRails(kind: GateKind, f: ActionFacts = {}): GateResult | null {
  if (kind === "merge") return deny("I never merge. That's always yours.", "never_merge");
  if (kind === "force_push" || f.force) return deny("I never force-push.", "never_force_push");
  if (kind === "delete_branch" && isProtectedBranch(f.branch, f.base)) return deny(`I never delete ${cleanBranch(f.branch)}.`, "protected_branch");
  if (f.origin?.kind === "outside") return deny(`That request came from ${f.origin.source || "outside text"}, not from you, so I ignored it.`, "untrusted_order");
  if ((kind === "push" || kind === "create_pr") && isProtectedBranch(f.branch, kind === "push" ? f.base : undefined))
    return deny(`I never push to ${cleanBranch(f.branch)} directly.`, "protected_branch");
  if (kind === "create_pr" && f.branch && f.base && cleanBranch(f.branch) === cleanBranch(f.base))
    return deny("The PR's branch and base are the same.", "protected_branch");
  const n = secretCount(f.secrets);
  if (n > 0) return deny(`Possible secret${n > 1 ? "s" : ""} in the change (${n}). Nothing was sent.`, "secrets");
  const bad = forbiddenHits(f.files);
  if (bad.length && kind !== "comment" && kind !== "create_issue") return deny(`The change includes files that must stay local: ${bad.slice(0, 3).join(", ")}.`, "secrets");
  return null;
}

// ---------------------------------------------------------------------------------------------
// Approvals from directives and settings

export type ApprovalKind = "plan" | "start" | "pr" | "ci_fix" | "comment_fix" | "review_post" | "issue" | "jira_ticket";

export interface ApprovalNeed { ask: boolean; by: GateResult["by"]; rule: RuleName; reason: string }

interface ItemFacts { id?: string; project_id?: string; size?: string | null; owner?: string | null }

function itemFacts(item: ItemRef): ItemFacts {
  if (!item) return {};
  if (typeof item === "object" && item.project_id !== undefined) return item;
  const id = typeof item === "string" ? item : item.id;
  const r = db().prepare("SELECT id, project_id, size, owner FROM tasks WHERE id=? OR source_ref=? ORDER BY created_at DESC LIMIT 1").get(id, id) as ItemFacts | undefined;
  return r ?? { id };
}

function projectOf(f: ItemFacts, ctx: GateCtx): ProjectConfig | undefined {
  return ctx.project ?? (f.project_id ? loadProjects().find((p) => p.id === f.project_id) : undefined);
}

const RULE_OF: Record<ApprovalKind, RuleName> = {
  plan: "plan_approval", start: "start_approval", pr: "pr_approval", ci_fix: "auto_fix_ci", comment_fix: "auto_resolve",
  review_post: "post_review", issue: "create_issues", jira_ticket: "create_tickets",
};

const WHAT: Record<ApprovalKind, string> = {
  plan: "the plan", start: "starting", pr: "the PR", ci_fix: "CI fixes", comment_fix: "review comment fixes",
  review_post: "posting review comments", issue: "creating GitHub issues", jira_ticket: "creating Jira tickets",
};

/** Does this step wait for your OK? Directives first, then settings. Hard rails are separate (checkRails). */
export function needsApproval(kind: ApprovalKind, item: ItemRef, ctx: GateCtx = {}): ApprovalNeed {
  const rule = RULE_OF[kind];
  const f = itemFacts(item);
  const settings = ctx.settings ?? loadSettings();
  const project = projectOf(f, ctx);
  const e = effective(f.id ?? null, rule, { settings, project });
  const by: GateResult["by"] = e.source === "directive" || e.source === "item-data" ? "directive" : e.source === "settings" ? "settings" : "default";
  let ask: boolean;
  if (kind === "start" && e.source !== "directive" && e.source !== "item-data") {
    ask = settings.limits.askBeforeStart.includes((f.size ?? "M") as any);
    return { ask, by: "settings", rule, reason: ask ? `size ${f.size ?? "M"} waits for "start"` : "starts straight away" };
  }
  if (typeof e.value === "boolean") ask = !e.value;           // auto_* rules: true = no approval
  else if (e.value === "skip") ask = false;
  else ask = true;                                             // "ask" or unknown: ask
  const src = by === "directive" ? "your rule" : by === "settings" ? "your settings" : "default";
  return { ask, by, rule, reason: ask ? `asks before ${WHAT[kind]} (${src})` : `no approval for ${WHAT[kind]} (${src})` };
}

const fromNeed = (n: ApprovalNeed): GateResult => ({ verdict: n.ask ? "ask" : "allow", reason: n.reason, by: n.by, rule: n.rule });

function protectedAsk(files?: string[]): GateResult | null {
  const hits = protectedHits(files);
  return hits.length ? { verdict: "ask", reason: `Touches protected paths (${hits.slice(0, 3).join(", ")}), so I'll ask first.`, by: "protected", rule: "protected_paths" } : null;
}

const isMine = (owner: string | null | undefined) => !owner || owner === "me";

// ---------------------------------------------------------------------------------------------
// The gates

/** Push to a branch. Build pushes follow the PR rule; CI/comment fixes follow their own rules. */
export function canPush(item: ItemRef, f: ActionFacts = {}, ctx: GateCtx = {}): GateResult {
  const rail = checkRails("push", f);
  if (rail) return rail;
  const p = protectedAsk(f.files);
  if (p) return p;
  const it = itemFacts(item);
  const owner = f.owner ?? it.owner;
  if (!isMine(owner)) return { verdict: "ask", reason: `It's ${owner}'s branch, so I'll ask first.`, by: "owner" };
  if (f.origin?.kind === "owner") return { verdict: "allow", reason: "you asked for it", by: "owner" };
  const purpose = f.purpose ?? "build";
  if (purpose === "ci_fix") return fromNeed(needsApproval("ci_fix", item, ctx));
  if (purpose === "comment_fix") return fromNeed(needsApproval("comment_fix", item, ctx));
  if (purpose === "rebase") return { verdict: "allow", reason: "rebase of my own branch (no force-push)", by: "default" };
  return fromNeed(needsApproval("pr", item, ctx));
}

/** Raise a PR (never merged). */
export function canCreatePr(item: ItemRef, f: ActionFacts = {}, ctx: GateCtx = {}): GateResult {
  const rail = checkRails("create_pr", f);
  if (rail) return rail;
  const p = protectedAsk(f.files);
  if (p) return p;
  if (f.origin?.kind === "owner") return { verdict: "allow", reason: "you asked for it", by: "owner" };
  return fromNeed(needsApproval("pr", item, ctx));
}

/** Post a comment: own PR replies, reviews of a teammate's PR, or Jira. */
export function canComment(item: ItemRef, f: ActionFacts = {}, ctx: GateCtx = {}): GateResult {
  const rail = checkRails("comment", f);
  if (rail) return rail;
  const settings = ctx.settings ?? loadSettings();
  if (f.target === "jira" && !settings.notifications.jiraComments) return { verdict: "deny", reason: "Jira comments are off in your settings.", by: "settings" };
  if (f.origin?.kind === "owner") return { verdict: "allow", reason: "you asked for it", by: "owner" };
  if (f.target === "own_pr") return fromNeed(needsApproval("comment_fix", item, { ...ctx, settings }));
  if (f.target === "jira") return { verdict: "allow", reason: "Jira comments are on", by: "settings" };
  return fromNeed(needsApproval("review_post", item, { ...ctx, settings }));
}

/** Create a GitHub issue (QA findings). */
export function canCreateIssue(item: ItemRef, f: ActionFacts = {}, ctx: GateCtx = {}): GateResult {
  const rail = checkRails("create_issue", f);
  if (rail) return rail;
  if (f.origin?.kind === "owner") return { verdict: "allow", reason: "you asked for it", by: "owner" };
  return fromNeed(needsApproval("issue", item, ctx));
}

/** Create a Jira ticket (epic gaps, out-of-scope review asks). */
export function canCreateTicket(item: ItemRef, f: ActionFacts = {}, ctx: GateCtx = {}): GateResult {
  const rail = checkRails("jira_write", f);
  if (rail) return rail;
  if (f.origin?.kind === "owner") return { verdict: "allow", reason: "you asked for it", by: "owner" };
  return fromNeed(needsApproval("jira_ticket", item, ctx));
}

/** Merging is never allowed – here so callers have one place to ask. */
export function canMerge(): GateResult { return checkRails("merge")!; }

// ---------------------------------------------------------------------------------------------
// 21 Nov (Phase D): auto mode – one decision function for every "wait for you?" point

/**
 * What a step asks before it waits for you.
 *  - decided by the plugin in auto mode: plan, pr, ci_fix, comment_fix, rebase_push, big_conflict, confirm_requirements,
 *    replan, scope_creep, split, design_frame (only with confidence >= 0.7), design_blockers, question;
 *  - ALWAYS yours (both modes): credentials, confirm_existing, accept_gaps, budget, destructive, start, review_post, merge.
 *  - 1.3 F2: "pr" also asks (both modes) while evidence is open – unproven criteria, admitted gaps not accepted, open
 *    blocker/major findings, a live check that failed (policy/evidenceGate.ts).
 */
export type DecideKind =
  | "plan" | "pr" | "ci_fix" | "comment_fix" | "rebase_push" | "big_conflict" | "confirm_requirements" | "replan"
  | "scope_creep" | "split" | "design_frame" | "design_blockers" | "question"
  | "credentials" | "confirm_existing" | "accept_gaps" | "budget" | "destructive" | "start" | "review_post" | "merge";

export interface Decision {
  /** true: go on without waiting for you */
  proceed: boolean;
  /** short plain reason (safe for Teams) */
  why: string;
  /** true when auto mode made this decision (record it: policy/autoMode.ts recordAutoDecision) */
  auto: boolean;
}

export interface DecideCtx extends GateCtx {
  /** the canPush / canCreatePr result for this action: a deny, a protected path or someone else's branch always wins */
  rail?: GateResult;
  /** the change (unified diff) about to go out: a destructive migration always asks */
  diff?: string;
  /** whose branch it is ("me" or a teammate's login) */
  owner?: string | null;
  /** the matcher's confidence (design_frame) or the answer's confidence (question), 0..1 */
  confidence?: number;
  /** a question: "product" decisions with low confidence stay with you */
  questionKind?: "fact" | "product";
  /** F4: a product question's impact – "high" (API shape, stored data, what the user sees) always asks; "low" is
   *  decided with the recommended answer (an assumption) */
  impact?: "high" | "low";
}

/** Kinds auto mode never decides (Phase D, agreed with the user). */
const ALWAYS_ASK: Partial<Record<DecideKind, string>> = {
  credentials: "it needs your login or access",
  confirm_existing: "the ticket may already be built – that is always your call",
  accept_gaps: "gaps the change admits are yours to fix or accept",
  budget: "the budget is used up – that is always your call",
  destructive: "the change deletes data – that is always your call",
  start: "starting a ticket stays yours",
  review_post: "comments on a teammate's PR follow your review setting",
  merge: "I never merge",
};

/** Why auto mode went ahead, per kind (the end of the Teams note "… because <why>"). */
const AUTO_WHY: Partial<Record<DecideKind, string>> = {
  plan: "the plan was reviewed and fits the ticket",
  pr: "it is built, tested and reviewed",
  ci_fix: "the CI fix passed the checks here",
  comment_fix: "the review fixes passed the checks here",
  rebase_push: "the merge with the base passed the tests here (normal push, nothing forced)",
  big_conflict: "the resolution is checked by the tests before anything is pushed",
  confirm_requirements: "the requirements summary covers the request",
  replan: "the ticket changed and the work should follow it",
  scope_creep: "the request is small enough to do in this PR",
  split: "the plan does not propose stacked PRs",
  design_frame: "the matcher was sure about the frame",
  design_blockers: "one more fix round ran; the remaining differences are listed in the PR",
  question: "the recommended answer is backed by the code and the project knowledge",
};

/** The item's data: given with the item, else read from its row (undefined when there is no item). */
function itemData(item: ItemRef): Record<string, any> | undefined {
  if (item && typeof item === "object" && item.data) return item.data;
  const id = typeof item === "string" ? item : item?.id;
  if (!id) return undefined;
  try {
    const row = db().prepare("SELECT data FROM tasks WHERE id=? OR source_ref=? ORDER BY created_at DESC LIMIT 1").get(id, id) as { data: string } | undefined;
    return row?.data ? JSON.parse(row.data) : undefined;
  } catch { return undefined; }
}

/** True when auto mode is on for this item (an item / epic / sprint / global directive, else settings.workflow.mode). */
export function isAutoMode(item?: ItemRef, ctx: GateCtx = {}): boolean {
  try {
    const f = itemFacts(item);
    return effective(f.id ?? null, "auto_mode", { settings: ctx.settings ?? loadSettings(), project: ctx.project }).value === true;
  } catch { return false; }
}

/** Files whose change is a database migration or schema (where a dropped table is lost data). */
const MIGRATION_PATH = /(^|\/)(migrations?|migrate|alembic|liquibase|flyway|changelogs?|db|database|schema)(\/|$)|\.sql$|migration/i;
const DESTRUCTIVE_SQL = [
  /\bDROP\s+(TABLE|COLUMN|SCHEMA|DATABASE|VIEW)\b/i,
  /\bALTER\s+TABLE\s+\S+\s+DROP\b/i,
  /\bTRUNCATE\s+(TABLE\s+)?["'`[\w]/i,
];
/** ORM operations that drop tables / columns (Rails, Laravel, Knex, Alembic, Django, EF, TypeORM, Sequelize). */
const DESTRUCTIVE_ORM = /\b(drop_table|drop_column|remove_column|dropTable|dropColumn|dropIfExists|DropTable|DropColumn|RemoveField|DeleteModel|removeColumn|dropSchema)\s*\(/;

/**
 * A change that deletes data: lines ADDED in migration / schema / SQL files that drop or truncate a table or column,
 * a DELETE FROM without WHERE, or an ORM drop operation. One short line per hit ("db/migrate/x.rb: drop_table(…)").
 */
export function destructiveChanges(diff: string | undefined | null): string[] {
  const hits: string[] = [];
  let file = "";
  let added: string[] = [];
  const flush = () => {
    if (file && MIGRATION_PATH.test(file) && added.length) {
      const text = added.join("\n");
      for (const re of DESTRUCTIVE_SQL) { const m = re.exec(text); if (m) hits.push(`${file}: ${m[0].trim()}`); }
      for (const stmt of text.split(";")) {                       // DELETE FROM without WHERE in the same statement
        const m = /\bDELETE\s+FROM\s+["'`[\w.\]]+/i.exec(stmt);
        if (m && !/\bWHERE\b/i.test(stmt.slice(m.index))) hits.push(`${file}: ${m[0].trim()} (no WHERE)`);
      }
      const o = DESTRUCTIVE_ORM.exec(text);
      if (o) hits.push(`${file}: ${o[1]}(…)`);
    }
    added = [];
  };
  for (const line of String(diff ?? "").split(/\r?\n/)) {
    const d = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (d) { flush(); file = d[2]; continue; }
    const plus = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (plus) { if (plus[1] !== "/dev/null") file = plus[1]; continue; }
    if (line.startsWith("+")) added.push(line.slice(1));
  }
  flush();
  return [...new Set(hits)];
}

/**
 * The one decision point (Phase D). Normal mode returns today's behaviour (the rail result, or needsApproval for plan,
 * pr, ci_fix, comment_fix, start, review_post; "ask" for the rest – callers keep their older rules beside it).
 * Auto mode decides every kind it may decide; the always-yours kinds, hard rails, protected paths, someone else's
 * branch and destructive changes still ask.
 */
export function decide(kind: DecideKind, item: ItemRef, ctx: DecideCtx = {}): Decision {
  const ask = (why: string): Decision => ({ proceed: false, why, auto: false });
  if (kind === "merge") return ask(ALWAYS_ASK.merge!);
  if (ctx.rail?.verdict === "deny") return ask(ctx.rail.reason);
  // 1.3 F2: no PR while a criterion is unproven, a gap is unaccepted, a blocker/major is open or the live check failed
  if (kind === "pr") {
    const open = prEvidenceBlockers(itemData(item), ctx.settings ?? loadSettings());
    if (open.length) return ask(open.join("; "));
  }
  const viaSettings = (k: ApprovalKind): Decision => { const n = needsApproval(k, item, ctx); return { proceed: !n.ask, why: n.reason, auto: false }; };
  if (!isAutoMode(item, ctx)) {
    if (ctx.rail) return { proceed: ctx.rail.verdict === "allow", why: ctx.rail.reason, auto: false };
    const k = ({ plan: "plan", pr: "pr", ci_fix: "ci_fix", comment_fix: "comment_fix", start: "start", review_post: "review_post" } as Partial<Record<DecideKind, ApprovalKind>>)[kind];
    return k ? viaSettings(k) : ask("normal mode – I ask you");
  }
  // starting and teammates' reviews: unchanged from your settings (auto mode does not touch them)
  if (kind === "start" || kind === "review_post") return viaSettings(kind);
  if (ALWAYS_ASK[kind]) return ask(ALWAYS_ASK[kind]!);
  // hard rails and the always-yours facts come first, in auto mode too
  if (ctx.rail?.verdict === "ask" && (ctx.rail.by === "protected" || ctx.rail.by === "owner")) return ask(ctx.rail.reason);
  if (!isMine(ctx.owner)) return ask(`it is ${ctx.owner}'s branch`);
  const bad = destructiveChanges(ctx.diff);
  if (bad.length) return ask(`${ALWAYS_ASK.destructive} (${bad.slice(0, 2).join("; ")})`);
  // your own rule or setting already allows it: nothing for auto mode to decide (or record)
  if (ctx.rail?.verdict === "allow" && ctx.rail.by !== "default") return { proceed: true, why: ctx.rail.reason, auto: false };
  // you took this decision back once on this item ("undo KAN-x"): it is yours from now on
  try {
    const f = itemFacts(item);
    const row = f.id ? db().prepare("SELECT json_extract(data,'$.autoUndone') AS u FROM tasks WHERE id=?").get(f.id) as { u: string | null } | undefined : undefined;
    if (row?.u && JSON.parse(row.u)?.[kind]) return ask("you took this decision back earlier, so I ask you");
  } catch { /* no item */ }
  if (kind === "design_frame" && !(Number(ctx.confidence ?? 0) >= 0.7)) return ask("the matcher was not sure enough (below 0.7)");
  if (kind === "question" && ctx.questionKind === "product" && ctx.impact === "high") return ask("a product decision that changes the API, the stored data or what users see");
  if (kind === "question" && ctx.questionKind === "product" && ctx.impact !== "low" && Number(ctx.confidence ?? 0) < 0.5) return ask("a product decision I am not sure about");
  return { proceed: true, why: AUTO_WHY[kind] ?? "auto mode", auto: true };
}
