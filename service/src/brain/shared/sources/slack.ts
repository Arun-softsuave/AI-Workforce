/**
 * 3.9 Shared Brain (M4): Slack channels chosen for the project (brain.slackChannels), read by CODE through the Slack
 * connector's bot token. Only read methods can be called (READ_METHODS); posting is impossible from here.
 */
import { getSecret } from "../../../core/secrets.js";
import { brainOf } from "../backend.js";
import type { SourceAdapter, SourceItem } from "./types.js";

export const READ_METHODS = new Set(["conversations.history", "conversations.replies", "conversations.info", "users.info"]);

export async function slackRead(method: string, params: Record<string, string>, f: typeof fetch = fetch, token = getSecret("slack.botToken")): Promise<any> {
  if (!READ_METHODS.has(method)) throw new Error(`refused: ${method} is not a read method`);
  if (!token) throw new Error("Slack is not connected");
  const r = await f(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${token}` } });
  const j: any = await r.json();
  if (!j.ok) throw new Error(`Slack ${method}: ${j.error}`);
  return j;
}

let fetcher: typeof fetch | undefined;
/** For tests: replace fetch. */
export function setSlackFetch(f?: typeof fetch): void { fetcher = f; }

/** 3.9.7: can this channel be read? Undefined when it can, else Slack's reason in plain words (checked once, when it is chosen). */
export async function slackProblem(channel: string): Promise<string | undefined> {
  if (!getSecret("slack.botToken")) return "Slack is not connected yet: aiw connect slack (it needs a bot token, usually approved by a workspace admin)";
  try { await slackRead("conversations.history", { channel, limit: "1" }, fetcher ?? fetch); return undefined; }
  catch (e: any) {
    const m = String(e?.message ?? e);
    return /not_in_channel/.test(m) ? "the bot is not in this channel – invite it there (/invite @<bot name>)" : /channel_not_found/.test(m) ? "Slack does not know this channel id, or the bot may not see it (private channel: invite the bot)"
      : /missing_scope/.test(m) ? "the bot may not read messages – add the channels:history permission (groups:history for private channels)" : m;
  }
}

export const slackSource: SourceAdapter = {
  id: "slack", kind: "slack",
  enabled: (projectId) => !brainOf(projectId).chatsPaused && (brainOf(projectId).slackChannels ?? []).length > 0,
  async listNew(projectId, since) {
    const chans = brainOf(projectId).slackChannels ?? [];
    const cur: Record<string, string> = since ? JSON.parse(since) : {};
    const items: SourceItem[] = [];
    const names = new Map<string, string>();
    for (const ch of chans) {
      const oldest = cur[ch] ?? String(Date.now() / 1000 - 3 * 86400);       // first run: the last 3 days
      const r = await slackRead("conversations.history", { channel: ch, oldest, limit: "200" }, fetcher ?? fetch);
      const msgs = (r.messages ?? []).filter((m: any) => m.type === "message" && !m.subtype && m.text).sort((a: any, b: any) => Number(a.ts) - Number(b.ts));
      for (const m of msgs) {
        let who = m.user ?? "";
        if (who && !names.has(who)) { try { const u = await slackRead("users.info", { user: who }, fetcher ?? fetch); names.set(who, u.user?.real_name ?? u.user?.name ?? who); } catch { names.set(who, who); } }
        who = names.get(who) ?? who;
        items.push({ id: `${ch}:${m.ts}`, text: String(m.text).slice(0, 4000), said_by: who, said_at: new Date(Number(m.ts) * 1000).toISOString(), source_ref: `slack:${ch}:${m.ts}`, where: `Slack channel ${ch}` });
        cur[ch] = m.ts;
      }
    }
    return { items, cursor: JSON.stringify(cur) };
  },
};
