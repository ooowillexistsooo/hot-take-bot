/**
 * Reading a take back out of a message that is already posted.
 *
 * The hall of fame only takes takes that exist as messages: a nomination is a
 * link, never a retyped take, so the hall can point at where the take actually
 * lives and so nobody can put words in someone else's mouth by paraphrasing.
 *
 * Two shapes count as a posted take:
 *
 *   hot take: <words>        anything a person typed, anonymous or not
 *   Hot take: <words> - upvote: 1, mid: 0, downvote: 2
 *                            the poll the bot posts, which is what an
 *                            anonymous /hottake submission goes out as
 *
 * Anything else is not a take as far as this file is concerned, which is what
 * /hottake-admin vote exists for: an admin can put a vote on it by hand.
 */
import { slackApi } from "./slack";

export interface MessageRef {
  channel: string;
  ts: string;
}

/** How a message was recognised, or null when it was not. */
export type TakeKind = "hot-take" | "poll";

export interface PostedMessage {
  channel: string;
  ts: string;
  /** The message as it sits in the channel, markup and all. */
  text: string;
  /** The take with its prefix stripped, or null when it is not a take. */
  take: string | null;
  kind: TakeKind | null;
  /** Polls are always the bot's. A plain `hot take:` can be too. */
  fromBot: boolean;
}

/** Someone typing a take by hand, which is how the non-anonymous ones arrive. */
const HOT_TAKE = /^\s*hot\s+take\s*:\s*([\s\S]+?)\s*$/i;

/**
 * The bot's own poll message: take, then counts, then maybe "voting closed".
 * Mirrors pollFallbackText in blocks.ts, which is what Slack shows for it.
 */
const POLL_MESSAGE =
  /^\s*hot take:\s*([\s\S]+?)\s+-\s+upvote: \d+,\s*mid: \d+,\s*downvote: \d+(?:\s+-\s*voting closed)?\s*$/i;

export function takeFromText(text: string): { take: string; kind: TakeKind } | null {
  const poll = POLL_MESSAGE.exec(text);
  if (poll?.[1]) return { take: poll[1].trim(), kind: "poll" };

  const typed = HOT_TAKE.exec(text);
  if (typed?.[1]) return { take: typed[1].trim(), kind: "hot-take" };

  return null;
}

interface HistoryMessage {
  text?: unknown;
  ts?: unknown;
  bot_id?: unknown;
  subtype?: unknown;
}

/**
 * Reads one message. Throws with whatever Slack said, because "I couldn't read
 * that" on its own leaves an admin guessing whether the link is wrong or the
 * bot is missing a scope.
 */
export async function readMessage(botToken: string, ref: MessageRef): Promise<PostedMessage> {
  const result = await slackApi("conversations.history", botToken, {
    channel: ref.channel,
    latest: ref.ts,
    oldest: ref.ts,
    inclusive: "true",
    limit: "1",
  });

  const messages = Array.isArray(result.messages) ? (result.messages as HistoryMessage[]) : [];
  const message = messages.find((candidate) => typeof candidate.text === "string");
  if (!message) {
    throw new Error("that message is not there any more, or the bot cannot read its channel");
  }

  const text = String(message.text);
  const recognised = takeFromText(text);
  return {
    channel: ref.channel,
    ts: typeof message.ts === "string" ? message.ts : ref.ts,
    text,
    take: recognised?.take ?? null,
    kind: recognised?.kind ?? null,
    fromBot: typeof message.bot_id === "string" || message.subtype === "bot_message",
  };
}

/**
 * Finds the poll the bot already put under a message, if any, so an admin
 * cannot end up with two vote buttons on one take. Reply order is oldest
 * first, and the message itself is the first entry.
 */
export async function findPollReply(
  botToken: string,
  ref: MessageRef,
): Promise<{ ts: string; take: string } | null> {
  const result = await slackApi("conversations.replies", botToken, {
    channel: ref.channel,
    ts: ref.ts,
    limit: "100",
  });

  const replies = Array.isArray(result.messages) ? (result.messages as HistoryMessage[]) : [];
  for (const reply of replies) {
    if (typeof reply.text !== "string") continue;
    const recognised = takeFromText(reply.text);
    if (recognised?.kind !== "poll") continue;
    return { ts: typeof reply.ts === "string" ? reply.ts : "", take: recognised.take };
  }

  return null;
}
