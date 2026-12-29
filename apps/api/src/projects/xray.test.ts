import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { requirementXrayTest, xrayResults } from './xray.js';

describe('Xray mapping', () => {
  it('takes a requirement only when it says Xray:', () => {
    assert.equal(requirementXrayTest('Xray:PAY-12'), 'PAY-12');
    assert.equal(requirementXrayTest(' xray : pay-12 '), 'PAY-12');
    assert.equal(requirementXrayTest('PAY-12'), undefined, 'a bare key is as likely a story');
    assert.equal(requirementXrayTest('JIRA:PAY-12'), undefined);
    assert.equal(requirementXrayTest('Xray:PAY-T12'), undefined);
    assert.equal(requirementXrayTest(undefined), undefined);
  });

  it('maps tests by the link first, then by requirement', () => {
    const summary = {
      flows: [
        { file: 'a.flow.yaml', flowId: 'a', flowName: 'A', status: 'passed', durationMs: 5, requirement: 'Xray:PAY-1' },
        { file: 'b.flow.yaml', flowId: 'b', flowName: 'B', status: 'incomplete', durationMs: 7 },
        { file: 'c.flow.yaml', flowId: 'c', flowName: 'C', status: 'passed', requirement: 'PAY-3' },
      ],
    };
    const out = xrayResults({ cases: { 'a.flow.yaml': 'PAY-9', b: 'PAY-2' } }, summary, []);
    assert.deepEqual(out.map((r) => [r.testKey, r.test, r.status]), [['PAY-9', 'a.flow.yaml', 'passed'], ['PAY-2', 'b.flow.yaml', 'incomplete']]);
  });
});
