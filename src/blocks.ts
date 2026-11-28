import type { VoteChoice, VoteTally } from "./votes";

/**
 * Workspace emoji names (no colons). These must exist in the Slack workspace:
 * Hack Club has :upvote: and :downvote: as custom emoji.
 *
 * They render in mrkdwn text, NOT inside button labels: Slack only draws emoji
 * images in message text, so button labels stay as words.
 */
export const VOTE_EMOJI: Record<VoteChoice, string> = {
  up: "upvote",
  down: "downvote",
};

export const ACTION_UP = "hottake_up";
export const ACTION_DOWN = "hottake_down";

/**
 * What a button carries. The take text travels with the button so a click can
 * repaint the whole message (take + counts + buttons) without fetching it back
 * from Slack. The take ts comes from the clicked message itself, so it does not
 * have to be known before the message is posted.
 */
export interface VoteValue {
  takeTs?: string;
  question?: string;
}

const VALUE_VERSION = "v2";

export function encodeVoteValue(value: VoteValue): string {
  return `${VALUE_VERSION}|${JSON.stringify({ t: value.takeTs, q: value.question })}`;
}

export function decodeVoteValue(value: string | undefined): VoteValue | null {
  if (!value) return null;
  const separator = value.indexOf("|");
  if (separator === -1) return null;
  if (value.slice(0, separator) !== VALUE_VERSION) return null;

  try {
    const parsed = JSON.parse(value.slice(separator + 1)) as { t?: unknown; q?: unknown };
    return {
      takeTs: typeof parsed.t === "string" && parsed.t.length > 0 ? parsed.t : undefined,
      question: typeof parsed.q === "string" && parsed.q.length > 0 ? parsed.q : undefined,
    };
  } catch {
    return null;
  }
}

export function countBlocks(tally: VoteTally): unknown {
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `:${VOTE_EMOJI.up}: *${tally.up}*    :${VOTE_EMOJI.down}: *${tally.down}*`,
    },
  };
}

export function actionBlocks(value: VoteValue): unknown {
  return {
    type: "actions",
    block_id: "hottake_vote",
    elements: [
      {
        type: "button",
        action_id: ACTION_UP,
        text: { type: "plain_text", text: "Upvote" },
        style: "primary",
        value: encodeVoteValue(value),
      },
      {
        type: "button",
        action_id: ACTION_DOWN,
        text: { type: "plain_text", text: "Downvote" },
        style: "danger",
        value: encodeVoteValue(value),
      },
    ],
  };
}

/**
 * The whole bot message: the take, then the running counts and the buttons.
 * One message, so there is nothing to keep in sync and chat.update repaints it
 * in place.
 */
export function pollBlocks(question: string, tally: VoteTally, takeTs?: string): unknown[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:fire: *Hot take:* ${question}` },
    },
    { type: "divider" },
    countBlocks(tally),
    actionBlocks({ takeTs, question }),
  ];
}

/** Notification preview / screen readers, and the fallback chat.update text. */
export function pollFallbackText(question: string, tally: VoteTally): string {
  return `Hot take: ${question} - upvote: ${tally.up}, downvote: ${tally.down}`;
}
