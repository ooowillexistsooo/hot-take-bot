/**
 * Vote storage.
 *
 * Workers has no built-in persistent store, so votes live in a KV namespace
 * bound as VOTES. The choice is encoded in the KEY:
 *
 *   vote:<channel>:<take ts>:<up|mid|down>:<user id>
 *
 * That way a tally is three prefix lists and no value reads, and changing your
 * mind is "delete the other keys, write the new one". Channel ids, timestamps
 * and user ids contain no colons, so the prefix cannot collide.
 *
 * `VoteStore` is a structural subset of KVNamespace: it keeps this file
 * testable with a plain Map-backed fake and avoids depending on Workers types.
 */

/** Every vote a take can carry, in the order they are drawn. */
export const VOTE_CHOICES = ["up", "mid", "down"] as const;

export type VoteChoice = (typeof VOTE_CHOICES)[number];

export interface VoteTally {
  up: number;
  mid: number;
  down: number;
}

export interface VoteStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: {
    prefix: string;
    cursor?: string;
  }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
}

/** What happened to the click, so the clicker can be told something true. */
export type VoteOutcome = "counted" | "changed" | "removed" | "unavailable";

export function emptyTally(): VoteTally {
  return { up: 0, mid: 0, down: 0 };
}

function baseKey(channelId: string, takeTs: string): string {
  return `vote:${channelId}:${takeTs}`;
}

function voteKey(channelId: string, takeTs: string, choice: VoteChoice, userId: string): string {
  return `${baseKey(channelId, takeTs)}:${choice}:${userId}`;
}

/** Separate prefix from the vote keys: this holds one small JSON record, not a count. */
function adjustKey(channelId: string, takeTs: string): string {
  return `adjust:${channelId}:${takeTs}`;
}

/**
 * Records a click. Clicking the same button again removes the vote, clicking
 * any other one switches it, so nobody can vote twice on one take.
 */
export async function recordVote(
  store: VoteStore | undefined,
  channelId: string,
  takeTs: string,
  userId: string,
  choice: VoteChoice,
): Promise<VoteOutcome> {
  if (!store) return "unavailable";

  const target = voteKey(channelId, takeTs, choice, userId);
  const others = VOTE_CHOICES.filter((c) => c !== choice).map((c) =>
    voteKey(channelId, takeTs, c, userId),
  );
  const [hasTarget, ...hasOthers] = await Promise.all([
    store.get(target),
    ...others.map((key) => store.get(key)),
  ]);

  if (hasTarget !== null) {
    await store.delete(target);
    return "removed";
  }

  await store.put(target, "1");
  const stale = others.filter((_, index) => hasOthers[index] !== null);
  if (stale.length > 0) {
    await Promise.all(stale.map((key) => store.delete(key)));
    return "changed";
  }
  return "counted";
}

/** Counts the real keys for one choice. KV lists 1000 keys per page, so this pages. */
async function countChoice(
  store: VoteStore,
  channelId: string,
  takeTs: string,
  choice: VoteChoice,
): Promise<number> {
  const prefix = `${baseKey(channelId, takeTs)}:${choice}:`;
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await store.list(cursor ? { prefix, cursor } : { prefix });
    total += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return total;
}

async function countRealVotes(
  store: VoteStore,
  channelId: string,
  takeTs: string,
): Promise<VoteTally> {
  const [up, mid, down] = await Promise.all(
    VOTE_CHOICES.map((choice) => countChoice(store, channelId, takeTs, choice)),
  );
  return { up, mid, down };
}

/**
 * Manual corrections live next to the votes, as an OFFSET per choice rather
 * than an absolute number. An admin who sets "up" to 40 when 3 people really
 * clicked it stores +37, so later real clicks still move the count and the
 * number on the poll stays believable. Clamped at zero when applying, because
 * a negative count is worse than an inaccurate one.
 */
export async function getVoteAdjustments(
  store: VoteStore | undefined,
  channelId: string,
  takeTs: string,
): Promise<VoteTally> {
  if (!store) return emptyTally();

  const raw = await store.get(adjustKey(channelId, takeTs));
  if (raw === null) return emptyTally();

  try {
    const parsed = JSON.parse(raw) as Partial<Record<VoteChoice, unknown>>;
    const pick = (choice: VoteChoice): number => {
      const value = parsed[choice];
      return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
    };
    const result = { up: pick("up"), mid: pick("mid"), down: pick("down") };
    return result.up === 0 && result.mid === 0 && result.down === 0 ? emptyTally() : result;
  } catch (error) {
    console.error("stored vote adjustment is invalid", {
      channel: channelId,
      pollTs: takeTs,
      message: error instanceof Error ? error.message : String(error),
    });
    return emptyTally();
  }
}

function addTallies(real: VoteTally, adjustments: VoteTally): VoteTally {
  return {
    up: Math.max(0, real.up + adjustments.up),
    mid: Math.max(0, real.mid + adjustments.mid),
    down: Math.max(0, real.down + adjustments.down),
  };
}

/**
 * Counts every vote on one take, manual corrections included. This is the
 * number the poll shows, so every caller gets the edited count for free.
 */
export async function tallyVotes(
  store: VoteStore | undefined,
  channelId: string,
  takeTs: string,
): Promise<VoteTally> {
  if (!store) return emptyTally();

  const [real, adjustments] = await Promise.all([
    countRealVotes(store, channelId, takeTs),
    getVoteAdjustments(store, channelId, takeTs),
  ]);
  return addTallies(real, adjustments);
}

/**
 * Sets the displayed count for one choice, by storing whatever offset that
 * takes against the real votes. Returns the resulting full tally.
 */
export async function setVoteCount(
  store: VoteStore,
  channelId: string,
  takeTs: string,
  choice: VoteChoice,
  target: number,
): Promise<VoteTally> {
  const [real, adjustments] = await Promise.all([
    countRealVotes(store, channelId, takeTs),
    getVoteAdjustments(store, channelId, takeTs),
  ]);

  adjustments[choice] = Math.trunc(target) - real[choice];

  if (adjustments.up === 0 && adjustments.mid === 0 && adjustments.down === 0) {
    await clearVoteAdjustments(store, channelId, takeTs);
    return real;
  }

  await store.put(adjustKey(channelId, takeTs), JSON.stringify(adjustments));
  return addTallies(real, adjustments);
}

export async function clearVoteAdjustments(
  store: VoteStore,
  channelId: string,
  takeTs: string,
): Promise<void> {
  await store.delete(adjustKey(channelId, takeTs));
}

export async function resetVotes(
  store: VoteStore,
  channelId: string,
  takeTs: string,
): Promise<void> {
  const prefix = `${baseKey(channelId, takeTs)}:`;
  let cursor: string | undefined;
  do {
    const page = await store.list(cursor ? { prefix, cursor } : { prefix });
    await Promise.all(page.keys.map(({ name }) => store.delete(name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  // A reset is meant to leave an empty poll, so the manual corrections go too.
  await clearVoteAdjustments(store, channelId, takeTs);
}
