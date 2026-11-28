import { voteBlocks, voteFallbackText } from "./blocks";
import { slackApi } from "./slack";

export const QUESTION_MAX_LENGTH = 280;

export function truncateQuestion(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= QUESTION_MAX_LENGTH) return trimmed;
  return `${trimmed.slice(0, QUESTION_MAX_LENGTH - 3)}...`;
}

export interface PostedPoll {
  channel: string;
  /** ts of the hot take message. */
  ts: string;
  /** ts of the threaded reply holding the buttons. */
  voteTs: string;
  question: string;
}

/**
 * Posts the take as the bot (so it reads anonymously), then posts the vote
 * buttons as a reply in its thread.
 *
 * Throws with the Slack error name on failure so the caller can log something
 * actionable instead of a silent no-op.
 */
export async function postHotTakePoll(
  botToken: string,
  channelId: string,
  question: string,
): Promise<PostedPoll> {
  const text = truncateQuestion(question);

  const take = await slackApi("chat.postMessage", botToken, {
    channel: channelId,
    text: `Hot take: ${text}`,
    blocks: JSON.stringify([
      {
        type: "section",
        text: { type: "mrkdwn", text: `:fire: *Hot take:* ${text}` },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "Vote in the thread 👇" }],
      },
    ]),
    unfurl_links: "false",
    unfurl_media: "false",
  });

  const ts = take.ts;
  if (typeof ts !== "string") {
    throw new Error("chat.postMessage returned no ts");
  }

  const tally = { up: 0, down: 0 };
  const vote = await slackApi("chat.postMessage", botToken, {
    channel: channelId,
    thread_ts: ts,
    text: voteFallbackText(tally),
    blocks: JSON.stringify(voteBlocks(ts, tally)),
    unfurl_links: "false",
    unfurl_media: "false",
  });

  const voteTs = vote.ts;
  if (typeof voteTs !== "string") {
    throw new Error("chat.postMessage (vote reply) returned no ts");
  }

  return { channel: channelId, ts, voteTs, question: text };
}
