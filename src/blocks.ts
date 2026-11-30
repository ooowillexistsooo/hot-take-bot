import type { VoteChoice, VoteTally } from "./votes";

/**
 * Workspace emoji names (no colons). These must exist in the Slack workspace:
 * Hack Club has :upvote: and :downvote: as custom emoji, and :updownvote: is a
 * double arrow (orange up over a lavender down), which reads as "both ways" for
 * mid. It replaced :neutral_face:, whose flat blank look made "mid" read like a
 * jab instead of the middle option.
 *
 * They render in mrkdwn text, NOT inside button labels: Slack only draws emoji
 * images in message text, so button labels stay as words.
 */
export const VOTE_EMOJI: Record<VoteChoice, string> = {
  up: "upvote",
  mid: "updownvote",
  down: "downvote",
};

/** Button labels, in draw order. */
export const VOTE_LABEL: Record<VoteChoice, string> = {
  up: "Upvote",
  mid: "Mid",
  down: "Downvote",
};

export const ACTION_UP = "hottake_up";
export const ACTION_MID = "hottake_mid";
export const ACTION_DOWN = "hottake_down";

export const VOTE_ACTION: Record<VoteChoice, string> = {
  up: ACTION_UP,
  mid: ACTION_MID,
  down: ACTION_DOWN,
};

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
      text: `:${VOTE_EMOJI.up}: *${tally.up}*    :${VOTE_EMOJI.mid}: *${tally.mid}*    :${VOTE_EMOJI.down}: *${tally.down}*`,
    },
  };
}

export function actionBlocks(value: VoteValue, disabled = false): unknown {
  return {
    type: "actions",
    block_id: "hottake_vote",
    // Slack allows one primary and one danger button per message, so the third
    // (mid) one keeps the default look.
    elements: [
      {
        type: "button",
        action_id: ACTION_UP,
        text: { type: "plain_text", text: VOTE_LABEL.up },
        style: "primary",
        value: encodeVoteValue(value),
        ...(disabled ? { disabled: true } : {}),
      },
      {
        type: "button",
        action_id: ACTION_MID,
        text: { type: "plain_text", text: VOTE_LABEL.mid },
        value: encodeVoteValue(value),
        ...(disabled ? { disabled: true } : {}),
      },
      {
        type: "button",
        action_id: ACTION_DOWN,
        text: { type: "plain_text", text: VOTE_LABEL.down },
        style: "danger",
        value: encodeVoteValue(value),
        ...(disabled ? { disabled: true } : {}),
      },
    ],
  };
}

/**
 * The whole bot message: the take, then the running counts and the buttons.
 * One message, so there is nothing to keep in sync and chat.update repaints it
 * in place.
 */
export function pollBlocks(
  question: string,
  tally: VoteTally,
  takeTs?: string,
  closed = false,
): unknown[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:fire: *Hot take:* ${question}` },
    },
    { type: "divider" },
    countBlocks(tally),
    // Sits between the counts and the buttons because draw order is the block
    // order. It doubles as the closed notice, so closing a poll swaps the text
    // instead of adding a block.
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: closed
            ? ":no_entry_sign: Voting is closed."
            : ":pencil: Click another option to change your vote, or the same one again to take it back.",
        },
      ],
    },
    actionBlocks({ takeTs, question }, closed),
  ];
}

/** Notification preview / screen readers, and the fallback chat.update text. */
export function pollFallbackText(question: string, tally: VoteTally, closed = false): string {
  return `Hot take: ${question} - upvote: ${tally.up}, mid: ${tally.mid}, downvote: ${tally.down}${closed ? " - voting closed" : ""}`;
}
