import { getAdmins } from "./admins";
import {
  deletePollData,
  getChannelAnchor,
  getTrackedPoll,
  saveChannelAnchor,
} from "./polls";
import { slackApi } from "./slack";
import type { VoteStore } from "./votes";

/**
 * Message shortcuts: right-click (or ···) a message → Apps → this shortcut.
 * Slack posts the same form-encoded `payload` field to /slack/interactions, but
 * with a `callback_id` instead of `actions`. A message shortcut arrives as
 * `type: "message_action"`; only global shortcuts use `type: "shortcut"`, and
 * treating the two as one is why a shortcut can look like it does nothing at
 * all. Message shortcuts also carry a `response_url`, which is where the reply
 * goes. The callback id is registered in the app config, so it has to match
 * what is typed there. Documented in the README.
 */
export const ACTION_DELETE_BOT_MESSAGE = "hottake_delete_bot_message";

/** Accepted callback ids, in case the app config spells it differently. */
const DELETE_CALLBACKS = new Set([
  ACTION_DELETE_BOT_MESSAGE,
  "hottake_delete_message",
  "delete_bot_message",
]);

/** Only the parts of a message shortcut payload this bot reads. */
export interface MessageShortcutPayload {
  type?: string;
  callback_id?: string;
  response_url?: string;
  user?: { id?: string };
  channel?: { id?: string };
  message?: { ts?: string; user?: string; bot_id?: string; text?: string };
}

/** Payload types that mean "a shortcut was used", not a button press. */
export function isShortcutPayload(type: string | undefined): boolean {
  return type === "message_action" || type === "shortcut";
}

export interface ShortcutEnv {
  SLACK_BOT_TOKEN: string;
  ADMINS?: string;
  VOTES?: VoteStore;
}

/**
 * The bot's own user id, needed to tell its messages from everyone else's.
 * `auth.test` needs no extra scope, and an isolate keeps the answer around, so
 * this costs one call per cold start rather than one per click.
 */
let cachedBotUserId: string | undefined;

async function botUserId(botToken: string): Promise<string> {
  if (cachedBotUserId) return cachedBotUserId;
  const result = await slackApi("auth.test", botToken, {});
  const id = typeof result.user_id === "string" ? result.user_id : "";
  if (!id) throw new Error("auth.test returned no user_id");
  cachedBotUserId = id;
  return id;
}

/**
 * Turns the reply text into the answer for the interaction. The text is sent by
 * `replyToShortcut`, because a shortcut's answer goes to its `response_url`
 * rather than back through the request body.
 */
function reply(text: string): string {
  return text;
}

function capitalize(text: string): string {
  return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Handles the admin's "delete this bot message" shortcut. Slack's chat.delete
 * only removes a token's own messages, which is exactly what is wanted here, so
 * no admin user token is involved: this is the one deletion path that works
 * with the bot token alone.
 *
 * Returns the text to show the admin who used the shortcut.
 */
export async function handleMessageShortcut(
  env: ShortcutEnv,
  payload: MessageShortcutPayload,
): Promise<string> {
  const callbackId = payload.callback_id ?? "";

  if (!DELETE_CALLBACKS.has(callbackId)) {
    console.warn("unknown message shortcut", { callbackId });
    return reply(
      `:warning: I got a shortcut called \`${callbackId || "(none)"}\`, but the only one I handle is \`${ACTION_DELETE_BOT_MESSAGE}\`. Check the shortcut's callback id in the app config.`,
    );
  }

  const userId = payload.user?.id ?? "";
  const channel = payload.channel?.id ?? "";
  const ts = payload.message?.ts ?? "";

  if (!userId || !channel || !ts) {
    return reply(":warning: I couldn't tell which message you meant. Try the shortcut again on the message itself.");
  }

  const admins = await getAdmins(env.VOTES, env.ADMINS);
  if (!admins.includes(userId)) {
    return reply(":lock: Only configured bot admins can delete bot messages.");
  }

  let botId = "";
  try {
    botId = await botUserId(env.SLACK_BOT_TOKEN);
  } catch (error) {
    // Without the id the delete is still worth trying: Slack's own error says
    // whether the message was mine to begin with.
    console.warn("could not resolve the bot user id", { message: errorText(error) });
  }

  if (botId && payload.message?.user && payload.message.user !== botId) {
    return reply(
      ":no_entry_sign: That message isn't mine, and Slack only lets a bot delete its own messages. An admin has to remove that one by hand.",
    );
  }

  let deleted = false;
  let alreadyGone = false;
  try {
    await slackApi("chat.delete", env.SLACK_BOT_TOKEN, { channel, ts });
    deleted = true;
  } catch (error) {
    const message = errorText(error);
    if (message.includes("message_not_found")) {
      alreadyGone = true;
    } else {
      console.error("shortcut could not delete the message", { channel, ts, message });
      return reply(
        `:warning: Slack wouldn't let me delete that message (\`${message}\`). If it isn't mine, only an admin's user token can remove it.`,
      );
    }
  }

  // The post is gone (or was already), so its records should not outlive it.
  const notes: string[] = [];

  if (env.VOTES) {
    const poll = await getTrackedPoll(env.VOTES, channel, ts).catch(() => null);
    if (poll) {
      try {
        await deletePollData(env.VOTES, poll);
        notes.push("its votes are cleared too");
      } catch (error) {
        console.error("shortcut could not clear the poll", { channel, ts, message: errorText(error) });
        notes.push("but its votes are still stored, so `/hottake-admin reset` may still find it");
      }
    }

    const anchor = await getChannelAnchor(env.VOTES, channel).catch(() => null);
    if (anchor && anchor.ts === ts) {
      try {
        // Keep the words, drop the ts, so the next message reposts it at the
        // bottom instead of pointing at a deleted message.
        await saveChannelAnchor(env.VOTES, channel, {
          text: anchor.text,
          previousTs: (anchor.previousTs ?? []).filter((previous) => previous !== ts),
        });
        notes.push("it was the channel anchor, so a fresh one goes up on the next message (`/hottake-anchor off` stops that)");
      } catch (error) {
        console.error("shortcut could not reset the anchor", { channel, message: errorText(error) });
      }
    }
  }

  const suffix = notes.length > 0 ? ` ${capitalize(notes.join(", "))}.` : "";

  if (alreadyGone) {
    return reply(`:wastebasket: That message was already gone.${suffix}`);
  }

  if (!deleted) {
    return reply(":warning: Something went wrong deleting that message. Try again?");
  }

  return reply(`:wastebasket: Deleted.${suffix}`);
}

/** Only the response urls Slack hands out are worth posting to. */
function safeResponseUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "hooks.slack.com" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Shows the result of the shortcut to the person who used it. A message
 * shortcut payload carries a `response_url` that posts only to them, which is
 * the one reply route Slack documents for shortcuts. If that is missing or
 * refused, fall back to an ordinary ephemeral message.
 */
export async function replyToShortcut(
  env: ShortcutEnv,
  payload: MessageShortcutPayload,
  text: string,
): Promise<void> {
  const url = safeResponseUrl(payload.response_url);
  if (url) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response_type: "ephemeral", text }),
      });
      if (response.ok) return;
      console.warn("shortcut response_url refused the reply", { status: response.status });
    } catch (error) {
      console.warn("shortcut response_url failed", { message: errorText(error) });
    }
  }

  const channel = payload.channel?.id ?? "";
  const user = payload.user?.id ?? "";
  if (!channel || !user) return;
  try {
    await slackApi("chat.postEphemeral", env.SLACK_BOT_TOKEN, { channel, user, text });
  } catch (error) {
    console.error("could not tell the admin what happened", { message: errorText(error) });
  }
}
