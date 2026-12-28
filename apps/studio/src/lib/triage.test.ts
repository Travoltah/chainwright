import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { awaitingTriage, triageCategory, triageForStep, triageSource, type TriageView } from './triage.js';

const t = (over: Partial<TriageView> = {}): TriageView => ({
  test: 'agent-sign-in.flow.yaml',
  stepId: 'sign_in',
  category: 'test_needs_update',
  confidence: 0.9,
  summary: 'button "Log in" is no longer on the page; it is most likely button "Sign in" now (match 100%).',
  evidence: [],
  nextStep: 'Review the proposed fix (Proposed fixes in the studio); accepting it updates the test.',
  source: 'rule',
  rule: 'heal_candidate',
  ...over,
});

describe('triage on the run page (12.5c)', () => {
  it('names the category and says how sure and where from', () => {
    assert.deepEqual(triageCategory('test_needs_update'), { label: 'Test needs updating', tone: 'warn' });
    assert.deepEqual(triageCategory('product_bug'), { label: 'Product bug', tone: 'bad' });
    assert.deepEqual(triageCategory(null), { label: 'Not classified', tone: '' });
    assert.equal(triageSource(t()), '90% sure, by a rule');
    assert.equal(triageSource(t({ source: 'model', confidence: 0.857 })), '86% sure, by the model');
    assert.equal(triageSource(t({ source: 'none', confidence: null })), undefined);
  });

  it("finds the triage of the step it looked at, by the step's file or flow id", () => {
    const list = [t(), t({ test: 'flows.no-file', stepId: 'ping' })];
    assert.equal(triageForStep({ file: 'agent-sign-in.flow.yaml', flowId: 'x', stepId: 'sign_in' }, list), list[0]);
    assert.equal(triageForStep({ file: null, flowId: 'flows.no-file', stepId: 'ping' }, list), list[1]);
    assert.equal(triageForStep({ file: 'agent-sign-in.flow.yaml', flowId: 'x', stepId: 'other' }, list), undefined);
    assert.equal(triageForStep({ file: 'a', flowId: 'x', stepId: 'y' }, null), undefined);
  });

  it('waits for triage only on a finished run that failed', () => {
    assert.equal(awaitingTriage({ status: 'failed', triage: null }), true);
    assert.equal(awaitingTriage({ status: 'error', triage: null }), true);
    assert.equal(awaitingTriage({ status: 'failed', triage: [] }), false);
    assert.equal(awaitingTriage({ status: 'running', triage: null }), false);
    assert.equal(awaitingTriage({ status: 'passed', triage: null }), false);
    assert.equal(awaitingTriage({ status: 'failed' }), false, 'an older API without triage');
  });
});
