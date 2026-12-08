import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { rowLimits } from './snapshot.js';

const flow = (): Flow => {
  const { flow: f } = parseFlow('flow: F\nid: f\nsteps:\n  - { id: a, channel: web, intent: Open the page }\n');
  assert.ok(f);
  return f;
};

describe('rowLimits', () => {
  it('leaves the workflow input unchanged when every flow runs its rows one at a time', () => {
    assert.deepEqual(rowLimits([{ file: 'a', flow: flow() }, { file: 'b', flow: flow(), rows: [{}, {}], rowConcurrency: 1 }]), {});
  });

  it('gives one limit per flow, never more than its rows', () => {
    assert.deepEqual(
      rowLimits([
        { file: 'a', flow: flow() },
        { file: 'b', flow: flow(), rows: [{}, {}, {}], rowConcurrency: 2 },
        { file: 'c', flow: flow(), rows: [{}], rowConcurrency: 8 },
        { file: 'd', flow: flow(), rows: [{}, {}, {}, {}], rowConcurrency: 16 },
      ]),
      { parallelRows: [1, 2, 1, 4] },
    );
  });
});
