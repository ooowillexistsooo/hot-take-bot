import { pollBlocks, pollFallbackText } from "./blocks";
import { slackApi } from "./slack";
import { emptyTally } from "./votes";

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

  return { channel: channelId, ts, threadTs, question: text };
}
