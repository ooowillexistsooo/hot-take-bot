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
