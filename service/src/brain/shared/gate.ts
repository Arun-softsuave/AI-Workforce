/**
 * 3.9.4 (B3): the runtime bypass counter of the knowledge gateway (dependency-free, so every reader can call it).
 * brain/shared/knowledge.ts runs each read inside gateRead(); a knowledge reader (activeFacts, lessonsBlock, rules,
 * answers, team notes) called OUTSIDE the gateway counts a bypass and logs it once per caller name (debug).
 */
let depth = 0;
const bypasses = new Map<string, number>();
const logged = new Set<string>();
let logFn: ((msg: string, meta: Record<string, unknown>) => void) | undefined;

export function setBypassLogger(f?: (msg: string, meta: Record<string, unknown>) => void): void { logFn = f; }
export function inGateway(): boolean { return depth > 0; }

/** Run a read through the gateway (synchronous readers). */
export function gateRead<T>(fn: () => T): T { depth++; try { return fn(); } finally { depth--; } }

/** Called by every knowledge reader: counts a read that did not come through the gateway. */
export function noteRead(reader: string): void {
  if (depth > 0) return;
  bypasses.set(reader, (bypasses.get(reader) ?? 0) + 1);
  if (!logged.has(reader)) { logged.add(reader); try { logFn?.("knowledge read outside the brain gateway", { reader }); } catch { /* never breaks a read */ } }
}

export function bypassCounts(): Record<string, number> { return Object.fromEntries(bypasses); }
export function resetBypassCounts(): void { bypasses.clear(); logged.clear(); }
