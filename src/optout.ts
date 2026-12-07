/**
 * Opting out of the bot reading your messages.
 *
 * Every `hot take: ...` message in an enabled channel becomes a poll, which is
 * the whole point until it happens to you and you would rather it had not. This
 * is the per-person switch for that: while someone is opted out, the message
 * handler leaves their takes alone. Nothing is posted, nothing is reacted to,
 * the words stay an ordinary message.
 *
 * `/hottake <take>` keeps working while opted out, because that is the person
 * asking for a poll rather than the bot helping itself to their message. Admin
 * tools are unaffected too: an admin can still put a poll under a message by
 * hand.
 *
 * State lives in KV at `config:optout:<user id>`, one small record with the
 * date it was turned on, so the switch survives redeploys. Unsubscribing
 * deletes the key, and a missing key means opted in, which is what everyone
 * starts as.
 */
import type { ReviewStore } from "./review";
import { slackApi } from "./slack";

const OPT_OUT_PREFIX = "config:optout:";
/** One reminder a day, so typing "hot take:" twice is not two notes. */
const NOTE_PREFIX = "optnote:";
const NOTE_TTL_SECONDS = 60 * 60 * 24;

export interface OptOutEnv {
  SLACK_BOT_TOKEN: string;
  VOTES?: ReviewStore;
}

export interface OptOutRecord {
  /** Unix ms, when the person turned it off. */
  at: number;
}

function optOutKey(userId: string): string {
  return `${OPT_OUT_PREFIX}${userId}`;
}

function noteKey(userId: string): string {
  return `${NOTE_PREFIX}${userId}`;
}

function ephemeral(text: string): Response {
  return Response.json({ response_type: "ephemeral", text });
}

/**
 * True when this person asked not to be read. Unreadable storage counts as
 * opted in: dropping every take because KV hiccuped is worse than one poll
 * someone did not want.
 */
export async function isOptedOut(
  store: ReviewStore | undefined,
  userId: string | undefined,
): Promise<boolean> {
  if (!store || !userId) return false;
  try {
    return (await store.get(optOutKey(userId))) !== null;
  } catch (error) {
    console.error("optout: could not read the opt-out state", { userId, error });
    return false;
  }
}

export async function optOut(store: ReviewStore, userId: string): Promise<void> {
  const record: OptOutRecord = { at: Date.now() };
  await store.put(optOutKey(userId), JSON.stringify(record));
}

/** Returns whether there was anything to turn back on. */
export async function optIn(store: ReviewStore, userId: string): Promise<boolean> {
  const wasOptedOut = (await store.get(optOutKey(userId))) !== null;
  if (wasOptedOut) await store.delete(optOutKey(userId));
  return wasOptedOut;
}

export async function getOptOut(
  store: ReviewStore | undefined,
  userId: string,
): Promise<OptOutRecord | null> {
  if (!store) return null;
  try {
    const raw = await store.get(optOutKey(userId));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<OptOutRecord>;
    return typeof parsed.at === "number" ? { at: parsed.at } : { at: 0 };
  } catch (error) {
    console.error("optout: stored record is unreadable", { userId, error });
    return { at: 0 };
  }
}

/**
 * `opt out`, `optout`, `unsubscribe`; `opt in`, `optin`, `subscribe`; a bare
 * `opt` for the current state. Returns null for anything that is a normal take,
 * so `/hottake opioid crisis is real` still posts.
 */
export function optSubcommand(text: string): "out" | "in" | "status" | null {
  const trimmed = text.trim().toLowerCase();
  if (/^opt[\s_-]?out$|^unsubscribe$|^mute$/.test(trimmed)) return "out";
  if (/^opt[\s_-]?in$|^subscribe$|^unmute$/.test(trimmed)) return "in";
  if (/^opt$|^opt[\s_-]?status$|^opt[\s_-]?out[\s_-]?status$/.test(trimmed)) return "status";
  return null;
}

export async function handleOptCommand(
  env: OptOutEnv,
  params: URLSearchParams,
  text: string,
): Promise<Response> {
  const action = optSubcommand(text) ?? "status";
  const userId = params.get("user_id") ?? "";
  const store = env.VOTES;

  if (!userId) return ephemeral(":warning: I could not tell who ran that. Try again from the command.");
  if (!store) {
    return ephemeral(
      ":warning: There is no storage bound (VOTES), so I cannot remember an opt-out. Tell an admin to check the KV binding.",
    );
  }

  if (action === "out") {
    try {
      await optOut(store, userId);
    } catch (error) {
      console.error("optout: could not save the opt-out", { userId, error });
      return ephemeral(":warning: Could not save that just now. Try again in a moment.");
    }
    return ephemeral(
      [
        ":heavysob: Opted out. I will leave your `hot take:` messages alone from now on: no poll, no buttons, nothing said.",
        "`/hottake <take>` still posts, because that is you asking. `/hottake opt in` undoes this.",
      ].join("\n"),
    );
  }

  if (action === "in") {
    let wasOptedOut = false;
    try {
      wasOptedOut = await optIn(store, userId);
    } catch (error) {
      console.error("optout: could not clear the opt-out", { userId, error });
      return ephemeral(":warning: Could not change that just now. Try again in a moment.");
    }
    return ephemeral(
      wasOptedOut
        ? ":white_check_mark: Opted back in. Your `hot take:` messages become polls again."
        : ":white_check_mark: You were never opted out, so nothing changed.",
    );
  }

  const record = await getOptOut(store, userId);
  if (!record) {
    return ephemeral(
      "You are opted in: your `hot take:` messages become polls. `/hottake opt out` stops that.",
    );
  }
  const when = record.at > 0 ? ` since <!date^${Math.floor(record.at / 1000)}^{date_short}|recently>` : "";
  return ephemeral(
    "You are opted out" + when + ". `/hottake opt in` turns polls on your messages back on.",
  );
}

/**
 * Tells someone their take was left alone, once a day, because a take that
 * silently does nothing looks like the bot is broken. Best effort: the skip
 * already happened by the time this runs.
 */
export async function noteSkippedTake(
  env: OptOutEnv,
  channelId: string,
  userId: string,
): Promise<void> {
  const store = env.VOTES;
  if (!store) return;

  try {
    if ((await store.get(noteKey(userId))) !== null) return;
    await store.put(noteKey(userId), "1", { expirationTtl: NOTE_TTL_SECONDS });
  } catch (error) {
    console.error("optout: could not throttle the note", { userId, error });
  }

  try {
    await slackApi("chat.postEphemeral", env.SLACK_BOT_TOKEN, {
      channel: channelId,
      user: userId,
      text: ":speech_balloon: You are opted out of the hot take bot, so I left that message as it is. `/hottake opt in` puts polls back on your takes.",
    });
  } catch (error) {
    console.error("optout: could not send the skipped-take note", { channelId, userId, error });
  }
}
