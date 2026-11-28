# hot-take-bot

A Slack bot on Cloudflare Workers that turns `hot take: <something>` messages into
agree/disagree polls. It also exposes `/hottake <something>` as a slash command.

```
hot take: tabs are better than spaces
```

The bot posts the take as itself (so the author stays anonymous) and seeds a
:thumbsup: / :thumbsdown: reaction pair on it (may be changed with custom emoji). Voting needs no Interactivity
request URL: reactions are the poll.

## Why the old version never replied

The previous code called `polls.add`, which is not a Slack Web API method
(there is no poll API). Every `chat.postMessage`-shaped call failed with
`unknown_method`, the throw happened inside `ctx.waitUntil(...)`, and Slack had
already received its `200 ok`, so the bot looked dead while its trigger fired
correctly. This version posts a normal message and adds reactions to it, and
logs every failure instead of swallowing it.

## Setup

1. Install and authenticate Wrangler:

   ```sh
   npm install
   npx wrangler login
   ```

2. Set the two secrets. They are per-Worker and never live in the repo:

   ```sh
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put SLACK_BOT_TOKEN
   ```

3. Deploy:

   ```sh
   npx wrangler deploy
   ```

4. Slack app config, all three matter:

   - **Event Subscriptions** → Request URL `https://hottake-bot.<subdomain>.workers.dev/slack/events`,
     and `message.channels` in **Subscribe to bot events**.
   - **Slash Commands** → `/hottake`, Request URL `https://hottake-bot.<subdomain>.workers.dev/slack/commands`.
   - **OAuth scopes** → `chat:write`, `reactions:write`, and `channels:history`.
     After changing scopes, **reinstall the app**; scope changes do not apply to
     an existing install, and Slack silently drops channel messages until you do.

5. Put the channel id in `ALLOWED_CHANNELS` in `wrangler.toml` and redeploy.
   Channel ids start with `C` (a `#name` will never match).

## Debugging

```sh
npx wrangler tail --format pretty
```

Then type `hot take: test` in an allowed channel.

| What the tail shows | Meaning |
| --- | --- |
| nothing at all | Slack is not sending events: request URL, `message.channels`, or reinstall |
| `hot take ignored: channel not in ALLOWED_CHANNELS` | events arrive, the channel id is wrong or missing |
| `failed to post hot take poll` with a Slack error name | token or scope problem, e.g. `missing_scope` |
| no log, no message, but `POST /slack/events 200` | fine, check the channel you expected the post in |

`GET /` returns `hottake-bot ok`, which is the cheapest liveness check.
