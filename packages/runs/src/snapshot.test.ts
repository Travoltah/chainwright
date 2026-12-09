import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { flowLimit, rowLimits } from './snapshot.js';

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

describe('flowLimit', () => {
  it('is left out when flows run one after another, and never more than the flows', () => {
    assert.deepEqual(flowLimit(1, 5), {});
    assert.deepEqual(flowLimit(4, 1), {});
    assert.deepEqual(flowLimit(4, 3), { parallelFlows: 3 });
    assert.deepEqual(flowLimit(4, 9), { parallelFlows: 4 });
  });
});
