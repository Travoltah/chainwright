import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PermanentDeliveryError, type RunNotice } from '@chainwright/connector-sdk';
import { escapeMrkdwn, isPostableUrl, notify, postMessage, postWebhook, SlackError, slackConnector, slackMessage } from './index.js';
import { blocksText, startFakeSlack, type FakeSlack } from './testing.js';

const notice = (over: Partial<RunNotice> = {}): RunNotice => ({
  event: 'failed',
  runId: 'run-1',
  project: 'payments',
  projectName: 'Payments',
  status: 'failed',
  environment: 'staging',
  startedBy: 'A schedule',
  tests: { total: 5, passed: 3, failed: 2 },
  durationMs: 64_000,
  message: null,
  failing: [
    { test: 'smoke/cash-out.flow.yaml', flowName: 'Agent cash-out', step: 'The service answers', cause: 'status: expected 200, got 500' },
    { test: 'smoke/broken.flow.yaml', flowName: 'Broken <b>', step: null, cause: 'The file could not run.' },
  ],
  moreFailing: 0,
  runUrl: 'https://studio.example/projects/payments/runs/run-1',
  finishedAt: '2026-12-29T10:00:00.000Z',
  ...over,
});

const ctx = (secrets: Record<string, string>) => ({ secret: async (name: string) => secrets[name] });

describe('Slack messages', () => {
  it('say what failed, where, and link to the run', () => {
    const m = slackMessage(notice());
    assert.equal(m.text, 'Payments: the run failed in staging (2 of 5 tests failed). https://studio.example/projects/payments/runs/run-1');
    const text = blocksText(m.blocks);
    assert.match(text, /^:x: \*Payments: the run failed in staging \(2 of 5 tests failed\)\*/);
    assert.match(text, /• \*Agent cash-out\* \(`smoke\/cash-out.flow.yaml`\) at "The service answers": status: expected 200, got 500/);
    assert.match(text, /• \*Broken &lt;b&gt;\*/, 'names are escaped, so they cannot mention or link');
    assert.match(text, /Environment: staging · Started by: A schedule · Took 1 min 4 s · Run run-1/);
    assert.match(text, /https:\/\/studio\.example\/projects\/payments\/runs\/run-1\nOpen the run/);
  });

  it('say a recovery, a run that could not finish, and more failing tests', () => {
    const recovered = slackMessage(notice({ event: 'recovered', status: 'passed', tests: { total: 5, passed: 5, failed: 0 }, failing: [], runUrl: null }));
    assert.equal(recovered.text, 'Payments: the run passed again in staging (5 of 5 tests passed)');
    assert.match(blocksText(recovered.blocks), /^:white_check_mark: /);
    assert.doesNotMatch(JSON.stringify(recovered.blocks), /Open the run/, 'no button without a studio address');

    const error = slackMessage(notice({ event: 'finished', status: 'error', environment: null, tests: { total: 0, passed: 0, failed: 0 }, failing: [], message: 'The environment "staging" was deleted.' }));
    assert.match(error.text, /^Payments: the run could not finish\. /);
    assert.match(blocksText(error.blocks), /:warning: [\s\S]*The environment "staging" was deleted\.[\s\S]*Environment: none/);

    assert.match(blocksText(slackMessage(notice({ moreFailing: 1 })).blocks), /…and 1 more failing test\./);
    assert.equal(escapeMrkdwn('<!channel> & co'), '&lt;!channel&gt; &amp; co');
  });
});

describe('posting to Slack', () => {
  let slack: FakeSlack;
  before(async () => {
    slack = await startFakeSlack();
  });
  after(() => slack.close());

  it('posts through an incoming webhook and with a bot token', async () => {
    assert.deepEqual(await notify({ target: { webhookSecret: 'slack_webhook_url' }, notice: notice() }, ctx({ slack_webhook_url: `${slack.webhookUrl}\n` })), { via: 'webhook', ts: null });
    const posted = await postMessage({ token: slack.token, channel: '#payments', apiUrl: slack.apiUrl }, slackMessage(notice()));
    assert.match(posted.ts, /^1700000000\./);
    assert.deepEqual(slack.messages().map((m) => [m.via, m.channel]), [['webhook', '#alerts'], ['token', '#payments']]);
    assert.match(slack.messages()[0]!.text, /^Payments: the run failed/);
  });

  it('tries again when Slack is busy, and gives up with the reason when Slack refuses', async () => {
    slack.failPosts(503);
    await assert.rejects(postWebhook(slack.webhookUrl, slackMessage(notice())), (e: SlackError) => e.retry && /tried again later/.test(e.message));
    await assert.rejects(postWebhook(`${slack.url}/services/T/B/removed`, slackMessage(notice())), (e: SlackError) => e.code === 'slack_channel' && !e.retry);
    await assert.rejects(postWebhook('ftp://hooks.slack.example/x', slackMessage(notice())), (e: SlackError) => e.code === 'slack_refused');
    await assert.rejects(postMessage({ token: 'xoxb-wrong', channel: '#alerts', apiUrl: slack.apiUrl }, slackMessage(notice())), (e: SlackError) => e.code === 'slack_auth' && !e.retry);
    await assert.rejects(postMessage({ token: slack.token, channel: '#random', apiUrl: slack.apiUrl }, slackMessage(notice())), (e: SlackError) => /invite the app/.test(e.message));
    const unreachable = await startFakeSlack();
    await unreachable.close();
    await assert.rejects(postWebhook(unreachable.webhookUrl, slackMessage(notice())), (e: SlackError) => e.code === 'slack_unreachable' && e.retry);
  });

  it('is a connector whose notify sink gives up only on refusals', async () => {
    const c = slackConnector();
    const logged: string[] = [];
    const deliver = (payload: unknown, secrets: Record<string, string>) =>
      c.notify!({ payload: payload as Record<string, unknown>, idempotencyKey: 'notify:run-1:alerts', attempt: 1 }, { settings: {}, secret: async (n: string) => secrets[n], log: (m: string) => logged.push(m) } as never);
    assert.deepEqual(await deliver({ target: { webhookSecret: 'hook' }, notice: notice() }, { hook: slack.webhookUrl }), { via: 'webhook', ts: null });
    await assert.rejects(deliver({ target: { webhookSecret: 'hook' }, notice: notice() }, {}), (e: Error) => !(e instanceof PermanentDeliveryError) && /secret "hook" is not set/.test(e.message));
    await assert.rejects(deliver({ target: { webhookSecret: 'hook' }, notice: notice() }, { hook: `${slack.url}/services/x` }), PermanentDeliveryError);
    assert.deepEqual(logged.map((m) => m.slice(0, 50)), ['A Slack message was given up: Slack has no channel'], 'only the refusal is logged');
    assert.equal(isPostableUrl('https://user:pw@hooks.slack.com/x'), false);
    assert.equal(isPostableUrl('http://hooks.slack.com/x'), false);
  });
});
