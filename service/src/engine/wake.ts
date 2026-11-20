import { db } from "../core/db.js";
import { logger } from "../core/log.js";

/**
 * B5 (21 Nov): event wake for overlap waits. A ticket that waits for another one changing the same files used to poll
 * every 10 minutes (measured: ~80 "later" rows for one ticket, and up to 10 minutes lost after the other one was
 * done). Now the waiting job / item remembers which item it waits on (data.waitsOnItem); when that item opens its PR,
 * reaches PART_READY / DONE / CANCELLED / FAILED / MERGED, or finishes a build job, the waiting ones are put back at
 * once and the scheduler is kicked. retryAt stays as the fallback (60 minutes).
 */

/** Item states after which an item that waited on this one should look again. */
export const WAKE_STATES = new Set(["PR_OPEN", "PART_READY", "DONE", "CANCELLED", "FAILED", "MERGED"]);

/** Clear the retry time of every queued job and item that waits on `itemId`; kicks the scheduler when any. Never throws. */
export function wakeWaitersOf(itemId: string, opts: { kick?: boolean } = {}): number {
  let n = 0;
  try {
    n += Number(db().prepare("UPDATE jobs SET data=json_set(data,'$.retryAt',NULL) WHERE state='queued' AND json_extract(data,'$.waitsOnItem')=? AND json_extract(data,'$.retryAt') IS NOT NULL").run(itemId).changes);
    n += Number(db().prepare("UPDATE tasks SET data=json_set(data,'$.retryAt',NULL) WHERE state='QUEUED' AND json_extract(data,'$.waitsOnItem')=? AND json_extract(data,'$.retryAt') IS NOT NULL").run(itemId).changes);
  } catch (e: any) { logger.warn("waking waiting work failed", { item: itemId, error: e?.message }); return 0; }
  if (n && opts.kick !== false) {
    setImmediate(() => { void import("./engine.js").then((E) => E.tick()).catch(() => {}); });
  }
  return n;
}
