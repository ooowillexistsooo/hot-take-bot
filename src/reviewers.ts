/**
 * The people who read a take before it goes out, and where that happens.
 *
 * The list comes from two sources, in order:
 *
 *   1. the `config:reviewers` KV key, written from Slack with
 *      `/hottake-reviewers add|remove`
 *   2. the REVIEWERS var in wrangler.toml, used as the starting list
 *
 * An empty list turns the review gate off completely: takes post straight away,
 * which is how the bot behaved before review existed. No list, no blockage.
 *
 * Where the cards land is a third setting, `config:review_channel`: a channel id
 * keeps the whole queue in one private channel, empty means DM each reviewer.
 */
import type { ReviewStore } from "./review";

const REVIEWERS_KEY = "config:reviewers";

/** `<@U0123ABCD>` or `<@U0123ABCD|name>`: Slack wraps mentions like that. */
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
/** A pasted id. Slack ids start with U (user) or W (single-channel guest). */
const BARE_ID = /^[UW][A-Z0-9]{6,}$/;

export function splitIds(csv: string | undefined): string[] {
  if (!csv) return [];
  return csv
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

/**
 * Pulls ids out of what someone typed after `add` / `remove`.
 *
 * Mentions are unwrapped, pasted ids are kept, and anything else comes back in
 * `unknown` so the command can say which word it could not use instead of
 * silently dropping a person from the list.
 */
export function parseReviewerInput(text: string): { ids: string[]; unknown: string[] } {
  const ids = [...text.matchAll(MENTION)].map((match) => match[1]);
  const rest = text.replace(MENTION, " ").split(/[\s,]+/).filter((token) => token.length > 0);

  const unknown: string[] = [];
  for (const token of rest) {
    if (BARE_ID.test(token)) ids.push(token);
    else unknown.push(token);
  }

  return { ids: [...new Set(ids)], unknown };
}

export async function getReviewers(
  store: ReviewStore | undefined,
  envList: string | undefined,
): Promise<string[]> {
  if (store) {
    try {
      const stored = await store.get(REVIEWERS_KEY);
      if (stored !== null) return splitIds(stored);
    } catch (error) {
      // A broken KV read should not take the bot down with it: fall back to the
      // var, which is the list the deploy shipped with.
      console.error("could not read the reviewer list from KV", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return splitIds(envList);
}

export async function saveReviewers(store: ReviewStore, ids: string[]): Promise<void> {
  await store.put(REVIEWERS_KEY, ids.join(","));
}

export function mentionList(ids: string[]): string {
  return ids.map((id) => `<@${id}>`).join(", ");
}

const REVIEW_CHANNEL_KEY = "config:review_channel";

/**
 * Where a pending take waits.
 *
 * A channel id means every card goes to that one channel, which is how you keep
 * the queue in a private channel instead of scattered across DMs. Nothing set
 * means DMs, one card per reviewer, which is what the gate did first.
 *
 * A stored empty string is a real answer: it means "DMs", and it wins over the
 * var so `/hottake-reviewers channel off` cannot be undone by a redeploy.
 */
export async function getReviewChannel(
  store: ReviewStore | undefined,
  envChannel: string | undefined,
): Promise<string | undefined> {
  if (store) {
    try {
      const stored = await store.get(REVIEW_CHANNEL_KEY);
      if (stored !== null) {
        const id = stored.trim();
        return id.length > 0 ? id : undefined;
      }
    } catch (error) {
      console.error("could not read the review channel from KV", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const id = (envChannel ?? "").trim();
  return id.length > 0 ? id : undefined;
}

/** Empty string turns channel review back off, so cards go to DMs again. */
export async function saveReviewChannel(store: ReviewStore, channelId: string): Promise<void> {
  await store.put(REVIEW_CHANNEL_KEY, channelId.trim());
}
