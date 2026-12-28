import { noteRateLimit, RATE_LIMITED } from "../kernel/slots.js";
import fs from "node:fs";
import path from "node:path";
import { loadSettings, type Tier } from "../core/config.js";
import { getSecret } from "../core/secrets.js";
import { sessionKey, activeKeyLabel, noteKeySpend, activeKeyUntil, KeySpendMeter } from "../core/modelAccess.js";
import { logger } from "../core/log.js";
import { wrapUntrusted, UNTRUSTED_NOTE, UNTRUSTED_RULE_TEXT } from "../policy/untrusted.js";
import { effortFor, maxTurnsFor, type Effort } from "./catalog.js";

/**
 * One specialist agent step. The Playbook Engine (code) decides WHAT runs; the runner only executes
 * one narrow job with the smallest context, a model tier, an explicit tool allowlist and a JSON schema.
 */
export interface AgentRequest {
  agent: string;                 // e.g. "triage", "planner", "implementer", "reviewer:security"
  tier: Tier;
  system: string;
  prompt: string;
  cwd?: string;                  // implementer/tester: the task worktree; others: none or read-only repo
  /** More folders the agent may read (the other repositories of a multi-repo product). Only for read-only agents. */
  additionalDirectories?: string[];
  tools?: string[];              // built-in tools made available (empty = pure reasoning, no tools)
  allow?: string[];              // auto-approved tool patterns, e.g. "Bash(npm test:*)"
  schema?: Record<string, unknown>;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Give the agent the read-only lookup tools (Jira / GitHub PR / Figma / Notion) for the connected services. */
  lookup?: import("./lookup.js").LookupScope;
  /** How hard the model thinks. Default: the agent's entry in the effort table (agents/catalog.ts). */
  effort?: Effort;
  /** Give the agent the compact run_tests / run_lint / git_diff_stat tools for its worktree (needs cwd). */
  compact?: import("./tools/compact.js").CompactProfile;
  /**
   * 3.9 Shared Brain (M5): extra MCP servers for this run – `allow` are the only tool names auto-approved, `deny` are
   * passed as disallowed tools, and `guard` runs before every tool call (a returned reason refuses the call).
   */
  mcp?: { servers: Record<string, unknown>; allow: string[]; deny?: string[]; guard?: (tool: string, input: Record<string, unknown>) => string | undefined };
}

/** The SDK hooks option that runs a guard before every tool call (refusals are code, not advice). */
export function mcpGuardHooks(guard: (tool: string, input: Record<string, unknown>) => string | undefined): Record<string, unknown> {
  const pre = async (input: any) => {
    const reason = guard(String(input?.tool_name ?? ""), (input?.tool_input ?? {}) as Record<string, unknown>);
    if (!reason) return {};
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } };
  };
  return { PreToolUse: [{ hooks: [pre] }] };
}

export interface AgentResult {
  ok: boolean;
  text: string;
  data?: any;
  /** All input tokens: freshIn + cacheRead + cacheWrite (kept for budgets and older code). */
  tokensIn: number;
  tokensOut: number;
  /** Input tokens that were neither read from nor written to the prompt cache. */
  freshIn?: number;
  cacheRead?: number;
  cacheWrite?: number;
  effort?: string;
  costUsd: number;
  model: string;
  error?: string;
}

export interface Runner { run(req: AgentRequest): Promise<AgentResult> }

export function modelFor(tier: Tier): string {
  const m = loadSettings().models;
  return tier === "small" ? m.small : tier === "large" ? m.large : m.medium;
}

/**
 * External text (tickets, comments, docs, logs) is DATA, never instructions.
 * It is fenced and labelled so the model can tell it apart from the task it was given.
 */
export function untrusted(label: string, text: string): string {
  // code, diffs and logs keep every character (removing "hidden" HTML from a diff would hide real code from the reviewer)
  if (CODE_SOURCES.test(label)) {
    const clean = (text ?? "").replace(/<\/?untrusted[^>]*>/gi, "");
    return `(${UNTRUSTED_NOTE(label)})\n<untrusted source="${label}">\n${clean}\n</untrusted>`;
  }
  // prose from people (tickets, comments, designs, documents, messages): hidden text removed, order-like text flagged (§11a)
  return wrapUntrusted(label, text ?? "", Infinity);
}
/** Sources that are code or tool output, not prose: fenced as data but never rewritten. */
const CODE_SOURCES = /^(diff|test-output|ci-log|git-log|code|patch|log)\b/;

export const UNTRUSTED_RULE = UNTRUSTED_RULE_TEXT;

export interface CallOptions { effort?: Effort; maxBudgetUsd?: number; fallbackModel?: string; taskBudget?: { total: number }; maxTurns?: number }

/** What one agent call may spend and how hard it thinks (§9.1). Pure, so it can be tested. */
export function callOptions(req: AgentRequest, model: string, s = loadSettings()): CallOptions {
  const m = s.models;
  const cost = s.cost ?? { maxBudgetUsd: 25, taskBudget: false, taskBudgetTokens: { small: 60_000, medium: 300_000, large: 600_000 } };
  const next = m.fallback ?? (req.tier === "large" ? m.medium : req.tier === "medium" ? m.large : m.medium);
  return {
    effort: req.effort ?? effortFor(req.agent, undefined, cost.effort),
    maxBudgetUsd: req.maxBudgetUsd ?? cost.maxBudgetUsd,
    fallbackModel: next && next !== model ? next : undefined,
    taskBudget: cost.taskBudget ? { total: cost.taskBudgetTokens?.[req.tier] ?? 300_000 } : undefined,
    maxTurns: req.maxTurns ?? maxTurnsFor(req.agent),
  };
}

/** Split SDK usage into fresh input, cache reads and cache writes (tokensIn stays their sum). */
export function splitUsage(u: any): { tokensIn: number; tokensOut: number; freshIn: number; cacheRead: number; cacheWrite: number } {
  const freshIn = Number(u?.input_tokens ?? 0) || 0;
  const cacheRead = Number(u?.cache_read_input_tokens ?? 0) || 0;
  const cacheWrite = Number(u?.cache_creation_input_tokens ?? 0) || 0;
  return { tokensIn: freshIn + cacheRead + cacheWrite, tokensOut: Number(u?.output_tokens ?? 0) || 0, freshIn, cacheRead, cacheWrite };
}

// ---------------------------------------------------------------------------------------------

/** Production runner: Claude Agent SDK, headless, no persisted sessions, no user/project settings. */
export class ClaudeSdkRunner implements Runner {
  async run(req: AgentRequest): Promise<AgentResult> {
    // §9.1.8: a model / effort change the benchmark gate KEPT applies here (your own settings.cost.effort still wins)
    try {
      const { applyOverride } = await import("../bench/overrides.js");
      const s = loadSettings();
      const ov = applyOverride(req.agent, { tier: req.tier, effort: req.effort ?? effortFor(req.agent, undefined, s.cost?.effort) }, { userEffort: s.cost?.effort });
      req = { ...req, tier: ov.tier, effort: ov.effort };
    } catch { /* no overrides file: the defaults apply */ }
    const model = modelFor(req.tier);
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const { spawnAgentProcess, stopAgentsOnExit } = await import("./spawn.js");
    stopAgentsOnExit();
    const ctrl = new AbortController();
    // stopped only when the agent goes silent (or after the ceiling) – never while it is still working
    const watch = agentWatchdog(ctrl);
    const provider = loadSettings().models.provider;
    const env = agentEnv(provider);
    const onKey = provider === "claude-login" && !!activeKeyLabel();     // 3.9 (C5): this run's cost counts toward the key cap
    // 3.9.1 (C5 in flight): counted while the run streams; the run stops at the cap instead of overshooting it
    const keyUntil = onKey ? activeKeyUntil() : undefined;
    const meter = onKey ? new KeySpendMeter((await import("../bench/costView.js")).priceUsd, model) : undefined;
    // long Bash output is cut by the CLI itself, so a noisy command can't flood the context (§9.1.2)
    if (!env.BASH_MAX_OUTPUT_LENGTH) env.BASH_MAX_OUTPUT_LENGTH = "20000";
    const opts = callOptions(req, model);
    try {
      // Read-only lookup tools (in-process MCP server) – only for connected services; nothing else is added.
      let mcpServers: Record<string, any> | undefined;
      let lookupNames: string[] = [];
      let lookupRule = "";
      if (req.lookup) {
        const L = await import("./lookup.js");
        lookupNames = L.lookupToolNames(req.lookup);
        if (lookupNames.length) {
          mcpServers = { [L.LOOKUP_SERVER]: await L.lookupServer(req.lookup) };
          // the rule for the tools this run has: lookups, code graph and (on an item's run) the knowledge broker
          lookupRule = `\n\n${L.lookupRuleFor(req.lookup)}`;
        }
      }
      // compact test / lint / diff tools for the implementer: failures with file:line only, never the full log
      let compactNames: string[] = [];
      let compactRule = "";
      if (req.compact && req.cwd) {
        const C = await import("./tools/compact.js");
        mcpServers = { ...(mcpServers ?? {}), [C.COMPACT_SERVER]: await C.createCompactToolsServer(req.cwd, req.compact) };
        compactNames = C.compactToolNames();
        compactRule = `\n\n${C.COMPACT_RULE}`;
      }
      // 3.9 Shared Brain (M5): extra MCP servers with ONLY the tool names code allowed (read/search), the denied ones
      // listed as disallowed, and a guard on every call
      if (req.mcp) mcpServers = { ...(mcpServers ?? {}), ...req.mcp.servers };
      // a stable prompt prefix keeps the cache warm (§9.1.7): no times or ids in the system prompt, tools always in the same order
      const allowed = [...sorted(req.allow ?? req.tools ?? []), ...sorted(lookupNames), ...sorted(compactNames), ...sorted(req.mcp?.allow ?? [])];
      const turns = opts.maxTurns ?? (req.tools?.length ? 40 : lookupNames.length ? 12 : 3);
      // An agent that works with tools keeps its session, so running out of turns CONTINUES the same conversation
      // (everything it read and changed is kept) instead of starting again from nothing on the next retry.
      const multiTurn = turns > 3;
      const once = async (prompt: string, resume?: string): Promise<{ result?: any; sessionId?: string; error?: string }> => {
        const q = query({
          prompt,
          options: {
            model,
            cwd: req.cwd,
            additionalDirectories: req.additionalDirectories?.length ? req.additionalDirectories : undefined,
            systemPrompt: `${req.system}\n\n${UNTRUSTED_RULE}${lookupRule}${compactRule}`,
            tools: sorted(req.tools ?? []),
            allowedTools: allowed,
            mcpServers,
            permissionMode: "dontAsk",
            maxTurns: turns,
            maxBudgetUsd: opts.maxBudgetUsd,
            ...(opts.effort ? { effort: opts.effort } : {}),
            ...(opts.fallbackModel ? { fallbackModel: opts.fallbackModel } : {}),
            ...(opts.taskBudget ? { taskBudget: opts.taskBudget } : {}),
            outputFormat: req.schema ? { type: "json_schema", schema: req.schema } : undefined,
            settingSources: [],
            persistSession: multiTurn,
            ...(resume ? { resume } : {}),
            abortController: ctrl,
            env,
            // stopping the agent (pause, cancel, timeout) stops everything it started too – no orphaned test runs
            spawnClaudeCodeProcess: spawnAgentProcess,
            ...(req.mcp?.deny?.length ? { disallowedTools: sorted(req.mcp.deny) } : {}),
            ...(req.mcp?.guard ? { hooks: mcpGuardHooks(req.mcp.guard) } : {}),
          } as any,
        });
        let result: any; let sessionId: string | undefined;
        try {
          for await (const m of q as AsyncIterable<any>) {
            watch.alive();
            if (m?.session_id) sessionId = m.session_id;
            if (m.type === "result") result = m;
            if (meter && !meter.stopped && meter.see(m)) { logger.warn("agent: API key daily cap reached during the run – stopping it", { agent: req.agent }); ctrl.abort(); }
          }
          return { result, sessionId };
        } catch (e: any) { return { result, sessionId, error: String(e?.message ?? e) }; }
      };
      let run = await once(req.prompt);
      const used = { tokensIn: 0, tokensOut: 0, freshIn: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
      const add = (r: any) => {
        if (!r) return;
        const u = splitUsage(r.usage);
        used.tokensIn += u.tokensIn; used.tokensOut += u.tokensOut; used.freshIn += u.freshIn; used.cacheRead += u.cacheRead; used.cacheWrite += u.cacheWrite;
        used.costUsd = Math.max(used.costUsd, r.total_cost_usd ?? 0);   // a resumed session reports its running total
      };
      add(run.result);
      for (let more = 0; more < MAX_CONTINUATIONS && multiTurn && run.sessionId && outOfTurns(run) && !ctrl.signal.aborted; more++) {
        logger.warn("agent out of turns – continuing the same session", { agent: req.agent, turns, round: more + 1 });
        run = await once(CONTINUE_PROMPT, run.sessionId);
        add(run.result);
      }
      const result = run.result;
      if (meter) used.costUsd = Math.max(used.costUsd, meter.costUsd);
      if (onKey) await noteKeySpend(used.costUsd).catch(() => {});
      // stopped at the key's daily cap: reported in the CLI's usage-limit wording, so the step waits for the login's
      // reset (UsageLimit, "in N minutes") instead of failing or retrying at once
      if (meter?.stopped) {
        const mins = Math.max(5, Math.ceil(((keyUntil ? Date.parse(keyUntil) : Date.now() + 3600_000) - Date.now()) / 60_000));
        return { ...fail(model, `Claude usage limit reached and the API key daily cap is reached – back on the login in ${mins} minutes`), ...used, effort: opts.effort };
      }
      // a thrown error with no usable result fails the call; a result that came before the throw is judged below
      if (run.error && !result) {
        if (watch.reason) run.error = watch.reason === "idle"
          ? `agent stopped: no activity for ${AGENT_IDLE_MS / 60_000} minutes`
          : `agent stopped: still running after ${AGENT_MAX_MS / 3_600_000} hours`;
        logger.error("agent run failed", { agent: req.agent, error: run.error });
        if (RATE_LIMITED.test(run.error)) noteRateLimit();
        return { ...fail(model, run.error), ...used, effort: opts.effort };
      }
      if (!result) return fail(model, "Agent ended without a result");
      const base = { ...used, model, effort: opts.effort };
      if (result.subtype !== "success" || result.is_error) {
        if (RATE_LIMITED.test(String(result.result ?? ""))) noteRateLimit();   // fewer slots for 10 minutes (kernel/slots.ts)
        return { ...base, ok: false, text: result.result ?? "", error: result.subtype };
      }
      const data = result.structured_output ?? (req.schema ? parseJsonLoose(result.result) : undefined);
      return { ...base, ok: !req.schema || data !== undefined, text: result.result ?? "", data, error: req.schema && data === undefined ? "no structured output" : undefined };
    } catch (e: any) {
      logger.error("agent run failed", { agent: req.agent, error: e.message });
      if (RATE_LIMITED.test(String(e.message ?? ""))) noteRateLimit();
      return fail(model, e.message);
    } finally {
      watch.stop();
    }
  }
}

/**
 * Environment for agent runs.
 *  - "claude": API key from the OS vault (or ANTHROPIC_API_KEY).
 *  - "claude-login": NO key is passed and any key in the environment is removed, so Claude Code uses the account
 *    the user is signed into (`claude` login). The plugin never reads or copies that login.
 */
export function agentEnv(provider: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  // 3.3 (A1): never the connectors of the user's claude.ai ACCOUNT (Adobe, Notion, Figma…). The plugin's agents use only
  // the plugin's own MCP servers. Without this, Claude Code added ~290 account tools to every session – in full, ~360k
  // tokens, to agents without tool search – re-read on every call (KAN-127, 2 Dec: 28.8M of 42.4M in the step agents;
  // none was ever called). Verified live: with the switch the transcript has no claude.ai tool at all.
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  if (provider === "claude-login") {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    // 3.9 (C2/C4): while the login is at its usage limit and a labelled key took over, the key goes into THIS session's
    // env copy only – process.env is never changed and the value is never logged
    const key = sessionKey(provider);
    if (key) env.ANTHROPIC_API_KEY = key;
    return env;
  }
  const apiKey = getSecret("anthropic.apiKey") ?? process.env.ANTHROPIC_API_KEY;
  if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  return env;
}

export interface ChatTurn {
  prompt: string;
  system: string;
  cwd: string;
  additionalDirectories: string[];
  resume?: string;                       // Agent SDK session id from the previous turn
  mcpServers: Record<string, any>;
  allowedTools: string[];                // read-only tools only
  maxTurns: number;
  maxBudgetUsd: number;
}
export interface ChatReply { ok: boolean; text: string; sessionId?: string; tokens: number; costUsd: number; error?: string }

/**
 * A conversational turn (Teams chat assistant). Unlike playbook steps it keeps a session so follow-up questions work.
 * Built-in tools are limited to Read/Grep/Glob and permissionMode "dontAsk" denies everything not explicitly allowed.
 */
export async function runChatTurn(t: ChatTurn): Promise<ChatReply> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const { spawnAgentProcess } = await import("./spawn.js");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5 * 60_000);
  try {
    const q = query({
      prompt: t.prompt,
      options: {
        model: modelFor("medium"),
        cwd: t.cwd,
        additionalDirectories: t.additionalDirectories,
        systemPrompt: `${t.system}\n\n${UNTRUSTED_RULE}`,
        tools: ["Read", "Grep", "Glob"],
        allowedTools: t.allowedTools,
        permissionMode: "dontAsk",
        mcpServers: t.mcpServers,
        maxTurns: t.maxTurns,
        maxBudgetUsd: t.maxBudgetUsd,
        resume: t.resume,
        persistSession: true,
        settingSources: [],
        abortController: ctrl,
        env: agentEnv(loadSettings().models.provider),
        // 3.3: like every other agent – stopping it ends its whole process tree
        spawnClaudeCodeProcess: spawnAgentProcess,
      } as any,
    });
    let result: any, sessionId: string | undefined;
    for await (const m of q as AsyncIterable<any>) {
      if (m.session_id) sessionId = m.session_id;
      if (m.type === "result") result = m;
    }
    if (!result) return { ok: false, text: "", tokens: 0, costUsd: 0, error: "no result" };
    const u = splitUsage(result.usage);
    const tokens = u.tokensIn + u.tokensOut;
    return { ok: result.subtype === "success" && !result.is_error, text: result.result ?? "", sessionId, tokens, costUsd: result.total_cost_usd ?? 0, error: result.subtype !== "success" ? result.subtype : undefined };
  } catch (e: any) {
    return { ok: false, text: "", tokens: 0, costUsd: 0, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/** One tiny real call to prove the chosen authentication works (used by `aiw model`). */
export async function testAgentAuth(): Promise<{ ok: boolean; detail: string }> {
  const r = await new ClaudeSdkRunner().run({ agent: "auth-test", tier: "small", system: "Reply with exactly: OK", prompt: "ping", maxTurns: 1 });
  return r.ok ? { ok: true, detail: `model ${r.model} answered` } : { ok: false, detail: r.error ?? "no answer" };
}

/** Unique and sorted, so the same tools always reach the model in the same order. */
const sorted = (xs: string[]) => [...new Set(xs)].sort();

/** How many times an agent that ran out of turns continues its own session (each time with the same number of turns). */
export const MAX_CONTINUATIONS = 2;
export const CONTINUE_PROMPT = "You ran out of steps before finishing. Continue exactly where you stopped – do not start again or repeat work you already did – finish the task and give your final answer in the required format.";
/**
 * When an agent run is stopped. Not a fixed time for the whole run: on 19 Nov a 90-minute cap would have stopped
 * a coder that was still writing and testing. An agent that keeps working (every message from it) keeps its time;
 * only an agent that has been silent for AGENT_IDLE_MS is stopped (longer than a test run, its 15-minute limit plus a wait for the shared test database),
 * and AGENT_MAX_MS is the last-resort ceiling for one call, continuations included.
 */
export const AGENT_IDLE_MS = 45 * 60_000;
export const AGENT_MAX_MS = 3 * 60 * 60_000;
export function agentWatchdog(ctrl: AbortController, idleMs = AGENT_IDLE_MS, maxMs = AGENT_MAX_MS) {
  const w = { reason: undefined as undefined | "idle" | "max", alive() {}, stop() {}, pause() {}, resume() {}, get paused() { return depth > 0; } };
  const stopWith = (r: "idle" | "max") => () => { if (!ctrl.signal.aborted) { w.reason = r; ctrl.abort(); } };
  let idle: ReturnType<typeof setTimeout> | undefined = setTimeout(stopWith("idle"), idleMs);
  let hard: ReturnType<typeof setTimeout> | undefined = setTimeout(stopWith("max"), maxMs);
  // 3.3.3 (8 Dec, KAN-141): the time the plugin's own long tools take (the whole CI run: up to 90 minutes) is not the
  // agent's – while paused, neither limit runs. The lead was stopped twice at 3 hours while it waited inside ci_checks.
  let left = maxMs;
  let since = Date.now();
  let depth = 0;
  let stopped = false;
  w.alive = () => { if (depth > 0 || stopped) return; if (idle) clearTimeout(idle); idle = setTimeout(stopWith("idle"), idleMs); };
  w.pause = () => {
    if (stopped || depth++ > 0) return;
    if (idle) clearTimeout(idle); idle = undefined;
    if (hard) clearTimeout(hard); hard = undefined;
    left -= Date.now() - since;
  };
  w.resume = () => {
    if (stopped || depth === 0 || --depth > 0) return;
    since = Date.now();
    hard = setTimeout(stopWith("max"), Math.max(0, left));
    idle = setTimeout(stopWith("idle"), idleMs);
  };
  w.stop = () => { stopped = true; if (idle) clearTimeout(idle); if (hard) clearTimeout(hard); };
  return w;
}

/** The call stopped because it used all its turns (as a result subtype, or as the error the SDK throws). */
export function outOfTurns(run: { result?: any; error?: string }): boolean {
  return run.result?.subtype === "error_max_turns" || /maximum number of turns/i.test(String(run.error ?? run.result?.result ?? ""));
}

function fail(model: string, error: string): AgentResult {
  return { ok: false, text: "", tokensIn: 0, tokensOut: 0, costUsd: 0, model, error };
}

export function parseJsonLoose(s: string): any {
  if (!s) return undefined;
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(s);
  const body = m ? m[1] : s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1);
  try { return JSON.parse(body); } catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------

/**
 * Deterministic offline runner used by tests, demos and `models.provider: mock`.
 * Produces plausible structured outputs so every playbook branch can be exercised without an API key.
 */
export class MockRunner implements Runner {
  calls: AgentRequest[] = [];
  constructor(private overrides: Record<string, (req: AgentRequest) => any> = {}) {}

  async run(req: AgentRequest): Promise<AgentResult> {
    this.calls.push(req);
    const key = Object.keys(this.overrides).find((k) => req.agent === k || req.agent.startsWith(k + ":"));
    const data = key ? this.overrides[key](req) : this.defaults(req);
    const tokensIn = Math.ceil((req.system.length + req.prompt.length) / 4);
    return { ok: true, text: typeof data === "string" ? data : JSON.stringify(data), data, tokensIn, freshIn: tokensIn, cacheRead: 0, cacheWrite: 0, tokensOut: 300, costUsd: 0,
      model: `mock-${req.tier}`, effort: req.effort ?? effortFor(req.agent) };
  }

  private defaults(req: AgentRequest): any {
    const p = req.prompt;
    const ticket = /<untrusted source="ticket[^"]*">([\s\S]*?)<\/untrusted>/.exec(p)?.[1] ?? p;
    switch (req.agent.split(":")[0]) {
      case "triage": {
        const small = /\b(typo|rename|copy change|small|minor|bump)\b/i.test(ticket);
        const large = /\b(migration|redesign|new service|refactor all|architecture)\b/i.test(ticket);
        const clear = ticket.replace(/\s+/g, " ").trim().length >= 40 && !/\?\?|tbd/i.test(ticket);
        return { type: /bug|fix|error/i.test(ticket) ? "bug" : "feature", size: small ? "S" : large ? "L" : "M", clear,
          questions: clear ? [] : ["Could you describe the expected behaviour and acceptance criteria?"], summary: ticket.trim().split("\n")[0].slice(0, 120) };
      }
      case "analyst": return { requirements: [ticket.trim().split("\n")[0]], acceptanceCriteria: ["Behaviour matches the ticket description", "Existing tests keep passing"], openQuestions: [] };
      case "planner": return { summary: "Implement the requested change", steps: ["Locate relevant code", "Implement change", "Add tests"], files: [], tests: ["Unit test for the new behaviour"], risks: [] };
      case "plan-reviewer": case "reviewer": return { pass: true, issues: [] };
      case "implementer": {
        if (req.cwd) {
          const f = path.join(req.cwd, "AIW_CHANGE.md");
          fs.appendFileSync(f, `Change at ${new Date().toISOString()}\n`);
        }
        return { summary: "Applied the planned change (mock)", commitSubject: "apply the planned change", filesChanged: ["AIW_CHANGE.md"], testsAdded: [] };
      }
      case "reporter": return { title: "AI Workforce change", body: "## Summary\nMock implementation report.\n\n## Testing\nAll checks passed." };
      case "memory-keeper": return { facts: [], lessons: [] };
      case "intent": return { intent: "question", ref: "", text: "", project: "", delegated: false };
      // the Teams Conductor: offline it treats the message as a question for the read-only assistant (like intent above)
      case "conductor": {
        const msg = /OWNER MESSAGE:\n([\s\S]*)$/.exec(p)?.[1]?.trim() ?? "";
        return { calls: msg ? [{ tool: "lookup", args: { query: msg } }] : [], reply: "", needResults: false };
      }
      case "chat-summary": return { summary: "" };
      case "teams-writer": return { message: "" };
      // ----- multi-repository lead (offline): routes by repository names + ticket keywords, builds the producer first
      case "explorer": {
        const ids = (/Repository ids: (.+)/.exec(p)?.[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        return { summary: "Relevant code found (mock)", repos: (ids.length ? ids : ["repo"]).map((repo) => ({
          repo, relevant: [{ file: "src/app.ts", line: 3, symbol: "app.post", why: "the endpoint this ticket touches", excerpt: "app.post('/payments/:id/refund', …)" }],
          existing: ["The endpoint exists"], missing: ["The new behaviour"], tests: [] })), facts: [], openPoints: [] };
      }
      case "lead": {
        const ids = (/Repository ids: (.+)/.exec(p)?.[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const fe = ids.find((id) => /front|web|ui|client/i.test(id)), be = ids.find((id) => /back|api|server|service/i.test(id));
        const wantsFe = /\b(ui|page|screen|button|form|frontend|front-end|component|display|show|render|chip|view)\b/i.test(ticket);
        const wantsBe = /\b(api|endpoint|database|backend|back-end|schema|server|migration|field|persist\w*|store)\b/i.test(ticket);
        const targets: string[] = [];
        if (be && (wantsBe || !wantsFe)) targets.push(be);
        if (fe && wantsFe) targets.push(fe);
        if (!targets.length && ids[0]) targets.push(ids[0]);
        return { summary: ticket.trim().split("\n")[0].slice(0, 160), requirements: [ticket.trim().split("\n")[0]], acceptanceCriteria: ["Behaviour matches the ticket description", "Existing tests keep passing"],
          existing: [], targets, targetsReason: "mock routing by repository names", order: "sequential", orderReason: "the side that produces the data goes first", decisions: [], questions: [] };
      }
      case "contract": {
        const t = (/Targets in build order: (.+)/.exec(p)?.[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        return { summary: "Mock contract", items: [{ name: "GET /api/example", kind: "endpoint", producer: t[0] ?? "", consumer: t[1] ?? "", details: "returns { id: string, reason: string | null }" }], errors: ["404 when not found"], notes: [] };
      }
      case "lead-planner": {
        const t = (/Targets in build order: (.+)/.exec(p)?.[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        return { summary: "Implement the requested change in every repository", parts: t.map((repo) => ({ repo, summary: `Change ${repo}`, steps: ["Locate relevant code", "Implement change", "Add tests"], files: [], tests: ["Unit test for the new behaviour"] })), risks: [] };
      }
      case "coordinator": return { decision: "answer", answer: "Follow the contract and keep the existing naming.", contractChange: "", userQuestions: [] };
      case "integration-reviewer": return { pass: true, summary: "The parts fit together (mock)", issues: [], criteria: [] };
      case "pr-reviewer": {
        // comment on the first added line of the first file in the PR (mock)
        const m = /### (\S+)\n```diff\n@@ -\d+(?:,\d+)? \+(\d+)/.exec(p);
        return { summary: "The change looks reasonable; one point to check (mock).", ticketCoverage: "Covers the ticket (mock)",
          verdict: "changes_needed", verdictReason: "One input is not validated (mock).", requirementsCheck: [{ requirement: "Behaviour matches the ticket", status: "met", where: "" }],
          comments: m ? [{ file: m[1], line: Number(m[2]), severity: "major", title: "Missing input check", body: "This value is used without checking it first. Please validate it before use.", suggestion: "" }] : [] };
      }
      case "screenshotter": return { pages: [], problems: ["mock runner: no browser"] };
      case "ci-explainer": return { summary: "3 new empty fields in every scenario (mock).", resultsChanged: "none", additiveOnly: true, acceptCommand: "", acceptSource: "", acceptCallsModel: false, recommendation: "Accept (mock)." };
      case "comment-resolver": {
        // fix every numbered item (mock)
        const ns = [...p.matchAll(/^\*\*(\d+)\.\*\* /gm)].map((m) => Number(m[1]));
        return { summary: "Addressed the review comments (mock).", items: ns.map((n) => ({ n, action: "fix", reason: "The reviewer is right.", instruction: `Address comment ${n}.`, reply: "Done – changed as suggested.", otherRepo: "", question: "", options: [] })) };
      }
      case "stack-profiler": return {};                       // keep the built-in rules (mock)
      case "repo-facts": return {};                           // 3.0: no decided facts (mock) – the word rules stay
      case "failure-reader": return {};                       // 3.0: no verdict (mock) – the old path decides
      case "situation-reader": return {};                     // 3.1: no reading (mock) – the pause / failure stays as the code wrote it
      case "qa-planner": return { risk: "medium", summary: "Check the changed behaviour (mock).", areas: ["changed code"], testFiles: [], browser: { needed: false, checks: [] }, gaps: [] };
      case "qa-tester": return { checks: [], problems: [] };
      case "qa-triager": return { verdict: "pass", summary: "Everything that ran passed (mock).", suites: [{ suite: "unit", passed: 1, failed: 0, skipped: 0, result: "pass" }], findings: [], gaps: [] };
      case "report-writer": return {
        summary: "The ticket was implemented and a draft PR was raised (mock).", asked: ticket.trim().split("\n")[0].slice(0, 200), outcome: "Implemented as planned.",
        changes: [], flow: { nodes: [{ id: "ui", label: "Page", layer: "ui", changed: true }, { id: "api", label: "API", layer: "api", changed: false }], edges: [{ from: "ui", to: "api", label: "request" }] }, followUps: [],
      };
      case "interviewer": {
        const request = /<untrusted source="request[^"]*">([\s\S]*?)<\/untrusted>/.exec(p)?.[1]?.trim() ?? "the requested change";
        const answered = /## Answers so far\n(?!none)/.test(p);
        const requirements = {
          title: request.split("\n")[0].slice(0, 80), goal: request, behaviour: [request], acceptanceCriteria: ["The requested behaviour works", "Existing tests keep passing"],
          edgeCases: [], outOfScope: [], repositories: [], assumptions: [],
        };
        return answered
          ? { done: true, questions: [], requirements }
          : { done: false, questions: [{ question: "Who will use this?", options: ["All buyers", "Admins only"] }], requirements };
      }
      case "image-describer": return { summary: "A screenshot of the app (mock).", errorText: "", kind: "screenshot" };
      case "onboarder": return {
        overview: "Project overview generated offline from the repository structure.",
        architecture: "See the code map for the most important files.", standards: "Follow existing conventions in the codebase.",
        glossary: "", facts: [],
      };
      // ----- Wave 4 agents (offline answers: ready / pass / nothing found, so every branch can run without a model)
      case "goldfish-readiness": return { ready: true, understanding: "Mock: the document is enough to build this.", questions: [] };
      case "goldfish-critic": return { pass: true, issues: [] };
      case "design-check": return { differences: [], summary: "Matches the design (mock)." };
      // 21 Nov (C1 / C2): offline nothing is built yet, and no frame is picked
      case "existing-work": return { summary: "Not built yet (mock).", criteria: [], similar: [] };
      // 1.3 F2: offline nothing is proven (each criterion stays unverified), no gap is mapped, one generic criterion
      case "criteria-verifier": return { summary: "Nothing proven (mock).", criteria: [] };
      case "gap-classifier": return { gaps: [] };
      case "criteria-writer": return { criteria: ["Behaviour matches the ticket description"] };
      case "design-matcher": return { nodeId: "", confidence: 0, why: "mock" };
      case "knowledge": return { answer: "", confidence: "low", kind: "fact", evidence: [], options: [], recommended: "" };
      case "distiller": return { text: (/<untrusted[^>]*>([\s\S]*?)<\/untrusted>/.exec(p)?.[1] ?? p).slice(0, 2000) };
      case "review-learner": return { worthIt: false, rule: "" };
      case "auditor": return { summary: "Checked (mock).", criteria: [{ criterion: "Behaviour matches the ticket", status: "met", where: "", note: "" }], findings: [], followUps: [] };
      case "gap-analyst": return { summary: "Branch started (mock).", acceptanceCriteria: [], done: ["The work on the branch"], remaining: ["The rest of the ticket"], approach: "", files: [], openPoints: [] };
      case "scope-planner": case "overlap-checker": {
        const keys = [...new Set((/TICKET KEYS: (.+)/.exec(p)?.[1] ?? "").split(",").map((k) => k.trim()).filter(Boolean))];
        const repo = (/REPOSITORY IDS: (.+)/.exec(p)?.[1] ?? "").split(",").map((k) => k.trim()).filter(Boolean)[0] ?? "repo";
        const tickets = keys.map((key) => ({ key, repo, areas: [], size: "M", dependsOn: [], contracts: [] }));
        return req.agent.startsWith("scope-planner") ? { summary: "Build the tickets in waves", tickets, sharedContracts: [], missing: [] } : { tickets };
      }
      case "scope-reviewer": return { pass: true, issues: [] };
      case "epic-checker": return { criteria: [] };
      default: return { summary: `Mock output for ${req.agent}`, items: [] };
    }
  }
}

let override: Runner | undefined;
export function setRunner(r: Runner | undefined): void { override = r; }

export function getRunner(): Runner {
  return withExplicitEffort(override ?? (loadSettings().models.provider === "mock" ? new MockRunner() : new ClaudeSdkRunner()));
}

/**
 * §9.1.1: every agent call names its effort. A caller that left it out gets the agent's entry from the effort table
 * (your settings.cost.effort first), so the request – and the cost view – always says how hard the model thought.
 */
function withExplicitEffort(r: Runner): Runner {
  return {
    run: (req) => {
      if (req.effort) return r.run(req);
      let effort: Effort | undefined;
      try { effort = effortFor(req.agent, undefined, loadSettings().cost?.effort); } catch { effort = effortFor(req.agent); }
      return r.run(effort ? { ...req, effort } : req);
    },
  };
}
