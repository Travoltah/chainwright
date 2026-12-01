import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { byFolder, failureLine, headline, percent, rateTone, testHref, timeline, windowFrom, type Dashboard, type Failing, type Process } from './dashboard.ts';

const result = (status: Process['last']['status'], runId: string) => ({ status, runId, at: `2026-12-01T09:0${runId}:00.000Z` });
const proc = (folder: string, name: string, history: Process['history']): Process => {
  const last = history[0] ?? result('passed', '0');
  const passed = history.filter((h) => h.status === 'passed').length;
  return { file: `${folder ? `${folder}/` : ''}${name}.flow.yaml`, flowId: name, name, folder, results: history.length, passed, passRate: passed / history.length, last, lastPassedAt: null, history };
};

describe('dashboard view (4.7)', () => {
  it('rounds pass rates down, so a flow that failed once never reads 100%', () => {
    assert.deepEqual([percent(1), percent(199 / 200), percent(2 / 3), percent(0)], ['100%', '99%', '66%', '0%']);
    assert.deepEqual([rateTone(1), rateTone(0.95), rateTone(0.9), rateTone(0.5)], ['good', 'good', 'warn', 'bad']);
  });

  it('offers 7, 30 and 90 days, and falls back to 30', () => {
    assert.deepEqual(['7', '90', undefined, '12', 'x'].map(windowFrom), [7, 90, 30, 30, 30]);
  });

  it('groups business processes by folder in order and shows history oldest first', () => {
    const a = proc('', 'smoke', [result('passed', '1')]);
    const b = proc('payments', 'cash-in', [result('passed', '2')]);
    const c = proc('payments', 'cash-out', [result('failed', '3'), result('passed', '2'), result('passed', '1')]);
    assert.deepEqual(
      byFolder([a, b, c]).map((g) => [g.folder, g.processes.map((p) => p.name)]),
      [
        ['', ['smoke']],
        ['payments', ['cash-in', 'cash-out']],
      ],
    );
    assert.deepEqual(
      timeline(c).map((r) => r.runId),
      ['1', '2', '3'],
    );
    assert.equal(testHref('pay ments', 'payments/cash out.flow.yaml'), '/projects/pay%20ments/tests/payments/cash%20out.flow.yaml');
  });

  it('says what failed in one line, and works out the headline numbers', () => {
    const base = proc('payments', 'cash-out', [result('failed', '3')]);
    const f = (failedStep: Failing['failedStep'], status: Process['last']['status'] = 'failed'): Failing => ({ ...base, last: { ...base.last, status }, failedStep });
    assert.equal(failureLine(f({ stepId: 'verify_api', label: 'Check the transaction', message: 'status: expected 200, got 500' })), 'Check the transaction (verify_api): status: expected 200, got 500');
    assert.equal(failureLine(f({ stepId: 'dial', label: null, message: null })), 'dial failed.');
    assert.equal(failureLine(f(null, 'incomplete')), 'Some steps did not run.');
    const d: Dashboard = {
      days: 30,
      since: '2026-11-01T00:00:00.000Z',
      limited: false,
      runs: { total: 4, byStatus: { queued: 0, running: 1, passed: 2, failed: 1, incomplete: 0, cancelled: 0, error: 0 }, passRate: 2 / 3 },
      recent: [],
      processes: [base, proc('', 'smoke', [result('passed', '1')])],
      failing: [f(null)],
    };
    assert.deepEqual(headline(d), { runs: 4, runPassRate: '66%', passingNow: 1, processes: 2, failing: 1 });
    assert.equal(headline({ ...d, runs: { ...d.runs, passRate: null } }).runPassRate, '–');
  });
});
