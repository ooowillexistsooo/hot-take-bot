export interface SlackResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/**
 * Minimal Slack Web API caller. Slack returns 200 with {ok:false,error} for
 * most failures, so callers must check `ok`, not the HTTP status.
 */
export async function slackApi(
  method: string,
  botToken: string,
  body: Record<string, string>,
): Promise<SlackResponse> {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${botToken}`,
      "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    body: new URLSearchParams(body).toString(),
  });

  const data = (await response.json()) as SlackResponse;
  if (!data.ok) {
    throw new Error(`${method} failed: ${data.error ?? "unknown_error"}`);
  }
  return data;
}
