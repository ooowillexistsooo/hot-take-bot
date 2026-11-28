const REPLAY_WINDOW_SECONDS = 300;
const TEXT_ENCODER = new TextEncoder();

/**
 * Verifies the X-Slack-Signature header:
 *   v0=hex(hmac_sha256(signing_secret, `v0:${timestamp}:${rawBody}`))
 * The body must be the raw request text, not a re-serialised JSON object.
 */
export async function verifySlackRequest(
  request: Request,
  rawBody: string,
  signingSecret: string,
): Promise<boolean> {
  const timestampHeader = request.headers.get("x-slack-request-timestamp");
  const signatureHeader = request.headers.get("x-slack-signature");
  if (!timestampHeader || !signatureHeader) return false;

  const timestamp = Number(timestampHeader);
  if (!Number.isFinite(timestamp)) return false;

  const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  if (ageSeconds > REPLAY_WINDOW_SECONDS) return false;

  const baseString = `v0:${timestampHeader}:${rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const digestHex = [
    ...new Uint8Array(await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(baseString))),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  const expected = `v0=${digestHex}`;
  if (expected.length !== signatureHeader.length) return false;

  // Constant-time compare.
  let diff = 0;
  for (let i = 0; i < signatureHeader.length; i++) {
    diff |= signatureHeader.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
