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

/** Counts every vote on one take. KV lists 1000 keys per page, so this pages. */
export async function tallyVotes(
  store: VoteStore | undefined,
  channelId: string,
  takeTs: string,
): Promise<VoteTally> {
  if (!store) return emptyTally();

  const count = async (choice: VoteChoice): Promise<number> => {
    const prefix = `${baseKey(channelId, takeTs)}:${choice}:`;
    let total = 0;
    let cursor: string | undefined;
    do {
      const page = await store.list(cursor ? { prefix, cursor } : { prefix });
      total += page.keys.length;
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return total;
  };

  const [up, mid, down] = await Promise.all(VOTE_CHOICES.map(count));
  return { up, mid, down };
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
}
