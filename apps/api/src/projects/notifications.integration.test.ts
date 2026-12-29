/**
 * Notifications (build plan 14.1, ADR 0051), against a Slack stand-in and a real Postgres: setting them checks the
 * channels, rules and secrets; a failed run posts once; a passing run after it posts a recovery once; a rule can be
 * limited to environments and post with a bot token. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { blocksText, startFakeSlack, type FakeSlack, type FakeSlackMessage } from '@chainwright/slack/testing';
import type { ErrorBody } from '../errors.js';
import type { RunDetail } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { NotificationsView } from './notifications.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

describe('Notifications (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let slack: FakeSlack;
  let target: Server;
  let root = '';
  let healthy = false;
  const apiUrlBefore = process.env.CW_SLACK_API_URL;

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;
  const run = async (environment?: string): Promise<RunDetail> => {
    const res = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true, ...(environment ? { environment } : {}) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (await call('GET', `/v1/runs/${(res.body as { id: string }).id}`)).body as RunDetail;
  };
  /** Waits until Slack has `count` messages, then a little longer, so a second post of the same run would show. */
  const messages = async (count: number): Promise<FakeSlackMessage[]> => {
    const until = Date.now() + 15_000;
    while (slack.messages().length < count) {
      if (Date.now() > until) assert.fail(`Slack has ${slack.messages().length} messages, not ${count}; calls: ${slack.calls.slice(-6).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    return slack.messages();
  };
  const settings = {
    channels: [
      { name: 'alerts', type: 'slack' },
      { name: 'payments', type: 'slack', tokenSecret: 'slack_bot_token', channel: '#payments' },
    ],
    rules: [
      { channel: 'alerts', when: 'failure' },
      { channel: 'alerts', when: 'recovery' },
      { channel: 'payments', when: 'every_run', environments: ['staging'] },
    ],
  };

  before(async () => {
    target = createServer((_req, res) => res.writeHead(healthy ? 200 : 500).end('{}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    slack = await startFakeSlack();
    process.env.CW_SLACK_API_URL = slack.apiUrl;
    root = await mkdtemp(join(tmpdir(), 'cw-notify-it-'));
    await mkdir(join(root, 'flows', 'smoke'), { recursive: true });
    await writeFile(
      join(root, 'flows', 'smoke', 'cash-out.flow.yaml'),
      `flow: Agent cash-out\nid: notify.cash-out\nsteps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "${url}/cash-out" }\n    assert: { status: 200 }\n`,
    );
    await mkdir(join(root, 'secrets'));
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets'), studioUrl: 'https://studio.example' });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' })).status, 201);
    assert.equal((await call('PUT', '/v1/projects/payments/environments/staging', {})).status, 201);
  });

  after(async () => {
    await api?.close();
    await slack?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (root) await rm(root, { recursive: true, force: true });
    if (apiUrlBefore === undefined) delete process.env.CW_SLACK_API_URL;
    else process.env.CW_SLACK_API_URL = apiUrlBefore;
  });

  it('sets notifications only when the channels, rules and secrets are right (Admin only)', async () => {
    assert.equal(error(await call('GET', '/v1/projects/payments/notifications')).code, 'no_notifications');
    const before = await run();
    assert.equal(before.status, 'failed');

    const unknown = await call('PUT', '/v1/projects/payments/notifications', { ...settings, rules: [{ channel: 'nope', when: 'failure' }] });
    assert.equal(unknown.status, 400);
    assert.match(JSON.stringify(unknown.body), /no channel is named \\"nope\\"; use one of: alerts, payments/);
    const noChannel = await call('PUT', '/v1/projects/payments/notifications', { channels: [{ name: 'x', type: 'slack', tokenSecret: 'slack_bot_token' }], rules: [] });
    assert.match(JSON.stringify(noChannel.body), /a bot token needs the channel to post to/);

    const missing = await call('PUT', '/v1/projects/payments/notifications', settings);
    assert.equal(missing.status, 409);
    assert.equal(error(missing).code, 'notification_secret_missing');
    assert.match(error(missing).message, /The secrets "slack_bot_token", "slack_webhook_url" are not set\./);

    await writeFile(join(root, 'secrets', 'slack_webhook_url'), `${slack.webhookUrl}\n`);
    await writeFile(join(root, 'secrets', 'slack_bot_token'), `${slack.token}\n`);
    const runner = ((await call('POST', '/v1/tokens', { name: 'ci', role: 'runner' })).body as { token: string }).token;
    assert.equal((await call('PUT', '/v1/projects/payments/notifications', settings, runner)).status, 403);

    const set = await call('PUT', '/v1/projects/payments/notifications', settings);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const view = set.body as NotificationsView;
    assert.deepEqual(view.channels, [
      { name: 'alerts', type: 'slack', webhookSecret: 'slack_webhook_url' },
      { name: 'payments', type: 'slack', tokenSecret: 'slack_bot_token', channel: '#payments' },
    ]);
    assert.deepEqual(view.rules[0], { channel: 'alerts', when: 'failure', environments: [] });
    assert.ok(Date.parse(view.since) >= Date.parse(before.finishedAt ?? ''), 'runs before the settings post nothing');
    assert.deepEqual((await call('GET', '/v1/projects/payments/notifications')).body, view);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(slack.messages().length, 0, 'the run that failed before the settings posted nothing');
  });

  it('posts once for a failed run, with a summary and a link to the run', async () => {
    const failed = await run();
    assert.equal(failed.status, 'failed');
    const [m, ...rest] = await messages(1);
    assert.equal(rest.length, 0, 'one message, to the one channel whose rule matched');
    assert.equal(m?.via, 'webhook');
    assert.equal(m?.text, `Payments: the run failed (1 of 1 tests failed). https://studio.example/projects/payments/runs/${failed.id}`);
    const text = blocksText(m?.blocks ?? []);
    assert.match(text, /• \*Agent cash-out\* \(`smoke\/cash-out.flow.yaml`\) at "The service answers": /);
    assert.match(text, new RegExp(`Environment: none · Started by: .+ · Took .+ · Run ${failed.id}`));
    assert.match(text, /Open the run/);
  });

  it('posts once when the tests pass again, and not for the passing runs after that', async () => {
    healthy = true;
    const passed = await run();
    assert.equal(passed.status, 'passed');
    const all = await messages(2);
    assert.equal(all.length, 2);
    assert.equal(all[1]?.text, `Payments: the run passed again (1 of 1 tests passed). https://studio.example/projects/payments/runs/${passed.id}`);
    assert.match(blocksText(all[1]?.blocks ?? []), /^:white_check_mark: /);

    assert.equal((await run()).status, 'passed');
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(slack.messages().length, 2, 'a second passing run is no recovery');
  });

  it('limits a rule to environments, and posts with a bot token to its channel', async () => {
    const staging = await run('staging');
    assert.equal(staging.status, 'passed');
    const all = await messages(3);
    assert.equal(all.length, 3, 'the staging run posts to #payments only: it is not a recovery');
    assert.deepEqual([all[2]?.via, all[2]?.channel], ['token', '#payments']);
    assert.match(all[2]?.text ?? '', /^Payments: the run passed in staging \(1 of 1 tests passed\)\./);
  });

  it('sends a test message to a channel now, and says why when Slack does not take it (build plan 14.3)', async () => {
    const sent = await call('POST', '/v1/projects/payments/notifications/test', { channel: 'payments' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual(sent.body, { channel: 'payments', sent: true });
    const m = slack.messages()[3];
    assert.deepEqual([m?.via, m?.channel], ['token', '#payments']);
    assert.equal(m?.text, "Payments: a test message from Chainwright. Finished runs will post here by the project's rules");
    assert.match(blocksText(m?.blocks ?? []), /:wave: [\s\S]*Sent by bootstrap from Project settings/);

    assert.equal(error(await call('POST', '/v1/projects/payments/notifications/test', { channel: 'nope' })).code, 'channel_not_found');
    slack.failPosts(503);
    const busy = await call('POST', '/v1/projects/payments/notifications/test', { channel: 'alerts' });
    assert.equal(busy.status, 502);
    assert.match(error(busy).message, /Slack did not take the message \(service_unavailable\)\. Try again in a minute\./);
    await writeFile(join(root, 'secrets', 'slack_bot_token'), 'wrong-token\n');
    const refused = await call('POST', '/v1/projects/payments/notifications/test', { channel: 'payments' });
    assert.deepEqual([refused.status, error(refused).code], [409, 'notification_refused']);
    assert.match(error(refused).message, /Slack refused the bot token \(invalid_auth\)/);
    await writeFile(join(root, 'secrets', 'slack_bot_token'), `${slack.token}\n`);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(slack.messages().length, 4, 'test messages are not queued, so nothing posts again later');
  });

  it('posts nothing once the notifications are removed', async () => {
    assert.equal((await call('DELETE', '/v1/projects/payments/notifications')).status, 204);
    healthy = false;
    assert.equal((await run('staging')).status, 'failed');
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(slack.messages().length, 4, 'nothing posts once the notifications are removed');
    assert.equal((await call('DELETE', '/v1/projects/payments/notifications')).status, 404);
  });
});
