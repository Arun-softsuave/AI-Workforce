/**
 * 3.9.3 (G1): the tiny, dependency-free hook the local knowledge writers (Handbook, lessons, rules, decisions, docs,
 * profile, conventions) call to also save to the project's shared brain. The work runs in the background (never blocks
 * or breaks the local write); tests and the migration wait for it with flushShared(). While the local files are being
 * refreshed FROM the shared brain (materialize), the hooks are muted so nothing loops back.
 */
const pending = new Set<Promise<unknown>>();
let muted = 0;

export function shareMuted(): boolean { return muted > 0; }

/** Run fn with the write-through hooks muted (refreshing local files from the shared brain). */
export function withoutShare<T>(fn: () => T): T { muted++; try { return fn(); } finally { muted--; } }

/** Start a background share (no-op while muted). Errors are swallowed: the brain client keeps an outbox. */
export function fireShare(fn: () => Promise<unknown>): void {
  if (muted > 0 || process.env.AIW_SHARE_OFF === "1") return;
  const p: Promise<unknown> = Promise.resolve().then(fn).catch(() => undefined).finally(() => pending.delete(p));
  pending.add(p);
}

/** Wait until every background share started so far (and those they start) has finished. */
export async function flushShared(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}
