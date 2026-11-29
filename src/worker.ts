import { isAllowedChannel, parseAllowedChannels } from "./channels";
import { applyVote, parseVoteAction, type BlockActionPayload } from "./interactions";
import { postHotTakePoll } from "./polls";
import {
  applyReview,
  parseReviewAction,
  queueTakeForReview,
  sendReviewRequests,
  type ReviewStore,
} from "./review";
import {
  getReviewers,
  mentionList,
  parseReviewerInput,
  saveReviewers,
} from "./reviewers";
import { slackApi } from "./slack";
import { verifySlackRequest } from "./verify";
import type { VoteStore } from "./votes";

export interface Env {
  /** Wrangler secret. App -> Basic Information -> Signing Secret. */
  SLACK_SIGNING_SECRET: string;
  /** Wrangler secret. Bot token with chat:write, channels:history and im:write. */
  SLACK_BOT_TOKEN: string;
  /** Plain var, comma-separated channel ids. */
  ALLOWED_CHANNELS?: string;
  /** Plain var, comma-separated reviewer ids. Empty means no review gate. */
  REVIEWERS?: string;
  /** KV namespace holding the votes, pending reviews and the reviewer list. */
  VOTES?: VoteStore & ReviewStore;
}

/** "hot take: <question>" per line, case insensitive. */
const HOT_TAKE_PATTERN = /^\s*hot\s+take\s*:\s*(.+)$/i;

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
}

/**
 * The one way a take reaches a channel: straight through when no reviewer is
 * configured, through review when at least one is.
 *
 * Throws only when it cannot even tell the submitter what happened; the caller
 * logs that.
 */
async function queueTake(env: Env, submission: TakeSubmission): Promise<void> {
  const reviewers = await getReviewers(env.VOTES, env.REVIEWERS);

  if (reviewers.length === 0) {
    await postHotTakePoll(
      env.SLACK_BOT_TOKEN,
      submission.channelId,
      submission.question,
      submission.threadTs,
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
    );
    return;
  }

  const take = await queueTakeForReview(env.VOTES, submission);
  const delivery = await sendReviewRequests(env.SLACK_BOT_TOKEN, reviewers, take);

  console.log("take queued for review", {
    id: take.id,
    channel: submission.channelId,
    submitter: submission.submitterId,
    reviewers: delivery.requested,
    delivered: delivery.delivered,
  });
  if (delivery.failures.length > 0) {
    console.error("some reviewers could not be reached", { failures: delivery.failures });
  }

  if (delivery.delivered === 0) {
    // Nobody saw it, so say so where the submitter is looking instead of
    // letting the take disappear into the namespace.
    await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
      channel: submission.channelId,
      ...(submission.threadTs ? { thread_ts: submission.threadTs } : {}),
      text: `:warning: Couldn't reach any of the ${reviewers.length} reviewer(s), so this take wasn't queued. The bot most likely needs the \`im:write\` scope to DM them.`,
      unfurl_links: "false",
      unfurl_media: "false",
    });
    return;
  }

  await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
    channel: submission.channelId,
    ...(submission.threadTs ? { thread_ts: submission.threadTs } : {}),
    text: `:hourglass_flowing_sand: Sent to ${delivery.delivered} reviewer(s). It goes out here, anonymously, once one approves.`,
    unfurl_links: "false",
    unfurl_media: "false",
  });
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
  // Ignore edits, joins, bot posts, and anything else that is not a fresh
  // human message with text.
  if (event.subtype || event.bot_id || typeof event.text !== "string") {
    return textResponse("ok");
  }

  const channelId: unknown = event.channel;
  if (typeof channelId !== "string") return textResponse("ok");

  const match = HOT_TAKE_PATTERN.exec(event.text);
  if (!match) return textResponse("ok");

  // From here the message *is* a hot take, so every skip is worth a log line.
  const allowed = parseAllowedChannels(env.ALLOWED_CHANNELS);
  if (!isAllowedChannel(allowed, channelId)) {
    console.warn("hot take ignored: channel not in ALLOWED_CHANNELS", {
      channel: channelId,
      allowed: [...allowed],
    });
    return textResponse("ok");
  }

  const question = match[1].trim();
  if (question.length === 0) return textResponse("ok");

  // Reply in the thread of the message that asked for the take.
  const sourceTs = typeof event.ts === "string" && event.ts.length > 0 ? event.ts : undefined;
  const submitterId = typeof event.user === "string" ? event.user : "unknown";

  // Acknowledge Slack immediately, do the API calls after the response.
  ctx.waitUntil(
    queueTake(env, { channelId, question, threadTs: sourceTs, submitterId }).catch(
      (error: unknown) => {
        console.error("failed to post hot take poll", {
          channel: channelId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    ),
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

  const channel = params.get("channel_id");

  const allowed = parseAllowedChannels(env.ALLOWED_CHANNELS);
  if (!channel || !isAllowedChannel(allowed, channel)) {
    return ephemeral(
      ":no_entry_sign: /hottake is not enabled in this channel. Ask an admin to add this channel id to ALLOWED_CHANNELS.",
    );
  }

  if (text.length === 0) {
    return ephemeral("Usage: `/hottake <your hot take>` - give me something to vote on.");
  }

  const submitterId = params.get("user_id") ?? "unknown";
  const reviewers = await getReviewers(env.VOTES, env.REVIEWERS);

  if (reviewers.length > 0) {
    // Held for review, so nothing shows up in the channel and this ephemeral
    // reply is the only place the submitter learns what happened.
    ctx.waitUntil(
      queueTake(env, { channelId: channel, question: text, submitterId }).catch(
        (error: unknown) => {
          console.error("failed to queue hottake command for review", {
            channel,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      ),
    );

    return ephemeral(
      `:hourglass_flowing_sand: Sent to ${reviewers.length} reviewer(s). It posts anonymously once one approves.`,
    );
  }

  ctx.waitUntil(
    queueTake(env, { channelId: channel, question: text, submitterId }).catch((error: unknown) => {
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
    return ephemeral(`${body}\n_Change it with \`/hottake-reviewers add @name\` or \`remove @name\`._`);
  }

  if (verb !== "add" && verb !== "remove") {
    return ephemeral(
      "Usage: `/hottake-reviewers` to see the list, `/hottake-reviewers add @name ...`, `/hottake-reviewers remove @name ...`",
    );
  }

  if (!current.includes(actorId)) {
    return ephemeral(":lock: Only a current reviewer can change the reviewer list.");
  }

  if (!env.VOTES) {
    return ephemeral(
      ":warning: Changing the list needs the VOTES KV namespace bound on this worker. Edit `REVIEWERS` in wrangler.toml instead.",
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

  let payload: BlockActionPayload;
  try {
    payload = JSON.parse(payloadRaw) as BlockActionPayload;
  } catch {
    return textResponse("invalid payload", 400);
  }

  if (payload.type !== "block_actions") return jsonResponse({});

  // Review cards and vote buttons share one interactions URL, so the action id
  // decides which handler runs.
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
      return textResponse(
        `hottake-bot ok - votes:${env.VOTES ? "on" : "off"} reviewers:${reviewers.length}`,
      );
    }

    return textResponse("not found", 404);
  },
};
