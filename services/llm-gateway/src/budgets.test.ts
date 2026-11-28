import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBudgets, fileUsage, NO_PROJECT, periodEnd, periodKey } from './budgets.js';

const NOV_27 = new Date('2026-11-27T15:00:00Z');

describe('token budgets', () => {
  it('names periods and their ends in UTC', () => {
    assert.equal(periodKey('day', NOV_27), '2026-11-27');
    assert.equal(periodKey('month', NOV_27), '2026-11');
    assert.equal(periodEnd('day', NOV_27).toISOString(), '2026-11-28T00:00:00.000Z');
    assert.equal(periodEnd('month', NOV_27).toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(periodEnd('month', new Date('2026-12-31T23:00:00Z')).toISOString(), '2027-01-01T00:00:00.000Z');
  });

  it('allows calls until the budget is used, then refuses with how to raise it', async () => {
    const budgets = createBudgets({ projects: { payments: { tokens: 1000, per: 'month' } }, file: 'deploy/compose/llm-gateway.yaml' });
    assert.equal(budgets.check('payments', NOV_27), undefined);
    await budgets.record('payments', 999, NOV_27);
    assert.equal(budgets.check('payments', NOV_27), undefined, 'one token left');
    await budgets.record('payments', 300, NOV_27); // the call that crosses the limit finishes
    const refusal = budgets.check('payments', NOV_27);
    assert.ok(refusal);
    assert.equal(
      refusal.message,
      'Budget reached: Project payments has used 1,299 of 1,000 AI tokens this month (November 2026). It resets on 1 December 2026. ' +
        'To raise the limit, change budget.projects.payments.tokens in deploy/compose/llm-gateway.yaml on the LLM gateway and restart it.',
    );
    assert.equal(refusal.retryAfter, 3 * 86_400 + 9 * 3600, 'seconds until 1 December');
    assert.equal(budgets.check('payments', new Date('2026-12-01T00:00:01Z')), undefined, 'a new month starts from zero');
  });

  it('applies the default budget to each project on its own, and to calls that name no project', async () => {
    const budgets = createBudgets({ default: { tokens: 10, per: 'day' }, projects: { big: { tokens: 1000, per: 'day' } } });
    await budgets.record('a', 10, NOV_27);
    assert.match(budgets.check('a', NOV_27)?.message ?? '', /Project a has used 10 of 10 AI tokens today \(27 November 2026, UTC\)\. It resets on 28 November 2026\. To raise the limit, change budget\.default\.tokens, or give it its own budget under budget\.projects\.a in the gateway file/);
    assert.equal(budgets.check('b', NOV_27), undefined, 'b has its own count');
    await budgets.record('big', 10, NOV_27);
    assert.equal(budgets.check('big', NOV_27), undefined);
    await budgets.record(NO_PROJECT, 50, NOV_27);
    assert.match(budgets.check(NO_PROJECT, NOV_27)?.message ?? '', /^Budget reached: Calls that name no project have used 50 of 10 .* change budget\.default\.tokens \(or name a project with its own budget\)/);
    assert.deepEqual(budgets.describe(), ['default: 10 tokens per day', 'big: 1,000 tokens per day']);
  });

  it('limits nothing for projects without a budget', async () => {
    const budgets = createBudgets({ projects: { payments: { tokens: 1, per: 'day' } } });
    await budgets.record('other', 1_000_000, NOV_27);
    assert.equal(budgets.check('other', NOV_27), undefined);
  });

  it('keeps usage in a file across restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-usage-'));
    try {
      const path = join(dir, 'sub', 'usage.json');
      const settings = { projects: { payments: { tokens: 100, per: 'month' as const } } };
      await createBudgets(settings, await fileUsage(path)).record('payments', 100);
      assert.ok(createBudgets(settings, await fileUsage(path)).check('payments'), 'the restarted gateway still refuses');
      assert.match(await readFile(path, 'utf8'), /"payments\|\d{4}-\d{2}": 100/);

      await writeFile(path, '{not json');
      await assert.rejects(fileUsage(path), /The budget usage file .* cannot be read .* Fix or delete it/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
