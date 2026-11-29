import { isAllowedChannel, parseAllowedChannels } from "./channels";
import {
  clearChannelAnchor,
  deletePollData,
  getChannelAnchor,
  getTrackedPoll,
  listTrackedPolls,
  refreshTrackedPoll,
  saveChannelAnchor,
  setPollClosed,
} from "./polls";
import type { ReviewStore } from "./review";
import { mentionList, parseReviewerInput, splitIds } from "./reviewers";
import { slackApi } from "./slack";
import { resetVotes, tallyVotes } from "./votes";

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

export function parsePollReference(
  input: string,
  defaultChannel: string,
): PollReference | null {
  const permalink = input.match(/\/archives\/([A-Z0-9]+)\/p(\d{10,})(?:[/?#]|$)/);
  if (permalink) {
    const digits = permalink[2];
    return {
      channel: permalink[1],
      ts: `${digits.slice(0, -6)}.${digits.slice(-6)}`,
    };
  }

  if (/^\d{10,}\.\d{1,6}$/.test(input)) {
    return { channel: defaultChannel, ts: input };
  }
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
    "`/hottake-admin delete <message link or timestamp>` - delete a bot poll",
    "`/hottake-admin admins [add|remove @person]` - manage admins",
    "`/hottake-anchor <text|off>` - set or remove this channel's anchor",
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

async function requireAdmin(
  env: AdminEnv,
  params: URLSearchParams,
): Promise<{ channel: string } | Response> {
  const actorId = params.get("user_id") ?? "";
  const admins = await getAdmins(env.VOTES, env.ADMINS);
  if (!admins.includes(actorId)) return ephemeral(":lock: Only configured bot admins can use this.");

  const channel = params.get("channel_id") ?? "";
  if (!isAllowedChannel(parseAllowedChannels(env.ALLOWED_CHANNELS), channel)) {
    return ephemeral(":no_entry_sign: Admin commands are only available in an ALLOWED_CHANNELS channel.");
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

async function runPollAction(
  env: AdminEnv,
  action: string,
  reference: PollReference,
): Promise<string> {
  if (!isAllowedChannel(parseAllowedChannels(env.ALLOWED_CHANNELS), reference.channel)) {
    throw new Error("the poll must be in an ALLOWED_CHANNELS channel");
  }
  if (!env.VOTES) throw new Error("the VOTES KV namespace is not bound");

  const poll = await getTrackedPoll(env.VOTES, reference.channel, reference.ts);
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

export async function handleAdminCommand(
  env: AdminEnv,
  params: URLSearchParams,
  ctx: ExecutionContext,
  text: string,
): Promise<Response> {
  const access = await requireAdmin(env, params);
  if (isResponse(access)) return access;
  const [actionRaw, ...rest] = text.trim().split(/\s+/);
  const action = (actionRaw ?? "").toLowerCase();

  if (action.length === 0 || action === "help") return ephemeral(adminHelp());
  if (action === "admins") return manageAdmins(env, rest.join(" "));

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
    const current = await getChannelAnchor(store, access.channel);
    if (content.toLowerCase() === "off") {
      if (current?.ts) {
        await slackApi("chat.delete", env.SLACK_BOT_TOKEN, {
          channel: access.channel,
          ts: current.ts,
        });
      }
      await clearChannelAnchor(store, access.channel);
      return ":white_check_mark: Channel anchor removed.";
    }

    const posted = await slackApi("chat.postMessage", env.SLACK_BOT_TOKEN, {
      channel: access.channel,
      text: content,
      mrkdwn: "false",
      unfurl_links: "false",
      unfurl_media: "false",
    });
    if (typeof posted.ts !== "string") throw new Error("chat.postMessage returned no anchor ts");
    await saveChannelAnchor(store, access.channel, { text: content, ts: posted.ts });

    if (current?.ts) {
      try {
        await slackApi("chat.delete", env.SLACK_BOT_TOKEN, {
          channel: access.channel,
          ts: current.ts,
        });
      } catch (error) {
        console.error("could not delete the previous channel anchor", {
          channel: access.channel,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return ":white_check_mark: Channel anchor saved. It will be reposted after each poll.";
  });
}
