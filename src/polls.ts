import { slackApi } from "./slack";

export const QUESTION_MAX_LENGTH = 280;

/**
 * Reactions are the poll. They need no Interactivity route and no
 * /slack/interactions handler: two reactions.add calls on the posted message.
 * The names are Slack emoji names (no colons) and must exist in the workspace.
 */
export const POLL_REACTIONS = ["thumbsup", "thumbsdown"] as const;

export function truncateQuestion(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= QUESTION_MAX_LENGTH) return trimmed;
  return `${trimmed.slice(0, QUESTION_MAX_LENGTH - 3)}...`;
}

export interface PostedPoll {
  channel: string;
  ts: string;
  question: string;
}

/**
 * Posts the take as the bot (so it reads anonymously) and seeds the two vote
 * reactions. Throws with the Slack error name on failure so the caller can log
 * something actionable instead of a silent no-op.
 */
export async function postHotTakePoll(
  botToken: string,
  channelId: string,
  question: string,
): Promise<PostedPoll> {
  const text = truncateQuestion(question);

  const message = await slackApi("chat.postMessage", botToken, {
    channel: channelId,
    text: `Hot take: ${text}\nReact :${POLL_REACTIONS[0]}: to agree, :${POLL_REACTIONS[1]}: to disagree.`,
    blocks: JSON.stringify([
      {
        type: "section",
        text: { type: "mrkdwn", text: `:fire: *Hot take:* ${text}` },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `React :${POLL_REACTIONS[0]}: to agree, :${POLL_REACTIONS[1]}: to disagree.`,
          },
        ],
      },
    ]),
    unfurl_links: "false",
    unfurl_media: "false",
  });

  const ts = message.ts;
  if (typeof ts !== "string") {
    throw new Error("chat.postMessage returned no ts");
  }

  // Seeding the reactions is best-effort: the message is already up and people
  // can add the emoji by hand, so one failed seed should not fail the poll.
  for (const name of POLL_REACTIONS) {
    try {
      await slackApi("reactions.add", botToken, {
        channel: channelId,
        timestamp: ts,
        name,
      });
    } catch (error) {
      console.error("reactions.add seed failed", name, error);
    }
  }

  return { channel: channelId, ts, question: text };
}
