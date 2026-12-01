import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConnectorRegistry } from './connector.js';
import { outboxStoreContract } from './outbox-contract.js';
import { DEFAULT_RETRY, MemoryOutboxStore, Outbox, retryDelay } from './outbox.js';

describe('outbox (in memory)', () => {
  outboxStoreContract(() => new MemoryOutboxStore());

  it('spreads retry waits between half and all of a doubling wait, up to the cap', () => {
    assert.equal(retryDelay(1, DEFAULT_RETRY, () => 1), 30_000);
    assert.equal(retryDelay(1, DEFAULT_RETRY, () => 0), 15_000);
    assert.equal(retryDelay(3, DEFAULT_RETRY, () => 1), 120_000);
    assert.equal(retryDelay(20, DEFAULT_RETRY, () => 1), 3_600_000);
  });

  it('counts a delivery that takes too long as failed, and tells the sink to stop', async () => {
    let aborted = false;
    const store = new MemoryOutboxStore();
    const outbox = new Outbox({
      store,
      connectors: new ConnectorRegistry([
        {
          id: 'slack',
          name: 'Slack',
          auth: { kind: 'none' },
          notify: (_d, ctx) =>
            new Promise((resolve) => {
              ctx.signal?.addEventListener('abort', () => {
                aborted = true;
                resolve();
              });
            }),
          health: async () => ({ state: 'ok', message: 'fine' }),
        },
      ]),
      context: () => ({ settings: {}, secret: async () => undefined, log: () => undefined }),
      timeoutMs: 20,
    });
    await outbox.enqueue({ connector: 'slack', operation: 'notify', idempotencyKey: 'run-1', payload: { text: 'Run failed' } });
    const [r] = await outbox.deliverDue();
    assert.equal(r?.outcome, 'pending');
    assert.equal(r?.error, 'The delivery took longer than 20 ms.');
    assert.ok(aborted);
  });

  it('polls until stopped', async () => {
    const delivered: string[] = [];
    const outbox = new Outbox({
      store: new MemoryOutboxStore(),
      connectors: new ConnectorRegistry([
        { id: 'slack', name: 'Slack', auth: { kind: 'none' }, notify: async (d) => void delivered.push(d.idempotencyKey), health: async () => ({ state: 'ok', message: 'fine' }) },
      ]),
      context: () => ({ settings: {}, secret: async () => undefined, log: () => undefined }),
    });
    await outbox.enqueue({ connector: 'slack', operation: 'notify', idempotencyKey: 'a', payload: {} });
    const worker = outbox.poll(5);
    await new Promise((r) => setTimeout(r, 30));
    await outbox.enqueue({ connector: 'slack', operation: 'notify', idempotencyKey: 'b', payload: {} });
    await new Promise((r) => setTimeout(r, 30));
    await worker.stop();
    assert.deepEqual(delivered, ['a', 'b']);
  });
});
