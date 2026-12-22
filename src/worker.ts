import {
  getAdmins,
  handleAdminCommand,
  handleAnchorCommand,
  handleJoinCommand,
  handleReplyMessage,
  handleSayMessage,
} from "./admins";
import { getAllowedChannels, isAllowedChannel } from "./channels";
import { applyHofDecision, handleHofCommand, hofSubcommand, parseHofAction } from "./hof";
import { applyVote, parseVoteAction, type BlockActionPayload } from "./interactions";
import {
  enforceChannelLock,
  handleLockCommand,
  isChannelLocked,
  lockSubcommand,
} from "./lock";
import {
  handleOptCommand,
  isOptedOut,
  noteSkippedTake,
  optSubcommand,
} from "./optout";
import { postHotTakePoll, refreshChannelAnchor } from "./polls";
import { handleMessageShortcut, isShortcutPayload, replyToShortcut, type MessageShortcutPayload } from "./shortcuts";
import {
  applyReview,
  parseReviewAction,
  postReviewRequest,
  queueTakeForReview,
  sendReviewRequests,
  type ReviewStore,
} from "./review";
import {
  getReviewChannel,
  getReviewers,
  mentionList,
  parseReviewerInput,
  saveReviewChannel,
  saveReviewers,
} from "./reviewers";
import { slackApi } from "./slack";
import { takeFromText } from "./takes";
import { verifySlackRequest } from "./verify";

export interface Env {
  /** Wrangler secret. App -> Basic Information -> Signing Secret. */
  SLACK_SIGNING_SECRET: string;
  /** Wrangler secret. Bot token with chat:write and the configured Slack scopes. */
  SLACK_BOT_TOKEN: string;
  /** Plain var, comma-separated channel ids. */
  ALLOWED_CHANNELS?: string;
  /** Plain var, comma-separated reviewer ids. Empty means no review gate. */
  REVIEWERS?: string;
  /** Plain var, comma-separated Slack user ids allowed to administer the bot. */
  ADMINS?: string;
  /**
   * Plain var, channel id where pending takes are posted for review. Put a
   * private channel here so the queue stays out of public view. Empty means
   * DM each reviewer instead.
   */
  REVIEW_CHANNEL?: string;
  /** KV namespace holding the votes, pending reviews and the reviewer list. */
  VOTES?: ReviewStore;
  /**
   * Wrangler secret, optional. A user token (xoxp) from a workspace admin, used
   * only to delete other people's messages while a channel is locked. Without
   * it a lock can ask people to stop but cannot remove what they posted.
   */
  SLACK_ADMIN_TOKEN?: string;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function ephemeral(text: string): Response {
  return jsonResponse({ response_type: "ephemeral", text });
}

export interface TakeSubmission {
  channelId: string;
  question: string;
  threadTs?: string;
  submitterId: string;
  requiresReview: boolean;
  refreshAnchorAfterPost?: boolean;
}

/**
 * Named message submissions post immediately; anonymous command submissions
 * go through review when at least one reviewer is configured.
 *
 * Throws only when it cannot even tell the submitter what happened; the caller
 * logs that.
 */
async function queueTake(env: Env, submission: TakeSubmission): Promise<void> {
  if (!submission.requiresReview) {
    await postHotTakePoll(
      env.SLACK_BOT_TOKEN,
      submission.channelId,
      submission.question,
      submission.threadTs,
      env.VOTES,
      submission.refreshAnchorAfterPost,
    );
    return;
  }

  const reviewers = await getReviewers(env.VOTES, env.REVIEWERS);

  if (reviewers.length === 0) {
    await postHotTakePoll(
      env.SLACK_BOT_TOKEN,
      submission.channelId,
      submission.question,
      submission.threadTs,
      env.VOTES,
      submission.refreshAnchorAfterPost,
    );
    return;
  }

  if (!env.VOTES) {
    // Reviewers without storage is no gate at all. Posting still beats dropping
    // the take, but it must not happen quietly.
    console.error("reviewers are configured but VOTES KV is not bound: posting without review", {
      reviewers: reviewers.length,
      channel: submission.channelId,
    });
    await postHotTakePoll(
      env.SLACK_BOT_TOKEN,
      submission.channelId,
      submission.question,
      submission.threadTs,
      env.VOTES,
      submission.refreshAnchorAfterPost,
    );
    return;
  }

  const take = await queueTakeForReview(env.VOTES, submission);
  const reviewChannel = await getReviewChannel(env.VOTES, env.REVIEW_CHANNEL);

  // Nothing is said in the source channel when a take is held. A public
  // "sent to reviewers" note told the room a take existed, which is the one
  // thing an anonymous take should not do.
  if (reviewChannel) {
    try {
      await postReviewRequest(env.SLACK_BOT_TOKEN, reviewChannel, take);
      console.log("take queued for review", {
        id: take.id,
        channel: submission.channelId,
        submitter: submission.submitterId,
        reviewers: reviewers.length,
        queue: reviewChannel,
      });
      return;
    } catch (error) {
      // A channel the bot was never invited to must not eat the take.
      console.error("could not post the review card to the review channel, trying DMs", {
        queue: reviewChannel,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const delivery = await sendReviewRequests(env.SLACK_BOT_TOKEN, reviewers, take);

  console.log("take queued for review", {
    id: take.id,
    channel: submission.channelId,
    submitter: submission.submitterId,
    reviewers: delivery.requested,
    delivered: delivery.delivered,
    queue: "dm",
  });
  if (delivery.failures.length > 0) {
    console.error("some reviewers could not be reached", { failures: delivery.failures });
  }

  if (delivery.delivered === 0) {
    // Nobody saw it, so say so where the submitter is looking instead of
    // letting the take disappear into the namespace. This is the only message
    // the gate ever posts in the source channel, and only when it failed.
    await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
      channel: submission.channelId,
      ...(submission.threadTs ? { thread_ts: submission.threadTs } : {}),
      text: `:warning: Couldn't reach any of the ${reviewers.length} reviewer(s), so this take wasn't queued. The bot most likely needs the \`im:write\` scope to DM them.`,
      unfurl_links: "false",
      unfurl_media: "false",
    });
  }
}

async function handleEvent(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const rawBody = await request.text();

  if (!(await verifySlackRequest(request, rawBody, env.SLACK_SIGNING_SECRET))) {
    return textResponse("invalid signature", 401);
  }

  let envelope: any;
  try {
    envelope = JSON.parse(rawBody);
  } catch {
    return textResponse("invalid json", 400);
  }
  if (!envelope || typeof envelope !== "object") {
    return textResponse("bad envelope", 400);
  }

  // Handshake when the request URL is saved in the app config.
  if (envelope.type === "url_verification" && typeof envelope.challenge === "string") {
    return textResponse(envelope.challenge);
  }

  if (envelope.type !== "event_callback") {
    return textResponse("ok");
  }

  const event = envelope.event;
  if (!event || event.type !== "message") return textResponse("ok");
  // Ignore edits, joins, bot posts, and anything else that is not a fresh human message.
  if (
    event.bot_id ||
    event.bot_profile ||
    typeof event.user !== "string" ||
    typeof event.channel !== "string" ||
    ["bot_message", "message_changed", "message_deleted", "channel_join", "channel_leave"].includes(
      event.subtype,
    )
  ) {
    return textResponse("ok");
  }

  const channelId = event.channel;
  const messageText = typeof event.text === "string" ? event.text : "";
  // Same parser the hall of fame and the admin tools use, so a take that spans
  // more than one line is read the same everywhere. Poll messages are skipped
  // here: they are the bot's own posts and carry a trailing count line.
  const typed = takeFromText(messageText);
  const question = typed?.kind === "hot-take" ? typed.take : undefined;
  const sourceTs = typeof event.ts === "string" && event.ts.length > 0 ? event.ts : undefined;
  const submitterId = typeof event.user === "string" ? event.user : "unknown";

  // Acknowledge Slack immediately; KV and Web API work happens after the response.
  ctx.waitUntil(
    (async () => {
      // A locked channel swallows the message before anything else looks at it,
      // so a take posted in there neither becomes a poll nor touches the anchor.
      if (await enforceChannelLock(env, channelId, sourceTs, submitterId)) return;

      const allowed = await getAllowedChannels(env.VOTES, env.ALLOWED_CHANNELS);
      if (!isAllowedChannel(allowed, channelId)) {
        if (question) {
          console.warn("hot take ignored: channel not in ALLOWED_CHANNELS", {
            channel: channelId,
            allowed: [...allowed],
          });
        }
        return;
      }

      try {
        if (question) {
          // Someone who opted out keeps their message: no poll, no counts, no
          // buttons. They get one quiet note a day so this does not read as a bug.
          if (await isOptedOut(env.VOTES, submitterId)) {
            console.log("hot take left alone: submitter opted out", {
              channel: channelId,
              submitter: submitterId,
            });
            await noteSkippedTake(env, channelId, submitterId);
            return;
          }

          await queueTake(env, {
            channelId,
            question,
            threadTs: sourceTs,
            submitterId,
            requiresReview: false,
            refreshAnchorAfterPost: false,
          });
        }
      } finally {
        if (env.VOTES) {
          await refreshChannelAnchor(env.VOTES, env.SLACK_BOT_TOKEN, channelId);
        }
      }
    })().catch((error: unknown) => {
      console.error("failed to handle channel message", {
        channel: channelId,
        message: error instanceof Error ? error.message : String(error),
      });
    }),
  );

  return textResponse("ok");
}

async function handleCommand(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const rawBody = await request.text();

  if (!(await verifySlackRequest(request, rawBody, env.SLACK_SIGNING_SECRET))) {
    return textResponse("invalid signature", 401);
  }

  const params = new URLSearchParams(rawBody);
  const command = (params.get("command") ?? "").trim().toLowerCase();
  const text = (params.get("text") ?? "").trim();

  // The reviewer list is workspace-wide, not per channel, so it skips the
  // channel allowlist on purpose.
  if (command === "/hottake-reviewers") return handleReviewersCommand(env, params, text);
  if (command === "/hottake-admin") return handleAdminCommand(env, params, ctx, text);
  if (command === "/hottake-say") return handleSayMessage(env, params, ctx, text);
  if (command === "/hottake-reply") return handleReplyMessage(env, params, ctx, text);
  if (command === "/hottake-anchor") return handleAnchorCommand(env, params, ctx, text);
  if (command === "/hottake-join") return handleJoinCommand(env, params, ctx);

  // Locking is a moderation tool, so it works in any channel the bot is in, not
  // only the ones enabled for hot takes. Like the hall of fame it rides on
  // /hottake to avoid registering another slash command, and /hottake-lock is
  // accepted for the day that command exists.
  if (command === "/hottake-lock") return handleLockCommand(env, params, text);
  if (command === "/hottake") {
    const lockText = lockSubcommand(text);
    if (lockText !== null) return handleLockCommand(env, params, lockText);

    // Opting out is about the person, not the channel, so it answers before the
    // allowlist does. Someone in a channel the bot was never enabled in should
    // still be able to say "do not read my messages".
    const optText = optSubcommand(text);
    if (optText !== null) return handleOptCommand(env, params, optText);
  }
  if (command === "/hottake-opt") return handleOptCommand(env, params, text);

  const channel = params.get("channel_id");

  const allowed = await getAllowedChannels(env.VOTES, env.ALLOWED_CHANNELS);
  if (!channel || !isAllowedChannel(allowed, channel)) {
    return ephemeral(
      ":no_entry_sign: /hottake is not enabled in this channel. Ask an admin to add this channel id to ALLOWED_CHANNELS.",
    );
  }

  // The hall of fame rides on /hottake, so it works without registering another
  // slash command in the app config. /hottake-hof is accepted too, for the day
  // that command exists.
  const hofText = command === "/hottake-hof" ? text : hofSubcommand(text);
  if (hofText !== null) return handleHofCommand(env, params, hofText);

  if (text.length === 0) {
    return ephemeral(
      "Usage: `/hottake <your hot take>` - give me something to vote on. `/hottake hof` is the hall of fame, and `/hottake opt out` stops the bot reading your takes.",
    );
  }

  const submitterId = params.get("user_id") ?? "unknown";

  // Message events in a locked channel get deleted; this covers the ephemeral
  // route in, so nobody types a take and wonders where it went.
  if (await isChannelLocked(env.VOTES, channel)) {
    const admins = await getAdmins(env.VOTES, env.ADMINS);
    if (!admins.includes(submitterId)) {
      return ephemeral(
        ":lock: This channel is locked, so new hot takes are paused. An admin can open it with `/hottake lock off`.",
      );
    }
  }

  const reviewers = await getReviewers(env.VOTES, env.REVIEWERS);

  if (reviewers.length > 0) {
    // Held for review, so nothing shows up in the channel and this ephemeral
    // reply is the only place the submitter learns what happened. It names no
    // reviewer and no channel, because only the submitter sees it anyway.
    ctx.waitUntil(
      queueTake(env, {
        channelId: channel,
        question: text,
        submitterId,
        requiresReview: true,
      }).catch(
        (error: unknown) => {
          console.error("failed to queue hottake command for review", {
            channel,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      ),
    );

    return ephemeral(
      ":hourglass_flowing_sand: Sent for review. Nothing shows up here until a reviewer approves it.",
    );
  }

  ctx.waitUntil(
    queueTake(env, {
      channelId: channel,
      question: text,
      submitterId,
      requiresReview: true,
    }).catch((error: unknown) => {
      console.error("failed to post hottake command poll", {
        channel,
        message: error instanceof Error ? error.message : String(error),
      });
    }),
  );

  return ephemeral(":white_check_mark: Posted anonymously. Vote away!");
}

/**
 * `/hottake-reviewers` - who reads a take before it posts.
 *
 *   (nothing)                 list them
 *   add @sam @alex / add U... add people
 *   remove @sam               remove people
 *   channel                   post review cards in this channel (private is fine)
 *   channel off               go back to DMing each reviewer
 *
 * Only a current reviewer can change the list, otherwise anyone could add
 * themselves and read every take before it goes out. Emptying it is refused
 * because that silently removes the gate.
 */
async function handleReviewersCommand(
  env: Env,
  params: URLSearchParams,
  text: string,
): Promise<Response> {
  const current = await getReviewers(env.VOTES, env.REVIEWERS);
  const actorId = params.get("user_id") ?? "";

  const [verbRaw, ...rest] = text.split(/\s+/);
  const verb = (verbRaw ?? "").toLowerCase();

  if (text.length === 0 || verb === "list") {
    const body =
      current.length === 0
        ? ":mag: No reviewers are set, so takes post immediately. Add someone with `/hottake-reviewers add @name`."
        : `:mag: Takes are reviewed by ${mentionList(current)}.`;
    const queue = await getReviewChannel(env.VOTES, env.REVIEW_CHANNEL);
    const where =
      queue === undefined
        ? "Cards go to each reviewer as a DM."
        : `Cards are posted in <#${queue}>.`;
    return ephemeral(
      `${body}\n${where}\n_Change it with \`add @name\`, \`remove @name\`, or \`channel\` (run it in the channel you want).\`_`,
    );
  }

  if (verb !== "add" && verb !== "remove" && verb !== "channel") {
    return ephemeral(
      "Usage: `/hottake-reviewers` to see the list, `add @name ...`, `remove @name ...`, or `channel` in a channel to send review cards there (`channel off` for DMs).",
    );
  }

  const admins = await getAdmins(env.VOTES, env.ADMINS);
  if (!current.includes(actorId) && !admins.includes(actorId)) {
    return ephemeral(":lock: Only a current reviewer or configured bot admin can change the reviewer list.");
  }

  if (!env.VOTES) {
    return ephemeral(
      ":warning: Changing the list needs the VOTES KV namespace bound on this worker. Edit `REVIEWERS` in wrangler.toml instead.",
    );
  }

  if (verb === "channel") {
    const target = (rest[0] ?? "").toLowerCase();
    if (target === "off" || target === "dm" || target === "dms") {
      await saveReviewChannel(env.VOTES, "");
      return ephemeral(
        ":white_check_mark: Review cards go to DMs again, one per reviewer. That needs the `im:write` scope.",
      );
    }

    // A slash command only knows the channel it was typed in, so that is the
    // one it sets. Private channels keep the queue out of public view.
    const here = params.get("channel_id") ?? "";
    if (here.length === 0 || here.startsWith("D")) {
      return ephemeral(
        ":warning: Run `/hottake-reviewers channel` inside the channel that should hold the review cards.",
      );
    }

    await saveReviewChannel(env.VOTES, here);
    return ephemeral(
      `:white_check_mark: Review cards will be posted in <#${here}>. Invite the bot to that channel if it is not in there yet, or the cards fall back to DMs.`,
    );
  }

  const parsed = parseReviewerInput(rest.join(" "));
  if (parsed.ids.length === 0) {
    return ephemeral(
      ":warning: I didn't find anyone in that. Mention people so Slack sends their ids (`@name`), or paste their ids (`U0123ABCD`).",
    );
  }

  const unknownNote =
    parsed.unknown.length > 0
      ? `\n_I couldn't resolve: ${parsed.unknown.join(", ")}. Mention them instead of typing the name._`
      : "";

  const next =
    verb === "add"
      ? [...new Set([...current, ...parsed.ids])]
      : current.filter((id) => !parsed.ids.includes(id));

  if (next.length === 0) {
    return ephemeral(
      `:no_entry_sign: That would leave no reviewers, and then takes post without review again. Add someone else first.${unknownNote}`,
    );
  }

  await saveReviewers(env.VOTES, next);

  return ephemeral(
    `:white_check_mark: Takes are now reviewed by ${mentionList(next)}.${unknownNote}`,
  );
}

/**
 * Button clicks. Slack posts a form-encoded body with the JSON payload in the
 * `payload` field and wants an answer within 3 seconds, so the KV write happens
 * before we reply and the chat.update that repaints the message after.
 */
async function handleInteractions(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const rawBody = await request.text();

  if (!(await verifySlackRequest(request, rawBody, env.SLACK_SIGNING_SECRET))) {
    return textResponse("invalid signature", 401);
  }

  const payloadRaw = new URLSearchParams(rawBody).get("payload");
  if (!payloadRaw) return textResponse("missing payload", 400);

  let payload: BlockActionPayload & MessageShortcutPayload;
  try {
    payload = JSON.parse(payloadRaw) as BlockActionPayload & MessageShortcutPayload;
  } catch {
    return textResponse("invalid payload", 400);
  }

  // Shortcuts arrive on the same URL as button presses, with a callback_id
  // instead of actions. A message shortcut is `message_action`; only a global
  // shortcut is `shortcut`. Ack at once and answer through the shortcut's
  // response_url, since deleting and checking the poll takes longer than
  // Slack's three seconds on a cold start.
  if (isShortcutPayload(payload.type)) {
    ctx.waitUntil(
      handleMessageShortcut(env, payload)
        .then((text) => replyToShortcut(env, payload, text))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error("message shortcut failed", { message });
        }),
    );
    return jsonResponse({});
  }

  if (payload.type !== "block_actions") return jsonResponse({});

  // Review cards and vote buttons share one interactions URL, so the action id
  // decides which handler runs.
  const hof = parseHofAction(payload);
  if (hof) {
    const admins = await getAdmins(env.VOTES, env.ADMINS);
    const result = await applyHofDecision(hof, env.SLACK_BOT_TOKEN, env.VOTES, admins);

    if (result.finish) {
      const finish = result.finish;
      ctx.waitUntil(
        finish().catch((error: unknown) => {
          console.error("failed to finish the hall of fame decision", {
            entry: hof.id,
            decision: hof.decision,
            message: error instanceof Error ? error.message : String(error),
          });
        }),
      );
    }

    return jsonResponse({ text: result.text });
  }

  const review = parseReviewAction(payload);
  if (review) {
    const result = await applyReview(review, env.SLACK_BOT_TOKEN, env.VOTES);

    if (result.finish) {
      const finish = result.finish;
      ctx.waitUntil(
        finish().catch((error: unknown) => {
          console.error("failed to finish the review decision", {
            take: review.id,
            decision: review.decision,
            message: error instanceof Error ? error.message : String(error),
          });
        }),
      );
    }

    return jsonResponse({ text: result.text });
  }

  const parsed = parseVoteAction(payload);
  if (!parsed) {
    console.error("unreadable vote interaction", {
      actions: payload.actions,
      container: payload.container,
      channel: payload.channel,
      hasUser: !!payload.user?.id,
    });
    return jsonResponse({ text: ":warning: I couldn't read that vote. Try again?" });
  }

  if (!env.VOTES) {
    console.warn("VOTES KV namespace is not bound, votes are not being counted");
  }

  const result = await applyVote(parsed, env.SLACK_BOT_TOKEN, env.VOTES);

  if (result.refresh) {
    const refresh = result.refresh;
    ctx.waitUntil(
      refresh().catch((error: unknown) => {
        console.error("failed to update vote counts", {
          channel: parsed.channelId,
          messageTs: parsed.messageTs,
          message: error instanceof Error ? error.message : String(error),
        });
      }),
    );
  }

  return jsonResponse({ text: result.text });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/slack/events") return handleEvent(request, env, ctx);
    if (url.pathname === "/slack/commands") return handleCommand(request, env, ctx);
    if (url.pathname === "/slack/interactions") return handleInteractions(request, env, ctx);

    if (url.pathname === "/" || url.pathname === "/health") {
      const reviewers = await getReviewers(env.VOTES, env.REVIEWERS).catch(() => [] as string[]);
      const queue = await getReviewChannel(env.VOTES, env.REVIEW_CHANNEL).catch(() => undefined);
      return textResponse(
        `hottake-bot ok - votes:${env.VOTES ? "on" : "off"} reviewers:${reviewers.length} queue:${queue ?? "dm"}`,
      );
    }

    return textResponse("not found", 404);
  },
};
