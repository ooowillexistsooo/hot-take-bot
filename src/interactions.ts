import {
  VOTE_ACTION,
  VOTE_EMOJI,
  decodeVoteValue,
  pollBlocks,
  pollFallbackText,
} from "./blocks";
import { getTrackedPoll, refreshTrackedPoll } from "./polls";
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
  /** ts of the bot's reply: it holds the take, the counts and the buttons. */
  messageTs: string;
  /** the poll the vote belongs to; the same message, unless a button says otherwise. */
  takeTs: string;
  /** the take text, carried by the button so a repaint can rewrite the message. */
  question?: string;
  userId: string;
}

export function parseVoteAction(payload: BlockActionPayload): ParsedVote | null {
  const action = payload.actions?.[0];
  const choice = (Object.keys(VOTE_ACTION) as VoteChoice[]).find(
    (candidate) => VOTE_ACTION[candidate] === action?.action_id,
  );
  if (!choice) return null;

  const channelId = payload.container?.channel_id ?? payload.channel?.id;
  const messageTs = payload.container?.message_ts ?? payload.message?.ts;
  const carried = decodeVoteValue(typeof action?.value === "string" ? action.value : undefined);
  const takeTs = carried?.takeTs ?? messageTs;
  const userId = payload.user?.id;

  if (!channelId || !messageTs || !takeTs || !userId) return null;
  return { choice, channelId, messageTs, takeTs, question: carried?.question, userId };
}

export function outcomeMessage(outcome: VoteOutcome, choice: VoteChoice): string {
  switch (outcome) {
    case "counted":
      return `:${VOTE_EMOJI[choice]}: Vote counted. Click a different option any time to change it, or the same one again to take it back.`;
    case "changed":
      return `:arrows_counterclockwise: Switched your vote to :${VOTE_EMOJI[choice]}:.`;
    case "removed":
      return ":wastebasket: Vote taken back. Click an option to vote again.";
    case "unavailable":
      return ":warning: Votes aren't being stored: the VOTES KV namespace isn't bound on this worker. Nothing was counted.";
  }
}

export interface ApplyVoteResult {
  /** Ephemeral text for the clicker. */
  text: string;
  /** Rewrites the counts on the poll message; run it after responding. */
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
  const { choice, channelId, messageTs, takeTs, question, userId } = parsed;
  const poll = await getTrackedPoll(store, channelId, takeTs);
  if (poll?.closed) {
    return { text: ":no_entry_sign: Voting is closed for this poll.", refresh: null };
  }

  const outcome = await recordVote(store, channelId, takeTs, userId, choice);
  const text = outcomeMessage(outcome, choice);

  if (!store || outcome === "unavailable") return { text, refresh: null };

  return {
    text,
    refresh: async () => {
      // The stored poll is the source of truth for the take text and the closed
      // flag, so a switch repaints the whole message instead of guessing.
      const currentPoll = await getTrackedPoll(store, channelId, takeTs);
      if (currentPoll) {
        await refreshTrackedPoll(botToken, store, currentPoll);
        return;
      }

      // The poll record can be missing (saving it is logged, not thrown). The
      // button carries the take text too, so repaint from that; without it a
      // blank section would wipe the take off the message.
      if (!question) {
        console.warn("vote counted but the message was left alone: no stored poll and no take text", {
          channel: channelId,
          messageTs,
        });
        return;
      }

      const tally = await tallyVotes(store, channelId, takeTs);
      await slackApi("chat.update", botToken, {
        channel: channelId,
        ts: messageTs,
        text: pollFallbackText(question, tally),
        blocks: JSON.stringify(pollBlocks(question, tally, takeTs)),
      });
    },
  };
}
