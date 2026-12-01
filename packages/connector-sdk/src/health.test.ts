import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Connector, ConnectorContext } from './connector.js';
import { checkHealth, type HealthReport } from './health.js';

const ctx: ConnectorContext = { settings: {}, secret: async () => undefined, log: () => undefined };
const NOW = new Date('2026-12-01T10:00:00Z');

function withHealth(health: Connector['health']): Connector {
  return { id: 'jira', name: 'Jira', auth: { kind: 'none' }, notify: async () => undefined, health };
}

describe('checkHealth', () => {
  it('passes a healthy report through with when it was checked', async () => {
    const s = await checkHealth(withHealth(async () => ({ state: 'ok', message: 'Signed in.' })), ctx, { now: () => NOW });
    assert.deepEqual(s, { connector: 'jira', state: 'ok', message: 'Signed in.', checkedAt: NOW.toISOString(), tookMs: 0 });
  });

  it('turns an error or a slow service into a down status that says why', async () => {
    const failed = await checkHealth(
      withHealth(async () => {
        throw new Error('401 Unauthorized');
      }),
      ctx,
    );
    assert.equal(failed.state, 'down');
    assert.equal(failed.message, 'Jira could not be checked: 401 Unauthorized');

    let aborted = false;
    const slow = await checkHealth(
      withHealth(
        (c) =>
          new Promise<HealthReport>((resolve) => {
            c.signal?.addEventListener('abort', () => (aborted = true));
            setTimeout(() => resolve({ state: 'ok', message: 'late' }), 200);
          }),
      ),
      ctx,
      { timeoutMs: 20 },
    );
    assert.equal(slow.state, 'down');
    assert.match(slow.message, /did not answer within 20 ms/);
    assert.ok(aborted, 'the check is told to stop');
  });

  it('warns before the token runs out and is down once it has', async () => {
    const report = (days: number) => async (): Promise<HealthReport> => ({ state: 'ok', message: 'Signed in.', tokenExpiresAt: new Date(NOW.getTime() + days * 86_400_000) });
    const soon = await checkHealth(withHealth(report(3)), ctx, { now: () => NOW });
    assert.equal(soon.state, 'degraded');
    assert.equal(soon.message, 'Signed in. The credentials run out on 2026-12-04; connect Jira again before then.');
    assert.equal(soon.tokenExpiresAt, '2026-12-04T10:00:00.000Z');

    const later = await checkHealth(withHealth(report(30)), ctx, { now: () => NOW });
    assert.equal(later.state, 'ok');

    const gone = await checkHealth(withHealth(report(-1)), ctx, { now: () => NOW });
    assert.equal(gone.state, 'down');
    assert.equal(gone.message, 'The Jira credentials ran out on 2026-11-30. Connect Jira again to renew them.');
  });
});
