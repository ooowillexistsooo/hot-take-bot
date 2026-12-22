import {
  enableTestingChannel,
  getAllowedChannels,
  isAllowedChannel,
} from "./channels";
import {
  deletePollData,
  getChannelAnchor,
  getTrackedPoll,
  listTrackedPolls,
  postHotTakePoll,
  removeChannelAnchor,
  replaceChannelAnchor,
  refreshTrackedPoll,
  setPollClosed,
  truncateQuestion,
  type TrackedPoll,
} from "./polls";
import type { ReviewStore } from "./review";
import { mentionList, parseReviewerInput, splitIds } from "./reviewers";
import { slackApi } from "./slack";
import { findPollReply, readMessage } from "./takes";
import { VOTE_LABEL } from "./blocks";
import { resetVotes, setVoteCount, tallyVotes, type VoteChoice } from "./votes";

const ADMINS_KEY = "config:admins";
const ANCHOR_MAX_LENGTH = 2000;

export interface AdminEnv {
  SLACK_BOT_TOKEN: string;
  ALLOWED_CHANNELS?: string;
  ADMINS?: string;
  VOTES?: ReviewStore;
}

function ephemeral(text: string): Response {
  return new Response(JSON.stringify({ response_type: "ephemeral", text }), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface PollReference {
  channel: string;
  ts: string;
}

const BARE_TIMESTAMP = /^\d{10,}\.\d{1,6}$/;
const COMPACT_TIMESTAMP = /^\d{11,}$/;

function padTimestamp(value: string): string {
  const [seconds, fraction = ""] = value.split(".");
  const padded = fraction.padEnd(6, "0").slice(0, 6);
  return `${seconds}.${padded}`;
}

/** `1796107000000100` (as it appears after `p` in a link) to `1796107000.000100`. */
function compactTimestamp(digits: string): string | null {
  if (/^\d{10}$/.test(digits)) return `${digits}.000000`;
  if (COMPACT_TIMESTAMP.test(digits)) {
    return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
  }
  return null;
}

function timestampFrom(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  if (BARE_TIMESTAMP.test(text)) return padTimestamp(text);
  if (COMPACT_TIMESTAMP.test(text)) return compactTimestamp(text);
  return null;
}

/**
 * Slack links come in a handful of shapes and people paste all of them:
 * a bare `https://ws.slack.com/archives/C123/p1796107000000100` link, the
 * same wrapped in `<...>` (or with a `|label` after it), the `app.slack.com`
 * client link, a `slack://channel?…` deep link, and a raw timestamp.
 */
export function parsePollReference(
  input: string,
  defaultChannel: string,
): PollReference | null {
  const text = input
    .replace(/&amp;/g, "&")
    .replace(/[<>]/g, " ")
    .trim();

  const firstWord = text.split(/\s+/)[0]?.split("|")[0] ?? "";
  const bare = timestampFrom(firstWord);
  if (bare) return { channel: defaultChannel, ts: bare };

  const links = text.match(/(?:https?:\/\/|slack:\/\/)[^\s|]+/gi) ?? [];
  for (const raw of links) {
    const link = raw.replace(/[),.;'"]+$/, "");
    const reference = referenceFromLink(link);
    if (reference) return reference;
  }

  return null;
}

function referenceFromLink(link: string): PollReference | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }

  if (url.protocol === "slack:") {
    const channel = url.searchParams.get("id") ?? url.searchParams.get("channel");
    const ts = timestampFrom(
      url.searchParams.get("message") ??
        url.searchParams.get("message_ts") ??
        url.searchParams.get("thread_ts"),
    );
    if (channel && ts && /^[A-Z0-9]+$/i.test(channel)) {
      return { channel: channel.toUpperCase(), ts };
    }
    return null;
  }

  if (url.protocol !== "https:" || !/(^|\.)slack\.com$/i.test(url.hostname)) {
    return null;
  }

  const path = url.pathname.match(
    /\/(?:archives|messages)\/([A-Z0-9]+)\/(?:thread\/)?p?(\d{10,})/i,
  );
  const client = url.pathname.match(
    /\/client\/[^/]+\/([A-Z0-9]+)\/(?:thread\/)?p?(\d{10,})/i,
  );
  const inPath = path ?? client;
  if (inPath) {
    const ts = compactTimestamp(inPath[2]);
    if (ts) return { channel: inPath[1].toUpperCase(), ts };
  }

  const clientThread = url.pathname.match(
    /\/client\/[^/]+\/([A-Z0-9]+)\/thread\/[A-Z0-9]+-(\d{10,}\.\d{1,6})/i,
  );
  if (clientThread) {
    return {
      channel: clientThread[1].toUpperCase(),
      ts: padTimestamp(clientThread[2]),
    };
  }

  const channel = url.searchParams.get("channel") ?? url.searchParams.get("cid");
  const ts = timestampFrom(
    url.searchParams.get("message_ts") ??
      url.searchParams.get("ts") ??
      url.searchParams.get("thread_ts"),
  );
  if (channel && ts) return { channel: channel.toUpperCase(), ts };

  return null;
}

export async function getAdmins(
  store: ReviewStore | undefined,
  envList: string | undefined,
): Promise<string[]> {
  if (store) {
    try {
      const stored = await store.get(ADMINS_KEY);
      if (stored !== null) return splitIds(stored);
    } catch (error) {
      console.error("could not read the admin list from KV", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return splitIds(envList);
}

export async function saveAdmins(store: ReviewStore, ids: string[]): Promise<void> {
  await store.put(ADMINS_KEY, ids.join(","));
}

function adminHelp(): string {
  return [
    "*Hot take admin tools*",
    "`/hottake-admin recent` - list recent polls in this channel",
    "`/hottake-admin close <message link or timestamp>` - stop voting",
    "`/hottake-admin open <message link or timestamp>` - reopen voting",
    "`/hottake-admin reset <message link or timestamp>` - clear votes",
    "`/hottake-admin votes <up|mid|down> <number> <message link or timestamp>` - set a vote count by hand",
    "`/hottake-admin vote <message link>` - add a vote to a take the bot missed",
    "`/hottake-admin delete <message link or timestamp>` - delete a bot poll",
    "`/hottake-admin say <message>` - post a message as the bot (optionally start with <#channel>)",
    "`/hottake-admin reply <message link or timestamp> <message>` - reply in a thread as the bot",
    "`/hottake-admin admins [add|remove @person]` - manage admins",
    "`/hottake-join` - join and enable the current public channel for testing",
    "`/hottake-anchor <text|off>` - set or remove this channel's anchor",
    "`/hottake lock` - close this channel to everyone but admins",
    "`/hottake lock off` - open it again",
    "Hall of fame: read it with `/hottake hof`, propose with `/hottake hof <message link>`,",
    "induct or reject the card in the review channel, remove with `/hottake hof remove <number>`.",
    "Only tracked bot polls can be changed or deleted. A timestamp must be for a poll reply.",
  ].join("\n");
}

function responseUrl(params: URLSearchParams): string | null {
  const raw = params.get("response_url");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "hooks.slack.com" ? url.href : null;
  } catch {
    return null;
  }
}

async function postFollowup(url: string | null, text: string): Promise<void> {
  if (!url) {
    console.error("could not send admin command result: Slack response_url is missing or invalid");
    return;
  }
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ response_type: "ephemeral", text }),
  });
  if (!response.ok) throw new Error(`Slack response_url returned HTTP ${response.status}`);
}

function deferAdminOperation(
  params: URLSearchParams,
  ctx: ExecutionContext,
  label: string,
  operation: () => Promise<string>,
): Response {
  const url = responseUrl(params);
  ctx.waitUntil((async () => {
    let result: string;
    try {
      result = await operation();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`admin operation failed: ${label}`, { message: detail });
      result = `:warning: ${label} failed: ${detail}`;
    }

    try {
      await postFollowup(url, result);
    } catch (error) {
      console.error(`could not deliver admin result: ${label}`, {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  })());
  return ephemeral(`:hourglass_flowing_sand: ${label} in progress.`);
}

export async function requireAdmin(
  env: AdminEnv,
  params: URLSearchParams,
  checkAllowedChannel = true,
): Promise<{ channel: string } | Response> {
  const actorId = params.get("user_id") ?? "";
  const admins = await getAdmins(env.VOTES, env.ADMINS);
  if (!admins.includes(actorId)) return ephemeral(":lock: Only configured bot admins can use this.");

  const channel = params.get("channel_id") ?? "";
  if (checkAllowedChannel) {
    const allowed = await getAllowedChannels(env.VOTES, env.ALLOWED_CHANNELS);
    if (!isAllowedChannel(allowed, channel)) {
      return ephemeral(":no_entry_sign: Admin commands are only available in an ALLOWED_CHANNELS channel.");
    }
  }
  return { channel };
}

function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}

async function manageAdmins(
  env: AdminEnv,
  text: string,
): Promise<Response> {
  const [verbRaw, ...rest] = text.trim().split(/\s+/);
  const verb = (verbRaw ?? "").toLowerCase();
  const current = await getAdmins(env.VOTES, env.ADMINS);

  if (verb.length === 0 || verb === "list") {
    return ephemeral(
      current.length > 0
        ? `:mag: Bot admins: ${mentionList(current)}`
        : ":warning: No admins are configured. Add Slack user IDs to ADMINS in wrangler.toml and redeploy.",
    );
  }
  if (verb !== "add" && verb !== "remove") {
    return ephemeral("Usage: `/hottake-admin admins [add|remove @person]`.");
  }

  const parsed = parseReviewerInput(rest.join(" "));
  if (parsed.ids.length === 0) {
    return ephemeral(":warning: Mention people or paste their Slack user IDs.");
  }

  const next =
    verb === "add"
      ? [...new Set([...current, ...parsed.ids])]
      : current.filter((id) => !parsed.ids.includes(id));
  if (next.length === 0) {
    return ephemeral(":no_entry_sign: The admin list cannot be empty.");
  }
  if (!env.VOTES) {
    return ephemeral(":warning: Admin changes need the VOTES KV namespace.");
  }

  await saveAdmins(env.VOTES, next);
  return ephemeral(`:white_check_mark: Bot admins: ${mentionList(next)}`);
}

/** A cap so a typo cannot put an absurd number on a poll. */
const MAX_MANUAL_COUNT = 100000;

const VOTE_CHOICE_ALIASES: Record<string, VoteChoice> = {
  up: "up",
  upvote: "up",
  upvotes: "up",
  agree: "up",
  mid: "mid",
  middle: "mid",
  meh: "mid",
  down: "down",
  downvote: "down",
  downvotes: "down",
  disagree: "down",
};

/**
 * Reads the choice and the number out of `/hottake-admin votes up 40 <link>`.
 * Order does not matter, so `votes 40 up <link>` works too, and whatever is
 * left over is the poll reference.
 */
export function parseVoteCountEdit(tokens: string[]): {
  choice: VoteChoice;
  count: number;
  rest: string[];
} | null {
  let choice: VoteChoice | null = null;
  let count: number | null = null;
  const rest: string[] = [];

  for (const token of tokens) {
    const alias = VOTE_CHOICE_ALIASES[token.toLowerCase()];
    if (!choice && alias) {
      choice = alias;
      continue;
    }
    if (count === null && /^\d+$/.test(token)) {
      count = Number(token);
      continue;
    }
    rest.push(token);
  }

  if (!choice || count === null) return null;
  return { choice, count, rest };
}

/**
 * Finds the poll an admin pointed at. The link is often the take's own message
 * rather than the bot's reply under it, since the take is what is visible in
 * the channel, so a message without its own poll record is checked for a poll
 * reply that has one.
 */
async function findTrackedPoll(
  env: AdminEnv,
  reference: PollReference,
): Promise<TrackedPoll | null> {
  if (!env.VOTES) return null;

  const direct = await getTrackedPoll(env.VOTES, reference.channel, reference.ts);
  if (direct) return direct;

  try {
    const reply = await findPollReply(env.SLACK_BOT_TOKEN, reference);
    if (!reply?.ts) return null;
    return await getTrackedPoll(env.VOTES, reference.channel, reply.ts);
  } catch (error) {
    console.warn("could not look for a poll under that message", {
      channel: reference.channel,
      messageTs: reference.ts,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function runVoteCountEdit(
  env: AdminEnv,
  reference: PollReference,
  choice: VoteChoice,
  count: number,
): Promise<string> {
  const allowed = await getAllowedChannels(env.VOTES, env.ALLOWED_CHANNELS);
  if (!isAllowedChannel(allowed, reference.channel)) {
    throw new Error("the poll must be in an ALLOWED_CHANNELS channel");
  }
  if (!env.VOTES) throw new Error("the VOTES KV namespace is not bound");

  const poll = await findTrackedPoll(env, reference);
  if (!poll) throw new Error("this is not a tracked bot poll, or its poll record is missing");

  const tally = await setVoteCount(env.VOTES, poll.channel, poll.ts, choice, count);
  await refreshTrackedPoll(env.SLACK_BOT_TOKEN, env.VOTES, poll);

  return [
    `:white_check_mark: ${VOTE_LABEL[choice]} set to *${count}* on that poll.`,
    `Now: up ${tally.up} / mid ${tally.mid} / down ${tally.down}. Later real votes still count on top.`,
  ].join("\n");
}

async function runPollAction(
  env: AdminEnv,
  action: string,
  reference: PollReference,
): Promise<string> {
  const allowed = await getAllowedChannels(env.VOTES, env.ALLOWED_CHANNELS);
  if (!isAllowedChannel(allowed, reference.channel)) {
    throw new Error("the poll must be in an ALLOWED_CHANNELS channel");
  }
  if (!env.VOTES) throw new Error("the VOTES KV namespace is not bound");

  const poll = await findTrackedPoll(env, reference);
  if (!poll) throw new Error("this is not a tracked bot poll, or its poll record is missing");

  if (action === "delete") {
    await slackApi("chat.delete", env.SLACK_BOT_TOKEN, {
      channel: poll.channel,
      ts: poll.ts,
    });
    await deletePollData(env.VOTES, poll);
    return ":wastebasket: Bot poll deleted and its votes cleared.";
  }

  if (action === "reset") {
    await resetVotes(env.VOTES, poll.channel, poll.ts);
    await refreshTrackedPoll(env.SLACK_BOT_TOKEN, env.VOTES, poll);
    return ":arrows_counterclockwise: Poll votes reset.";
  }

  const closed = action === "close";
  const updated = await setPollClosed(env.VOTES, poll, closed);
  await refreshTrackedPoll(env.SLACK_BOT_TOKEN, env.VOTES, updated);
  return closed
    ? ":no_entry_sign: Voting closed for this poll."
    : ":white_check_mark: Voting reopened for this poll.";
}

/** Turns a conversations.join failure into something the person can act on. */
function explainJoinFailure(errorText: string): string {
  if (errorText.includes("missing_scope")) {
    return [
      ":lock: The bot token cannot join channels by itself: the app is missing the `channels:join` scope.",
      "Add `channels:join` under OAuth scopes, reinstall the app so the token picks it up, then run `/hottake-join` again.",
    ].join("\n");
  }
  if (errorText.includes("channel_not_found") || errorText.includes("is_private")) {
    return ":lock: Slack would not let the bot add itself to this channel. Private channels take an invite, not a join.";
  }
  if (errorText.includes("not_in_channel")) {
    return ":lock: Slack says the bot is not a member of this channel yet.";
  }
  return `:warning: Slack refused the join: ${errorText}`;
}

export async function handleJoinCommand(
  env: AdminEnv,
  params: URLSearchParams,
  ctx: ExecutionContext,
): Promise<Response> {
  const access = await requireAdmin(env, params, false);
  if (isResponse(access)) return access;

  const channel = access.channel;
  if (channel.length === 0) {
    return ephemeral(
      ":warning: Slack did not say which channel this came from. Run `/hottake-join` inside the channel you want to test in.",
    );
  }
  if (channel.startsWith("D")) {
    return ephemeral(
      ":warning: Run `/hottake-join` inside the channel the bot should join, not in a DM with it.",
    );
  }

  const store = env.VOTES;
  if (!store) return ephemeral(":warning: Joining a test channel needs the VOTES KV namespace.");

  return deferAdminOperation(params, ctx, "Join testing channel", async () => {
    let name = "";
    let joinProblem: string | null = null;
    try {
      const result = await slackApi("conversations.join", env.SLACK_BOT_TOKEN, { channel });
      const joined = result.channel as { id?: unknown; name?: unknown } | undefined;
      if (joined?.id !== channel) {
        throw new Error("conversations.join returned no matching channel");
      }
      if (typeof joined.name === "string") name = ` #${joined.name}`;
    } catch (error) {
      joinProblem = error instanceof Error ? error.message : String(error);
    }

    // Enabling the channel is the half that makes polls work, and it does not
    // depend on the join: a channel the bot was invited to should end up
    // enabled even when the bot cannot add itself to it.
    try {
      await enableTestingChannel(store, channel);
    } catch (error) {
      throw new Error(
        `enabling this channel for polls failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (joinProblem) {
      return [
        explainJoinFailure(joinProblem),
        `I enabled <#${channel}> for hot-take polls anyway. If the bot is not in the channel yet, invite it with \`/invite @the hot take bot\`.`,
      ].join("\n");
    }
    return `:white_check_mark: Joined${name} and enabled it for hot-take polls.`;
  });
}

/**
 * Puts a vote on a take the bot never picked up, e.g. a message with the take
 * spelled differently, or one posted before the channel was enabled. The poll
 * goes threaded under the original so the message itself stays untouched.
 */
async function runManualVote(env: AdminEnv, reference: PollReference): Promise<string> {
  const allowed = await getAllowedChannels(env.VOTES, env.ALLOWED_CHANNELS);
  if (!isAllowedChannel(allowed, reference.channel)) {
    throw new Error(
      `#${reference.channel} is not enabled for hot takes, so votes there would not count. Enable it with /hottake-join in that channel first`,
    );
  }

  const message = await readMessage(env.SLACK_BOT_TOKEN, reference);

  if (message.kind === "poll") {
    throw new Error("that message is already a bot poll, so it does not need another vote");
  }

  const existing = await findPollReply(env.SLACK_BOT_TOKEN, reference);
  if (existing) {
    throw new Error("that message already has a vote under it");
  }

  // A post that reads as a take would normally have its own poll by now; if it
  // has none the bot missed it (posted while the channel was off, or a take the
  // event handler did not read), which is exactly what this command is for.
  // The "hot take:" prefix is dropped so the poll reads like an automatic one.
  // The poll message line is the fallback text, so pasting the take in keeps
  // the vote readable in a client that cannot render blocks.
  const question = truncateQuestion((message.take ?? message.text).replace(/\s+/g, " ").trim());
  if (question.length === 0) throw new Error("that message has no text to vote on");

  const poll = await postHotTakePoll(
    env.SLACK_BOT_TOKEN,
    reference.channel,
    question,
    message.ts,
    env.VOTES,
  );
  return `:white_check_mark: Added a vote to that take in <#${reference.channel}>.`;
}

export async function handleAdminCommand(
  env: AdminEnv,
  params: URLSearchParams,
  ctx: ExecutionContext,
  text: string,
): Promise<Response> {
  const [actionRaw, ...rest] = text.trim().split(/\s+/);
  const action = (actionRaw ?? "").toLowerCase();

  // Saying something as the bot works in any channel the bot can post in, not
  // only the channels enabled for hot takes, so it checks admin access first.
  if (action === "say") {
    return handleSayMessage(env, params, ctx, text.replace(/^\S+\s*/, ""));
  }
  if (action === "reply") {
    return handleReplyMessage(env, params, ctx, text.replace(/^\S+\s*/, ""));
  }

  const access = await requireAdmin(env, params);
  if (isResponse(access)) return access;

  if (action.length === 0 || action === "help") return ephemeral(adminHelp());
  if (action === "admins") return manageAdmins(env, rest.join(" "));

  if (action === "vote") {
    const reference = parsePollReference(rest.join(" ").trim(), access.channel);
    if (!reference) {
      return ephemeral(
        "Usage: `/hottake-admin vote <message link>` - put a vote on a take the bot did not pick up. Right click the message, copy its link.",
      );
    }
    return deferAdminOperation(params, ctx, "Adding a vote", () =>
      runManualVote(env, reference),
    );
  }

  if (action === "votes" || action === "count" || action === "setvotes") {
    const parsed = parseVoteCountEdit(rest);
    if (!parsed || parsed.count > MAX_MANUAL_COUNT) {
      return ephemeral(
        parsed && parsed.count > MAX_MANUAL_COUNT
          ? `:warning: Keep the count at ${MAX_MANUAL_COUNT} or under.`
          : "Usage: `/hottake-admin votes <up|mid|down> <number> <message link or timestamp>` - set a vote count by hand, e.g. `/hottake-admin votes up 40 <link>`. The choice and the number can go in either order.",
      );
    }
    const reference = parsePollReference(parsed.rest.join(" ").trim(), access.channel);
    if (!reference) {
      return ephemeral(
        "Which poll? Paste its message link or timestamp: `/hottake-admin votes up 40 <link>`.",
      );
    }
    return deferAdminOperation(params, ctx, `Setting ${VOTE_LABEL[parsed.choice]} count`, () =>
      runVoteCountEdit(env, reference, parsed.choice, parsed.count),
    );
  }

  if (action === "recent") {
    const store = env.VOTES;
    if (!store) return ephemeral(":warning: Recent polls need the VOTES KV namespace.");
    return deferAdminOperation(params, ctx, "Recent polls", async () => {
      const polls = await listTrackedPolls(store, access.channel, 5);
      if (polls.length === 0) return ":mag: No tracked polls in this channel yet.";
      const entries = await Promise.all(
        polls.map(async (poll) => {
          const tally = await tallyVotes(store, poll.channel, poll.ts);
          const status = poll.closed ? "closed" : "open";
          return `- \`${poll.ts}\` (${status}) - ${escapeMrkdwn(poll.question.slice(0, 100))} [${tally.up}/${tally.mid}/${tally.down}]`;
        }),
      );
      return `*Recent polls* (up/mid/down):\n${entries.join("\n")}`;
    });
  }

  if (!["delete", "close", "open", "reset"].includes(action)) {
    return ephemeral(adminHelp());
  }

  const referenceInput = rest.join(" ").trim();
  const reference = parsePollReference(referenceInput, access.channel);
  if (!reference) {
    return ephemeral(`Usage: \`/hottake-admin ${action} <message link or timestamp>\`.`);
  }

  return deferAdminOperation(params, ctx, `Poll ${action}`, () =>
    runPollAction(env, action, reference),
  );
}

const SAY_CHANNEL_MENTION = /^<#([A-Z0-9]+)(?:\|[^>]*)?>$/i;
const SAY_CHANNEL_ID = /^[CG][A-Z0-9]+$/i;

/** `/hottake-admin say <message>` or `/hottake-admin say <#channel> <message>`. */
export async function handleSayMessage(
  env: AdminEnv,
  params: URLSearchParams,
  ctx: ExecutionContext,
  text: string,
): Promise<Response> {
  const access = await requireAdmin(env, params, false);
  if (isResponse(access)) return access;

  const body = text.trim();
  if (body.length === 0) {
    return ephemeral(
      "Usage: `/hottake-admin say <message>` or `/hottake-admin say <#channel> <message>`.",
    );
  }

  let targetChannel = access.channel;
  let message = body;
  const first = body.split(/\s+/)[0] ?? "";
  const channelMatch = SAY_CHANNEL_MENTION.exec(first) ?? null;
  const rawChannelId = SAY_CHANNEL_ID.test(first) ? first.toUpperCase() : null;
  const mentionedChannel = channelMatch?.[1]?.toUpperCase() ?? rawChannelId;
  if (mentionedChannel) {
    targetChannel = mentionedChannel;
    message = body.slice(first.length).trim();
  }

  if (!targetChannel) {
    return ephemeral(
      ":warning: Slack did not say which channel this came from. Run the command in a channel, or start the message with `<#channel>`.",
    );
  }
  if (message.length === 0) {
    return ephemeral("What should the bot say? Usage: `/hottake-admin say <message>`.");
  }

  return deferAdminOperation(params, ctx, "Posting as the bot", async () => {
    await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
      channel: targetChannel,
      text: message,
    });
    return `:white_check_mark: Posted as the bot in <#${targetChannel}>.`;
  });
}

function threadRootFromToken(token: string): string | null {
  const raw = token.replace(/[<>]/g, "").split("|")[0] ?? "";
  try {
    const url = new URL(raw);
    return timestampFrom(url.searchParams.get("thread_ts"));
  } catch {
    return null;
  }
}

/** `/hottake-admin reply <message link or timestamp> <message>`. */
export async function handleReplyMessage(
  env: AdminEnv,
  params: URLSearchParams,
  ctx: ExecutionContext,
  text: string,
): Promise<Response> {
  const access = await requireAdmin(env, params, false);
  if (isResponse(access)) return access;

  const body = text.trim();
  if (body.length === 0) {
    return ephemeral(
      "Usage: `/hottake-admin reply <message link or timestamp> <message>` - right click the message and copy its link.",
    );
  }

  const first = body.split(/\s+/)[0] ?? "";
  const reference = parsePollReference(first, access.channel);
  if (!reference) {
    return ephemeral(
      "Which message? Paste its link or timestamp first: `/hottake-admin reply <message link or timestamp> <message>`. Right click the message, copy its link.",
    );
  }
  // A link copied from inside a thread carries the parent's ts; replying with
  // that keeps the bot's message in the same thread instead of starting one off
  // the reply itself.
  const threadRoot = threadRootFromToken(first);
  if (threadRoot) reference.ts = threadRoot;
  const message = body.slice(first.length).trim();
  if (message.length === 0) {
    return ephemeral(
      "What should the bot reply? Usage: `/hottake-admin reply <message link or timestamp> <message>`.",
    );
  }

  return deferAdminOperation(params, ctx, "Replying as the bot", async () => {
    await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
      channel: reference.channel,
      thread_ts: reference.ts,
      text: message,
    });
    return `:white_check_mark: Replied as the bot in <#${reference.channel}>.`;
  });
}

export async function handleAnchorCommand(
  env: AdminEnv,
  params: URLSearchParams,
  ctx: ExecutionContext,
  text: string,
): Promise<Response> {
  const access = await requireAdmin(env, params);
  if (isResponse(access)) return access;
  const store = env.VOTES;
  if (!store) return ephemeral(":warning: Channel anchors need the VOTES KV namespace.");

  const content = text.trim();
  if (content.length === 0) {
    const anchor = await getChannelAnchor(store, access.channel);
    return ephemeral(
      anchor
        ? `Current anchor: ${anchor.text}\nUse \`/hottake-anchor <text>\` to replace it or \`/hottake-anchor off\` to remove it.`
        : "No anchor is configured. Set one with `/hottake-anchor <welcome or instructions>`.",
    );
  }
  if (content.toLowerCase() !== "off" && content.length > ANCHOR_MAX_LENGTH) {
    return ephemeral(`:warning: Anchor text must be ${ANCHOR_MAX_LENGTH} characters or fewer.`);
  }

  return deferAdminOperation(params, ctx, "Channel anchor update", async () => {
    if (content.toLowerCase() === "off") {
      await removeChannelAnchor(store, env.SLACK_BOT_TOKEN, access.channel);
      return ":white_check_mark: Channel anchor removed.";
    }

    await replaceChannelAnchor(store, env.SLACK_BOT_TOKEN, access.channel, content);
    return ":white_check_mark: Channel anchor saved and pinned. It will be refreshed after every human message.";
  });
}
