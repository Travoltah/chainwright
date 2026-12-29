import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { channelsFor, NotificationsBody, storedChannel, testCounts } from './notifications.js';

describe('notification rules', () => {
  const rules = [
    { channel: 'alerts', when: 'failure' as const, environments: [] },
    { channel: 'alerts', when: 'recovery' as const, environments: [] },
    { channel: 'prod', when: 'every_run' as const, environments: ['production'] },
  ];

  it('pick each matching channel once', () => {
    assert.deepEqual(channelsFor(rules, { status: 'failed', environment: null, recovered: false }), ['alerts']);
    assert.deepEqual(channelsFor(rules, { status: 'error', environment: 'production', recovered: false }), ['alerts', 'prod']);
    assert.deepEqual(channelsFor(rules, { status: 'passed', environment: 'staging', recovered: true }), ['alerts']);
    assert.deepEqual(channelsFor(rules, { status: 'passed', environment: 'staging', recovered: false }), []);
    assert.deepEqual(channelsFor(rules, { status: 'cancelled', environment: 'production', recovered: false }), ['prod']);
  });

  it('count tests from the run summary, files that could not run as failed', () => {
    assert.deepEqual(testCounts({ flows: [{ status: 'passed' }, { status: 'failed' }, { status: 'skipped' }], problems: [{ file: 'x' }] }), { total: 4, passed: 1, failed: 2 });
    assert.deepEqual(testCounts(null), { total: 0, passed: 0, failed: 0 });
  });

  it('store a channel as a webhook unless it has a bot token', () => {
    const body = NotificationsBody.parse({ channels: [{ name: 'alerts', type: 'slack' }, { name: 'pay', type: 'slack', tokenSecret: 'bot', channel: '#payments' }], rules: [] });
    assert.deepEqual(body.channels.map(storedChannel), [
      { name: 'alerts', type: 'slack', webhookSecret: 'slack_webhook_url' },
      { name: 'pay', type: 'slack', tokenSecret: 'bot', channel: '#payments' },
    ]);
    const both = NotificationsBody.safeParse({ channels: [{ name: 'a', type: 'slack', webhookSecret: 'x', tokenSecret: 'y', channel: '#c' }, { name: 'a', type: 'slack' }], rules: [] });
    assert.deepEqual(both.success ? [] : both.error.issues.map((i) => i.message), ['give webhookSecret or tokenSecret, not both', 'two channels are named "a"; give each its own name']);
    assert.equal(NotificationsBody.safeParse({ channels: [{ name: 'a', type: 'slack', channel: '#c' }], rules: [] }).success, false, 'a webhook has its own channel');
    const teams = NotificationsBody.parse({ channels: [{ name: 'team', type: 'teams' }], rules: [] });
    assert.deepEqual(teams.channels.map(storedChannel), [{ name: 'team', type: 'teams', webhookSecret: 'teams_webhook_url' }]);
    const wrong = NotificationsBody.safeParse({ channels: [{ name: 'team', type: 'teams', tokenSecret: 'bot', channel: '#x' }], rules: [] });
    assert.equal(wrong.success ? 0 : wrong.error.issues.length, 2, 'a Teams channel has no bot token or channel');
  });
});
