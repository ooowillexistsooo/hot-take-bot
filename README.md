# hot-take-bot

A Slack bot on Cloudflare Workers that turns `hot take: <something>` messages into
upvote/downvote votes. It also exposes `/hottake <something>` as a slash command.

```
hot take: tabs are better than spaces
```

The bot replies in the thread of the message it saw, with the take, a
:upvote: / :downvote: count line and two buttons, all in one message. Replying
instead of posting again keeps the channel readable: the words are already
there. A click repaints the counts in place. Clicking the same button again
removes your vote, clicking the other one switches it, and each person gets one
vote per take.

The `/hottake` command has no message to reply to, so that route posts the poll
as a new message, from the bot, which is what keeps those takes anonymous.

## Why the old version never replied

The previous code called `polls.add`, which is not a Slack Web API method
(there is no poll API). Every poll post failed with `unknown_method`, the throw
happened inside `ctx.waitUntil(...)`, and Slack had already received its
`200 ok`, so the bot looked dead while its trigger fired correctly. This version
posts a normal message and puts the failure in the logs instead of swallowing
it.

## Setup

1. Install and authenticate Wrangler:

   ```sh
   npm install
   npx wrangler login
   ```

2. Create the KV namespace that holds the votes, and paste its id into
   `wrangler.toml` (uncomment the `[[kv_namespaces]]` block):

   ```sh
   npx wrangler kv namespace create VOTES
   ```

   Skipping this deploy is fine but nothing is counted: `/health` reports
   `votes:off` and clicking a button warns the clicker. No KV, no tallies.

3. Set the two secrets. They are per-Worker and never live in the repo:

   ```sh
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put SLACK_BOT_TOKEN
   ```

4. Deploy:

   ```sh
   npx wrangler deploy
   ```

5. Slack app config, every line of it matters:

   - **Event Subscriptions** → Request URL `https://hottake-bot.<subdomain>.workers.dev/slack/events`,
     and `message.channels` in **Subscribe to bot events**.
   - **Slash Commands** → `/hottake`, Request URL `https://hottake-bot.<subdomain>.workers.dev/slack/commands`.
   - **Interactivity & Shortcuts** → toggle Interactivity on, Request URL
     `https://hottake-bot.<subdomain>.workers.dev/slack/interactions`. Without
     this the buttons render and then do nothing when clicked.
   - **OAuth scopes** → `chat:write`, `channels:history`. `reactions:write` is no
     longer needed. After changing scopes, **reinstall the app**: scope changes
     do not apply to an existing install, and Slack silently drops channel
     messages until you do.

6. Put the channel id in `ALLOWED_CHANNELS` in `wrangler.toml` and redeploy.
   Channel ids start with `C` (a `#name` will never match).

## Vote storage

One KV key per vote, with the choice inside the key:

```
vote:<channel>:<take ts>:<up|down>:<user id>
```

A tally is two prefix lists, no value reads, and switching a vote deletes the old
key before writing the new one, so a person can never hold both. Listing pages at
1000 keys, and `tallyVotes` follows the cursor.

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
| `POST /slack/interactions` `401` | Interactivity URL is set but the signing secret differs |
| button click, no `POST /slack/interactions` at all | Interactivity is off in the app config |
| `VOTES KV namespace is not bound` | create the namespace and paste the id into `wrangler.toml` |
| `failed to update vote counts` | `chat.update` failed: bot token lacks `chat:write` or the poll message was deleted |
| `left alone: the button carried no take text` | vote counted, but the message was not repainted because the click could not carry the take; only older buttons do this |

`GET /health` returns `hottake-bot ok - votes:on` (or `votes:off`), which is the
cheapest liveness check.
