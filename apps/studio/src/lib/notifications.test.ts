import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addChannel, addRule, channelText, notificationErrors, notificationsText, removeChannel, removeRule, ruleText, type NotificationsView } from './notifications.js';

const view: NotificationsView = {
  channels: [
    { name: 'alerts', type: 'slack', webhookSecret: 'slack_webhook_url' },
    { name: 'qa-team', type: 'teams', webhookSecret: 'teams_webhook_url' },
  ],
  rules: [
    { channel: 'alerts', when: 'failure', environments: [] },
    { channel: 'qa-team', when: 'every_run', environments: ['staging', 'production'] },
  ],
  since: '2026-12-29T10:00:00Z',
};

describe('notifications in the studio', () => {
  it('say where channels post and when rules post, in words', () => {
    assert.equal(channelText(view.channels[0]!), 'Slack, through an incoming webhook (secret slack_webhook_url)');
    assert.equal(channelText({ name: 'p', type: 'slack', tokenSecret: 'bot', channel: '#payments' }), 'Slack #payments, with a bot token (secret bot)');
    assert.equal(channelText(view.channels[1]!), 'Microsoft Teams, through a workflow webhook (secret teams_webhook_url)');
    assert.equal(ruleText(view.rules[0]!), 'When a run fails, in any environment');
    assert.equal(ruleText(view.rules[1]!), 'After every run, in staging or production');
    assert.equal(notificationsText(null), 'Off: finished runs post no messages.');
    assert.match(notificationsText({ ...view, rules: [] }), /^No rules yet/);
    assert.match(notificationsText(view), /^2 rules post finished runs to the channels below/);
  });

  it('add a channel with the default secret for its kind, and refuse mistakes next to their fields', () => {
    const added = addChannel(null, { name: 'Alerts', kind: 'slack-webhook', secret: '', slackChannel: '' });
    assert.deepEqual(added.body, { channels: [{ name: 'alerts', type: 'slack', webhookSecret: 'slack_webhook_url' }], rules: [] });
    const bot = addChannel(view, { name: 'payments', kind: 'slack-bot', secret: '', slackChannel: 'payments' });
    assert.deepEqual(bot.body?.channels[2], { name: 'payments', type: 'slack', tokenSecret: 'slack_bot_token', channel: '#payments' });
    assert.equal(bot.body?.rules.length, 2, 'the rules stay');
    assert.deepEqual(addChannel(view, { name: 'team', kind: 'teams', secret: 'qa_hook', slackChannel: '' }).body?.channels[2], { name: 'team', type: 'teams', webhookSecret: 'qa_hook' });
    const wrong = addChannel(view, { name: 'alerts', kind: 'slack-bot', secret: 'Bad Name', slackChannel: '' });
    assert.deepEqual(Object.keys(wrong.errors.fields).sort(), ['name', 'secret', 'slackChannel']);
    assert.equal(wrong.body, undefined);
  });

  it('add and remove rules, and remove a channel with its rules', () => {
    const added = addRule(view, { channel: 'alerts', when: 'recovery', environments: 'staging, staging,' });
    assert.deepEqual(added.body?.rules[2], { channel: 'alerts', when: 'recovery', environments: ['staging'] });
    assert.deepEqual(addRule(view, { channel: 'alerts', when: 'failure', environments: '' }).errors.general, ['That rule is already there.']);
    assert.deepEqual(Object.keys(addRule(view, { channel: 'nope', when: 'sometimes', environments: '' }).errors.fields).sort(), ['channel', 'when']);
    assert.deepEqual(addRule(null, { channel: 'alerts', when: 'failure', environments: '' }).errors.general, ['Add a channel first, then choose when it hears about runs.']);
    assert.deepEqual(removeRule(view, 0).rules, [view.rules[1]]);
    assert.deepEqual(removeChannel(view, 'qa-team'), { channels: [view.channels[0]], rules: [view.rules[0]] });
    assert.equal(removeChannel({ ...view, channels: [view.channels[0]!] }, 'alerts'), null, 'the last channel removes the settings');
  });

  it("put the API's answers next to the fields", () => {
    const missing = notificationErrors(409, { error: { code: 'notification_secret_missing', message: 'The secret "x" is not set.' } }, 'channel');
    assert.deepEqual(missing.fields, { secret: 'The secret "x" is not set.' });
    const issues = notificationErrors(400, { error: { details: { issues: [{ field: 'channels.2.channel', message: 'bad channel' }, { field: 'rules.0.when', message: 'bad when' }] } } }, 'channel');
    assert.deepEqual(issues, { fields: { slackChannel: 'bad channel' }, general: ['bad when'] });
    assert.deepEqual(notificationErrors(400, { error: { details: { issues: [{ field: 'rules.1.channel', message: 'no such channel' }] } } }, 'rule').fields, { channel: 'no such channel' });
    assert.deepEqual(notificationErrors(409, { error: { code: 'notification_refused', message: 'Slack refused it.' } }, 'test').general, ['Slack refused it.']);
  });
});
