/**
 * The hall of fame.
 *
 * Anyone who can post a take can nominate one. The nomination does not go into
 * the hall: it becomes a card in the decision channel, which is the review
 * channel the reviewers already use, and an admin hands out the trophy or bins
 * it. Induction is the only thing that writes to the hall, so nothing gets in
 * without a decision.
 *
 *   /hottake hof <take>        propose a take
 *   /hottake hof               read the hall
 *   /hottake hof remove <n>    admin: take an entry out
 *
 * `/hottake-hof` works too, once the command is registered in the app config;
 * the `/hottake hof` form needs nothing new in Slack, which is why it is the
 * documented one.
 *
 * Storage, in the same KV namespace as the votes:
 *
 *   hof:entry:<id>   JSON: the take, its status, and who decided
 *   hof:index        JSON array of inducted ids, in induction order
 *   hof:seen:<hash>  the text's fingerprint -> the id it already belongs to, so
 *                    the same take cannot be proposed or inducted twice
 *
 * Pending proposals expire after 90 days, which is long enough to survive a
 * quiet fortnight and short enough that the namespace does not fill with takes
 * nobody decided on. Inducted entries never expire: the hall is the point.
 */
import { getAdmins } from "./admins";
import type { BlockActionPayload } from "./interactions";
import { QUESTION_MAX_LENGTH, truncateQuestion } from "./polls";
import type { ReviewStore } from "./review";
import { getReviewChannel } from "./reviewers";
import { slackApi } from "./slack";

export const ACTION_HOF_INDUCT = "hottake_hof_induct";
export const ACTION_HOF_REJECT = "hottake_hof_reject";

const VALUE_VERSION = "h1";
const ENTRY_PREFIX = "hof:entry:";
const SEEN_PREFIX = "hof:seen:";
const INDEX_KEY = "hof:index";
const PENDING_TTL_SECONDS = 60 * 60 * 24 * 90;
/** Enough to read in one ephemeral message without hitting Slack's text cap. */
const HALL_LIMIT = 20;

/** The pieces of Env the hall needs. The worker's Env satisfies all of them. */
export interface HofEnv {
  SLACK_BOT_TOKEN: string;
  ADMINS?: string;
  REVIEW_CHANNEL?: string;
  VOTES?: ReviewStore;
}

export type HofStatus = "pending" | "inducted" | "rejected";

export interface HofEntry {
  id: string;
  text: string;
  status: HofStatus;
  proposedBy: string;
  proposedAt: number;
  /** Where the proposal was made: the induction announcement goes back here. */
  sourceChannel: string;
  /** The decision card, so a decision can be painted over it. */
  cardChannel?: string;
  cardTs?: string;
  decidedBy?: string;
  decidedAt?: number;
}

function ephemeral(text: string): Response {
  return new Response(JSON.stringify({ response_type: "ephemeral", text }), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** Slack mrkdwn treats &, < and > as markup, and a take can contain any of them. */
function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A take on one line reads the same however it was typed. */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function quote(text: string): string {
  return escapeMrkdwn(text)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/**
 * The same take typed twice has to land in the same place. The full text is
 * the key because a take is short, and hex of a digest keeps KV keys small.
 */
async function fingerprint(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizeText(text).toLowerCase());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// ------------------------------------------------------------------ storage

async function saveEntry(store: ReviewStore, entry: HofEntry): Promise<void> {
  const body = JSON.stringify(entry);
  if (entry.status === "pending") {
    await store.put(`${ENTRY_PREFIX}${entry.id}`, body, { expirationTtl: PENDING_TTL_SECONDS });
    return;
  }
  await store.put(`${ENTRY_PREFIX}${entry.id}`, body);
}

function toEntry(id: string, raw: string): HofEntry | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof parsed.text !== "string") return null;

  const status = parsed.status;
  return {
    id,
    text: parsed.text,
    status: status === "inducted" || status === "rejected" ? status : "pending",
    proposedBy: typeof parsed.proposedBy === "string" ? parsed.proposedBy : "unknown",
    proposedAt: typeof parsed.proposedAt === "number" ? parsed.proposedAt : 0,
    sourceChannel: typeof parsed.sourceChannel === "string" ? parsed.sourceChannel : "",
    cardChannel: typeof parsed.cardChannel === "string" ? parsed.cardChannel : undefined,
    cardTs: typeof parsed.cardTs === "string" ? parsed.cardTs : undefined,
    decidedBy: typeof parsed.decidedBy === "string" ? parsed.decidedBy : undefined,
    decidedAt: typeof parsed.decidedAt === "number" ? parsed.decidedAt : undefined,
  };
}

export async function getHofEntry(store: ReviewStore, id: string): Promise<HofEntry | null> {
  const raw = await store.get(`${ENTRY_PREFIX}${id}`);
  return raw === null ? null : toEntry(id, raw);
}

/** Induction order, oldest first: the number an entry gets is its place here. */
export async function readHallIds(store: ReviewStore): Promise<string[]> {
  const raw = await store.get(INDEX_KEY);
  if (raw === null) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("the hall of fame index is not valid JSON, treating it as empty");
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.filter((value): value is string => typeof value === "string"))];
}

async function writeHallIds(store: ReviewStore, ids: string[]): Promise<void> {
  await store.put(INDEX_KEY, JSON.stringify(ids));
}

// ----------------------------------------------------------------- messages

export function hofCardBlocks(entry: HofEntry): unknown[] {
  const where =
    entry.sourceChannel.length > 0 ? ` in <#${entry.sourceChannel}>` : "";
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:trophy: *Proposed for the hall of fame*\n${quote(entry.text)}`,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `<@${entry.proposedBy}> proposed this${where}. Inducting posts it back there as a hall of fame entry.`,
        },
      ],
    },
    {
      type: "actions",
      block_id: "hottake_hof",
      elements: [
        {
          type: "button",
          action_id: ACTION_HOF_INDUCT,
          text: { type: "plain_text", text: "Induct" },
          style: "primary",
          value: `${VALUE_VERSION}|${entry.id}`,
        },
        {
          type: "button",
          action_id: ACTION_HOF_REJECT,
          text: { type: "plain_text", text: "Reject" },
          style: "danger",
          value: `${VALUE_VERSION}|${entry.id}`,
        },
      ],
    },
  ];
}

export function hofCardFallbackText(entry: HofEntry): string {
  return `Hall of fame proposal: ${entry.text} - induct to add it to the hall, reject to drop it.`;
}

function decidedCardBlocks(entry: HofEntry, position: number | undefined): unknown[] {
  const who = entry.decidedBy ? `<@${entry.decidedBy}>` : "an admin";
  const outcome =
    entry.status === "inducted"
      ? `:trophy: Inducted by ${who}${position ? ` as #${position}` : ""}.`
      : `:wastebasket: Rejected by ${who}. Nothing was added to the hall.`;
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `:trophy: *Hall of fame proposal*\n${quote(entry.text)}` },
    },
    { type: "context", elements: [{ type: "mrkdwn", text: outcome }] },
  ];
}

function decidedCardFallbackText(entry: HofEntry): string {
  return `Hall of fame proposal ${entry.status}: ${entry.text}`;
}

function inductionBlocks(text: string, position: number): unknown[] {
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:trophy: *Hot take hall of fame #${position}*\n${quote(text)}`,
      },
    },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: "Inducted by the admins. `/hottake hof` shows the whole thing." }],
    },
  ];
}

// --------------------------------------------------------------- proposing

export interface ProposeInput {
  text: string;
  proposedBy: string;
  sourceChannel: string;
  /** The channel the admins decide in: the card goes there. */
  queueChannel: string;
}

export type ProposeOutcome =
  | { kind: "queued"; entry: HofEntry }
  | { kind: "duplicate"; status: HofStatus; position?: number };

/**
 * Writes the proposal, then posts the card.
 *
 * The order matters: the entry is saved before the card exists so a fast click
 * still finds it, and the fingerprint is only written once the card is posted,
 * so a failed post does not burn the take for the next person who tries.
 */
export async function proposeTake(
  store: ReviewStore,
  botToken: string,
  input: ProposeInput,
): Promise<ProposeOutcome> {
  const text = normalizeText(input.text);
  const seenKey = `${SEEN_PREFIX}${await fingerprint(text)}`;

  const seen = await store.get(seenKey);
  if (seen !== null) {
    // A removed entry deletes its fingerprint, but the record can go stale in
    // other ways, so the entry itself decides whether this is a duplicate.
    const existing = await getHofEntry(store, seen).catch(() => null);
    if (existing) {
      const position =
        existing.status === "inducted" ? (await readHallIds(store)).indexOf(existing.id) + 1 : undefined;
      return { kind: "duplicate", status: existing.status, position };
    }
  }

  const entry: HofEntry = {
    id: crypto.randomUUID(),
    text,
    status: "pending",
    proposedBy: input.proposedBy,
    proposedAt: Date.now(),
    sourceChannel: input.sourceChannel,
  };
  await saveEntry(store, entry);

  try {
    const posted = await slackApi("chat.postMessage", botToken, {
      channel: input.queueChannel,
      text: hofCardFallbackText(entry),
      blocks: JSON.stringify(hofCardBlocks(entry)),
      unfurl_links: "false",
      unfurl_media: "false",
    });
    const ts = typeof posted.ts === "string" ? posted.ts : undefined;
    if (ts) {
      entry.cardChannel = input.queueChannel;
      entry.cardTs = ts;
      await saveEntry(store, entry);
    }
  } catch (error) {
    // The card is what makes the proposal real: no card, no proposal.
    await store.delete(`${ENTRY_PREFIX}${entry.id}`).catch(() => undefined);
    throw error;
  }

  await store.put(seenKey, entry.id);
  return { kind: "queued", entry };
}

// ------------------------------------------------------------ reading it

export async function hallText(store: ReviewStore | undefined): Promise<string> {
  if (!store) {
    return ":warning: The hall of fame needs the VOTES KV namespace bound on this worker.";
  }

  const ids = await readHallIds(store);
  if (ids.length === 0) {
    return ":trophy: *Hot take hall of fame*\nEmpty so far. Propose the first take with `/hottake hof <take>`.";
  }

  // Newest first, because that is what people came to see, but each entry keeps
  // the number of its induction order so the list stays referable.
  const shown = [...ids].reverse().slice(0, HALL_LIMIT);
  const entries = await Promise.all(
    shown.map((id) => getHofEntry(store, id).catch(() => null)),
  );

  const lines: string[] = [];
  shown.forEach((id, index) => {
    const entry = entries[index];
    if (!entry || entry.status !== "inducted") return;
    const position = ids.indexOf(id) + 1;
    lines.push(`*#${position}* ${escapeMrkdwn(entry.text)}`);
  });

  if (lines.length === 0) {
    return ":warning: The hall of fame index points at entries that are no longer there. Nothing to show.";
  }

  const hidden = ids.length - shown.length;
  const header = `:trophy: *Hot take hall of fame* - ${ids.length} inducted`;
  const footer = hidden > 0 ? `_${hidden} older ${hidden === 1 ? "entry" : "entries"} not shown._` : "";
  return [header, lines.join("\n"), footer].filter((part) => part.length > 0).join("\n\n");
}

export async function removeFromHall(store: ReviewStore, position: number): Promise<string> {
  const ids = await readHallIds(store);
  const id = ids[position - 1];
  if (!id) {
    return `:warning: There is no #${position} in the hall. \`/hottake hof\` shows what is there.`;
  }

  const entry = await getHofEntry(store, id);
  ids.splice(position - 1, 1);
  await writeHallIds(store, ids);
  await store.delete(`${ENTRY_PREFIX}${id}`);
  if (entry) {
    // Gone from the hall, so it can be proposed again if it earns another run.
    await store.delete(`${SEEN_PREFIX}${await fingerprint(entry.text)}`).catch(() => undefined);
  }
  return `:wastebasket: Removed #${position} from the hall. The entries above it shift down by one.`;
}

// ------------------------------------------------------------- interactions

export interface ParsedHofAction {
  decision: "inducted" | "rejected";
  id: string;
  userId: string;
  cardChannel?: string;
  messageTs?: string;
}

export function parseHofAction(payload: BlockActionPayload): ParsedHofAction | null {
  const action = payload.actions?.[0];
  const decision: "inducted" | "rejected" | null =
    action?.action_id === ACTION_HOF_INDUCT
      ? "inducted"
      : action?.action_id === ACTION_HOF_REJECT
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
    cardChannel: payload.container?.channel_id ?? payload.channel?.id,
    messageTs: payload.container?.message_ts ?? payload.message?.ts,
  };
}

export interface ApplyHofResult {
  /** Ephemeral text for the admin who clicked. */
  text: string;
  /** Repainting the card (and announcing) happens after the ack. */
  finish: (() => Promise<void>) | null;
}

/**
 * Records the decision, then hands back the work that must not block Slack's 3
 * second ack: repainting the card and posting the induction.
 *
 * The admin check lives here rather than in the card, because the card is only
 * a picture: anyone holding the button value could post it, and the buttons
 * have to answer only admins.
 */
export async function applyHofDecision(
  parsed: ParsedHofAction,
  botToken: string,
  store: ReviewStore | undefined,
  admins: string[],
): Promise<ApplyHofResult> {
  if (!admins.includes(parsed.userId)) {
    return {
      text: ":lock: Only bot admins can decide a hall of fame proposal. Ask one of them to click it.",
      finish: null,
    };
  }

  if (!store) {
    return {
      text: ":warning: Hall of fame storage is not available: the VOTES KV namespace is not bound on this worker. Nothing was changed.",
      finish: null,
    };
  }

  const entry = await getHofEntry(store, parsed.id);
  if (!entry) {
    return {
      text: ":warning: That proposal is gone. Pending ones are kept for 90 days, and a removed entry cannot be decided.",
      finish: null,
    };
  }

  if (entry.status !== "pending") {
    const who = entry.decidedBy ? ` by <@${entry.decidedBy}>` : "";
    return { text: `:information_source: Already ${entry.status}${who}. Nothing to do.`, finish: null };
  }

  entry.status = parsed.decision;
  entry.decidedBy = parsed.userId;
  entry.decidedAt = Date.now();

  let position: number | undefined;
  if (parsed.decision === "inducted") {
    const ids = await readHallIds(store);
    if (!ids.includes(entry.id)) ids.push(entry.id);
    // Index first: an entry that says inducted but is missing from the index
    // would show up nowhere, while the reverse is a harmless orphan the next
    // induction overwrites.
    await writeHallIds(store, ids);
    position = ids.indexOf(entry.id) + 1;
  }
  await saveEntry(store, entry);

  const finish = async () => {
    if (parsed.cardChannel && parsed.messageTs) {
      await slackApi("chat.update", botToken, {
        channel: parsed.cardChannel,
        ts: parsed.messageTs,
        text: decidedCardFallbackText(entry),
        blocks: JSON.stringify(decidedCardBlocks(entry, position)),
      });
    }

    if (entry.status !== "inducted" || !position || entry.sourceChannel.length === 0) return;
    await slackApi("chat.postMessage", botToken, {
      channel: entry.sourceChannel,
      text: `Hot take hall of fame #${position}: ${entry.text}`,
      blocks: JSON.stringify(inductionBlocks(entry.text, position)),
      unfurl_links: "false",
      unfurl_media: "false",
    });
  };

  return {
    text:
      parsed.decision === "inducted"
        ? `:trophy: Inducted as #${position}.`
        : ":wastebasket: Rejected. Nothing was added to the hall.",
    finish,
  };
}

// ----------------------------------------------------------------- commands

function hofHelp(): string {
  return [
    "*Hot take hall of fame*",
    "`/hottake hof <take>` - propose a take",
    "`/hottake hof <message link>` - propose a take that is already posted",
    "`/hottake hof` - read the hall",
    "`/hottake hof remove <number>` - admin only",
    "The admins decide in the review channel.",
  ].join("\n");
}

/**
 * `/hottake hof ...` returns the rest of the text, `null` when this is an
 * ordinary take. `/hottake hofstival` is a take, not a command.
 */
export function hofSubcommand(text: string): string | null {
  const match = /^hof\b\s*([\s\S]*)$/i.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}

/**
 * A copied Slack message link, which is how you nominate a take someone else
 * posted without retyping it. The `?thread_ts=` tail Slack adds is ignored.
 */
const MESSAGE_LINK =
  /^<?https:\/\/[a-z0-9.-]*slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?[^\s>]*)?>?$/i;

export function parseMessageLink(text: string): { channel: string; ts: string } | null {
  const match = MESSAGE_LINK.exec(text.trim());
  if (!match) return null;
  return { channel: match[1], ts: `${match[2]}.${match[3]}` };
}

async function fetchLinkedTake(
  botToken: string,
  link: { channel: string; ts: string },
): Promise<string> {
  const result = await slackApi("conversations.history", botToken, {
    channel: link.channel,
    latest: link.ts,
    oldest: link.ts,
    inclusive: "true",
    limit: "1",
  });

  const messages = Array.isArray(result.messages) ? (result.messages as { text?: unknown }[]) : [];
  const text = messages
    .map((message) => (typeof message.text === "string" ? message.text : ""))
    .find((candidate) => candidate.trim().length > 0);

  if (!text) throw new Error("that message has no text to nominate");
  // A nominated `hot take: ...` should lose the prefix: the hall shows the take.
  return truncateQuestion(text.replace(/^\s*hot\s+take\s*:\s*/i, "").trim());
}

export async function handleHofCommand(
  env: HofEnv,
  params: URLSearchParams,
  text: string,
): Promise<Response> {
  const actorId = params.get("user_id") ?? "";
  const channel = params.get("channel_id") ?? "";
  const store = env.VOTES;

  const trimmed = text.trim();
  const [verbRaw, ...rest] = trimmed.split(/\s+/);
  const verb = trimmed.length === 0 ? "list" : (verbRaw ?? "").toLowerCase();

  if (verb === "list" || verb === "hall" || verb === "show") {
    return ephemeral(await hallText(store));
  }

  if (verb === "help" || verb === "?") return ephemeral(hofHelp());

  const admins = await getAdmins(store, env.ADMINS);

  if (verb === "remove" || verb === "drop" || verb === "delete") {
    if (!admins.includes(actorId)) {
      return ephemeral(":lock: Only bot admins can take an entry out of the hall of fame.");
    }
    if (!store) return ephemeral(":warning: That needs the VOTES KV namespace bound on this worker.");

    const position = Number.parseInt(rest[0] ?? "", 10);
    if (!Number.isFinite(position) || position < 1) {
      return ephemeral("Usage: `/hottake hof remove <number>` - the number `/hottake hof` shows next to an entry.");
    }
    try {
      return ephemeral(await removeFromHall(store, position));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error("could not remove a hall of fame entry", { position, message: detail });
      return ephemeral(`:warning: Couldn't remove that: ${detail}`);
    }
  }

  // Anything else is the take itself. `propose` is optional because the short
  // form is the one people will type.
  const takeText =
    verb === "propose" || verb === "add" || verb === "nominate" ? rest.join(" ").trim() : trimmed;

  if (takeText.length === 0) return ephemeral(hofHelp());
  if (!store) {
    return ephemeral(
      ":warning: The hall of fame needs the VOTES KV namespace bound on this worker. Nothing was saved.",
    );
  }
  if (admins.length === 0) {
    return ephemeral(
      ":warning: Nobody could decide a hall of fame proposal right now: no bot admins are configured. An admin adds them with `/hottake-admin admins add @person`, or ids in `ADMINS` in wrangler.toml.",
    );
  }

  const queueChannel = await getReviewChannel(store, env.REVIEW_CHANNEL);
  if (!queueChannel) {
    return ephemeral(
      ":warning: There is nowhere to send hall of fame proposals yet. An admin runs `/hottake-reviewers channel` inside the channel that should hold the decisions, then proposes again. Nothing was lost, send it once more after.",
    );
  }
  if (queueChannel === channel) {
    return ephemeral(
      ":no_entry_sign: Propose a take from the channel it came from. This is the channel where the admins decide.",
    );
  }

  let submitted = takeText;
  const link = parseMessageLink(takeText);
  if (link) {
    try {
      submitted = await fetchLinkedTake(env.SLACK_BOT_TOKEN, link);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error("could not read the linked message for a hall of fame proposal", {
        channel: link.channel,
        ts: link.ts,
        message: detail,
      });
      return ephemeral(
        `:warning: I couldn't read that message (${detail}). Paste the take itself instead of the link.`,
      );
    }
  } else if (submitted.length > QUESTION_MAX_LENGTH) {
    return ephemeral(
      `:warning: That take is ${submitted.length} characters and the limit is ${QUESTION_MAX_LENGTH}. Trim it and send it again.`,
    );
  }

  try {
    const outcome = await proposeTake(store, env.SLACK_BOT_TOKEN, {
      text: submitted,
      proposedBy: actorId,
      sourceChannel: channel,
      queueChannel,
    });

    if (outcome.kind === "duplicate") {
      if (outcome.status === "inducted") {
        return ephemeral(
          `:trophy: That one is already in the hall of fame${outcome.position ? `, as #${outcome.position}` : ""}.`,
        );
      }
      if (outcome.status === "pending") {
        return ephemeral(":hourglass_flowing_sand: That one is already waiting on the admins.");
      }
      return ephemeral(":information_source: The admins already turned that one down.");
    }

    return ephemeral(
      ":trophy: Sent to the admins. If they induct it, it posts back here as a hall of fame entry.",
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error("could not post a hall of fame proposal", { channel, message: detail });
    return ephemeral(
      `:warning: I couldn't send that to the admins: ${detail}. The proposal was not kept, try again in a moment.`,
    );
  }
}
