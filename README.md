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

## Review before posting

With at least one reviewer set, nothing reaches the channel until a reviewer
says so:

1. Someone types `hot take: ...` or runs `/hottake ...`.
2. The bot stores the take in KV and DMs every reviewer a card with the take,
   which channel it is headed for, and two buttons. The card does not say who
   sent it: reviewers judge the take, not the person. The submitter id stays in
   KV and the logs for moderation.
3. **Approve & post** posts the take in that channel exactly as it would have
   been posted without review: in the thread for a message, as a new bot message
   for `/hottake`. **Reject** drops it and nothing appears in the channel.
4. The first reviewer to click decides. The card is repainted with the outcome
   and its buttons disappear, so the other reviewers can see it was handled.

A take waiting on review exists only in the reviewers' DMs, in KV, and in the
logs. For a message-based take the original message was already public, so the
bot replies in that thread to say it is queued; for `/hottake` only the
submitter sees the confirmation, which keeps the take out of the channel.

Review requests are DMs, so the bot needs `im:write` (for `conversations.open`)
on top of `chat:write`. Removing someone from the reviewer list stops their
cards.

### Choosing the reviewers

`REVIEWERS` in `wrangler.toml` is the starting list, comma separated Slack user
ids. Once you change it from Slack, the KV copy wins over the var:

```
/hottake-reviewers                  list them
/hottake-reviewers add @sam @alex   add people
/hottake-reviewers remove @sam      remove people
```

Only a current reviewer can change the list. Otherwise anyone could add
themselves and read every take before it posts. The command refuses to empty the
list, since that would quietly switch review off. An empty list from both
sources means no gate at all and takes post immediately.

`GET /health` reports how many reviewers the worker currently sees.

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
   - **Slash Commands** → `/hottake` and `/hottake-reviewers`, both with Request
     URL `https://hottake-bot.<subdomain>.workers.dev/slack/commands`. One URL,
     because Slack posts both as a `command=...` form body.
   - **Interactivity & Shortcuts** → toggle Interactivity on, Request URL
     `https://hottake-bot.<subdomain>.workers.dev/slack/interactions`. Without
     this the buttons render and then do nothing when clicked.
   - **OAuth scopes** → `chat:write`, `channels:history`, `im:write`. `im:write`
     is what lets the bot open a DM with a reviewer; without it review requests
     fail with `missing_scope` and the submitter is told nobody was reached.
     `reactions:write` is no longer needed. After changing scopes, **reinstall
     the app**: scope changes do not apply to an existing install, and Slack
     silently drops channel messages until you do.

6. Put the channel id in `ALLOWED_CHANNELS` in `wrangler.toml`, put the reviewer
   ids in `REVIEWERS` (empty string = no review), and redeploy. Channel ids start
   with `C` (a `#name` will never match).

## Vote storage

One KV key per vote, with the choice inside the key:

```
vote:<channel>:<take ts>:<up|down>:<user id>
```

A tally is two prefix lists, no value reads, and switching a vote deletes the old
key before writing the new one, so a person can never hold both. Listing pages at
1000 keys, and `tallyVotes` follows the cursor.

The same namespace holds the review queue and the reviewer list, under their own
prefixes:

```
review:<uuid>      the pending take: channel, text, submitter, status, decidedBy
config:reviewers   comma separated reviewer ids, wins over the REVIEWERS var
```

Pending takes expire after 14 days. Two reviewers clicking approve at the same
instant can both win, because KV has no compare-and-swap; the cost is one
duplicate post, and nothing worse.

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
| `take queued for review`, `delivered` < `requested` | some reviewers could not be DMed, usually a closed DM or the bot being blocked |
| submitter gets a `:warning:` instead of `Sent to N reviewer(s)` | no DM was delivered at all: token lacks `im:write`, or every reviewer blocks the bot |

`GET /health` returns `hottake-bot ok - votes:on reviewers:1` (or `votes:off`,
`reviewers:0`), which is the cheapest liveness check.
