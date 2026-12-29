import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { paths, ensureBaseDirs, serviceRoot } from "./paths.js";

export type Tier = "small" | "medium" | "large";
export type Autonomy = "observe" | "plan" | "prepare" | "publish-drafts" | "shadow";
export type Channel = "inbox" | "desktop" | "slack" | "teams" | "teams-personal";
export type Size = "S" | "M" | "L";

export interface Settings {
  profile: { name: string; timezone?: string; workingHours: string; roles: string[] };
  /** fallback: the model used when the chosen one is overloaded (default: the next tier's model). */
  models: { provider: "claude" | "claude-login" | "mock"; small: string; medium: string; large: string; fallback?: string };
  /** Cost controls for every agent call (see agents/catalog.ts for the per-agent effort and turn tables). */
  cost: {
    /** Upper limit in USD for ONE agent call (generous: it only stops a run that has gone badly wrong). */
    maxBudgetUsd: number;
    /** Tell the model its token budget so it paces itself (alpha in the SDK; off by default). */
    taskBudget: boolean;
    /** Token budget per call by tier, used only when taskBudget is on. */
    taskBudgetTokens: Record<Tier, number>;
    /** Override the effort of one agent, e.g. { reviewer: "low" }. */
    effort?: Record<string, "low" | "medium" | "high" | "xhigh" | "max">;
  };
  limits: {
    maxParallel: number; maxPerProject: number; burstThreshold: number;
    pollMinutes: number; pollMinutesOffHours: number; askBeforeStart: Size[];
    implementLoops: number; reviewRounds: number; maxDiffLines: number;
    /** 21 Nov (B6): no further build-type job starts while free memory is below this (GB). */
    minFreeGbForHeavy?: number;
    /**
     * 2.7: the most fix rounds one final check may take (default 5). Rounds continue only while the number of failures
     * drops; the same failure twice in a row stops earlier.
     */
    fixRounds?: number;
  };
  notifications: {
    primary: Channel; fallback: Channel[]; quietHours?: string; digestTime: string;
    jiraComments: boolean; perKind?: Partial<Record<string, Channel[]>>;
    /** true: every message goes to the primary channel only – no desktop copies, no fallback channels. */
    exclusive: boolean;
    /** The messenger (messenger/*): short chat messages, 60 s merging, one quiet-hours catch-up. Default on; false = off. */
    messenger?: boolean;
  };
  workflow: {
    /** "always": every developer task waits for plan approval before any code. "autonomy": only when the project's autonomy is "plan". */
    planApproval: "always" | "autonomy" | "skip";
    /** "ask" (default): raising the PR waits for your OK in Teams. "skip": the PR is raised as soon as it is built, tested and reviewed. */
    prApproval?: "ask" | "skip";
    /** "always" (default, decided 19 Nov): every Jira ticket waits on the dashboard / in Teams until you press Start – nothing
     *  starts by itself (no AI triage either). "large": only size L asks first (the old behaviour). */
    startTickets?: "always" | "large";
    /** 1.3 F2: "ask" (default) – unproven acceptance criteria, admitted gaps and open blocker/major findings are fixed or
     *  accepted by you before a PR (both modes); "list" – they are only listed in the PR. */
    evidenceGate?: "ask" | "list";
    /** Database for test suites: "env" (default, decided 16/18 Nov) the project's .env database; "temp" a temporary one. */
    testDatabase?: "env" | "temp";
    /** "primary": when the primary channel is the two-way Teams chat, approvals and answers are accepted ONLY there. "any": from anywhere. */
    decisionsVia: "primary" | "any";
    /** Daily check-up message (local time, "HH:MM"), or "off". */
    checkupTime: string;
    /** How many times one task may stop and ask the user (triage, analysis, implementation, reviews together). */
    questionRounds: number;
    /** Requirement-interview rounds for work that has no ticket. */
    interviewRounds: number;
    /** When a repository's tests cannot run on this computer: "continue" (default) – build anyway, check by reading,
     *  and say clearly in Teams and in the PR that it was not tested locally; "pause" – stop until it is fixed. */
    untestedWork: "continue" | "pause";
    /** false (default): token budgets are only reported (cost line in Teams, daily check-up) and never stop a ticket.
     *  true: the per-ticket / daily token budgets pause work. */
    stopForBudget: boolean;
    /** QA runs on the PR after review fixes are pushed (default true). */
    qaAfterFix?: boolean;
    /** 21 Nov (Phase D): "normal" (default) – plans, PRs, conflict pushes and fixes wait for you as configured. "auto" –
     *  the plugin decides those itself (policy/gate.ts decide()) and only stops for what needs you: credentials,
     *  already-built tickets, budget and destructive changes. Start stays yours; nothing is ever merged. */
    mode?: "auto" | "normal";
    /** PDF report after every PR (default true). */
    ticketReport?: boolean;
    /** "claude": new development tickets are led by one Claude session (playbooks/dev-claude.yaml); default "pipeline". */
    orchestrator?: "pipeline" | "claude";
    /**
     * 3.7: the reviewer-gap fixes, each with its own switch (all on by default): scopeGuard – "you decide" never picks an
     * option that drops part of the ticket; rtm – the ticket map must cover every ticket line before plan / finish;
     * verify – independent checker sessions after the build, stored verdicts block; honestCi – every guard test in quick
     * CI, test counts and ids, "quick CI passed (n of N)" wording.
     */
    v37?: Partial<Record<V37Key, boolean>>;
    /** 3.8: "works like a human" items (all default on) plus numbers: briefTokens, remindAfterH, maxCheckerRounds. */
    v38?: Partial<Record<V38Key, boolean>> & { briefTokens?: number; remindAfterH?: number; maxCheckerRounds?: number };
    /** 3.10: one switch per part, all on by default */
    v310?: Partial<Record<V310Key, boolean>>;
    /** 3.11: one switch per part, all on by default */
    v311?: Partial<Record<V311Key, boolean>>;
    /** 3.9: Teams understanding switches (all on by default), plus inputRoots (extra folders a local path may be in). */
    v39?: Partial<Record<V39Key, boolean>> & { inputRoots?: string[]; limitFallback?: "api-key" | "pause"; keyDailyCapUsd?: number;
      /** 3.9.2: the team memory server every project connects to (default: the plugin's defaults.json); projects.<id>.brain.url overrides. */
      brainUrl?: string };
    /**
     * 2.3: "per-phase" (default) – a Claude-led ticket gets a fresh session per phase (plan, build, each PR fix job),
     * handed over with a short handoff note; "single" – one session resumed for the whole ticket (2.0–2.2 behaviour).
     */
    leadSessions?: "per-phase" | "single";
    /**
     * 2.7 (KAN-90): "never" (default) – every ticket starts from the latest base branch (dev); a ticket touching the same
     * area as another open PR is only noted, and conflicts are resolved at the final merge of the base. "open-pr" – the
     * old behaviour: build on top of the other ticket's open PR branch (stacked PRs).
     */
    stacking?: "never" | "open-pr";
    /**
     * 2.7: "resolve" (default) – before the PR question the latest base is merged and EVERY conflict is resolved by the
     * coding agent (binaries / recorded results excepted), then tested. "ask" – a conflict bigger than a few lines pauses
     * for your OK (the old behaviour).
     */
    baseConflicts?: "resolve" | "ask";
    /**
     * 2.8: true (default) – screenshots and the PDF report are made BEFORE the "raise the PR?" question and sent with it;
     * the PR reuses them. false – the old order (screenshots after your approval, PDF after the PR).
     */
    previewBeforeApproval?: boolean;
    /**
     * 3.0: a conflict on an OPEN PR that is too big to resolve automatically: "resolve-then-ask" (default) – the coding
     * agent resolves it, the tests run, and the push still waits for your OK; "ask" – stop and tell you (the old way).
     */
    prConflicts?: "resolve-then-ask" | "ask";
    /**
     * 3.5 (11 Dec): what runs on THIS computer before the PR. "quick" (default) – the team's lint / format / type checks,
     * the tests of the changed files and the guard tests near them; every other CI job (whole suite, E2E, coverage,
     * service-backed jobs, builds) runs on GitHub's CI after the PR, and a red result there is fixed from its log.
     * "full" – the 3.4 behaviour: every CI job imitated here before the PR.
     */
    localCi?: "quick" | "full";
  };
  service: { port: number };
  /** How pull requests are raised and looked after (set at onboarding: `aiw prefs`). */
  pr: {
    /** false (default): a normal, ready-for-review PR. true: a draft PR. Never merged either way. */
    draft: boolean;
    /** true (default): when CI fails on a PR the plugin raised, it fixes and pushes without asking, then reports the result. */
    autoFixCi: boolean;
    /** When a teammate asks you to review: true = review it straight away; false = tell you and wait for "review PR n". */
    autoReview: boolean;
    /** Post review comments without showing them first. */
    autoPostReview: boolean;
    /** QA findings become GitHub issues without a "create" step. */
    autoQaIssues: boolean;
  };
  /** The people you work with (both use AI Workforce): matched by GitHub login; used to request reviews and to name who did what. */
  team: { me?: { github?: string }; members: TeamMember[] };
  /** Which engine runs the work: "v1" (the old playbook engine) or "v2" (default since 1.0, the kernel: items, events, jobs, recipes). */
  engine: { version: EngineVersion };
  /** The Teams Conductor (conductor/conductor.ts). On unless `enabled: false` (then the older intent model reads messages). */
  conductor?: { enabled: boolean };
  /**
   * 2.9: the Teams Operator (chat/operator.ts) – one Claude session with the plugin's tools reads every Teams message the
   * exact commands don't cover, like a Claude Code terminal. Off unless `enabled: true` (the Conductor path stays as the
   * fallback either way). tier: the model it uses (default "large").
   */
  operator?: { enabled?: boolean; tier?: "small" | "medium" | "large" };
  /**
   * 3.0: where Claude decides instead of code patterns (each true by default; false = the old code path):
   * repoFacts – frontend or not, CI job kinds and how money is stored, decided once per repository and saved;
   * failureReader – a failure code can't place (no base comparison, a job with services) is read before a fix round;
   * progressRounds – review and integration rounds go on while the findings drop (hard cap limits.fixRounds);
   * plannerOrder – a batch's order follows the scope planner when it answered (text-found links only fill gaps);
   * missingInfo (3.1) – the lead can ask for missing information (request_info: code fetches it, or asks you) and the
   *   brief gets the code graph's starting point;
   * situations (3.1) – the lead can flag a stage that doesn't fit (flag_situation) and Claude reads a pause / failure
   *   before the code's fixed text is sent (retry once, a concrete question, or the cause in plain words).
   */
  judgment?: { repoFacts?: boolean; failureReader?: boolean; progressRounds?: boolean; plannerOrder?: boolean; missingInfo?: boolean; situations?: boolean };
  /** 3.2: token efficiency of Claude-led tickets – see EfficiencySettings. */
  efficiency?: EfficiencySettings;
  /** 3.2: bench runs (aiw bench replay) – keepWorktrees leaves a finished run's folders for inspection */
  bench?: { keepWorktrees?: boolean };
  /** Figma: "token" (default) uses the access token; "desktop" uses the Figma desktop app's local MCP server. */
  figma?: { mode?: "token" | "desktop" };
}

export type EngineVersion = "v1" | "v2";

export interface TeamMember { name: string; github: string; email?: string; teams?: string }

export interface ProjectConfig {
  id: string;
  jira?: { site: string; keys: string[]; jqlExtra?: string; qaStatus?: string };
  github?: { repo: string; baseBranch: string };
  local: { path: string; testCommand?: string; installCommand?: string };
  roles: string[];
  autonomy: Autonomy;
  budget: { perTaskTokens: Record<Size, number>; dailyTokens: number };
  related?: string[];
  group?: string;              // repositories sharing one Jira project (e.g. backend + frontend)
  conventions?: import("../brain/conventions.js").Conventions;   // detected per repo, user overrides win
  figma?: { fileKeys?: string[] };
  notion?: { pageIds?: string[] };
  /** PR screenshots of a frontend (on by default when the repository has a web app and Playwright). */
  screenshots?: { enabled?: boolean; buildCommand?: string; startCommand?: string; port?: number;
    /**
     * 2.2 (D): how the live app is signed in for screenshots and the live check – "real" (default: the test account),
     * "stub" (fake sign-in + test data, every picture labelled "test data") or "skip" (no screenshots / live check).
     */
    auth?: "real" | "stub" | "skip";
    /** 2.2 (D): the database the live app uses – "temp" (default with workflow.testDatabase temp) or "env" (the .env one). */
    database?: "temp" | "env";
    /**
     * 3.3 (C1): how screenshots sign in – "auto" (default: the real sign-in only when the change is about signing in, else a
     * local session from the plugin's own backend copy – no cloud keys, no MFA), "real" (always the real sign-in) or
     * "local-session" (never the real sign-in).
     */
    login?: "auto" | "real" | "local-session";
    /** 1.3: per-project screen sizes (else desktop 1440, tablet 820, phone 390 – engine/viewports.ts) */
    viewports?: Partial<Record<"desktop" | "tablet" | "phone", { width?: number; height?: number }>> };
  /** QA engineer: a test command that works on this computer (e.g. against the test containers), when local.testCommand can't. */
  qa?: { testCommand?: string; backendStartCommand?: string; profile?: Record<string, any> };   // profile: overrides of the detected test profile
  status?: "active" | "needs-attention" | "paused";
  /** Who reviews this repository's PRs: a fixed list of GitHub logins (or "org/team"), or the owners in CODEOWNERS for the changed files. */
  reviewers?: { from: "list" | "codeowners"; logins: string[] };
  /** 3.9 Shared Brain (M2): where the team's notes live and which chats/channels the reader reads. The key is in the OS vault (keyRef), never here. */
  brain?: ProjectBrain;
}

/** 3.9 Shared Brain: per-project settings (projects.<id>.brain). */
export interface ProjectBrain {
  backend: "server" | "git" | "local";
  /** server: the memory server's https URL; git: the shared private repository's clone URL. */
  url?: string;
  /** The OS credential vault entry holding the API key (e.g. brain.<project>.key). */
  keyRef?: string;
  /** Cloudflare Access service token Client ID (plain, not secret), sent as CF-Access-Client-Id. */
  cfAccessClientId?: string;
  /** The OS credential vault entry holding the Cloudflare Access service token secret (e.g. brain.<project>.cfAccessSecret). */
  cfAccessSecretRef?: string;
  /** Teams chats (ids or exact titles) the reader may read – nothing else is read. */
  teamsChats?: string[];
  /** Slack channel ids the reader may read. */
  slackChannels?: string[];
  /** The Teams Personal MCP endpoint (set at setup; read/search tools only). */
  teamsMcpUrl?: string;
  /** M9: may AIW share .claude/aiw/ through git (true/false); unset = not asked yet (asked once). */
  gitShare?: boolean;
  /** 3.9.2: how the server is signed in to – "github" (the user's GitHub token, checked by the server) or "key" (an invite key in keyRef). */
  auth?: "github" | "key";
  /** 3.9.2: the notes space on the server ("owner__name" of the product's anchor repository) – shared by the projects of one group. */
  space?: string;
  /** 3.9.2: set by `aiw brain shared setup` – auto-connect leaves a hand-made setup alone. */
  manual?: boolean;
  /** 3.9.5: `aiw chats pause <project>` – the chosen Teams chats and Slack channels are kept but not read until resumed. */
  chatsPaused?: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  profile: { name: "", workingHours: "09:00-18:00", roles: [] },
  models: { provider: "claude", small: "claude-haiku-5-5", medium: "claude-sonnet-5-5", large: "claude-opus-5-5" },
  cost: { maxBudgetUsd: 25, taskBudget: false, taskBudgetTokens: { small: 60_000, medium: 300_000, large: 600_000 } },
  limits: {
    maxParallel: 8, maxPerProject: 2, burstThreshold: 5, pollMinutes: 3, pollMinutesOffHours: 3,
    askBeforeStart: ["L"], implementLoops: 3, reviewRounds: 2, maxDiffLines: 1500, minFreeGbForHeavy: 2.5,
  },
  notifications: { primary: "desktop", fallback: ["inbox"], quietHours: "off", digestTime: "09:00", jiraComments: false, exclusive: true },
  workflow: { planApproval: "always", decisionsVia: "primary", checkupTime: "10:00", questionRounds: 4, interviewRounds: 5, untestedWork: "continue", testDatabase: "env", stopForBudget: false, qaAfterFix: true, ticketReport: true, startTickets: "always", mode: "normal", localCi: "quick" },
  service: { port: 47821 },
  pr: { draft: false, autoFixCi: true, autoReview: false, autoPostReview: false, autoQaIssues: false },
  team: { members: [] },
  engine: { version: "v2" },
  // 3.0 (30 Nov): the Teams Operator is on – measured 69/70 on the Teams bench (Conductor 56/57 on its 57 of them)
  operator: { enabled: true },
};

// 3.3 (E3): scaled to the 3.2 counting (every helper of the lead, billable: cache reads at 0.1) – see engine/budget.ts
export const DEFAULT_BUDGET: ProjectConfig["budget"] = {
  perTaskTokens: { S: 2_000_000, M: 6_000_000, L: 15_000_000 },
  dailyTokens: 40_000_000,
};

function deepMerge<T>(base: T, over: any): T {
  if (over === undefined || over === null) return base;
  if (Array.isArray(base) || typeof base !== "object" || base === null) return over as T;
  const out: any = { ...base };
  for (const k of Object.keys(over)) out[k] = k in (base as any) ? deepMerge((base as any)[k], over[k]) : over[k];
  return out;
}

/**
 * The only channel approvals and answers are accepted from, or undefined when any channel may decide.
 * With the two-way Teams chat as the primary channel, Teams is where you decide – Claude Code, the CLI,
 * and Slack can show status but never approve. The local dashboard may decide too (engine.ts decisionRefused).
 */
export function requiredDecisionChannel(s: Settings = loadSettings()): Channel | undefined {
  return s.workflow.decisionsVia === "primary" && s.notifications.primary === "teams-personal" ? "teams-personal" : undefined;
}

/**
 * 2.2 (C1): what a NEW install starts with, so every developer who downloads the plugin works like the team that built
 * it: one Claude session per ticket, a temporary test database per run. Applied only while no settings file exists –
 * the first save (setup) writes them; an existing settings file is never changed. AIW_INSTALL_DEFAULTS=0 turns it off.
 */
export const INSTALL_DEFAULTS: { workflow: Partial<Settings["workflow"]> } = {
  workflow: { orchestrator: "claude", testDatabase: "temp" },
};

/** 3.5: how many rounds of fixes a PR's red GitHub CI gets before you are asked (one number for every path). */
export const CI_FIX_ROUNDS = 3;

/** 3.7: is one reviewer-gap fix on (workflow.v37.<key>, default true; AIW_V37_OFF=key1,key2 turns some off for tests)? */
export type V37Key = "scopeGuard" | "rtm" | "verify" | "honestCi" | "liveUseCase" | "designOwner" | "testProof" | "contract" | "research" | "figmaFull" | "siblings" | "manifest" | "report" | "preflight";
export function v37On(key: V37Key, s?: { workflow?: { v37?: Record<string, boolean | undefined> } }): boolean {
  if ((process.env.AIW_V37_OFF ?? "").split(",").map((x) => x.trim()).includes(key)) return false;
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  return w?.v37?.[key] !== false;
}

/** 3.8: is one "works like a human" item on (workflow.v38.<key>, default true; AIW_V38_OFF=key1,key2 turns some off)? */
export type V38Key = "phaseSkills" | "sourceGate" | "contextAudit" | "altitude" | "budget" | "clearTools" | "compactRules" | "tools"
  | "helperReports" | "askLadder" | "questionKey" | "noFixedAsks" | "checkerTests" | "fixApplied" | "profile" | "mechanic" | "retro"
  | "projectRules" | "prCare" | "ledger" | "shadow" | "waiting";
export const V38_KEYS: V38Key[] = ["phaseSkills", "sourceGate", "contextAudit", "altitude", "budget", "clearTools", "compactRules", "tools",
  "helperReports", "askLadder", "questionKey", "noFixedAsks", "checkerTests", "fixApplied", "profile", "mechanic", "retro",
  "projectRules", "prCare", "ledger", "shadow", "waiting"];
export function v38On(key: V38Key, s?: { workflow?: { v38?: Record<string, unknown> } }): boolean {
  if ((process.env.AIW_V38_OFF ?? "").split(",").map((x) => x.trim()).includes(key)) return false;
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  return w?.v38?.[key] !== false;
}
/** 3.8: a number setting under workflow.v38 (briefTokens, remindAfterH …) with its default. */
export function v38Num(key: string, dflt: number, s?: { workflow?: { v38?: Record<string, unknown> } }): number {
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  const v = Number(w?.v38?.[key]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

/** 3.9: is one "Claude understands every Teams message" item on (workflow.v39.<key>, default true; AIW_V39_OFF=key1,key2 turns some off)? */
// Phase C (model access): modelKeys C1, autoSwitch C2, modelView C3, keyEnv C4, costGuard C5
export type V39Key = "understand" | "safety" | "inputCheck" | "store" | "brief" | "live" | "keep" | "helpers" | "visible"
  | "modelKeys" | "autoSwitch" | "modelView" | "keyEnv" | "costGuard"
  // Phase D (Shared Brain): brainClient M2(+M3), brainTickets M8, brainSources M4, brainReader M5, brainTimer M6,
  // brainUpload M7, brainGit M9, brainControls M10, brainSetup M11
  | "brainClient" | "brainTickets" | "brainSources" | "brainReader" | "brainTimer" | "brainUpload" | "brainGit" | "brainControls" | "brainSetup"
  // 3.9.2: brainAutoConnect – every project joins its repository's space on the team server with the user's GitHub sign-in
  | "brainAutoConnect"
  // 3.9.3 one shared brain per project: write-through G1, cache reads G2, onboarding reuse G3, migration G4, git layer off
  // with a server G5, graph links G6, web graph G7, vault watcher G8 (the server's own switch is --no-watch / AIW_MEMORY_WATCH=0)
  | "brainWriteThrough" | "brainCacheRead" | "brainOnboardReuse" | "brainMigrate" | "brainGitShareServerOff" | "brainLinks" | "brainGraph" | "brainVaultWatch"
  // 3.9.4: Obsidian per space O2, open command + dashboard button O3, readable notes O4 (server side; the key covers the
  // client's header stripping), Obsidian edits O5 (server side, --no-watch); one read gateway B1, local files as views of
  // the cache B2, bypass guard B3, freshness label B4, local-backend fallback B5, brief note ids B6
  | "brainObsidian" | "brainObsidianOpen" | "brainReadableNotes" | "brainObsidianEdits"
  | "brainGateway" | "brainViews" | "brainBypassGuard" | "brainFreshness" | "brainLocalFallback" | "brainBriefIds"
  // 3.9.5: the "chats" onboarding step and /aiw-chats (choose which team chats the shared-brain reader reads)
  | "brainChatsStep"
  // 3.9.6: the read-only brain viewer on this computer (/brain, aiw brain view, /aiw-brain-view)
  | "brainView"
  // 3.9.7: the server decides which brain a project joins (brainJoin); browser sign-in for the Teams chats (brainTeamsLogin)
  | "brainJoin" | "brainTeamsLogin"
  // 3.10.2: no model call when the chosen Teams chats have no new message
  | "brainTeamsPeek";
export const V393_BRAIN_KEYS: V39Key[] = ["brainWriteThrough", "brainCacheRead", "brainOnboardReuse", "brainMigrate", "brainGitShareServerOff", "brainLinks", "brainGraph", "brainVaultWatch"];
export const V394_BRAIN_KEYS: V39Key[] = ["brainObsidian", "brainObsidianOpen", "brainReadableNotes", "brainObsidianEdits", "brainGateway", "brainViews", "brainBypassGuard", "brainFreshness", "brainLocalFallback", "brainBriefIds"];
export const V39_BRAIN_KEYS: V39Key[] = ["brainClient", "brainTickets", "brainSources", "brainReader", "brainTimer", "brainUpload", "brainGit", "brainControls", "brainSetup", "brainAutoConnect", ...V393_BRAIN_KEYS, ...V394_BRAIN_KEYS, "brainChatsStep", "brainView", "brainJoin", "brainTeamsLogin", "brainTeamsPeek"];
export const V39_KEYS: V39Key[] = ["understand", "safety", "inputCheck", "store", "brief", "live", "keep", "helpers", "visible",
  "modelKeys", "autoSwitch", "modelView", "keyEnv", "costGuard", ...V39_BRAIN_KEYS];
export function v39On(key: V39Key, s?: { workflow?: { v39?: Record<string, unknown> } }): boolean {
  if ((process.env.AIW_V39_OFF ?? "").split(",").map((x) => x.trim()).includes(key)) return false;
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  return w?.v39?.[key] !== false;
}
/** 3.9: a number setting under workflow.v39 with its default. */
export function v39Num(key: string, dflt: number, s?: { workflow?: { v39?: Record<string, unknown> } }): number {
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  const v = Number(w?.v39?.[key]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}
/** 3.9 (T2): extra folders a local path from Teams may be in (workflow.v39.inputRoots), besides the clones and ~/.ai-workforce. */
export function v39List(key: string, s?: { workflow?: { v39?: Record<string, unknown> } }): string[] {
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  const v = w?.v39?.[key];
  return Array.isArray(v) ? v.map(String).filter(Boolean) : [];
}

/**
 * 3.10: "works like a skilled person using Claude" (workflow.v310.<key>, default true; AIW_V310_OFF=key1,key2 turns some off).
 * control: stop / change replies / cost; scout: what a ticket depends on; builder: messages from blocks, nothing sent twice;
 * driver: the next message fits the situation; askGate: a question only when a person is needed; questionFormat; toolMenu; contextView.
 */
export type V310Key = "control" | "scout" | "builder" | "driver" | "askGate" | "questionFormat" | "toolMenu" | "contextView"
  // 3.10.1: the ticket's design is searched by number, name and picture; asked or waited for, never skipped silently
  | "designFinder"
  // 3.10.2: tickets built outside the plugin are noticed (Jira + GitHub), shown as such, and never asked about or built again
  | "outsideWork";
export const V310_KEYS: V310Key[] = ["control", "scout", "builder", "driver", "askGate", "questionFormat", "toolMenu", "contextView", "designFinder", "outsideWork"];
export function v310On(key: V310Key, s?: { workflow?: { v310?: Record<string, unknown> } }): boolean {
  if ((process.env.AIW_V310_OFF ?? "").split(",").map((x) => x.trim()).includes(key)) return false;
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  return w?.v310?.[key] !== false;
}

/**
 * 3.11 (workflow.v311.<key>, default true; AIW_V311_OFF=key1,key2 turns some off). ticketAnswers: questions are answered in
 * the opened ticket; docVersions: a document can replace an older one, which goes to its history; knowledgePage: the
 * dashboard's "Add knowledge" page.
 */
export type V311Key = "ticketAnswers" | "docVersions" | "knowledgePage";
export const V311_KEYS: V311Key[] = ["ticketAnswers", "docVersions", "knowledgePage"];
export function v311On(key: V311Key, s?: { workflow?: { v311?: Record<string, unknown> } }): boolean {
  if ((process.env.AIW_V311_OFF ?? "").split(",").map((x) => x.trim()).includes(key)) return false;
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  return w?.v311?.[key] !== false;
}

/** 3.5: "quick" (default) or "full" – see workflow.localCi. */
export function localCiMode(s?: { workflow?: { localCi?: string } }): "quick" | "full" {
  return s?.workflow?.localCi === "full" ? "full" : "quick";
}

export function loadSettings(): Settings {
  ensureBaseDirs();
  const exists = fs.existsSync(paths.settings());
  const raw = exists ? YAML.parse(fs.readFileSync(paths.settings(), "utf8")) ?? {} : {};
  const base = !exists && process.env.AIW_INSTALL_DEFAULTS !== "0" ? deepMerge(structuredClone(DEFAULT_SETTINGS), INSTALL_DEFAULTS as any) : structuredClone(DEFAULT_SETTINGS);
  const s = deepMerge(base, raw);
  // the kernel (v2) is the default since 1.0; only an explicit "v1" ("engine: v1" or "engine: { version: v1 }") keeps the old engine
  const e: any = raw.engine;
  s.engine = { version: e === "v1" || e?.version === "v1" ? "v1" : "v2" };
  // AIW_ENGINE=v1|v2 overrides the file (running the test suite on either engine)
  const env = process.env.AIW_ENGINE;
  if (env === "v1" || env === "v2") s.engine = { version: env };
  return s;
}

/** The engine in use ("v2" unless settings say engine.version: v1). */
export function engineVersion(s: Settings = loadSettings()): EngineVersion {
  return s.engine?.version === "v1" ? "v1" : "v2";
}

export function saveSettings(s: Settings): void {
  ensureBaseDirs();
  fs.writeFileSync(paths.settings(), "# AI Workforce settings (managed by `aiw`; safe to edit)\n" + YAML.stringify(s));
}

export function updateSettings(patch: (s: Settings) => void): Settings {
  const s = loadSettings();
  patch(s);
  saveSettings(s);
  return s;
}

export function loadProjects(): ProjectConfig[] {
  ensureBaseDirs();
  if (!fs.existsSync(paths.projects())) return [];
  const raw = YAML.parse(fs.readFileSync(paths.projects(), "utf8")) ?? {};
  const map = raw.projects ?? {};
  return Object.entries(map).map(([id, p]: [string, any]) => normaliseProject({ ...p, id }));
}

export function normaliseProject(p: any): ProjectConfig {
  return {
    id: p.id,
    jira: p.jira ? { site: p.jira.site, keys: (p.jira.keys ?? []).map((k: string) => k.toUpperCase()), jqlExtra: p.jira.jqlExtra, qaStatus: p.jira.qaStatus ?? "Ready for QA" } : undefined,
    github: p.github ? { repo: p.github.repo, baseBranch: p.github.baseBranch ?? "main" } : undefined,
    local: { path: p.local?.path, testCommand: p.local?.testCommand, installCommand: p.local?.installCommand },
    roles: p.roles ?? [],
    autonomy: p.autonomy ?? "prepare",
    budget: deepMerge(structuredClone(DEFAULT_BUDGET), p.budget),
    related: p.related ?? [],
    group: p.group,
    conventions: p.conventions,
    figma: p.figma, notion: p.notion, screenshots: p.screenshots, qa: p.qa,
    reviewers: p.reviewers ? { from: p.reviewers.from === "codeowners" ? "codeowners" : "list", logins: (p.reviewers.logins ?? []).map(String) } : undefined,
    status: p.status ?? "active",
    ...(p.brain && typeof p.brain === "object" ? { brain: normaliseBrain(p.brain) } : {}),
  };
}

function normaliseBrain(b: any): ProjectBrain {
  const list = (x: unknown) => (Array.isArray(x) ? x.map(String).filter(Boolean) : []);
  return {
    backend: b.backend === "server" || b.backend === "git" ? b.backend : "local",
    ...(b.url ? { url: String(b.url) } : {}),
    ...(b.keyRef ? { keyRef: String(b.keyRef) } : {}),
    ...(b.cfAccessClientId ? { cfAccessClientId: String(b.cfAccessClientId) } : {}),
    ...(b.cfAccessSecretRef ? { cfAccessSecretRef: String(b.cfAccessSecretRef) } : {}),
    teamsChats: list(b.teamsChats), slackChannels: list(b.slackChannels),
    ...(b.teamsMcpUrl ? { teamsMcpUrl: String(b.teamsMcpUrl) } : {}),
    ...(typeof b.gitShare === "boolean" ? { gitShare: b.gitShare } : {}),
    ...(b.auth === "github" || b.auth === "key" ? { auth: b.auth } : {}),
    ...(b.space ? { space: String(b.space) } : {}),
    ...(b.manual === true ? { manual: true } : {}),
    ...(b.chatsPaused === true ? { chatsPaused: true } : {}),
  };
}

/**
 * 3.9.2: the plugin's shipped defaults (service/defaults.json) – values a team ships with its copy of the plugin, such as
 * the shared memory server's URL. Read-only here; settings.yaml overrides them. AIW_PLUGIN_DEFAULTS=0 ignores the file
 * (tests), AIW_PLUGIN_DEFAULTS=<path> reads another one.
 */
export function pluginDefaults(): { workflow?: { v39?: Record<string, unknown> } } {
  const env = process.env.AIW_PLUGIN_DEFAULTS;
  if (env === "0") return {};
  const f = env && env !== "1" ? env : path.join(serviceRoot(), "defaults.json");
  try { const j = JSON.parse(fs.readFileSync(f, "utf8")); return j && typeof j === "object" ? j : {}; } catch { return {}; }
}

/** 3.9.2: the team memory server URL (workflow.v39.brainUrl, else the plugin default), or undefined. */
export function brainUrl(s?: { workflow?: { v39?: Record<string, unknown> } }): string | undefined {
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  const v = w?.v39?.brainUrl ?? pluginDefaults().workflow?.v39?.brainUrl;
  return typeof v === "string" && /^https?:\/\//i.test(v.trim()) ? v.trim().replace(/\/+$/, "") : undefined;
}

export function saveProjects(list: ProjectConfig[]): void {
  ensureBaseDirs();
  const projects: Record<string, any> = {};
  for (const p of list) { const { id, ...rest } = p; projects[id] = rest; }
  fs.writeFileSync(paths.projects(), "# AI Workforce project registry (managed by `aiw project`; safe to edit)\n" + YAML.stringify({ projects }));
}

export function getProject(id: string): ProjectConfig | undefined {
  return loadProjects().find((p) => p.id === id);
}

export function upsertProject(p: ProjectConfig): void {
  const list = loadProjects().filter((x) => x.id !== p.id);
  list.push(p);
  saveProjects(list);
}

export function removeProject(id: string): boolean {
  const list = loadProjects();
  const next = list.filter((x) => x.id !== id);
  saveProjects(next);
  return next.length !== list.length;
}

/**
 * 3.2: token efficiency of Claude-led tickets (settings.efficiency). Measured on KAN-127: ~155M tokens read, ~150M of them
 * the same long helper contexts re-read on every call. Each switch is proven with `aiw bench replay` + `aiw bench gate`
 * before it is on by default; until then the default keeps today's behaviour.
 *  freshHelpers – every new task gets a NEW helper; SendMessage to a helper above helperCap is refused, and a helper above
 *    helperHardCap must wrap up (commit, report its state) – it can always read, commit and report;
 *  readGuard – read code through the graph or by line range: a whole-file Read over readMaxKb, a second whole read of the
 *    same file, and cat / sed -n / head / tail / grep -r reading of code are refused with the tool to use;
 *  testBatch – helpers run tests only through run_tests with every changed test file in one call;
 *  builderModel – "auto": backend-dev / frontend-dev on sonnet for size S/M, any number of repositories (L or a repeated failure keep
 *    the lead's model); "large": always the lead's model (today);
 *  parallelBuilders – "auto": builders one after the other on the claude-login plan (one 5-hour window is not burnt by two
 *    Opus builders at once), parallel with an API key; "always": parallel (today).
 */
export interface EfficiencySettings {
  freshHelpers?: boolean; helperCap?: number; helperHardCap?: number;
  readGuard?: boolean; readMaxKb?: number;
  testBatch?: boolean;
  builderModel?: "auto" | "large";
  parallelBuilders?: "auto" | "always";
  /** L17: keep the lead session's input open for the whole step (turns started by helper notifications keep their channel) */
  streamingInput?: boolean;
}
export const EFFICIENCY_DEFAULTS: Required<EfficiencySettings> = {
  freshHelpers: false, helperCap: 120_000, helperHardCap: 200_000,
  readGuard: false, readMaxKb: 24,
  testBatch: false,
  builderModel: "large",
  parallelBuilders: "always",
  streamingInput: false,
};
/** The effective efficiency settings (defaults filled in). */
export function efficiency(s: Settings = loadSettings()): Required<EfficiencySettings> {
  return { ...EFFICIENCY_DEFAULTS, ...((s as any).efficiency ?? {}) };
}

/** 3.0: is this Claude judgment on? (settings.judgment.<key>, true unless set to false – false runs the old code path). */
export type JudgmentKey = "repoFacts" | "failureReader" | "progressRounds" | "plannerOrder" | "missingInfo" | "situations";
export function judgmentOn(key: JudgmentKey, s: Settings = loadSettings()): boolean {
  return s.judgment?.[key] !== false;
}
