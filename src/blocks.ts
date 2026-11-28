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
 * The buttons carry the poll they belong to, so a click needs no lookup and an
 * old message keeps working after a redeploy.
 */
export function encodeVoteValue(takeTs: string): string {
  return `v1|${takeTs}`;
}

export function decodeVoteValue(value: string | undefined): string | null {
  if (!value) return null;
  const [version, takeTs] = value.split("|");
  if (version !== "v1" || !takeTs) return null;
  return takeTs;
}

/** The threaded reply that holds the vote buttons and the running counts. */
export function voteBlocks(takeTs: string, tally: VoteTally): unknown[] {
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:${VOTE_EMOJI.up}: *${tally.up}*    :${VOTE_EMOJI.down}: *${tally.down}*`,
      },
    },
    {
      type: "actions",
      block_id: "hottake_vote",
      elements: [
        {
          type: "button",
          action_id: ACTION_UP,
          text: { type: "plain_text", text: "Upvote" },
          style: "primary",
          value: encodeVoteValue(takeTs),
        },
        {
          type: "button",
          action_id: ACTION_DOWN,
          text: { type: "plain_text", text: "Downvote" },
          style: "danger",
          value: encodeVoteValue(takeTs),
        },
      ],
    },
  ];
}

/** Notification preview / screen readers, and the fallback chat.update text. */
export function voteFallbackText(tally: VoteTally): string {
  return `Upvote: ${tally.up} · Downvote: ${tally.down}`;
}
