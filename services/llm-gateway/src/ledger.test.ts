import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBudgets } from './budgets.js';
import { fileLedger, memoryLedger } from './ledger.js';
import { buildRouting } from './models.js';
import { rangeOf, usageReport } from './report.js';

const NOW = new Date('2026-11-27T15:00:00Z');

describe('usage ledger and report', () => {
  it('adds up calls, tokens and cost per day, project and model', async () => {
    const ledger = memoryLedger();
    await ledger.record({ time: NOW, project: 'payments', model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 200, cost: 0.008 });
    await ledger.record({ time: NOW, project: 'payments', model: 'claude-opus-5-5', inputTokens: 0, outputTokens: 0, cost: 0, cached: true });
    await ledger.record({ time: NOW, project: 'payments', model: 'claude-opus-5-5', failed: true });
    await ledger.record({ time: new Date('2026-11-01T10:00:00Z'), project: 'mobile', model: 'nvidia-nemotron-3.5-super', inputTokens: 5000, outputTokens: 900, cost: 0 });
    assert.deepEqual(ledger.rows('2026-11-27', '2026-11-27'), [
      { day: '2026-11-27', project: 'payments', model: 'claude-opus-5-5', calls: 3, cachedCalls: 1, failedCalls: 1, inputTokens: 1000, outputTokens: 200, cost: 0.008 },
    ]);
    assert.equal(ledger.rows('2026-11-01', '2026-11-30').length, 2);
  });

  it('keeps the ledger in a file across restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-ledger-'));
    try {
      const path = join(dir, 'ledger.json');
      await (await fileLedger(path)).record({ time: NOW, project: 'p', model: 'm', inputTokens: 5, outputTokens: 5 });
      assert.equal((await fileLedger(path)).rows('2026-11-27', '2026-11-27')[0]?.inputTokens, 5);
      await writeFile(path, '{nope');
      await assert.rejects(fileLedger(path), /The usage ledger .* cannot be read .* Fix or delete it/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('covers today, this month or the last 30 days in UTC', () => {
    assert.deepEqual(rangeOf('today', NOW), { from: '2026-11-27', to: '2026-11-27' });
    assert.deepEqual(rangeOf('month', NOW), { from: '2026-11-01', to: '2026-11-27' });
    assert.deepEqual(rangeOf('30d', NOW), { from: '2026-10-29', to: '2026-11-27' });
  });

  it('reports tokens used, tokens remaining against budgets, and cost', async () => {
    const ledger = memoryLedger();
    const budgets = createBudgets({ projects: { payments: { tokens: 10_000, per: 'month' }, idle: { tokens: 500, per: 'day' } } });
    await ledger.record({ time: NOW, project: 'payments', model: 'claude-opus-5-5', inputTokens: 3000, outputTokens: 1000, cost: 0.032 });
    await budgets.record('payments', 4000, NOW);
    await ledger.record({ time: NOW, project: 'mobile', model: 'nvidia-nemotron-3.5-super', inputTokens: 2000, outputTokens: 500, cost: 0 });
    await ledger.record({ time: NOW, project: 'mobile', model: 'mystery', inputTokens: 10, outputTokens: 10 });

    const report = usageReport(ledger, 'month', NOW, budgets, buildRouting({}, {}).models());
    assert.equal(report.totals.tokens, 6520);
    assert.equal(report.totals.cost, 0.032);
    assert.equal(report.totals.remaining, 6000 + 500);
    assert.equal(report.totals.budgeted, 10_500);
    assert.deepEqual(
      report.projects.map((p) => [p.project, p.tokens, p.budget?.remaining]),
      [
        ['payments', 4000, 6000],
        ['mobile', 2520, undefined],
        ['idle', 0, 500],
      ],
    );
    assert.equal(report.projects[0]?.budget?.resets, '2026-12-01T00:00:00.000Z');
    assert.deepEqual(
      report.models.map((m) => [m.label, m.tokens, m.priced]),
      [
        ['Claude Opus 5.5', 4000, true],
        ['Nemotron 3.5 Super on NVIDIA', 2500, true],
        ['mystery', 20, false],
      ],
    );
    assert.equal(report.unpricedUse, true, 'cost is a lower bound');
    assert.equal(report.days.length, 27);
    assert.equal(report.days.at(-1)?.tokens, 6520);
    assert.equal(usageReport(ledger, 'today', NOW).totals.remaining, undefined, 'no budgets, no remaining');
  });
});
