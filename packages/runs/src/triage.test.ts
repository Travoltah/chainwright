import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { notClassified, triageByRules, type TriageHistory, type TriageStep } from './triage.js';

const step = (over: Partial<TriageStep> = {}): TriageStep => ({
  test: 'payments/cash-out.flow.yaml',
  stepId: 'withdraw',
  channel: 'api',
  status: 'failed',
  message: 'status: expected 200, got 500',
  assertions: [{ path: 'status', expected: 200, actual: 500, pass: false }],
  heal: null,
  evidence: [],
  ...over,
});
const passed = (runId: string): TriageHistory => ({ runId, outcome: 'passed', stepId: null });
const failed = (runId: string, stepId = 'withdraw'): TriageHistory => ({ runId, outcome: 'failed', stepId });

describe('triage by rules (12.5)', () => {
  it('calls an unreachable system an environment problem', () => {
    for (const message of [
      'fetch failed: connect ECONNREFUSED 127.0.0.1:59999',
      'fetch failed: getaddrinfo ENOTFOUND core.staging.example',
      'page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:59999/sign-in',
      'fetch failed: self-signed certificate in certificate chain',
    ]) {
      const t = triageByRules(step({ status: 'error', message, assertions: [] }), [], 'staging');
      assert.equal(t?.category, 'environment', message);
      assert.equal(t?.rule, 'unreachable');
      assert.equal(t?.confidence, 0.9);
      assert.equal(t?.summary, 'Step withdraw could not reach the staging environment: the connection failed before the product could answer.');
      assert.deepEqual(t?.evidence, [message]);
    }
  });

  it('calls a 502, 503 or 504 an environment problem, from the checks or the response', () => {
    assert.equal(triageByRules(step({ assertions: [{ path: 'status', expected: 200, actual: 503, pass: false }] }), [], null)?.rule, 'gateway_status');
    const fromEvidence = triageByRules(step({ assertions: [], message: 'body.ok: expected true', evidence: [{ kind: 'response', label: '502 Bad Gateway in 12 ms' }] }), [], null);
    assert.equal(fromEvidence?.category, 'environment');
    assert.match(fromEvidence?.summary ?? '', /^Step withdraw got 502 from the system under test/);
    assert.equal(triageByRules(step(), [], null), undefined, 'a 500 is the product answering');
  });

  it('says a test needs updating when healing found the element', () => {
    const heal = {
      action: 2,
      from: { role: 'button', name: 'Log in' },
      candidate: { target: { role: 'button', name: 'Sign in' }, description: 'button "Sign in"', score: 0.86, evidence: ['role button: same', 'inside the same form'] },
      best: [],
    };
    const t = triageByRules(step({ channel: 'web', status: 'error', message: 'No element matches button "Log in"', assertions: [], heal }), [], 'staging');
    assert.equal(t?.category, 'test_needs_update');
    assert.equal(t?.rule, 'heal_candidate');
    assert.equal(t?.summary, 'button "Log in" is no longer on the page; it is most likely button "Sign in" now (match 86%).');
    assert.deepEqual(t?.evidence, ['role button: same', 'inside the same form']);
    assert.equal(triageByRules(step({ heal: { ...heal, candidate: undefined } }), [], null), undefined, 'no candidate, no rule');
  });

  it('calls a failure flaky when the test failed here before and passed again since', () => {
    const t = triageByRules(step(), [passed('r5'), failed('r4'), passed('r3')], 'staging');
    assert.equal(t?.category, 'flaky');
    assert.equal(t?.rule, 'flaky_history');
    assert.match(t?.summary ?? '', /in its last 3 results in the staging environment, it failed here 1 time and passed 2\.$/);
  });

  it('does not call a failure flaky when it started failing and has not passed since, or failed elsewhere', () => {
    assert.equal(triageByRules(step(), [failed('r5'), failed('r4'), passed('r3')], null), undefined, 'it broke and stayed broken');
    assert.equal(triageByRules(step(), [passed('r5'), failed('r4', 'login'), passed('r3')], null), undefined, 'another step failed before');
    assert.equal(triageByRules(step(), [passed('r5'), passed('r4')], null), undefined);
  });

  it('orders the rules: an unreachable system wins over a heal candidate and flaky history', () => {
    const heal = { action: 0, from: 'button', candidate: { target: 'a', description: 'x', score: 0.9, evidence: [] }, best: [] };
    const t = triageByRules(step({ message: 'page.goto: net::ERR_NAME_NOT_RESOLVED', heal }), [passed('r2'), failed('r1')], null);
    assert.equal(t?.rule, 'unreachable');
  });

  it('leaves anything else not classified', () => {
    assert.deepEqual(notClassified(step()), {
      test: 'payments/cash-out.flow.yaml',
      stepId: 'withdraw',
      category: null,
      confidence: null,
      summary: 'Not classified: no rule fits this failure.',
      evidence: ['status: expected 200, got 500'],
      nextStep: null,
      source: 'none',
      rule: null,
    });
  });
});
