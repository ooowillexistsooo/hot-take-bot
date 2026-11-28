import { isAllowedChannel, parseAllowedChannels } from "./channels";
import { applyVote, parseVoteAction, type BlockActionPayload } from "./interactions";
import { postHotTakePoll } from "./polls";
import { verifySlackRequest } from "./verify";
import type { VoteStore } from "./votes";

export interface Env {
  /** Wrangler secret. App -> Basic Information -> Signing Secret. */
  SLACK_SIGNING_SECRET: string;
  /** Wrangler secret. Bot token with chat:write and channels:history. */
  SLACK_BOT_TOKEN: string;
  /** Plain var, comma-separated channel ids. */
  ALLOWED_CHANNELS?: string;
  /** KV namespace holding the votes. Optional: buttons work, counting doesn't. */
  VOTES?: VoteStore;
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

  // Acknowledge Slack immediately, do the API calls after the response.
  ctx.waitUntil(
    postHotTakePoll(env.SLACK_BOT_TOKEN, channelId, question, sourceTs).catch((error: unknown) => {
      console.error("failed to post hot take poll", {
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
  const channel = params.get("channel_id");
  const text = (params.get("text") ?? "").trim();

  const allowed = parseAllowedChannels(env.ALLOWED_CHANNELS);
  if (!channel || !isAllowedChannel(allowed, channel)) {
    return jsonResponse({
      response_type: "ephemeral",
      text: ":no_entry_sign: /hottake is not enabled in this channel. Ask an admin to add this channel id to ALLOWED_CHANNELS.",
    });
  }

  if (text.length === 0) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "Usage: `/hottake <your hot take>` - give me something to vote on.",
    });
  }

  ctx.waitUntil(
    postHotTakePoll(env.SLACK_BOT_TOKEN, channel, text).catch((error: unknown) => {
      console.error("failed to post hottake command poll", {
        channel,
        message: error instanceof Error ? error.message : String(error),
      });
    }),
  );

  return jsonResponse({
    response_type: "ephemeral",
    text: ":white_check_mark: Posted anonymously. Vote away!",
  });
}

/**
 * Button clicks. Slack posts a form-encoded body with the JSON payload in the
 * `payload` field and wants an answer within 3 seconds, so the KV write happens
 * before we reply and the chat.update that repaints the counts after.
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
      return textResponse(`hottake-bot ok - votes:${env.VOTES ? "on" : "off"}`);
    }

    return textResponse("not found", 404);
  },
};
