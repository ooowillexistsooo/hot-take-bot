# hot-take-bot

A Slack bot on Cloudflare Workers that turns `hot take: <something>` messages into
upvote/mid/downvote votes. It also exposes `/hottake <something>` as a slash command.

```
hot take: tabs are better than spaces
```

The bot replies in the thread of the message it saw, with the take, an
:upvote: / :updownvote: / :downvote: count line and three buttons, all in one
message. Replying instead of posting again keeps the channel readable: the words
are already there. A click repaints the counts in place. Clicking the same button
again removes your vote, clicking either of the other two switches it, and each
person gets one vote per take. The line under the counts says so, because the
behaviour was there long before anyone could see it.

The `/hottake` command has no message to reply to, so that route posts the poll
as a new message, from the bot, which is what keeps those takes anonymous.

## Opting out

Anyone can stop the bot reading their own messages:

```
/hottake opt out      # or /hottake optout, /hottake unsubscribe
/hottake opt          # are you opted out?
/hottake opt in       # back on
```

While opted out, a `hot take: ...` message from that person stays an ordinary
message: no poll under it, no counts, no buttons. The first time in a day it
skips one of their takes, it sends them an ephemeral note so the silence does not
read as a bug. Nothing is posted for anyone else to see, and the take is never
stored.

`/hottake <take>` keeps working while opted out. That is the person asking for a
poll, which is a different thing from the bot helping itself to their message.
Admin tools are unaffected: `/hottake-admin vote <link>` can still put a poll
under a message by hand.

The state is per person and workspace-wide, stored at `config:optout:<user id>`.
An unreadable KV counts as opted in, so a storage blip cannot start swallowing
takes. If the channel is locked, the lock still wins, because a lock removes
messages rather than deciding what to do with them.

## Review before posting

With at least one reviewer set, anonymous `/hottake` submissions wait for a
reviewer before reaching the channel:

1. Someone runs `/hottake ...`.
2. The bot stores the take in KV and posts a card with the take, which channel
   it is headed for, and two buttons. The card does not say who sent it:
   reviewers judge the take, not the person. The submitter id stays in KV and
   the logs for moderation.
3. **Approve & post** posts the take in that channel exactly as it would have
   been posted without review: in the thread for a message, as a new bot message
   for `/hottake`. **Reject** drops it and nothing appears in the channel.
4. The first reviewer to click decides. The card is repainted with the outcome
   and its buttons disappear, so the other reviewers can see it was handled.

Messages beginning with `hot take: ...` are already attributed to their author,
so they post immediately as threaded polls with vote buttons and do not go
through review.

Nothing is posted in the source channel while an anonymous take waits. No "sent to
reviewers" note, no reply in the thread: a public note that a take exists is
the one thing an anonymous take should not do. A take waiting on review exists
only in the review channel (or the reviewers' DMs), in KV, and in the logs. The
single exception is a delivery failure: if no reviewer could be reached at all,
the bot posts a warning in the channel rather than dropping the take silently.

### Where the cards go

```
REVIEW_CHANNEL = "C0123ABCD"   # in wrangler.toml
```

Point it at a private channel and every pending take lands there, newest last,
with the same two buttons. Every reviewer sees one shared queue instead of their
own DM, and the queue stays out of public view. Invite the bot to the channel
first; if it is not a member the cards fall back to DMs and the log says why.

From Slack, run this inside the channel you want:

```
/hottake-reviewers channel       send cards here
/hottake-reviewers channel off   DM each reviewer again
```

The KV copy (`config:review_channel`) wins over the var once set, so a redeploy
will not undo it. A channel also drops the `im:write` requirement, since nothing
goes through `conversations.open`; DM mode needs that scope on top of
`chat:write`.

### Choosing the reviewers

`REVIEWERS` in `wrangler.toml` is the starting list, comma separated Slack user
ids. Once you change it from Slack, the KV copy wins over the var:

```
/hottake-reviewers                  list them
/hottake-reviewers add @sam @alex   add people
/hottake-reviewers remove @sam      remove people
/hottake-reviewers channel          send review cards to this channel
/hottake-reviewers channel off      back to DMs
```

Only a current reviewer can change the list. Otherwise anyone could add
themselves and read every take before it posts. The command refuses to empty the
list, since that would quietly switch review off. An empty list from both
sources means no gate at all and takes post immediately.

`GET /health` reports how many reviewers the worker currently sees and where
cards are going, for example
`hottake-bot ok - votes:on reviewers:2 queue:C0123ABCD` (`queue:dm` when no
review channel is set).

## Admin tools

Set at least one Slack user ID in `ADMINS` in `wrangler.toml`, then deploy. Admin
IDs are separate from reviewers; an admin can also manage reviewers with
`/hottake-reviewers`. After bootstrapping, admins can manage the list in Slack:

```
/hottake-admin admins
/hottake-admin admins add @sam
/hottake-admin admins remove @sam
```

In an allowed channel, admins can list recent polls and manage a poll by pasting
its Slack message link or timestamp:

```
/hottake-admin recent
/hottake-admin vote <message link>          add a vote to a take the bot missed
/hottake-admin close <message link or timestamp>
/hottake-admin open <message link or timestamp>
/hottake-admin reset <message link or timestamp>
/hottake-admin votes <up|mid|down> <number> <message link or timestamp>
/hottake-admin delete <message link or timestamp>
/hottake-admin say <message>                 post a message as the bot (optionally start with <#channel>)
/hottake-admin reply <message link or timestamp> <message>
```

`say` posts whatever follows as the bot in the current channel, or in a mentioned channel when the message starts with `<#channel>`. It is admin-only and works in any channel the bot can post in. `reply` posts the message as a threaded reply to the linked message (or a timestamp in the current channel). `/hottake-say` and `/hottake-reply` work too if you register those commands; the `/hottake-admin` forms need no extra setup.

These commands only affect polls the bot has tracked since this version was
deployed; they cannot delete a user's original message. Close disables voting
and re-opening restores the buttons. Reset clears that poll's votes. Delete
removes the bot's poll reply and its stored votes.

`votes` sets a count by hand when the real votes are not the number the poll
should show, for example after a vote was lost or a tally has to be corrected.
It stores the difference against the real votes rather than an absolute number,
so the count still moves when people click afterwards; the number it sets is
what the poll displays right away. A count that would go below zero is shown as
zero, the number has to be an integer under 100000, and `reset` clears the hand
set counts along with the real votes.

`vote` is the manual escape hatch: it takes any message in an enabled channel
that the bot did not read as a take (wrong wording, or posted before the channel
was enabled) and puts a normal poll under it, threaded on the original. It
refuses a post the bot already recognised, a post that already has a poll under
it, and a channel that is not enabled for hot takes.

Admins can also configure a per-channel welcome/instructions anchor:

```
/hottake-anchor                         show the current anchor
/hottake-anchor Welcome to #hot-take!   set or replace it
/hottake-anchor off                     remove it
```

The anchor is reposted after each bot poll so it stays at the bottom of the
bot's posts in that channel. It is also reposted after every human message in
the channel, pinned, and its previous versions are unpinned and deleted. It needs
the `VOTES` KV namespace to store its text and message timestamp.

Admins can join and enable a public testing channel by running `/hottake-join`
inside that channel. The channel is added to the persisted testing allowlist,
so the bot can reply there without changing `ALLOWED_CHANNELS` and redeploying.

The join itself needs the `channels:join` scope on the bot token. A scope added
to the app after it was installed does nothing until the app is reinstalled, and
until then `conversations.join` fails with `missing_scope`. When that happens the
command still enables the channel and says so, and the bot can be invited by
hand with `/invite @the hot take bot`; the reply names the scope, so a silent
failure is not one of the outcomes.

## Channel lock

Admins can close a channel so that only admins can post:

```
/hottake lock       close this channel
/hottake lock off   open it again
/hottake unlock     same thing
```

It works in any channel the bot is in, not only the ones enabled for hot takes,
because a lock is a moderation tool. The state lives in KV under
`config:locked:<channel>`, so a redeploy does not quietly reopen a channel.
Locking posts one notice in the channel and refuses new `/hottake` submissions
from anyone who is not an admin.

Slack's real "who can post here" setting is `admin.conversations.setConversationPrefs`,
which only works for an app installed on an entire Enterprise org with the
`admin.conversations:write` admin scope. A workspace app cannot call it, so this
lock is enforced from message events: while a channel is locked, a message from
someone who is not a bot admin is deleted as it arrives and the sender gets one
ephemeral note an hour explaining why. Admins are left alone, so they can still
post takes.

Deleting somebody else's message is the part Slack withholds from bots.
`chat.delete` with a bot token removes only the bot's own messages and answers
`cant_delete_message` for anyone else's. A user token belonging to a workspace
admin can remove other people's messages, so give the worker one:

```sh
npx wrangler secret put SLACK_ADMIN_TOKEN
```

That token has to come from someone who may delete other people's messages in
the channel (an admin or owner). Add `chat:write` under **User Token Scopes** in
the app config and reinstall so the install hands over a user token as well as
the bot token. Without the secret the lock still refuses new takes and tells
people the channel is closed, but it cannot remove what they post, and the
`/hottake lock` reply says exactly that rather than pretending the channel is
shut.

Configure `/hottake-admin`, `/hottake-anchor`, and `/hottake-join` as Slack slash
commands pointing to the existing `/slack/commands` URL. `/hottake-lock` is
optional: like the hall of fame, the lock rides on `/hottake` so it works without
another command registration.

## Deleting the bot's messages

Admins can get rid of a bot post without copying timestamps around: right click
(or `···`) a message, then **Apps → Delete bot message**. The bot deletes it,
clears that poll's stored votes if it was a poll, and answers with an ephemeral
note saying what happened. If the message was the channel anchor, it keeps the
anchor text and drops the timestamp, so the next message in the channel posts a
fresh one at the bottom.

This is the one deletion path that needs no extra token: Slack lets a bot delete
its own messages with the bot token it already has. Pointing it at someone
else's message comes back `cant_delete_message`, and the reply says so rather
than pretending it worked. `/hottake-admin delete` still exists for polls the
bot tracked; the shortcut is for everything else it posted (review cards, hall
of fame entries, announcements).

The shortcut has to be registered once in the app config, since shortcuts can't
be created from code:

1. api.slack.com/apps → the hot take app → **Features → Shortcuts**.
2. **Create New Shortcut** → **On messages**.
3. Name it `Delete bot message`, callback ID `hottake_delete_bot_message`.
   `hottake_delete_message` and `delete_bot_message` are accepted aliases.
4. Save, and reinstall the app if Slack asks for it.

Shortcuts post to the same `/slack/interactions` URL as the vote buttons, and a
**message** shortcut arrives as `type: "message_action"` carrying that callback
id (`type: "shortcut"` is a global shortcut, a different thing, and answering
only that one makes the menu entry look dead: the request gets an empty `200` and
nothing appears). The admin check is the same `ADMINS` list as the commands
above, and a callback id the bot does not recognise is answered with a note
naming the one it expects.

The reply goes to the payload's `response_url`, which every message shortcut
carries and which shows the message only to the person who clicked. The request
itself is acknowledged immediately, before the delete and its cleanup run, so a
cold start cannot miss Slack's three seconds.

## Hall of fame

The hall of fame is the short list of takes that survived. It lives in KV, not
in a channel, so it does not scroll away.

```
/hottake hof <message link>  propose a take that is already posted
/hottake hof                 read the hall
/hottake hof remove <number> admin: take an entry out
```

Proposals are links, not retyped takes: right click the post, copy its link,
paste it. Any shape Slack gives you works: the plain
`https://ws.slack.com/archives/C123/p1796107000000100` link, the same wrapped in
`<...>`, a link with a `|label` after it, the `app.slack.com` client link, a
`slack://channel?…` deep link, or a raw `1796107000.000100` timestamp.

A proposal is only accepted for a post the bot recognises as a take,
either a human `hot take: ...` message or one of the bot's own polls (which is
how anonymous submissions get nominated, since there is no message to link).
A post the bot never picked up is refused, with `/hottake-admin vote <link>` as
the way to give it a vote first. The take's channel has to be enabled for hot
takes, and it has to be a different channel from the decision channel.

It rides on `/hottake` on purpose: a new slash command means editing the app
config, reinstalling, and waiting for Slack, and the subcommand needs none of
that. `/hottake-hof` is routed identically if you do register it.

A proposal is not an induction. It becomes a card in the review channel (the one
`/hottake-reviewers channel` sets, or `REVIEW_CHANNEL`), with an **Induct** and
a **Reject** button, and only a bot admin can click either. Proposals are kept
for 90 days, inducted entries forever.

Inducting repaints the card and posts the take back into the channel it was
posted in as `Hot take hall of fame #n`, with a link to the original take.
Numbers are induction order and stay put, so `remove` shifts the entries above
the gap down by one.

The same take cannot be proposed twice: the text is fingerprinted into KV, so a
duplicate answers "already in the hall", "already waiting on the admins", or
"already turned down" instead of posting a second card. Removal clears the
fingerprint, so a removed take can come back.

Nothing here needs a new scope. Reading a pasted message link to get its text
uses `channels:history`, which the bot already needs for takes.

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
   - **Slash Commands** → `/hottake`, `/hottake-reviewers`, `/hottake-admin`,
     `/hottake-anchor`, and `/hottake-join`, all with Request URL
     `https://hottake-bot.<subdomain>.workers.dev/slack/commands`. One URL,
     because Slack posts all commands as a `command=...` form body.
     `/hottake-lock` is optional, for the channel lock below, and opting out
     ([above](#opting-out)) rides on `/hottake opt out`, so it needs no command
     of its own; `/hottake-opt` is routed identically if you register it.
   - **Interactivity & Shortcuts** → toggle Interactivity on, Request URL
     `https://hottake-bot.<subdomain>.workers.dev/slack/interactions`. Without
     this the buttons render and then do nothing when clicked. Same page: add an
     **On messages** shortcut with callback ID `hottake_delete_bot_message` if
     you want admins to delete bot posts from the message menu, see
     [Deleting the bot's messages](#deleting-the-bots-messages).
   - **OAuth scopes** → `chat:write`, `channels:history`, `pins:write`,
     `channels:join`, and `im:write` if you keep review cards in DMs.
     `pins:write` maintains the anchor pin; `channels:join` lets `/hottake-join`
     join public testing channels. `im:write` is what lets the bot open a DM with a
     reviewer; without it DM delivery fails with `missing_scope` and the
     submitter is told nobody was reached. A private `REVIEW_CHANNEL` does not
     need it.
     `reactions:write` is no longer needed. After changing scopes, **reinstall
     the app**: scope changes do not apply to an existing install, and Slack
     silently drops channel messages until you do.
   - **User Token Scopes** → `chat:write`, only if you want a working channel
     lock. That is what lets `SLACK_ADMIN_TOKEN` delete other people's messages;
     the bot token cannot. See [Channel lock](#channel-lock).

6. Put the channel id in `ALLOWED_CHANNELS`, at least one admin Slack user ID in
   `ADMINS`, and reviewer ids in `REVIEWERS` (empty string = no review) in
   `wrangler.toml`, then redeploy. Channel ids start with `C` (a `#name` will
   never match).

## Vote storage

One KV key per vote, with the choice inside the key:

```
vote:<channel>:<take ts>:<up|mid|down>:<user id>
```

A tally is three prefix lists, no value reads, and switching a vote deletes the
other keys before writing the new one, so a person can never hold more than one.
Listing pages at 1000 keys, and `tallyVotes` follows the cursor.

The same namespace holds review, admin, and poll state under their own prefixes:

```
review:<uuid>      the pending take: channel, text, submitter, status, decidedBy
config:reviewers   comma separated reviewer ids, wins over the REVIEWERS var
config:admins      comma separated admin ids, wins over the ADMINS var
config:anchor:<channel>  channel anchor text and the bot message timestamp
config:test_channels  extra channels enabled by /hottake-join
config:locked:<channel>  who locked the channel and when; deleted on unlock
config:optout:<user id>  when someone opted out of the bot reading their takes
poll:<channel>:<ts>      question and open/closed state for an administered poll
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
| `unknown message shortcut` naming a callback id | the message shortcut's callback id in the app config is not `hottake_delete_bot_message` |
| shortcut in the message menu does nothing at all, no reply | the app config has it as a **global** shortcut, not an **On messages** one, so Slack sends it a different payload the bot does not answer |
| `VOTES KV namespace is not bound` | create the namespace and paste the id into `wrangler.toml` |
| `lock: could not delete a message` with `cant_delete_message` | the lock tried the bot token; set `SLACK_ADMIN_TOKEN` to a workspace admin's user token |
| `failed to update vote counts` | `chat.update` failed: bot token lacks `chat:write` or the poll message was deleted |
| `left alone: no stored poll and no take text` | vote stored, but the message was not repainted because neither the KV poll record nor the button carried the take; only old polls do this |
| `take queued for review` with `queue: dm` | no review channel set, cards go to each reviewer's DM |
| `could not post the review card to the review channel, trying DMs` | the bot is not a member of `REVIEW_CHANNEL`; invite it, or the cards stay in DMs |
| `take queued for review`, `delivered` < `requested` | some reviewers could not be DMed, usually a closed DM or the bot being blocked |
| a `:warning:` in the thread instead of nothing | no reviewer could be reached: token lacks `im:write`, or every reviewer blocks the bot |

`GET /health` returns `hottake-bot ok - votes:on reviewers:1 queue:C0123ABCD` (or
`votes:off`, `reviewers:0`, `queue:dm`), which is the cheapest liveness check.
