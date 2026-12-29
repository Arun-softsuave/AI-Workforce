import fs from "node:fs";
import path from "node:path";
import { paths } from "./paths.js";
import { getSecret, setSecret, deleteSecret, type SecretName } from "./secrets.js";
import { loadSettings, v39On, v39Num } from "./config.js";

/**
 * 3.9 Phase C – model access without stopping.
 *  - C1 labelled Anthropic API keys: the VALUES live only in the OS credential vault (secrets.ts, entry
 *    "anthropic.key.<label>"); this module's state file keeps only the labels, never a value.
 *  - C2 when the Claude login hits its usage limit, steps carry on with a labelled key until the reset, then go back.
 *  - C5 a daily spend cap for the key (alert at 80%, back to pausing at 100%).
 * The vault and the notifier are injectable so tests never touch the real vault or Teams.
 */
export interface KeyVault { get(name: SecretName): string | undefined; set(name: SecretName, value: string): void; del(name: SecretName): void }
const realVault: KeyVault = { get: getSecret, set: setSecret, del: deleteSecret };
let vault: KeyVault = realVault;
type Notifier = (title: string, body: string, dedupe: string) => Promise<void> | void;
const realNotifier: Notifier = async (title, body, dedupe) => {
  const { notify } = await import("../notify/router.js");
  await notify({ kind: "info", title, body, dedupeKey: dedupe }).catch(() => {});
};
let notifier: Notifier = realNotifier;
export function setModelAccessDeps(d: { vault?: KeyVault; notify?: Notifier }): void {
  vault = d.vault ?? realVault; notifier = d.notify ?? realNotifier;
}

export const LEGACY_LABEL = "default";                    // the key stored by `aiw model --provider claude --key-stdin`
const LABEL = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
const secretOf = (label: string): SecretName => (label === LEGACY_LABEL ? "anthropic.apiKey" : `anthropic.key.${label}`);

export interface Switch { at: string; from: string; to: string; reason: string }
interface State {
  labels: string[];
  active?: { label: string; since: string; until: string; reason: string };
  switches: Switch[];
  spend: Record<string, number>;                          // UTC day -> USD spent on keys while switched
  alerted: Record<string, number>;                        // UTC day -> highest alert sent (80 / 100)
}
const file = () => path.join(paths.home(), "model-access.json");
function load(): State {
  try {
    const s = JSON.parse(fs.readFileSync(file(), "utf8"));
    return { labels: s.labels ?? [], active: s.active, switches: s.switches ?? [], spend: s.spend ?? {}, alerted: s.alerted ?? {} };
  } catch { return { labels: [], switches: [], spend: {}, alerted: {} }; }
}
function save(s: State): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  s.switches = s.switches.slice(-50);
  const days = Object.keys(s.spend).sort().slice(-14);
  s.spend = Object.fromEntries(days.map((d) => [d, s.spend[d]]));
  s.alerted = Object.fromEntries(Object.entries(s.alerted).filter(([d]) => days.includes(d)));
  fs.writeFileSync(file(), JSON.stringify(s, null, 2));
}
const day = (now: Date) => now.toISOString().slice(0, 10);
const hhmm = (iso: string) => `${iso.slice(11, 16)} UTC`;

// ------------------------------------------------------------------ C1 labelled keys

export function validLabel(label: string): boolean { return LABEL.test(label) && label !== LEGACY_LABEL; }

export function addKey(label: string, key: string): void {
  if (!validLabel(label)) throw new Error(`Label must be letters, digits, . _ - (max 40) and not "${LEGACY_LABEL}".`);
  if (!key.trim()) throw new Error("Empty key.");
  vault.set(secretOf(label), key.trim());
  const s = load();
  if (!s.labels.includes(label)) s.labels.push(label);
  save(s);
}

/** Labels only – never a value. The legacy single key shows as "default". */
export function listKeys(): string[] {
  const s = load();
  const out = s.labels.filter((l) => !!vault.get(secretOf(l)));
  if (vault.get("anthropic.apiKey")) out.push(LEGACY_LABEL);
  return out;
}

export function removeKey(label: string): boolean {
  const s = load();
  const had = s.labels.includes(label) || (label === LEGACY_LABEL && !!vault.get("anthropic.apiKey"));
  vault.del(secretOf(label));
  s.labels = s.labels.filter((l) => l !== label);
  if (s.active?.label === label) s.active = undefined;
  save(s);
  return had;
}

/** The first labelled key that has a value (labelled keys first, then the legacy key). */
function pickKey(): string | undefined { return listKeys()[0]; }
export function hasFallbackKey(): boolean { return !!pickKey(); }

// ------------------------------------------------------------------ settings

type S = { workflow?: { v39?: Record<string, unknown> } };
/** workflow.v39.limitFallback: "api-key" | "pause"; default "api-key" only when a key exists. */
export function limitFallback(s?: S): "api-key" | "pause" {
  let w = s?.workflow;
  if (!w) { try { w = loadSettings().workflow as any; } catch { w = undefined; } }
  if (!v39On("autoSwitch", s)) return "pause";
  const v = w?.v39?.limitFallback;
  if (v === "pause") return "pause";
  if (v === "api-key") return hasFallbackKey() ? "api-key" : "pause";
  return hasFallbackKey() ? "api-key" : "pause";
}
export function keyDailyCap(s?: S): number { return v39Num("keyDailyCapUsd", 20, s); }

// ------------------------------------------------------------------ C5 spend

export function spendToday(now = new Date()): number { return Math.round((load().spend[day(now)] ?? 0) * 100) / 100; }
export function capReached(now = new Date(), s?: S): boolean { return v39On("costGuard", s) && spendToday(now) >= keyDailyCap(s); }

/** Add the cost of a run made on a key; alert once at 80%, and at 100% go back to pausing until tomorrow or the reset. */
export async function noteKeySpend(usd: number, now = new Date(), s?: S): Promise<void> {
  if (!(usd > 0)) return;
  const st = load();
  const d = day(now);
  st.spend[d] = (st.spend[d] ?? 0) + usd;
  const cap = keyDailyCap(s);
  const pct = (st.spend[d] / cap) * 100;
  const sent = st.alerted[d] ?? 0;
  let msg: [string, string] | undefined;
  if (v39On("costGuard", s) && pct >= 100 && sent < 100) {
    st.alerted[d] = 100;
    if (st.active) { st.switches.push({ at: now.toISOString(), from: `api-key:${st.active.label}`, to: "claude-login", reason: "daily key cap reached" }); st.active = undefined; }
    msg = ["API key daily cap reached", `Spent $${st.spend[d].toFixed(2)} of $${cap} today. Work pauses until the Claude login resets or tomorrow.`];
  } else if (v39On("costGuard", s) && pct >= 80 && sent < 80) {
    st.alerted[d] = 80;
    msg = ["API key at 80% of today's cap", `Spent $${st.spend[d].toFixed(2)} of $${cap} today.`];
  }
  save(st);
  if (msg) await notifier(msg[0], msg[1], `keycap:${d}:${st.alerted[d]}`);
}

/**
 * 3.9.1 (C5 in flight): the cost of a run on a key, counted WHILE it streams – the cap was only checked when the run
 * ended, so one long session could overshoot it by its whole cost. Feed every SDK message to see(); it returns true
 * once today's recorded key spend plus this run's cost so far reaches the cap (the caller then stops the run).
 *  - assistant messages: priced from their usage (once per message id – the SDK repeats a message's usage per block),
 *  - result messages: their total_cost_usd (the authoritative running total) replaces the estimate when larger.
 */
export class KeySpendMeter {
  private est = 0;
  private total = 0;
  private seenIds = new Set<string>();
  stopped = false;
  private readonly base: number;
  constructor(private price: (model: string, usage: Record<string, number>) => number | undefined, private model: string, now = new Date(), private s?: S,
    /** 3.10: what a resumed session had already cost – its result messages report the running total */ private before = 0) {
    this.base = spendToday(now);
  }
  /** This run's cost so far (USD). */
  get costUsd(): number { return Math.max(this.est, this.total); }
  see(m: any): boolean {
    if (m?.type === "assistant" && m.message?.usage) {
      const id = String(m.message.id ?? m.uuid ?? "");
      if (!id || !this.seenIds.has(id)) {
        if (id) this.seenIds.add(id);
        this.est += this.price(String(m.message.model || this.model), m.message.usage) ?? 0;
      }
    }
    if (m?.type === "result" && typeof m.total_cost_usd === "number") this.total = Math.max(this.total, m.total_cost_usd - this.before);
    if (!this.stopped && v39On("costGuard", this.s) && this.base + this.costUsd >= keyDailyCap(this.s)) this.stopped = true;
    return this.stopped;
  }
}

/** When the key in use goes back to the login (its reset time), or undefined when no key is in use. */
export function activeKeyUntil(now = new Date()): string | undefined { return activeKeyLabel(now) ? load().active?.until : undefined; }

/** The cap is reached while a key is still in use (checked before a new run / turn): go back to the login now. */
export function endKeyForCap(now = new Date(), s?: S): boolean {
  if (!capReached(now, s)) return false;
  const st = load();
  if (!st.active) return false;
  st.switches.push({ at: now.toISOString(), from: `api-key:${st.active.label}`, to: "claude-login", reason: "daily key cap reached" });
  st.active = undefined;
  save(st);
  return true;
}

// ------------------------------------------------------------------ C2 auto-switch

/** The label in use instead of the login now, or undefined. Past the reset time it switches back (recorded, notified). */
export function activeKeyLabel(now = new Date()): string | undefined {
  const st = load();
  if (!st.active) return undefined;
  if (now.getTime() >= Date.parse(st.active.until) || !vault.get(secretOf(st.active.label))) {
    st.switches.push({ at: now.toISOString(), from: `api-key:${st.active.label}`, to: "claude-login", reason: "login limit reset" });
    st.active = undefined;
    save(st);
    void Promise.resolve(notifier("Back on Claude login", "The usage limit has reset.", `switch-back:${now.toISOString().slice(0, 13)}`)).catch(() => {});
    return undefined;
  }
  return st.active.label;
}

/**
 * The Claude login hit its usage limit (reset at resetAt). Switch to a key when limitFallback is "api-key", a key exists,
 * the cap is not reached and we are not already on a key. ok=false means: pause until the reset as before.
 */
export async function switchToKey(resetAt: string, now = new Date(), s?: S): Promise<{ ok: boolean; label?: string; why?: string }> {
  const provider = (() => { try { return loadSettings().models.provider; } catch { return "claude-login"; } })();
  if (provider !== "claude-login") return { ok: false, why: "not on the Claude login" };
  if (activeKeyLabel(now)) return { ok: false, why: "already on an API key" };
  if (limitFallback(s) !== "api-key") return { ok: false, why: "limitFallback is pause" };
  if (capReached(now, s)) return { ok: false, why: "daily key cap reached" };
  const label = pickKey();
  if (!label) return { ok: false, why: "no API key stored" };
  const st = load();
  st.active = { label, since: now.toISOString(), until: resetAt, reason: "login usage limit" };
  st.switches.push({ at: now.toISOString(), from: "claude-login", to: `api-key:${label}`, reason: "login usage limit" });
  save(st);
  await notifier("Switched to API key", `Claude login hit its limit. Carrying on with key "${label}" until ${hhmm(resetAt)}.`, `switch:${resetAt}`);
  return { ok: true, label };
}

/** C4: the key value for ONE session's env when switched (never set globally, never logged). */
export function sessionKey(provider: string, now = new Date()): string | undefined {
  if (provider !== "claude-login" || !v39On("keyEnv")) return undefined;
  const l = activeKeyLabel(now);
  return l ? vault.get(secretOf(l)) : undefined;
}

export function recentSwitches(n = 5): Switch[] { return load().switches.slice(-n); }

// ------------------------------------------------------------------ C3 view

export interface ModelView { provider: string; current: string; resetAt?: string; keys: string[]; spendTodayUsd: number; capUsd: number; limitFallback: string }
export function modelView(now = new Date(), s?: S): ModelView {
  const provider = (() => { try { return loadSettings().models.provider; } catch { return "unknown"; } })();
  const label = activeKeyLabel(now);
  const st = load();
  return { provider, current: label ? `api-key:${label}` : provider, resetAt: label ? st.active?.until : undefined,
    keys: listKeys(), spendTodayUsd: spendToday(now), capUsd: keyDailyCap(s), limitFallback: limitFallback(s) };
}
export function modelViewText(now = new Date()): string {
  const v = modelView(now);
  return [
    `Model: ${v.current === v.provider ? v.provider : `${v.current} (login limited until ${hhmm(v.resetAt!)})`}`,
    `Keys: ${v.keys.length ? v.keys.join(", ") : "none"} · on limit: ${v.limitFallback}`,
    `Key spend today: $${v.spendTodayUsd.toFixed(2)} of $${v.capUsd}`,
  ].join("\n");
}
