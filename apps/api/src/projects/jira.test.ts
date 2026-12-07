import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defectKey, failingTests } from './jira.js';

const step = (over: Record<string, unknown>) => ({ flow_file: 'smoke/a.flow.yaml', flow_id: 'a', label: null, step_id: 's1', message: null, outputs: {}, row_label: null, status: 'passed', ...over }) as Parameters<typeof failingTests>[0][number];

describe('defects of a failed run', () => {
  it('takes the first failing step of each test, its cause and failed checks, and files that could not run', () => {
    const tests = failingTests(
      [
        step({ step_id: 'login', status: 'passed' }),
        step({ step_id: 'pay', label: 'The payment is accepted', status: 'failed', message: 'status was 500', outputs: { assertions: [{ path: 'status', expected: 200, actual: 500, pass: false, message: 'm' }, { path: 'body.ok', expected: true, actual: true, pass: true, message: '' }] } }),
        step({ step_id: 'later', status: 'failed', message: 'not this one' }),
        step({ flow_file: null, flow_id: 'b', step_id: 'x', status: 'error', row_label: 'row 2: Kenya' }),
      ],
      { flows: [{ file: 'smoke/a.flow.yaml', flowId: 'a', flowName: 'Pay a bill' }], problems: [{ file: 'smoke/bad.flow.yaml', message: 'steps must be a list' }] },
    );
    assert.deepEqual(tests, [
      { test: 'smoke/a.flow.yaml', flowName: 'Pay a bill', step: 'The payment is accepted', row: null, cause: 'status was 500', checks: [{ what: 'status', expected: '200', actual: '500' }] },
      { test: 'b', flowName: 'b', step: 'x', row: 'row 2: Kenya', cause: 'The step could not run.', checks: [] },
      { test: 'smoke/bad.flow.yaml', flowName: 'smoke/bad.flow.yaml', step: null, row: null, cause: 'steps must be a list', checks: [] },
    ]);
    assert.deepEqual(failingTests([step({ status: 'passed' })], null), []);
  });

  it('keys each failing test of a run, shortening long file names to fit', () => {
    assert.equal(defectKey('r1', 'smoke/a.flow.yaml'), 'defect:r1:smoke/a.flow.yaml');
    const long = defectKey('r1', `${'x'.repeat(300)}.flow.yaml`);
    assert.match(long, /^defect:r1:[0-9a-f]{64}$/);
  });
});
