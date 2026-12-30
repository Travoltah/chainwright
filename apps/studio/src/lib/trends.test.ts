import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { flakyLine, projectDays, shortDay, trendsHref, trendWindow, type DayTrend, type Flakiness, type TestTrend } from './trends.ts';

const day = (d: string, results: number, passed: number): DayTrend => ({ day: d, results, passed, passRate: passed / results, medianMs: 100, p95Ms: 200 });
const test = (daily: DayTrend[]): TestTrend =>
  ({ test: 't', flowId: 't', results: 0, passed: 0, failed: 0, passRate: 0, durationMs: { median: 0, p95: 0 }, last: { status: 'passed', at: '', runId: '' }, recent: [], daily, flakiness: { flaky: false, score: 0, basis: null, commits: [], flips: 0 } }) as TestTrend;
const flaky = (f: Partial<Flakiness>): Flakiness => ({ flaky: true, score: 0.5, basis: 'commit', commits: [], flips: 0, ...f });

describe('trends', () => {
  it('adds up every test by day, placed from the start of the period', () => {
    const days = projectDays({ days: 7, tests: [test([day('2026-12-28', 4, 3), day('2026-12-30', 2, 2)]), test([day('2026-12-28', 4, 4)])] }, new Date('2026-12-30T15:00:00Z'));
    assert.deepEqual(days, [
      { day: '2026-12-28', offset: 4, results: 8, passed: 7, passRate: 0.875 },
      { day: '2026-12-30', offset: 6, results: 2, passed: 2, passRate: 1 },
    ]);
  });

  it('says why a test is flaky in words', () => {
    assert.equal(flakyLine(flaky({ commits: [{ commit: '0123456789abcdef', passed: 1, failed: 2, runIds: [] }] })), 'Passed and failed on the same commit: 0123456 (1 passed, 2 failed).');
    assert.match(flakyLine(flaky({ basis: 'sequence', flips: 3 })), /^Changed result and changed back 3 times \(these runs record no commit/);
    assert.equal(flakyLine(flaky({ flaky: false, basis: 'sequence', flips: 1 })), 'Changed result and changed back once; that alone is not counted as flaky.');
    assert.equal(flakyLine(flaky({ flaky: false, basis: null })), 'Too few results to say.');
  });

  it('reads the period and builds the address', () => {
    assert.equal(trendWindow('90'), 90);
    assert.equal(trendWindow('12'), 30);
    assert.equal(trendWindow(undefined), 30);
    assert.equal(trendsHref('pay ments', 7, 'stag ing'), '/projects/pay%20ments/trends?days=7&environment=stag+ing');
    assert.equal(trendsHref('p', 30, null), '/projects/p/trends?days=30');
    assert.equal(shortDay('2026-12-01'), '1 Dec');
  });
});
