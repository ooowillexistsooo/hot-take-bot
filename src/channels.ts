import type { VoteStore } from "./votes";

const TEST_CHANNELS_KEY = "config:test_channels";

/**
 * Comma-separated channel id allowlist, e.g. "C0CLDJ5KKB8,C0123456789".
 * Set it in wrangler.toml [vars] ALLOWED_CHANNELS, or override per-environment.
 */
export function parseAllowedChannels(csv: string | undefined): Set<string> {
  if (!csv) return new Set();
  return new Set(
    csv
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}

export function isAllowedChannel(set: Set<string>, channelId: string | undefined): boolean {
  return !!channelId && set.has(channelId);
}

export async function getAllowedChannels(
  store: VoteStore | undefined,
  envChannels: string | undefined,
): Promise<Set<string>> {
  const allowed = parseAllowedChannels(envChannels);
  if (!store) return allowed;

  try {
    const stored = await store.get(TEST_CHANNELS_KEY);
    for (const channel of parseAllowedChannels(stored ?? undefined)) allowed.add(channel);
  } catch (error) {
    console.error("could not read testing channels from KV", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return allowed;
}

export async function enableTestingChannel(store: VoteStore, channelId: string): Promise<void> {
  const current = parseAllowedChannels((await store.get(TEST_CHANNELS_KEY)) ?? undefined);
  current.add(channelId);
  await store.put(TEST_CHANNELS_KEY, [...current].join(","));
}
