import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { RawRequest, WebhookEvent } from './connector.js';

/**
 * HMAC webhook verification (ADR 0029). A service signs each webhook body with a secret shared when the webhook
 * was set up; Chainwright works out the same signature and compares the two in constant time. Some services (GitLab)
 * send the shared secret itself in a header instead (`algorithm: 'token'`); that is compared in constant time too.
 * Nothing in an unverified webhook is read beyond the headers.
 */

/** How one service signs its webhooks. */
export interface WebhookScheme {
  /** The header with the signature, in lower case, for example `x-hub-signature-256`. */
  signatureHeader: string;
  /** Text before the signature in the header, for example `sha256=`. */
  prefix?: string;
  /** The HMAC's hash, or `token` when the header holds the shared secret itself (no signature over the body). */
  algorithm: 'sha256' | 'sha1' | 'sha512' | 'token';
  /** How the HMAC is written; hex when left out. Not used by `token`. */
  encoding?: 'hex' | 'base64';
  /** The header naming the event, for example `x-github-event`. */
  eventHeader?: string;
  /** The header with the service's id for the delivery, for example `x-github-delivery`. */
  deliveryHeader?: string;
  /**
   * For services that sign a timestamp with the body, so an old webhook cannot be sent again: the header with the
   * time (seconds since 1970), how old it may be, and the exact text that is signed.
   */
  timestamp?: { header: string; toleranceSeconds: number; signedContent(timestamp: string, body: Buffer): Buffer };
}

/** GitHub: `X-Hub-Signature-256: sha256=<hex>` over the raw body. */
export const GITHUB_WEBHOOK: WebhookScheme = {
  signatureHeader: 'x-hub-signature-256',
  prefix: 'sha256=',
  algorithm: 'sha256',
  encoding: 'hex',
  eventHeader: 'x-github-event',
  deliveryHeader: 'x-github-delivery',
};

export type WebhookCheck = { ok: true } | { ok: false; reason: 'no-secret' | 'missing-signature' | 'mismatch' | 'missing-timestamp' | 'stale'; message: string };

/**
 * GitLab: `X-Gitlab-Token: <secret>`, the secret token set on the webhook, sent as it is (build plan 24.2a). The
 * event is in `X-Gitlab-Event` (for example `Merge Request Hook`) and the delivery's id in `X-Gitlab-Event-UUID`.
 */
export const GITLAB_WEBHOOK: WebhookScheme = {
  signatureHeader: 'x-gitlab-token',
  algorithm: 'token',
  eventHeader: 'x-gitlab-event',
  deliveryHeader: 'x-gitlab-event-uuid',
};

/**
 * Bitbucket Cloud: `X-Hub-Signature: sha256=<hex>` over the raw body, when the webhook has a secret (build plan
 * 24.3a). The event is in `X-Event-Key` (for example `pullrequest:created`) and the delivery's id in `X-Request-UUID`.
 */
export const BITBUCKET_WEBHOOK: WebhookScheme = {
  signatureHeader: 'x-hub-signature',
  prefix: 'sha256=',
  algorithm: 'sha256',
  encoding: 'hex',
  eventHeader: 'x-event-key',
  deliveryHeader: 'x-request-uuid',
};

/** One header's value; when a header was sent twice, the first. */
export function header(req: Pick<RawRequest, 'headers'>, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/** The signature a service would send for this body and secret, as it appears in the header (with the prefix). */
export function signWebhook(scheme: WebhookScheme, secret: string, body: Buffer | string, timestamp?: string): string {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  if (scheme.algorithm === 'token') return `${scheme.prefix ?? ''}${secret}`;
  const content = scheme.timestamp ? scheme.timestamp.signedContent(timestamp ?? '', raw) : raw;
  return `${scheme.prefix ?? ''}${createHmac(scheme.algorithm, secret).update(content).digest(scheme.encoding ?? 'hex')}`;
}

/** Checks a webhook's signature (and timestamp, when the scheme has one) against the shared secret. */
export function verifyWebhook(scheme: WebhookScheme, req: RawRequest, secret: string | undefined, now: Date = new Date()): WebhookCheck {
  if (!secret) return { ok: false, reason: 'no-secret', message: 'No webhook secret is set for this connector, so its webhooks cannot be checked. Set the secret and try again.' };
  const sent = header(req, scheme.signatureHeader);
  if (!sent) return { ok: false, reason: 'missing-signature', message: `The webhook has no ${scheme.signatureHeader} header. Set a secret on the webhook in the service so it signs what it sends.` };

  let timestamp: string | undefined;
  if (scheme.timestamp) {
    timestamp = header(req, scheme.timestamp.header);
    const seconds = Number(timestamp);
    if (!timestamp || !Number.isFinite(seconds)) return { ok: false, reason: 'missing-timestamp', message: `The webhook has no usable ${scheme.timestamp.header} header.` };
    if (Math.abs(now.getTime() / 1000 - seconds) > scheme.timestamp.toleranceSeconds) {
      return { ok: false, reason: 'stale', message: `The webhook was signed more than ${scheme.timestamp.toleranceSeconds} seconds ago, so it was refused. Check the clocks, or send it again.` };
    }
  }

  // A token is the secret itself, so both sides are hashed first: equal lengths, and its length is not revealed.
  const side = (text: string): Buffer => (scheme.algorithm === 'token' ? createHash('sha256').update(text, 'utf8').digest() : Buffer.from(text, 'utf8'));
  const expected = side(signWebhook(scheme, secret, req.body, timestamp));
  const actual = side(sent.trim());
  // timingSafeEqual needs equal lengths; comparing lengths first reveals only the length, which is public.
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    const what = scheme.algorithm === 'token' ? 'secret token' : 'signature';
    return { ok: false, reason: 'mismatch', message: `The webhook ${what} does not match. Check that the secret set in the service is the one Chainwright has.` };
  }
  return { ok: true };
}

export type WebhookReceipt = { ok: true; event: WebhookEvent } | { ok: false; status: 400 | 401; message: string };

/** Verifies a webhook, then parses its JSON body into an event. A refused webhook answers 401; a bad body 400. */
export function receiveWebhook(scheme: WebhookScheme, req: RawRequest, secret: string | undefined, now: Date = new Date()): WebhookReceipt {
  const check = verifyWebhook(scheme, req, secret, now);
  if (!check.ok) return { ok: false, status: 401, message: check.message };
  let body: unknown;
  try {
    body = req.body.length === 0 ? null : JSON.parse(req.body.toString('utf8'));
  } catch {
    return { ok: false, status: 400, message: 'The webhook body is not JSON. Set the webhook in the service to send application/json.' };
  }
  const name = (scheme.eventHeader && header(req, scheme.eventHeader)) || 'event';
  const deliveryId = scheme.deliveryHeader ? header(req, scheme.deliveryHeader) : undefined;
  return { ok: true, event: { name, ...(deliveryId ? { deliveryId } : {}), headers: req.headers, body } };
}
