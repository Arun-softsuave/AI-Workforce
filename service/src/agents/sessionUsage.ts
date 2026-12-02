import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 3.2 (Step 0): the TRUE token use of a Claude-led session – the lead AND every helper – read from the transcripts Claude
 * Code writes (~/.claude/projects/<folder>/<session>.jsonl and <session>/subagents/agent-*.jsonl).
 *
 * Why: the SDK's `result.usage` covers the lead's own turns only. On KAN-127 the plugin recorded 8.49M tokens while the
 * transcripts show ~155M read (719 calls): the background helpers' calls and a crashed turn were never counted. Every
 * later efficiency change is judged by this number, so it has to be the real one.
 *
 * One API call is written as several transcript lines with the same message id (one per content block) – each id is
 * counted once.
 */

export interface AgentUsage {
  /** "lead" or the helper's type (backend-dev, reviewer …) or its file id */
  agent: string;
  file: string;
  model: string;
  calls: number;
  freshIn: number;
  cacheRead: number;
  cacheWrite: number;
  out: number;
  /** input tokens of the biggest call (the context size at its peak) */
  peakContext: number;
  /** input tokens of the latest call (the context size now) */
  lastContext: number;
}

export interface SessionUsage {
  agents: AgentUsage[];
  calls: number;
  freshIn: number;
  cacheRead: number;
  cacheWrite: number;
  out: number;
  /** every input-side token (fresh + cache read + cache write) – what the model actually read */
  tokensIn: number;
  peakContext: number;
}

const EMPTY = (): Omit<AgentUsage, "agent" | "file"> => ({ model: "", calls: 0, freshIn: 0, cacheRead: 0, cacheWrite: 0, out: 0, peakContext: 0, lastContext: 0 });

/** Usage of one transcript file (whole file, deduped by message id). */
export function fileUsage(file: string, agent = "lead"): AgentUsage {
  const r: AgentUsage = { agent, file, ...EMPTY() };
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return r; }
  const seen = new Map<string, any>();
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line.includes("\"usage\"")) continue;
    let j: any; try { j = JSON.parse(line); } catch { continue; }
    if (j?.type !== "assistant" || !j.message?.usage) continue;
    const id = String(j.message.id ?? j.uuid ?? `n${n++}`);
    // the LAST line of a message carries its final usage
    seen.set(id, { usage: j.message.usage, model: j.message.model });
  }
  for (const { usage: u, model } of seen.values()) {
    const fresh = Number(u.input_tokens ?? 0) || 0, cr = Number(u.cache_read_input_tokens ?? 0) || 0, cw = Number(u.cache_creation_input_tokens ?? 0) || 0;
    const ctx = fresh + cr + cw;
    r.calls++; r.freshIn += fresh; r.cacheRead += cr; r.cacheWrite += cw; r.out += Number(u.output_tokens ?? 0) || 0;
    if (ctx > r.peakContext) r.peakContext = ctx;
    r.lastContext = ctx;
    if (model) r.model = String(model);
  }
  return r;
}

/** The helper's type from its meta file (agent-<id>.meta.json → agentType), else the file id. */
function helperName(file: string): string {
  try {
    const meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
    if (meta?.agentType) return String(meta.agentType);
  } catch { /* no meta */ }
  return path.basename(file, ".jsonl");
}

/** Where a session's transcripts are: the lead's file and every helper's file. */
export function sessionFiles(sessionId: string, cwd?: string, root = path.join(os.homedir(), ".claude", "projects")): { lead?: string; helpers: string[] } {
  const dirs: string[] = [];
  if (cwd) dirs.push(path.join(root, cwd.replace(/[^A-Za-z0-9]/g, "-")));
  try { for (const d of fs.readdirSync(root)) dirs.push(path.join(root, d)); } catch { /* no projects folder */ }
  for (const d of dirs) {
    const lead = path.join(d, `${sessionId}.jsonl`);
    if (!fs.existsSync(lead)) continue;
    const helpers: string[] = [];
    const sub = path.join(d, sessionId, "subagents");
    try { for (const f of fs.readdirSync(sub)) if (f.endsWith(".jsonl")) helpers.push(path.join(sub, f)); } catch { /* none */ }
    return { lead, helpers: helpers.sort() };
  }
  return { helpers: [] };
}

/** Sum of a list of agents. */
export function totalOf(agents: AgentUsage[]): SessionUsage {
  const t: SessionUsage = { agents, calls: 0, freshIn: 0, cacheRead: 0, cacheWrite: 0, out: 0, tokensIn: 0, peakContext: 0 };
  for (const a of agents) {
    t.calls += a.calls; t.freshIn += a.freshIn; t.cacheRead += a.cacheRead; t.cacheWrite += a.cacheWrite; t.out += a.out;
    if (a.peakContext > t.peakContext) t.peakContext = a.peakContext;
  }
  t.tokensIn = t.freshIn + t.cacheRead + t.cacheWrite;
  return t;
}

/** The whole session: the lead and every helper. Empty (zeros) when the transcripts are not found. */
export function sessionUsage(sessionId: string, cwd?: string, root?: string): SessionUsage {
  const f = sessionFiles(sessionId, cwd, root);
  const agents: AgentUsage[] = [];
  if (f.lead) agents.push(fileUsage(f.lead, "lead"));
  for (const h of f.helpers) agents.push(fileUsage(h, helperName(h)));
  return totalOf(agents);
}

/** What changed between two readings of the same session (the usage of one run). Never negative. */
export function usageDelta(before: SessionUsage | undefined, after: SessionUsage): SessionUsage {
  if (!before) return after;
  const key = (a: AgentUsage) => a.file;
  const prev = new Map(before.agents.map((a) => [key(a), a]));
  const agents = after.agents.map((a) => {
    const p = prev.get(key(a));
    if (!p) return a;
    return { ...a, calls: Math.max(0, a.calls - p.calls), freshIn: Math.max(0, a.freshIn - p.freshIn), cacheRead: Math.max(0, a.cacheRead - p.cacheRead),
      cacheWrite: Math.max(0, a.cacheWrite - p.cacheWrite), out: Math.max(0, a.out - p.out) };
  });
  return totalOf(agents);
}

/**
 * The context size a helper has right now (input tokens of its latest call), read from the tail of its transcript – cheap
 * enough for a PreToolUse hook. 0 when unknown.
 */
export function currentContext(file: string): number {
  let tail = "";
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, 200_000);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    tail = buf.toString("utf8");
  } catch { return 0; }
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes("\"usage\"")) continue;
    let j: any; try { j = JSON.parse(lines[i]); } catch { continue; }
    const u = j?.type === "assistant" ? j.message?.usage : undefined;
    if (!u) continue;
    return (Number(u.input_tokens ?? 0) || 0) + (Number(u.cache_read_input_tokens ?? 0) || 0) + (Number(u.cache_creation_input_tokens ?? 0) || 0);
  }
  return 0;
}

/** "155.3M read in 719 calls (peak 481k)" */
export function usageLine(u: Pick<SessionUsage, "tokensIn" | "calls" | "peakContext">): string {
  const m = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
  return `${m(u.tokensIn)} read in ${u.calls} call${u.calls === 1 ? "" : "s"} (peak context ${m(u.peakContext)})`;
}
