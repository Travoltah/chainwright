import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { combine, flakiness, type CommitResults, type Outcome } from './trends.js';

const on = (commit: string, passed: number, failed: number): CommitResults => ({ commit, passed, failed, runIds: [] });
const seq = (s: string): Outcome[] => [...s].map((c) => (c === 'P' ? 'passed' : 'failed'));

describe('flakiness', () => {
  it('is flaky when a test both passed and failed on the same commit', () => {
    const f = flakiness([on('c1', 2, 0), on('c2', 1, 1), on('c3', 1, 0)], []);
    assert.equal(f.flaky, true);
    assert.equal(f.basis, 'commit');
    assert.equal(f.score, 0.5, 'one of the two commits run more than once was mixed; c3 ran once and does not count');
    assert.deepEqual(f.commits.map((c) => c.commit), ['c2']);
  });

  it('is not flaky when a commit broke the test and it stayed broken', () => {
    const f = flakiness([on('c1', 3, 0), on('c2', 0, 3)], []);
    assert.deepEqual([f.flaky, f.score, f.basis], [false, 0, 'commit']);
  });

  it('without commits, counts results unlike both neighbours, and needs two of them', () => {
    assert.deepEqual(pick(flakiness([], seq('PPPFPPP'))), [false, 0.2, 'sequence', 1], 'one odd failure is not enough');
    assert.deepEqual(pick(flakiness([], seq('PFPFP'))), [true, 1, 'sequence', 3]);
    assert.deepEqual(pick(flakiness([], seq('PPPFFFF'))), [false, 0, 'sequence', 0], 'a change that stays is a regression, not a flake');
    assert.deepEqual(pick(flakiness([], seq('PF'))), [false, 0, null, 0], 'too few results to say');
  });

  it('judges a test by its flakiest data row', () => {
    const steady = flakiness([on('c1', 0, 2)], []);
    const shaky = flakiness([on('c1', 1, 1)], []);
    assert.equal(combine([steady, shaky]), shaky);
    assert.equal(combine([steady]).flaky, false);
    assert.equal(combine([]).basis, null);
  });
});

function pick(f: ReturnType<typeof flakiness>): unknown[] {
  return [f.flaky, f.score, f.basis, f.flips];
}
