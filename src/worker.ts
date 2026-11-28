import { isAllowedChannel, parseAllowedChannels } from "./channels";
import { postHotTakePoll } from "./polls";
import { verifySlackRequest } from "./verify";

export interface Env {
  /** Wrangler secret. App → Basic Information → Signing Secret. */
  SLACK_SIGNING_SECRET: string;
  /** Wrangler secret. Bot token with chat:write and reactions:write. */
  SLACK_BOT_TOKEN: string;
  /** Plain var, comma-separated channel ids. */
  ALLOWED_CHANNELS?: string;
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

  // Acknowledge Slack immediately, do the API calls after the response.
  ctx.waitUntil(
    postHotTakePoll(env.SLACK_BOT_TOKEN, channelId, question).catch((error: unknown) => {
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
      text: "Usage: `/hottake <your hot take>` — give me something to vote on.",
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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/slack/events") return handleEvent(request, env, ctx);
    if (url.pathname === "/slack/commands") return handleCommand(request, env, ctx);

    if (url.pathname === "/" || url.pathname === "/health") {
      return textResponse("hottake-bot ok");
    }

    return textResponse("not found", 404);
  },
};
