import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { AZURE_REPOS_WEBHOOK, BITBUCKET_WEBHOOK, GITHUB_WEBHOOK, GITLAB_WEBHOOK, receiveWebhook, signWebhook, verifyWebhook, type WebhookScheme } from './webhooks.js';

const SECRET = 'webhook-test-secret';
const body = Buffer.from('{"action":"opened","number":7}');

describe('webhook verification', () => {
  it('matches GitHub\'s documented signature format', () => {
    const expected = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
    assert.equal(signWebhook(GITHUB_WEBHOOK, SECRET, body), expected);
    assert.deepEqual(verifyWebhook(GITHUB_WEBHOOK, { headers: { 'x-hub-signature-256': expected }, body }, SECRET), { ok: true });
  });

  it('refuses a missing secret, a missing signature, a wrong secret and a changed body', () => {
    const sig = signWebhook(GITHUB_WEBHOOK, SECRET, body);
    const reason = (headers: Record<string, string>, b = body, secret: string | null = SECRET) => {
      const r = verifyWebhook(GITHUB_WEBHOOK, { headers, body: b }, secret ?? undefined);
      return r.ok ? 'ok' : r.reason;
    };
    assert.equal(reason({ 'x-hub-signature-256': sig }, body, null), 'no-secret');
    assert.equal(reason({}), 'missing-signature');
    assert.equal(reason({ 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, 'other', body) }), 'mismatch');
    assert.equal(reason({ 'x-hub-signature-256': sig }, Buffer.from('{"action":"closed","number":7}')), 'mismatch');
    assert.equal(reason({ 'x-hub-signature-256': 'sha256=short' }), 'mismatch');
  });

  it('checks the timestamp when the scheme signs one, and refuses an old webhook', () => {
    const scheme: WebhookScheme = {
      signatureHeader: 'x-signature',
      prefix: 'v0=',
      algorithm: 'sha256',
      encoding: 'hex',
      timestamp: { header: 'x-timestamp', toleranceSeconds: 300, signedContent: (ts, b) => Buffer.from(`v0:${ts}:${b.toString('utf8')}`) },
    };
    const now = new Date('2026-12-01T10:00:00Z');
    const ts = String(now.getTime() / 1000 - 60);
    const sig = signWebhook(scheme, SECRET, body, ts);
    assert.deepEqual(verifyWebhook(scheme, { headers: { 'x-signature': sig, 'x-timestamp': ts }, body }, SECRET, now), { ok: true });
    const later = new Date(now.getTime() + 10 * 60_000);
    const stale = verifyWebhook(scheme, { headers: { 'x-signature': sig, 'x-timestamp': ts }, body }, SECRET, later);
    assert.equal(stale.ok ? 'ok' : stale.reason, 'stale');
    const none = verifyWebhook(scheme, { headers: { 'x-signature': sig }, body }, SECRET, now);
    assert.equal(none.ok ? 'ok' : none.reason, 'missing-timestamp');
    // A signature made for another time does not match.
    const moved = verifyWebhook(scheme, { headers: { 'x-signature': sig, 'x-timestamp': String(Number(ts) + 1) }, body }, SECRET, now);
    assert.equal(moved.ok ? 'ok' : moved.reason, 'mismatch');
  });

  it('turns a verified webhook into an event, and answers 401 or 400 otherwise', () => {
    const headers = { 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, SECRET, body), 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1' };
    const got = receiveWebhook(GITHUB_WEBHOOK, { headers, body }, SECRET);
    assert.ok(got.ok);
    assert.equal(got.event.name, 'pull_request');
    assert.equal(got.event.deliveryId, 'd-1');
    assert.deepEqual(got.event.body, { action: 'opened', number: 7 });

    const refused = receiveWebhook(GITHUB_WEBHOOK, { headers: {}, body }, SECRET);
    assert.ok(!refused.ok);
    assert.equal(refused.status, 401);

    const notJson = Buffer.from('payload=%7B%7D');
    const bad = receiveWebhook(GITHUB_WEBHOOK, { headers: { 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, SECRET, notJson) }, body: notJson }, SECRET);
    assert.ok(!bad.ok);
    assert.equal(bad.status, 400);
    assert.match(bad.message, /application\/json/);
  });

  it('checks a secret token sent as it is (GitLab), refusing a wrong or missing one', () => {
    assert.equal(signWebhook(GITLAB_WEBHOOK, SECRET, body), SECRET);
    const check = (headers: Record<string, string>) => {
      const r = verifyWebhook(GITLAB_WEBHOOK, { headers, body }, SECRET);
      return r.ok ? 'ok' : r.reason;
    };
    assert.equal(check({ 'x-gitlab-token': SECRET }), 'ok');
    assert.equal(check({ 'x-gitlab-token': `${SECRET}x` }), 'mismatch');
    assert.equal(check({ 'x-gitlab-token': 'short' }), 'mismatch');
    assert.equal(check({}), 'missing-signature');
    const got = receiveWebhook(GITLAB_WEBHOOK, { headers: { 'x-gitlab-token': SECRET, 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-event-uuid': 'u-1' }, body }, SECRET);
    assert.ok(got.ok);
    assert.deepEqual([got.event.name, got.event.deliveryId], ['Merge Request Hook', 'u-1']);
    const wrong = verifyWebhook(GITLAB_WEBHOOK, { headers: { 'x-gitlab-token': 'nope' }, body }, SECRET);
    assert.ok(!wrong.ok && /secret token does not match/.test(wrong.message));
  });

  it("matches Bitbucket's signature format and reads its event key and request id", () => {
    const expected = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
    assert.equal(signWebhook(BITBUCKET_WEBHOOK, SECRET, body), expected);
    const got = receiveWebhook(BITBUCKET_WEBHOOK, { headers: { 'x-hub-signature': expected, 'x-event-key': 'pullrequest:created', 'x-request-uuid': 'r-1' }, body }, SECRET);
    assert.ok(got.ok);
    assert.deepEqual([got.event.name, got.event.deliveryId], ['pullrequest:created', 'r-1']);
    assert.equal(verifyWebhook(BITBUCKET_WEBHOOK, { headers: { 'x-hub-signature': 'sha256=00' }, body }, SECRET).ok, false);
  });

  it("takes Azure DevOps' basic authentication password as the secret, with any user name, and reads the event from the body", () => {
    const azure = Buffer.from('{"id":"e-1","eventType":"git.pullrequest.created","resource":{}}');
    const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    assert.equal(signWebhook(AZURE_REPOS_WEBHOOK, SECRET, azure), basic('chainwright', SECRET));
    const got = receiveWebhook(AZURE_REPOS_WEBHOOK, { headers: { authorization: basic('azure-devops', SECRET) }, body: azure }, SECRET);
    assert.ok(got.ok);
    assert.deepEqual([got.event.name, got.event.deliveryId], ['git.pullrequest.created', 'e-1']);
    assert.equal(verifyWebhook(AZURE_REPOS_WEBHOOK, { headers: { authorization: basic('chainwright', `${SECRET}:x`) }, body: azure }, SECRET).ok, false, 'a colon in the password is part of it');
    const wrong = verifyWebhook(AZURE_REPOS_WEBHOOK, { headers: { authorization: basic('chainwright', 'nope') }, body: azure }, SECRET);
    assert.ok(!wrong.ok && /password does not match/.test(wrong.message));
    for (const authorization of [`Bearer ${SECRET}`, 'Basic !!!', `Basic ${Buffer.from(SECRET).toString('base64')}`]) {
      assert.equal(verifyWebhook(AZURE_REPOS_WEBHOOK, { headers: { authorization }, body: azure }, SECRET).ok, false, authorization);
    }
    const none = verifyWebhook(AZURE_REPOS_WEBHOOK, { headers: {}, body: azure }, SECRET);
    assert.ok(!none.ok && /basic authentication on the service hook/.test(none.message));
  });
});
