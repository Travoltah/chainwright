import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { RawRequest, WebhookEvent } from './connector.js';

/**
 * HMAC webhook verification (ADR 0029). A service signs each webhook body with a secret shared when the webhook
 * was set up; Chainwright works out the same signature and compares the two in constant time. Some services (GitLab)
 * send the shared secret itself in a header instead (`algorithm: 'token'`), or as the password of HTTP Basic
 * authentication (`algorithm: 'basic'`, Azure DevOps); those are compared in constant time too. Nothing in an
 * unverified webhook is read beyond the headers.
 */

/** How one service signs its webhooks. */
export interface WebhookScheme {
  /** The header with the signature, in lower case, for example `x-hub-signature-256`. */
  signatureHeader: string;
  /** Text before the signature in the header, for example `sha256=`. */
  prefix?: string;
  /**
   * The HMAC's hash; `token` when the header holds the shared secret itself (no signature over the body); `basic` when
   * the header is HTTP Basic authentication whose password is the shared secret (any user name).
   */
  algorithm: 'sha256' | 'sha1' | 'sha512' | 'token' | 'basic';
  /** How the HMAC is written; hex when left out. Not used by `token` or `basic`. */
  encoding?: 'hex' | 'base64';
  /** The header naming the event, for example `x-github-event`. */
  eventHeader?: string;
  /** The header with the service's id for the delivery, for example `x-github-delivery`. */
  deliveryHeader?: string;
  /** For services that name the event in the body instead of a header: the top-level field, for example `eventType`. */
  eventField?: string;
  /** For services that give the delivery's id in the body: the top-level field, for example `id`. */
  deliveryField?: string;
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

/**
 * Azure DevOps: a service hook (Web Hooks) with basic authentication, whose password is the shared secret, sent as
 * `Authorization: Basic …` (build plan 24.3d). Azure DevOps signs nothing and names the event in the body's
 * `eventType` (for example `git.pullrequest.created`); the event's id is the body's `id`.
 */
export const AZURE_REPOS_WEBHOOK: WebhookScheme = {
  signatureHeader: 'authorization',
  algorithm: 'basic',
  eventField: 'eventType',
  deliveryField: 'id',
};

/** The user name {@link signWebhook} writes for a `basic` scheme; any user name is taken. */
const BASIC_USER = 'chainwright';

/** One header's value; when a header was sent twice, the first. */
export function header(req: Pick<RawRequest, 'headers'>, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/** The signature a service would send for this body and secret, as it appears in the header (with the prefix). */
export function signWebhook(scheme: WebhookScheme, secret: string, body: Buffer | string, timestamp?: string): string {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  if (scheme.algorithm === 'token') return `${scheme.prefix ?? ''}${secret}`;
  if (scheme.algorithm === 'basic') return `Basic ${Buffer.from(`${BASIC_USER}:${secret}`, 'utf8').toString('base64')}`;
  const content = scheme.timestamp ? scheme.timestamp.signedContent(timestamp ?? '', raw) : raw;
  return `${scheme.prefix ?? ''}${createHmac(scheme.algorithm, secret).update(content).digest(scheme.encoding ?? 'hex')}`;
}

/** Checks a webhook's signature (and timestamp, when the scheme has one) against the shared secret. */
export function verifyWebhook(scheme: WebhookScheme, req: RawRequest, secret: string | undefined, now: Date = new Date()): WebhookCheck {
  if (!secret) return { ok: false, reason: 'no-secret', message: 'No webhook secret is set for this connector, so its webhooks cannot be checked. Set the secret and try again.' };
  const sent = header(req, scheme.signatureHeader);
  if (!sent) {
    const fix = scheme.algorithm === 'basic' ? 'Set basic authentication on the service hook, with the secret as its password.' : 'Set a secret on the webhook in the service so it signs what it sends.';
    return { ok: false, reason: 'missing-signature', message: `The webhook has no ${scheme.signatureHeader} header. ${fix}` };
  }

  let timestamp: string | undefined;
  if (scheme.timestamp) {
    timestamp = header(req, scheme.timestamp.header);
    const seconds = Number(timestamp);
    if (!timestamp || !Number.isFinite(seconds)) return { ok: false, reason: 'missing-timestamp', message: `The webhook has no usable ${scheme.timestamp.header} header.` };
    if (Math.abs(now.getTime() / 1000 - seconds) > scheme.timestamp.toleranceSeconds) {
      return { ok: false, reason: 'stale', message: `The webhook was signed more than ${scheme.timestamp.toleranceSeconds} seconds ago, so it was refused. Check the clocks, or send it again.` };
    }
  }

  // A token or password is the secret itself, so both sides are hashed first: equal lengths, and its length is not revealed.
  const plain = scheme.algorithm === 'token' || scheme.algorithm === 'basic';
  const side = (text: string): Buffer => (plain ? createHash('sha256').update(text, 'utf8').digest() : Buffer.from(text, 'utf8'));
  const expected = side(scheme.algorithm === 'basic' ? secret : signWebhook(scheme, secret, req.body, timestamp));
  const actual = side(scheme.algorithm === 'basic' ? basicPassword(sent) : sent.trim());
  // timingSafeEqual needs equal lengths; comparing lengths first reveals only the length, which is public.
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    const what = scheme.algorithm === 'token' ? 'secret token' : scheme.algorithm === 'basic' ? 'password' : 'signature';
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
  const field = (key: string | undefined): string | undefined => {
    const v = key && body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
    return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
  };
  const name = (scheme.eventHeader && header(req, scheme.eventHeader)) || field(scheme.eventField) || 'event';
  const deliveryId = (scheme.deliveryHeader ? header(req, scheme.deliveryHeader) : undefined) ?? field(scheme.deliveryField);
  return { ok: true, event: { name, ...(deliveryId ? { deliveryId } : {}), headers: req.headers, body } };
}

/** The password in an `Authorization: Basic …` header; empty when the header is not one. */
function basicPassword(value: string): string {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(value.trim());
  if (!m?.[1]) return '';
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon < 0 ? '' : decoded.slice(colon + 1);
}
