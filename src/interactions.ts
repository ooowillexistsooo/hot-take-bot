import { ACTION_DOWN, ACTION_UP, decodeVoteValue, voteBlocks, voteFallbackText } from "./blocks";
import { slackApi } from "./slack";
import { recordVote, tallyVotes, type VoteChoice, type VoteOutcome, type VoteStore } from "./votes";

/** Only the parts of a block_actions payload this bot reads. */
export interface BlockActionPayload {
  type?: string;
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; message_ts?: string };
  message?: { ts?: string };
  actions?: { action_id?: string; value?: string }[];
}

export interface ParsedVote {
  choice: VoteChoice;
  channelId: string;
  /** ts of the threaded reply that holds the buttons. */
  messageTs: string;
  /** ts of the hot take itself, the vote keys are scoped to it. */
  takeTs: string;
  userId: string;
}

export function parseVoteAction(payload: BlockActionPayload): ParsedVote | null {
  const action = payload.actions?.[0];
  const choice: VoteChoice | null =
    action?.action_id === ACTION_UP ? "up" : action?.action_id === ACTION_DOWN ? "down" : null;
  if (!choice) return null;

  const channelId = payload.container?.channel_id ?? payload.channel?.id;
  const messageTs = payload.container?.message_ts ?? payload.message?.ts;
  const takeTs = decodeVoteValue(typeof action?.value === "string" ? action.value : undefined);
  const userId = payload.user?.id;

  if (!channelId || !messageTs || !takeTs || !userId) return null;
  return { choice, channelId, messageTs, takeTs, userId };
}

function outcomeMessage(outcome: VoteOutcome, choice: VoteChoice): string {
  switch (outcome) {
    case "counted":
      return `:${choice === "up" ? "upvote" : "downvote"}: Vote counted.`;
    case "changed":
      return `:arrows_counterclockwise: Switched your vote to :${choice === "up" ? "upvote" : "downvote"}:.`;
    case "removed":
      return ":wastebasket: Vote removed. Click again to re-vote.";
    case "unavailable":
      return ":warning: Votes aren't being stored: the VOTES KV namespace isn't bound on this worker. Nothing was counted.";
  }
}

export interface ApplyVoteResult {
  /** Ephemeral text for the clicker. */
  text: string;
  /** Rewrites the counts on the buttons message; run it after responding. */
  refresh: (() => Promise<void>) | null;
}

/**
 * Records the click, then hands back a thunk that repaints the counts.
 *
 * The KV write happens before we respond so the reply can be accurate; the
 * chat.update happens after, inside waitUntil, to stay inside Slack's 3s ack
 * window.
 */
export async function applyVote(
  parsed: ParsedVote,
  botToken: string,
  store: VoteStore | undefined,
): Promise<ApplyVoteResult> {
  const { choice, channelId, messageTs, takeTs, userId } = parsed;
  const outcome = await recordVote(store, channelId, takeTs, userId, choice);
  const text = outcomeMessage(outcome, choice);

  if (outcome === "unavailable") return { text, refresh: null };

  return {
    text,
    refresh: async () => {
      const tally = await tallyVotes(store, channelId, takeTs);
      await slackApi("chat.update", botToken, {
        channel: channelId,
        ts: messageTs,
        text: voteFallbackText(tally),
        blocks: JSON.stringify(voteBlocks(takeTs, tally)),
      });
    },
  };
}
