import { pollBlocks, pollFallbackText } from "./blocks";
import { slackApi } from "./slack";
import { emptyTally, resetVotes, tallyVotes, type VoteStore } from "./votes";

export const QUESTION_MAX_LENGTH = 280;

export function truncateQuestion(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= QUESTION_MAX_LENGTH) return trimmed;
  return `${trimmed.slice(0, QUESTION_MAX_LENGTH - 3)}...`;
}

export interface PostedPoll {
  channel: string;
  /** ts of the bot's reply: it holds the take, the counts and the buttons. */
  ts: string;
  /** ts of the message the bot replied to, when the take came from a message. */
  threadTs?: string;
  question: string;
}

export interface TrackedPoll {
  channel: string;
  ts: string;
  question: string;
  closed: boolean;
  createdAt: number;
}

export interface ChannelAnchor {
  text: string;
  ts?: string;
  previousTs?: string[];
}

const POLL_PREFIX = "poll:";
const ANCHOR_PREFIX = "config:anchor:";
const anchorQueues = new Map<string, Promise<void>>();

function serializeAnchorUpdate(channel: string, operation: () => Promise<void>): Promise<void> {
  const previous = anchorQueues.get(channel) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  anchorQueues.set(channel, current);
  const clear = () => {
    if (anchorQueues.get(channel) === current) anchorQueues.delete(channel);
  };
  void current.then(clear, clear);
  return current;
}

function pollKey(channel: string, ts: string): string {
  return `${POLL_PREFIX}${channel}:${ts}`;
}

function anchorKey(channel: string): string {
  return `${ANCHOR_PREFIX}${channel}`;
}

function parseTrackedPoll(raw: string, channel: string, ts: string): TrackedPoll {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (
    parsed.channel !== channel ||
    parsed.ts !== ts ||
    typeof parsed.question !== "string" ||
    (parsed.closed !== true && parsed.closed !== false)
  ) {
    throw new Error("stored poll record is invalid");
  }
  return {
    channel,
    ts,
    question: parsed.question,
    closed: parsed.closed,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
  };
}

export async function getTrackedPoll(
  store: VoteStore | undefined,
  channel: string,
  ts: string,
): Promise<TrackedPoll | null> {
  if (!store) return null;
  const raw = await store.get(pollKey(channel, ts));
  return raw === null ? null : parseTrackedPoll(raw, channel, ts);
}

async function saveTrackedPoll(store: VoteStore, poll: TrackedPoll): Promise<void> {
  await store.put(pollKey(poll.channel, poll.ts), JSON.stringify(poll));
}

export async function setPollClosed(
  store: VoteStore,
  poll: TrackedPoll,
  closed: boolean,
): Promise<TrackedPoll> {
  const updated = { ...poll, closed };
  await saveTrackedPoll(store, updated);
  return updated;
}

export async function listTrackedPolls(
  store: VoteStore,
  channel: string,
  limit: number,
): Promise<TrackedPoll[]> {
  const prefix = `${POLL_PREFIX}${channel}:`;
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(cursor ? { prefix, cursor } : { prefix });
    keys.push(...page.keys.map(({ name }) => name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const polls = await Promise.all(
    keys.map(async (key) => {
      const ts = key.slice(prefix.length);
      const raw = await store.get(key);
      return raw === null ? null : parseTrackedPoll(raw, channel, ts);
    }),
  );
  return polls
    .filter((poll): poll is TrackedPoll => poll !== null)
    .sort(
      (left, right) =>
        right.createdAt - left.createdAt || right.ts.localeCompare(left.ts),
    )
    .slice(0, limit);
}

export async function deletePollData(
  store: VoteStore,
  poll: TrackedPoll,
): Promise<void> {
  await resetVotes(store, poll.channel, poll.ts);
  await store.delete(pollKey(poll.channel, poll.ts));
}

export async function refreshTrackedPoll(
  botToken: string,
  store: VoteStore,
  poll: TrackedPoll,
): Promise<void> {
  const tally = await tallyVotes(store, poll.channel, poll.ts);
  await slackApi("chat.update", botToken, {
    channel: poll.channel,
    ts: poll.ts,
    text: pollFallbackText(poll.question, tally, poll.closed),
    blocks: JSON.stringify(pollBlocks(poll.question, tally, poll.ts, poll.closed)),
  });
}

export async function getChannelAnchor(
  store: VoteStore | undefined,
  channel: string,
): Promise<ChannelAnchor | null> {
  if (!store) return null;
  const raw = await store.get(anchorKey(channel));
  if (raw === null) return null;

  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed.text !== "string" || parsed.text.trim().length === 0) {
    throw new Error("stored channel anchor is invalid");
  }
  return {
    text: parsed.text,
    ts: typeof parsed.ts === "string" ? parsed.ts : undefined,
    previousTs: Array.isArray(parsed.previousTs)
      ? parsed.previousTs.filter((ts): ts is string => typeof ts === "string")
      : [],
  };
}

export async function saveChannelAnchor(
  store: VoteStore,
  channel: string,
  anchor: ChannelAnchor,
): Promise<void> {
  await store.put(anchorKey(channel), JSON.stringify(anchor));
}

export async function clearChannelAnchor(
  store: VoteStore,
  channel: string,
): Promise<void> {
  await store.delete(anchorKey(channel));
}

function isSlackError(error: unknown, code: string): boolean {
  return error instanceof Error && error.message.includes(`: ${code}`);
}

async function unpinAndDeleteAnchor(
  botToken: string,
  channel: string,
  ts: string,
): Promise<void> {
  try {
    await slackApi("pins.remove", botToken, { channel, timestamp: ts });
  } catch (error) {
    if (!isSlackError(error, "no_pin") && !isSlackError(error, "message_not_found")) throw error;
  }

  try {
    await slackApi("chat.delete", botToken, { channel, ts });
  } catch (error) {
    if (!isSlackError(error, "message_not_found")) throw error;
  }
}

async function cleanPreviousAnchors(
  store: VoteStore,
  botToken: string,
  channel: string,
  anchor: ChannelAnchor,
): Promise<void> {
  const pending = [...new Set(anchor.previousTs ?? [])];
  const remaining: string[] = [];
  for (const ts of pending) {
    try {
      await unpinAndDeleteAnchor(botToken, channel, ts);
    } catch (error) {
      remaining.push(ts);
      console.error("could not remove a previous channel anchor", {
        channel,
        messageTs: ts,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await saveChannelAnchor(store, channel, {
    ...anchor,
    previousTs: remaining,
  });
  if (remaining.length > 0) {
    throw new Error(`could not remove ${remaining.length} previous anchor message(s)`);
  }
}

async function rotateChannelAnchor(
  store: VoteStore,
  botToken: string,
  channel: string,
  text: string,
  current: ChannelAnchor,
): Promise<void> {
  const posted = await slackApi("chat.postMessage", botToken, {
    channel,
    text,
    mrkdwn: "false",
    unfurl_links: "false",
    unfurl_media: "false",
  });
  if (typeof posted.ts !== "string") throw new Error("chat.postMessage returned no anchor ts");

  try {
    await slackApi("pins.add", botToken, { channel, timestamp: posted.ts });
  } catch (error) {
    try {
      await slackApi("chat.delete", botToken, { channel, ts: posted.ts });
    } catch (cleanupError) {
      console.error("could not remove an unpinned replacement anchor", {
        channel,
        messageTs: posted.ts,
        message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    throw error;
  }

  const previousTs = [
    ...new Set([...(current.previousTs ?? []), ...(current.ts ? [current.ts] : [])]),
  ].filter((ts) => ts !== posted.ts);
  const next = { text, ts: posted.ts, previousTs };
  try {
    await saveChannelAnchor(store, channel, next);
  } catch (error) {
    try {
      await unpinAndDeleteAnchor(botToken, channel, posted.ts);
    } catch (cleanupError) {
      console.error("could not roll back an unrecorded channel anchor", {
        channel,
        messageTs: posted.ts,
        message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    throw error;
  }

  await cleanPreviousAnchors(store, botToken, channel, next);
}

export async function replaceChannelAnchor(
  store: VoteStore,
  botToken: string,
  channel: string,
  text: string,
): Promise<void> {
  await serializeAnchorUpdate(channel, async () => {
    const current = (await getChannelAnchor(store, channel)) ?? { text };
    await rotateChannelAnchor(store, botToken, channel, text, current);
  });
}

export async function refreshChannelAnchor(
  store: VoteStore,
  botToken: string,
  channel: string,
): Promise<void> {
  await serializeAnchorUpdate(channel, async () => {
    const current = await getChannelAnchor(store, channel);
    if (current) await rotateChannelAnchor(store, botToken, channel, current.text, current);
  });
}

export async function removeChannelAnchor(
  store: VoteStore,
  botToken: string,
  channel: string,
): Promise<void> {
  await serializeAnchorUpdate(channel, async () => {
    const current = await getChannelAnchor(store, channel);
    if (!current) return;

    const currentTs = current.ts;
    const pending = [
      ...new Set([...(current.previousTs ?? []), ...(current.ts ? [current.ts] : [])]),
    ];
    const remaining: string[] = [];
    for (const ts of pending) {
      try {
        await unpinAndDeleteAnchor(botToken, channel, ts);
      } catch (error) {
        remaining.push(ts);
        console.error("could not remove channel anchor", {
          channel,
          messageTs: ts,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (remaining.length > 0) {
      await saveChannelAnchor(store, channel, {
        ...current,
        ts: currentTs && remaining.includes(currentTs) ? currentTs : undefined,
        previousTs: remaining.filter((ts) => ts !== currentTs || currentTs === undefined),
      });
      throw new Error(`could not remove ${remaining.length} pinned anchor message(s)`);
    }
    await clearChannelAnchor(store, channel);
  });
}

/**
 * Replies in the thread of the message that asked for the take, with the take,
 * the counts and the vote buttons in one message. Replying keeps the channel
 * readable: the original message is already there, so a second top level copy
 * of the same words is just noise.
 *
 * With no threadTs (the /hottake command, which has no source message) the poll
 * goes out as its own message instead.
 *
 * Throws with the Slack error name on failure so the caller can log something
 * actionable instead of a silent no-op.
 */
export async function postHotTakePoll(
  botToken: string,
  channelId: string,
  question: string,
  threadTs?: string,
  store?: VoteStore,
  refreshAnchor = true,
): Promise<PostedPoll> {
  const text = truncateQuestion(question);
  const tally = emptyTally();

  const body: Record<string, string> = {
    channel: channelId,
    text: pollFallbackText(text, tally),
    blocks: JSON.stringify(pollBlocks(text, tally)),
    unfurl_links: "false",
    unfurl_media: "false",
  };
  if (threadTs) body.thread_ts = threadTs;

  const posted = await slackApi("chat.postMessage", botToken, body);

  const ts = posted.ts;
  if (typeof ts !== "string") {
    throw new Error("chat.postMessage returned no ts");
  }

  const poll = { channel: channelId, ts, threadTs, question: text };
  if (store) {
    try {
      await saveTrackedPoll(store, {
        channel: channelId,
        ts,
        question: text,
        closed: false,
        createdAt: Date.now(),
      });
    } catch (error) {
      console.error("could not save poll record", {
        channel: channelId,
        messageTs: ts,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (refreshAnchor) {
      try {
        await refreshChannelAnchor(store, botToken, channelId);
      } catch (error) {
        console.error("could not refresh channel anchor after poll", {
          channel: channelId,
          messageTs: ts,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return poll;
}
