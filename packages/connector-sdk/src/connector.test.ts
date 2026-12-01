import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { capabilitiesOf, ConnectorDefinitionError, ConnectorRegistry, defineConnector, type Connector } from './connector.js';
import { GITHUB_WEBHOOK } from './webhooks.js';

const ok = async () => ({ state: 'ok' as const, message: 'fine' });

function jira(over: Partial<Connector> = {}): Connector {
  return { id: 'jira', name: 'Jira', auth: { kind: 'api-token', secrets: ['JIRA_TOKEN'] }, sinks: { defect: async () => ({ issueKey: 'PAY-1' }) }, health: ok, ...over };
}

describe('defineConnector', () => {
  it('accepts a well-formed connector and lists its capabilities in a fixed order', () => {
    const c = defineConnector(
      jira({
        webhook: GITHUB_WEBHOOK,
        triggers: { issue_updated: async () => ({ action: 'ignore', reason: 'not needed' }) },
        notify: async () => undefined,
      }),
    );
    assert.deepEqual(capabilitiesOf(c), ['triggers', 'sinks', 'notify']);
  });

  it('explains each mistake in plain words', () => {
    const cases: [Partial<Connector>, RegExp][] = [
      [{ id: 'Jira!' }, /id of 2 to 40 lower-case/],
      [{ name: ' ' }, /needs a name/],
      [{ sinks: {} }, /offers nothing/],
      [{ sinks: { 'Make Defect': async () => undefined } }, /sink named "Make Defect"/],
      [{ sinks: { notify: async () => undefined } }, /kept for the notify capability/],
      [{ triggers: { pr: async () => ({ action: 'ignore', reason: '' }) } }, /no webhook scheme/],
      [{ auth: { kind: 'oauth2', authorizeUrl: 'https://a', tokenUrl: 'https://t', scopes: [], secrets: [] } }, /lists no secret names/],
    ];
    for (const [over, message] of cases) assert.throws(() => defineConnector(jira(over)), (e: unknown) => e instanceof ConnectorDefinitionError && message.test(e.message));
  });
});

describe('ConnectorRegistry', () => {
  it('finds sinks and notify by connector and operation, and refuses a second connector with the same id', () => {
    const notify = async () => undefined;
    const reg = new ConnectorRegistry([jira(), { id: 'slack', name: 'Slack', auth: { kind: 'none' }, notify, health: ok }]);
    assert.equal(typeof reg.sink('jira', 'defect'), 'function');
    assert.equal(reg.sink('slack', 'notify'), notify);
    assert.equal(reg.sink('jira', 'notify'), undefined);
    assert.equal(reg.sink('github', 'status'), undefined);
    assert.deepEqual(
      reg.list().map((c) => c.id),
      ['jira', 'slack'],
    );
    assert.throws(() => reg.register(jira()), /Two connectors use the id "jira"/);
  });
});
