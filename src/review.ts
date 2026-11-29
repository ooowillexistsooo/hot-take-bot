/**
 * The review gate.
 *
 * A take is not posted when the bot first hears it. It is stored in KV and sent
 * to every reviewer as a DM with Approve / Reject buttons. The first reviewer to
 * click decides: approve posts the take the way it always would have been
 * posted (anonymously, from the bot), reject drops it and nothing appears in the
 * channel.
 *
 * Pending takes live in the same KV namespace as the votes, under a different
 * prefix, so turning this on needs no new binding:
 *
 *   review:<id>        JSON: channel, take text, submitter, status, decidedBy
 *   config:reviewers   the reviewer list, see reviewers.ts
 *
 * Requests expire after two weeks, which is long enough for a slow reviewer and
 * short enough that the namespace does not fill with takes nobody acted on.
 */
import type { BlockActionPayload } from "./interactions";
import { postHotTakePoll } from "./polls";
import { slackApi } from "./slack";

export const ACTION_REVIEW_APPROVE = "hottake_review_approve";
export const ACTION_REVIEW_REJECT = "hottake_review_reject";

const VALUE_VERSION = "r1";
const PENDING_PREFIX = "review:";
const REQUEST_TTL_SECONDS = 60 * 60 * 24 * 14;

/** The KV calls this file needs. The VOTES binding satisfies all of them. */
export interface ReviewStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export type ReviewDecision = "approved" | "rejected";

export interface PendingTake {
  id: string;
  /** Where the take goes out if it is approved. */
  channelId: string;
  question: string;
  /** Set when the take came from a message, so the poll replies in that thread. */
  threadTs?: string;
  submitterId: string;
  submittedAt: number;
  status: "pending" | ReviewDecision;
  decidedBy?: string;
}

export interface TakeSubmission {
  channelId: string;
  question: string;
  threadTs?: string;
  submitterId: string;
}

function pendingKey(id: string): string {
  return `${PENDING_PREFIX}${id}`;
}

export async function savePendingTake(store: ReviewStore, take: PendingTake): Promise<void> {
  await store.put(pendingKey(take.id), JSON.stringify(take), {
    expirationTtl: REQUEST_TTL_SECONDS,
  });
}

export async function getPendingTake(
  store: ReviewStore,
  id: string,
): Promise<PendingTake | null> {
  const raw = await store.get(pendingKey(id));
  if (raw === null) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (typeof parsed.question !== "string" || typeof parsed.channelId !== "string") return null;

  const status = parsed.status;
  return {
    id,
    channelId: parsed.channelId,
    question: parsed.question,
    threadTs: typeof parsed.threadTs === "string" ? parsed.threadTs : undefined,
    submitterId: typeof parsed.submitterId === "string" ? parsed.submitterId : "unknown",
    submittedAt: typeof parsed.submittedAt === "number" ? parsed.submittedAt : 0,
    status: status === "approved" || status === "rejected" ? status : "pending",
    decidedBy: typeof parsed.decidedBy === "string" ? parsed.decidedBy : undefined,
  };
}

export async function queueTakeForReview(
  store: ReviewStore,
  submission: TakeSubmission,
): Promise<PendingTake> {
  const take: PendingTake = {
    id: crypto.randomUUID(),
    channelId: submission.channelId,
    question: submission.question,
    threadTs: submission.threadTs,
    submitterId: submission.submitterId,
    submittedAt: Date.now(),
    status: "pending",
  };
  await savePendingTake(store, take);
  return take;
}

// ---------------------------------------------------------------- messages

/** Slack mrkdwn treats &, < and > as markup, and a take can contain any of them. */
function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function reviewSummaryBlocks(take: PendingTake): unknown[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:fire: *Take waiting on you*\n> ${escapeMrkdwn(take.question)}` },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `approving posts it in <#${take.channelId}>, from the bot, with the vote buttons.`,
        },
      ],
    },
  ];
}

export function reviewBlocks(take: PendingTake): unknown[] {
  return [
    ...reviewSummaryBlocks(take),
    {
      type: "actions",
      block_id: "hottake_review",
      elements: [
        {
          type: "button",
          action_id: ACTION_REVIEW_APPROVE,
          text: { type: "plain_text", text: "Approve & post" },
          style: "primary",
          value: `${VALUE_VERSION}|${take.id}`,
        },
        {
          type: "button",
          action_id: ACTION_REVIEW_REJECT,
          text: { type: "plain_text", text: "Reject" },
          style: "danger",
          value: `${VALUE_VERSION}|${take.id}`,
        },
      ],
    },
  ];
}

/**
 * The same card after a decision, with the buttons gone: a second click on a
 * stale copy should not look like it could still do something.
 */
export function decidedReviewBlocks(take: PendingTake): unknown[] {
  const who = take.decidedBy ? `<@${take.decidedBy}>` : "another reviewer";
  const outcome =
    take.status === "approved"
      ? `:white_check_mark: Approved by ${who} - posted in <#${take.channelId}>.`
      : `:wastebasket: Rejected by ${who} - nothing was posted.`;

  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:fire: *Take*\n> ${escapeMrkdwn(take.question)}` },
    },
    { type: "context", elements: [{ type: "mrkdwn", text: outcome }] },
  ];
}

export function reviewFallbackText(take: PendingTake): string {
  return `Take to review: ${take.question} - approve to post it in the channel, reject to drop it.`;
}

export function reviewDecidedFallbackText(take: PendingTake): string {
  return `Take ${take.status}: ${take.question}`;
}

// ----------------------------------------------------------------- sending

export interface ReviewDelivery {
  requested: number;
  delivered: number;
  failures: string[];
}

/**
 * DMs every reviewer. Each one is sent separately on purpose: one person who
 * has DMs closed must not stop the others from getting the card, so failures are
 * collected instead of thrown.
 *
 * `conversations.open` is what needs the `im:write` scope. Without it Slack
 * answers `missing_scope` here, every reviewer is a failure, and the caller
 * tells the submitter that nobody was reached.
 */
export async function sendReviewRequests(
  botToken: string,
  reviewerIds: string[],
  take: PendingTake,
): Promise<ReviewDelivery> {
  const results = await Promise.all(
    reviewerIds.map(async (userId) => {
      try {
        const opened = await slackApi("conversations.open", botToken, { users: userId });
        const dm = opened.channel as { id?: unknown } | undefined;
        const dmChannelId = typeof dm?.id === "string" ? dm.id : undefined;
        if (!dmChannelId) throw new Error("conversations.open returned no channel id");

        await slackApi("chat.postMessage", botToken, {
          channel: dmChannelId,
          text: reviewFallbackText(take),
          blocks: JSON.stringify(reviewBlocks(take)),
          unfurl_links: "false",
          unfurl_media: "false",
        });
        return null;
      } catch (error) {
        return `${userId}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }),
  );

  const failures = results.filter((failure): failure is string => failure !== null);
  return {
    requested: reviewerIds.length,
    delivered: reviewerIds.length - failures.length,
    failures,
  };
}

/**
 * Posts one card into the shared review channel.
 *
 * A channel beats DMs for two reasons: every reviewer sees the same queue, and
 * nothing has to go through `conversations.open`, so the gate works without the
 * `im:write` scope. The bot has to be a member of the channel, which is why the
 * caller keeps the DM path as a fallback instead of dropping the take.
 */
export async function postReviewRequest(
  botToken: string,
  channelId: string,
  take: PendingTake,
): Promise<void> {
  await slackApi("chat.postMessage", botToken, {
    channel: channelId,
    text: reviewFallbackText(take),
    blocks: JSON.stringify(reviewBlocks(take)),
    unfurl_links: "false",
    unfurl_media: "false",
  });
}

// ------------------------------------------------------------- interactions

export interface ParsedReview {
  decision: ReviewDecision;
  id: string;
  userId: string;
  /** The DM holding the card, so the decision can be painted over it. */
  dmChannelId?: string;
  messageTs?: string;
}

export function parseReviewAction(payload: BlockActionPayload): ParsedReview | null {
  const action = payload.actions?.[0];
  const decision: ReviewDecision | null =
    action?.action_id === ACTION_REVIEW_APPROVE
      ? "approved"
      : action?.action_id === ACTION_REVIEW_REJECT
        ? "rejected"
        : null;
  if (!decision) return null;

  const value = typeof action?.value === "string" ? action.value : "";
  const separator = value.indexOf("|");
  const id = separator === -1 ? "" : value.slice(separator + 1);
  if (value.slice(0, separator) !== VALUE_VERSION || id.length === 0) return null;

  const userId = payload.user?.id;
  if (!userId) return null;

  return {
    decision,
    id,
    userId,
    dmChannelId: payload.container?.channel_id ?? payload.channel?.id,
    messageTs: payload.container?.message_ts ?? payload.message?.ts,
  };
}

export interface ApplyReviewResult {
  /** Ephemeral text for the reviewer who clicked. */
  text: string;
  /** Posting the take (and repainting the card) happens after the ack. */
  finish: (() => Promise<void>) | null;
}

/**
 * Records the decision, then hands back the work that must not block Slack's 3
 * second ack: posting the take and repainting the card.
 *
 * Two reviewers clicking at the same moment can both see `pending`, because KV
 * has no compare-and-swap. The window is one round trip and the cost is a
 * duplicate post, which is why the decision is written before the card is
 * repainted.
 */
export async function applyReview(
  parsed: ParsedReview,
  botToken: string,
  store: ReviewStore | undefined,
): Promise<ApplyReviewResult> {
  if (!store) {
    return {
      text: ":warning: Review storage is not available: the VOTES KV namespace is not bound on this worker. Nothing was changed.",
      finish: null,
    };
  }

  const take = await getPendingTake(store, parsed.id);
  if (!take) {
    return {
      text: ":warning: This take is no longer waiting for review. Requests are kept for two weeks.",
      finish: null,
    };
  }

  if (take.status !== "pending") {
    const who = take.decidedBy ? ` by <@${take.decidedBy}>` : "";
    return { text: `:information_source: Already ${take.status}${who}. Nothing to do.`, finish: null };
  }

  take.status = parsed.decision;
  take.decidedBy = parsed.userId;
  await savePendingTake(store, take);

  const finish = async () => {
    if (parsed.decision === "approved") {
      await postHotTakePoll(botToken, take.channelId, take.question, take.threadTs);
    }

    if (parsed.dmChannelId && parsed.messageTs) {
      await slackApi("chat.update", botToken, {
        channel: parsed.dmChannelId,
        ts: parsed.messageTs,
        text: reviewDecidedFallbackText(take),
        blocks: JSON.stringify(decidedReviewBlocks(take)),
      });
    }
  };

  return {
    text:
      parsed.decision === "approved"
        ? ":white_check_mark: Approved. Posting it now."
        : ":wastebasket: Rejected. Nothing was posted.",
    finish,
  };
}
