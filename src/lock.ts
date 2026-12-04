/**
 * Channel lock: make a channel read-only for everyone except admins.
 *
 * Slack's own "who can post here" setting lives behind
 * `admin.conversations.setConversationPrefs`, which needs an app installed on an
 * entire Enterprise org with an admin scope. This bot is a workspace app, so it
 * cannot call that. Instead the lock is enforced as messages arrive: when a
 * channel is locked and someone who is not a bot admin posts, the message is
 * deleted and the sender gets one ephemeral note explaining why.
 *
 * Deleting somebody else's message is the part Slack does not hand to bots:
 * `chat.delete` with a bot token only removes messages that bot posted and
 * answers `cant_delete_message` for anyone else's. A user token belonging to
 * someone who is allowed to delete other people's messages (a workspace admin)
 * can. That token goes in `SLACK_ADMIN_TOKEN`; without it the lock still tracks
 * state, but it can only tell people the channel is closed.
 *
 * Lock state lives in KV under `config:locked:<channel>`, so it survives
 * redeploys and both commands and message events see the same answer.
 */
import { getAdmins, requireAdmin } from "./admins";
import type { ReviewStore } from "./review";
import { slackApi } from "./slack";

const LOCK_PREFIX = "config:locked:";
const WARN_PREFIX = "lockwarn:";
/** One note per person per hour, so a chatty person does not get buried. */
const WARN_TTL_SECONDS = 60 * 60;

/** How someone turns the lock on and off. */
const LOCK_OFF_WORDS = ["off", "unlock", "open", "false", "no"];
const LOCK_ON_WORDS = ["", "on", "lock", "closed", "true", "yes"];

export interface LockEnv {
  SLACK_BOT_TOKEN: string;
  /**
   * Optional xoxp token from a workspace admin, used only to delete other
   * people's messages while a channel is locked. Never posted anywhere and
   * never falls back into a response.
   */
  SLACK_ADMIN_TOKEN?: string;
  ALLOWED_CHANNELS?: string;
  ADMINS?: string;
  VOTES?: ReviewStore;
}

export interface ChannelLock {
  /** Who fired it. */
  by: string;
  /** Unix ms. */
  at: number;
}

function lockKey(channelId: string): string {
  return `${LOCK_PREFIX}${channelId}`;
}

function ephemeral(text: string): Response {
  return Response.json({ response_type: "ephemeral", text });
}

/**
 * `lock`, `lock off`, `lock on`, or `unlock` after `/hottake`.
 *
 * Returns the word the lock handler should act on, `""` for a bare `lock`, or
 * null when the text is a normal hot take. Kept here so the router in
 * worker.ts does not have to know the vocabulary.
 */
export function lockSubcommand(text: string): string | null {
  const trimmed = text.trim();
  if (/^unlock$/i.test(trimmed)) return "off";
  const match = /^lock(?:\s+(.*))?$/i.exec(trimmed);
  if (!match) return null;
  return (match[1] ?? "").trim().toLowerCase();
}

export async function isChannelLocked(
  store: ReviewStore | undefined,
  channelId: string,
): Promise<boolean> {
  if (!store) return false;
  try {
    return (await store.get(lockKey(channelId))) !== null;
  } catch (error) {
    console.error("lock: could not read the lock state", { channelId, error });
    return false;
  }
}

export async function getChannelLock(
  store: ReviewStore | undefined,
  channelId: string,
): Promise<ChannelLock | null> {
  if (!store) return null;
  try {
    const raw = await store.get(lockKey(channelId));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<ChannelLock>;
    return { by: parsed.by ?? "unknown", at: parsed.at ?? 0 };
  } catch (error) {
    console.error("lock: could not parse the lock state", { channelId, error });
    return { by: "unknown", at: 0 };
  }
}

async function saveLock(
  store: ReviewStore,
  channelId: string,
  by: string,
): Promise<void> {
  const value: ChannelLock = { by, at: Date.now() };
  await store.put(lockKey(channelId), JSON.stringify(value));
}

async function clearLock(store: ReviewStore, channelId: string): Promise<void> {
  await store.delete(lockKey(channelId));
}

/**
 * Deletes one message while the channel is locked.
 *
 * The admin token is preferred because the bot token can only remove the bot's
 * own posts. Returns whether the message is actually gone.
 */
async function deleteMessage(
  env: LockEnv,
  channelId: string,
  ts: string,
): Promise<boolean> {
  const token = env.SLACK_ADMIN_TOKEN ?? env.SLACK_BOT_TOKEN;
  try {
    await slackApi("chat.delete", token, { channel: channelId, ts });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("lock: could not delete a message", {
      channelId,
      ts,
      token: env.SLACK_ADMIN_TOKEN ? "user" : "bot",
      slackError: message,
    });
    return false;
  }
}

/** Tells the sender why their message went away, at most once an hour. */
async function warnSender(
  env: LockEnv,
  channelId: string,
  userId: string,
  removed: boolean,
): Promise<void> {
  const store = env.VOTES;
  if (!store) return;
  const warnKey = `${WARN_PREFIX}${channelId}:${userId}`;
  try {
    if ((await store.get(warnKey)) !== null) return;
    await store.put(warnKey, "1", { expirationTtl: WARN_TTL_SECONDS });
  } catch (error) {
    // Throttling is a nicety, not a reason to stay quiet.
    console.error("lock: could not throttle the warning", { channelId, userId, error });
  }

  const text = removed
    ? ":lock: This channel is locked right now, so only admins can post. Your message was removed."
    : ":lock: This channel is locked right now, so only admins can post.";
  try {
    await slackApi("chat.postEphemeral", env.SLACK_BOT_TOKEN, {
      channel: channelId,
      user: userId,
      text,
    });
  } catch (error) {
    console.error("lock: could not send the warning", { channelId, userId, error });
  }
}

/**
 * Runs before anything else in the message handler.
 *
 * Returns true when the message was handled by the lock: the take is not
 * processed, the anchor is not refreshed, and nobody sees it. Admins fall
 * through so they can still post takes in a locked channel.
 */
export async function enforceChannelLock(
  env: LockEnv,
  channelId: string,
  ts: string | undefined,
  userId: string,
): Promise<boolean> {
  if (!env.VOTES) return false;
  if (!(await isChannelLocked(env.VOTES, channelId))) return false;

  const admins = await getAdmins(env.VOTES, env.ADMINS);
  if (admins.includes(userId)) return false;

  const removed = ts ? await deleteMessage(env, channelId, ts) : false;
  await warnSender(env, channelId, userId, removed);
  return true;
}

/** Posts in the channel. Returns a Slack error message, or null when it went out. */
async function announce(
  env: LockEnv,
  channelId: string,
  text: string,
): Promise<string | null> {
  try {
    await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
      channel: channelId,
      text,
      unfurl_links: "false",
      unfurl_media: "false",
    });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * `/hottake-lock` and `/hottake lock|unlock`, admins only.
 *
 * Admins only, and any channel the bot has been invited to: a lock is a
 * moderation tool, so it should not be limited to the channels that accept hot
 * takes.
 */
export async function handleLockCommand(
  env: LockEnv,
  params: URLSearchParams,
  text: string,
): Promise<Response> {
  const access = await requireAdmin(env, params, false);
  if (access instanceof Response) return access;

  const store = env.VOTES;
  if (!store) {
    return ephemeral(":warning: A channel lock needs the VOTES KV namespace.");
  }

  const channelId = access.channel;
  if (channelId.length === 0) {
    return ephemeral(":warning: Slack did not say which channel this ran in. Run it inside the channel you want to lock.");
  }
  if (channelId.startsWith("D")) {
    return ephemeral(":warning: A DM cannot be locked. Run this in a channel.");
  }

  const verb = text.trim().toLowerCase();
  if (!LOCK_OFF_WORDS.includes(verb) && !LOCK_ON_WORDS.includes(verb)) {
    return ephemeral(
      "Usage: `/hottake lock` closes this channel, `/hottake lock off` opens it again.",
    );
  }
  const actorId = params.get("user_id") ?? "an admin";

  if (LOCK_OFF_WORDS.includes(verb)) {
    await clearLock(store, channelId);
    const problem = await announce(env, channelId, ":unlock: This channel is open again.");
    if (problem) {
      console.error("lock: unlocked but could not announce", { channelId, slackError: problem });
    }
    return ephemeral(":unlock: Unlocked. Everyone can post in this channel again.");
  }

  if (await isChannelLocked(store, channelId)) {
    const current = await getChannelLock(store, channelId);
    const who = current && current.by !== "unknown" ? ` <@${current.by}>` : "";
    return ephemeral(`:lock: This channel is already locked${who}. \`/hottake lock off\` opens it.`);
  }

  // The announcement doubles as the membership check: if the bot is not in the
  // channel it gets no message events there, so a lock would be a no-op.
  const problem = await announce(
    env,
    channelId,
    `:lock: This channel is locked by <@${actorId}>. Only admins can post until an admin runs \`/hottake lock off\`.`,
  );
  if (problem) {
    return ephemeral(
      `:warning: I could not post in this channel, so I cannot watch it either: ${problem}. Invite me to the channel and try again.`,
    );
  }

  await saveLock(store, channelId, actorId);

  if (env.SLACK_ADMIN_TOKEN) {
    return ephemeral(
      ":lock: Locked. New messages from anyone who is not an admin get deleted as they arrive.",
    );
  }
  // Better to say this now than to let an admin believe the channel is closed.
  return ephemeral(
    ":lock: Locked, but Slack only lets a bot delete its own messages. Without "
      + "`SLACK_ADMIN_TOKEN` (an admin's user token) I can tell people the channel "
      + "is closed, but their posts stay up. See the README for the scopes.",
  );
}
