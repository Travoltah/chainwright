/**
 * Behaviour every outbox store must have, run against the in-memory store always and against Postgres when
 * CW_TEST_PG_HOST is set. Not exported from the package; used by the tests only.
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ConnectorRegistry, type SinkDelivery } from './connector.js';
import { Outbox, PermanentDeliveryError, RetryLaterError, type OutboxStore } from './outbox.js';

export interface Clock {
  now: Date;
  advance(ms: number): void;
}

function clock(start = '2026-12-01T10:00:00.000Z'): Clock {
  const c = {
    now: new Date(start),
    advance(ms: number) {
      c.now = new Date(c.now.getTime() + ms);
    },
  };
  return c;
}

/** A Jira-like sink that records each call and fails as told. */
function fakeJira() {
  const calls: SinkDelivery[] = [];
  const created = new Map<string, string>();
  let failures: Error[] = [];
  const registry = new ConnectorRegistry([
    {
      id: 'jira',
      name: 'Jira',
      auth: { kind: 'api-token', secrets: ['JIRA_TOKEN'] },
      sinks: {
        defect: async (d) => {
          calls.push(d);
          const next = failures.shift();
          if (next) throw next;
          // A real sink looks for an issue it made earlier under the same key before it creates one.
          const key = created.get(d.idempotencyKey) ?? `PAY-${created.size + 1}`;
          created.set(d.idempotencyKey, key);
          return { issueKey: key };
        },
      },
      health: async () => ({ state: 'ok', message: 'fine' }),
    },
  ]);
  return {
    calls,
    registry,
    failWith(...errs: Error[]) {
      failures = errs;
    },
  };
}

export function outboxStoreContract(makeStore: () => Promise<OutboxStore> | OutboxStore, opts: { projectId?: () => string | null } = {}): void {
  const project = () => opts.projectId?.() ?? null;

  async function setup() {
    const store = await makeStore();
    const c = clock();
    const jira = fakeJira();
    const outbox = new Outbox({
      store,
      connectors: jira.registry,
      context: () => ({ settings: {}, secret: async () => 'token', log: () => undefined }),
      retry: { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 60_000 },
      now: () => c.now,
      random: () => 1,
    });
    return { store, c, jira, outbox };
  }

  it('stores a write once per idempotency key and delivers it once', async () => {
    const { outbox, jira } = await setup();
    const first = await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'run-1/cash-out', projectId: project(), payload: { summary: 'Cash-out fails' } });
    const again = await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'run-1/cash-out', projectId: project(), payload: { summary: 'changed' } });
    assert.equal(first.created, true);
    assert.equal(again.created, false);
    assert.equal(again.entry.id, first.entry.id);
    assert.deepEqual(again.entry.payload, { summary: 'Cash-out fails' });

    const reports = await outbox.deliverDue();
    assert.deepEqual(
      reports.map((r) => [r.outcome, r.attempt, r.recorded]),
      [['delivered', 1, true]],
    );
    assert.deepEqual(await outbox.deliverDue(), [], 'nothing is due after delivery');
    assert.equal(jira.calls.length, 1);
    assert.equal(jira.calls[0]?.idempotencyKey, 'run-1/cash-out');

    const stored = await outbox.find('jira', 'run-1/cash-out');
    assert.equal(stored?.status, 'delivered');
    assert.deepEqual(stored?.result, { issueKey: 'PAY-1' });
    assert.ok(stored?.deliveredAt);

    // Enqueuing again after delivery still returns the delivered entry, so nothing is written twice.
    const late = await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'run-1/cash-out', payload: {} });
    assert.equal(late.created, false);
    assert.equal(late.entry.status, 'delivered');
  });

  it('retries a failure after a growing wait, then gives up after the last attempt', async () => {
    const { outbox, jira, c } = await setup();
    jira.failWith(new Error('502 Bad Gateway'), new Error('502 Bad Gateway'), new Error('timeout'));
    await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-retry', projectId: project(), payload: {} });

    const r1 = await outbox.deliverDue();
    assert.deepEqual(r1.map((r) => [r.outcome, r.error]), [['pending', '502 Bad Gateway']]);
    let e = await outbox.find('jira', 'k-retry');
    assert.equal(e?.nextAttemptAt.getTime(), c.now.getTime() + 1_000);
    assert.deepEqual(await outbox.deliverDue(), [], 'not due before the wait is over');

    c.advance(1_000);
    const r2 = await outbox.deliverDue();
    assert.equal(r2[0]?.outcome, 'pending');
    e = await outbox.find('jira', 'k-retry');
    assert.equal(e?.nextAttemptAt.getTime(), c.now.getTime() + 2_000, 'the second wait is twice the first');

    c.advance(2_000);
    const r3 = await outbox.deliverDue();
    assert.equal(r3[0]?.outcome, 'dead');
    e = await outbox.find('jira', 'k-retry');
    assert.equal(e?.status, 'dead');
    assert.equal(e?.attempts, 3);
    assert.equal(e?.lastError, 'Gave up after 3 attempts. Last error: timeout');
    c.advance(3_600_000);
    assert.deepEqual(await outbox.deliverDue(), []);
    assert.equal(jira.calls.length, 3);
    assert.deepEqual(
      jira.calls.map((d) => d.attempt),
      [1, 2, 3],
    );
  });

  it('gives up at once on a permanent error and waits as long as the service asks', async () => {
    const { outbox, jira, c } = await setup();
    jira.failWith(new PermanentDeliveryError('The Jira project PAY does not exist.'));
    await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-perm', payload: {} });
    assert.equal((await outbox.deliverDue())[0]?.outcome, 'dead');
    assert.equal((await outbox.find('jira', 'k-perm'))?.lastError, 'The Jira project PAY does not exist.');

    jira.failWith(new RetryLaterError('429 Too Many Requests', 90_000));
    await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-429', payload: {} });
    assert.equal((await outbox.deliverDue())[0]?.outcome, 'pending');
    assert.equal((await outbox.find('jira', 'k-429'))?.nextAttemptAt.getTime(), c.now.getTime() + 90_000);
  });

  it('holds an entry until notBefore, and claims each due entry for one worker only', async () => {
    const { outbox, store, c } = await setup();
    await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-later', payload: {}, notBefore: new Date(c.now.getTime() + 5_000) });
    await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-a', payload: {} });
    await outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'k-b', payload: {} });

    const lease = new Date(c.now.getTime() + 60_000);
    const [w1, w2] = await Promise.all([store.claim(c.now, lease, 1), store.claim(c.now, lease, 5)]);
    const keys = [...w1, ...w2].map((e) => e.idempotencyKey).sort();
    assert.deepEqual(keys, ['k-a', 'k-b'], 'each due entry is taken once, and the held one not at all');
    assert.deepEqual(await store.claim(c.now, lease, 5), [], 'claimed entries are not taken again while the lease holds');

    // A worker that stopped mid-delivery: after its lease runs out another worker takes the entry over, and the
    // first worker's late outcome is not recorded.
    const stuck = w1[0] ?? w2[0];
    assert.ok(stuck);
    c.advance(60_000);
    const retaken = await store.claim(c.now, new Date(c.now.getTime() + 60_000), 5);
    assert.ok(retaken.some((e) => e.id === stuck.id && e.attempts === 2));
    assert.equal(await store.finish(stuck.id, 1, { status: 'delivered', result: null }, c.now), false);
    assert.equal(await store.finish(stuck.id, 2, { status: 'delivered', result: { issueKey: 'PAY-9' } }, c.now), true);
    assert.equal((await outbox.find('jira', stuck.idempotencyKey))?.status, 'delivered');
  });

  it('refuses a key that is empty or too long, and a sink nobody registered', async () => {
    const { outbox } = await setup();
    await assert.rejects(outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: ' ', payload: {} }), /1 to 200 characters/);
    await assert.rejects(outbox.enqueue({ connector: 'jira', operation: 'defect', idempotencyKey: 'x'.repeat(201), payload: {} }), /1 to 200 characters/);
    await assert.rejects(outbox.enqueue({ connector: 'jira', operation: 'comment', idempotencyKey: 'k', payload: {} }), /No connector "jira" with a sink "comment"/);
  });
}
