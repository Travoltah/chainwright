/**
 * The two ways Chainwright posts to Slack (ADR 0051): an incoming webhook (the webhook address is the secret) or the
 * Web API's chat.postMessage with a bot token and a channel. Secrets are read from the secret store when a message is
 * sent and never kept.
 */

export type SlackErrorCode = 'slack_refused' | 'slack_auth' | 'slack_channel' | 'slack_unreachable' | 'slack_error';

/** A Slack call failed. `retry` says whether trying again later can help. */
export class SlackError extends Error {
  constructor(
    readonly code: SlackErrorCode,
    message: string,
    readonly retry: boolean = code === 'slack_unreachable' || code === 'slack_error',
  ) {
    super(message);
    this.name = 'SlackError';
  }
}

/** A Slack message: the plain text shown in notifications, and the Block Kit blocks shown in the channel. */
export interface SlackMessage {
  text: string;
  blocks: unknown[];
}

type Fetch = typeof fetch;

/** The Web API address: CW_SLACK_API_URL (for a stand-in), or Slack's own. */
export function slackApiUrl(value = process.env.CW_SLACK_API_URL): string {
  return (value?.trim() || 'https://slack.com/api').replace(/\/+$/, '');
}

/** True for an address Chainwright posts to: HTTPS, or HTTP to this machine (tests). No user name or password in it. */
export function isPostableUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

async function send(fetchImpl: Fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new SlackError('slack_unreachable', `Slack could not be reached: ${err instanceof Error ? err.message : String(err)}. The message is tried again later.`);
  }
}

/** Posts through an incoming webhook. Slack answers `ok`, or an HTTP error with a short reason such as `no_service`. */
export async function postWebhook(webhookUrl: string, message: SlackMessage, fetchImpl: Fetch = fetch): Promise<void> {
  if (!isPostableUrl(webhookUrl)) {
    throw new SlackError('slack_refused', 'The Slack webhook secret does not hold an https:// address. Copy the webhook URL from the Slack app\'s Incoming Webhooks page into the secret.', false);
  }
  const res = await send(fetchImpl, webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message) });
  if (res.ok) return;
  const reason = (await res.text().catch(() => '')).trim().slice(0, 100) || `HTTP ${res.status}`;
  if (res.status === 429 || res.status >= 500) throw new SlackError('slack_error', `Slack did not take the message (${reason}). It is tried again later.`);
  if (res.status === 403 || res.status === 401) throw new SlackError('slack_auth', `Slack refused the webhook (${reason}). Make a new incoming webhook and put its URL in the secret.`);
  if (res.status === 404 || res.status === 410) {
    throw new SlackError('slack_channel', `Slack has no channel for this webhook (${reason}): it was removed, or its channel was archived. Make a new incoming webhook and put its URL in the secret.`);
  }
  throw new SlackError('slack_refused', `Slack refused the message (${reason}).`, false);
}

const AUTH_ERRORS = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'missing_scope', 'no_permission', 'ekm_access_denied']);
const CHANNEL_ERRORS = new Set(['channel_not_found', 'not_in_channel', 'is_archived']);
const RETRY_ERRORS = new Set(['ratelimited', 'rate_limited', 'fatal_error', 'internal_error', 'service_unavailable', 'request_timeout']);

/** Posts with the Web API's chat.postMessage and a bot token. Returns the message's timestamp, which names it in Slack. */
export async function postMessage(settings: { token: string; channel: string; apiUrl?: string }, message: SlackMessage, fetchImpl: Fetch = fetch): Promise<{ ts: string; channel: string }> {
  const res = await send(fetchImpl, `${settings.apiUrl ?? slackApiUrl()}/chat.postMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${settings.token}` },
    body: JSON.stringify({ channel: settings.channel, ...message, unfurl_links: false }),
  });
  if (res.status === 429 || res.status >= 500) throw new SlackError('slack_error', `Slack did not take the message (HTTP ${res.status}). It is tried again later.`);
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string; channel?: string };
  if (body.ok) return { ts: body.ts ?? '', channel: body.channel ?? settings.channel };
  const error = body.error ?? `HTTP ${res.status}`;
  if (AUTH_ERRORS.has(error)) throw new SlackError('slack_auth', `Slack refused the bot token (${error}). Check the token in the secret and that the app has the chat:write scope.`);
  if (CHANNEL_ERRORS.has(error)) {
    throw new SlackError('slack_channel', `Slack could not post to ${settings.channel} (${error}). Check the channel name, and invite the app to the channel with /invite.`);
  }
  if (RETRY_ERRORS.has(error)) throw new SlackError('slack_error', `Slack did not take the message (${error}). It is tried again later.`);
  throw new SlackError('slack_refused', `Slack refused the message (${error}).`, false);
}
