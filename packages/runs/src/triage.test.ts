import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { notClassified, readTriageAnswer, TRIAGE_SCHEMA, triageByRules, triageHints, triageInput, triageWithModel, type TriageHistory, type TriageModel, type TriageStep } from './triage.js';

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
const passed = (runId: string): TriageHistory => ({ runId, outcome: 'passed', stepId: null, message: null });
const failed = (runId: string, stepId = 'withdraw'): TriageHistory => ({ runId, outcome: 'failed', stepId, message: 'status: expected 200, got 500' });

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

/** The demo's fault (double-fee, docs/guides/demo.md): the database check sees the fee taken twice. */
const doubleFee = step({
  test: 'payments/cash-out.flow.yaml',
  stepId: 'verify_db',
  channel: 'db',
  message: null,
  assertions: [
    { path: 'rowCount', expected: 1, actual: 1, pass: true },
    { path: 'rows[0].balance', expected: 4490, actual: 4480, pass: false, message: 'rows[0].balance: expected to be 4490, got 4480' },
  ],
  evidence: [
    { kind: 'query', label: 'Postgres query', content: 'select balance from wallets where msisdn = $1\n-- $1 = 254700000001' },
    { kind: 'response', label: '1 row in 5 ms', content: '[{"balance":4480}]' },
    { kind: 'screenshot', label: 'not sent', content: 'iVBORw0KGgo=' },
  ],
});

/**
 * A model answer kept with the test for the demo's fault, so the test needs no model. It has the shape the gateway
 * returns for the triage route's JSON Schema.
 */
const DOUBLE_FEE_ANSWER = JSON.stringify({
  category: 'product_bug',
  confidence: 0.86,
  summary: 'The cash-out took 10 more from the wallet than the amount plus the fee, so the fee was charged twice while the reported fee stayed the same.',
  evidence: ['rows[0].balance: expected 4490, got 4480', 'The difference of 10 is the cash-out fee', 'The test passed in its earlier results in staging'],
  next_step: 'Report a bug against cash-outs: compare the wallet debits for one withdrawal with the fee the API reports.',
});

/** A stand-in model: answers from a list, and keeps what it was asked. */
function recorded(...answers: (string | Error)[]): TriageModel & { asked: Parameters<TriageModel['complete']>[0][] } {
  const asked: Parameters<TriageModel['complete']>[0][] = [];
  return {
    asked,
    async complete(request) {
      asked.push(request);
      const next = answers[Math.min(asked.length - 1, answers.length - 1)];
      if (next instanceof Error) throw next;
      return { text: next ?? '', stop: 'end', model: 'stand-in' };
    },
  };
}

describe('triage by model (12.5b)', () => {
  it("classifies the demo's double-fee fault as a product bug from the model's answer", async () => {
    assert.equal(triageByRules(doubleFee, [passed('r2'), passed('r1')], 'staging'), undefined, 'no rule fits it');
    const model = recorded(DOUBLE_FEE_ANSWER);
    const t = await triageWithModel(model, doubleFee, [passed('r2'), passed('r1')], 'staging');
    assert.equal(t.category, 'product_bug');
    assert.equal(t.confidence, 0.86);
    assert.equal(t.source, 'model');
    assert.equal(t.rule, null);
    assert.match(t.summary, /fee was charged twice/);
    assert.equal(t.evidence.length, 3);
    assert.match(t.nextStep ?? '', /^Report a bug against cash-outs/);

    const [request] = model.asked;
    assert.equal(request?.task, 'triage');
    assert.deepEqual(request?.json, { name: 'triage', schema: TRIAGE_SCHEMA });
    const input = JSON.parse(request?.messages[0]?.content ?? '{}') as { step: { failedChecks: unknown[] }; evidence: { kind: string }[]; history: unknown[]; hints: string[] };
    assert.deepEqual(input.step.failedChecks, [{ check: 'rows[0].balance', expected: 4490, actual: 4480 }], 'only the failed checks');
    assert.deepEqual(input.evidence.map((e) => e.kind), ['query', 'response'], 'screenshots are not sent');
    assert.deepEqual(input.history, [{ outcome: 'passed' }, { outcome: 'passed' }]);
    assert.deepEqual(input.hints, ['In its last 2 results in this environment the test passed 2 times; the one before this passed.']);
  });

  it('tells the model what healing found when no element was a clear match', () => {
    const heal = { action: 1, from: { role: 'button', name: 'Pay' }, best: [{ description: 'button "Cancel"', score: 0.41 }] };
    assert.deepEqual(triageHints(step({ heal }), []), [
      'This is the first result of the test in this environment.',
      'An element the step uses was missing and healing found no clear match; the closest were button "Cancel" (41%).',
    ]);
    assert.match(triageInput(step({ heal }), [], null), /"missing": "button \\"Pay\\""/);
  });

  it('leaves a failure not classified when the model cannot answer, saying why', async () => {
    assert.equal((await triageWithModel(recorded(new Error('This project has used its token budget.')), doubleFee, [], null)).summary, 'Not classified: the triage model could not answer (This project has used its token budget.).');
    assert.equal((await triageWithModel(recorded('not json'), doubleFee, [], null)).summary, 'Not classified: the triage model could not answer (the answer was not JSON).');
    assert.equal((await triageWithModel(recorded('{"category":"cosmic_rays","summary":"x"}'), doubleFee, [], null)).summary, 'Not classified: the triage model could not answer ("cosmic_rays" is not a triage category).');
    const refused: TriageModel = { complete: async () => ({ text: '', stop: 'refusal', model: 'm' }) };
    assert.equal((await triageWithModel(refused, doubleFee, [], null)).category, null);
  });

  it('keeps a confidence between 0 and 1 and at most five evidence points', () => {
    const t = readTriageAnswer(JSON.stringify({ category: 'flaky', confidence: 3, summary: 'S', evidence: ['1', '2', '3', '4', '5', '6', 7], next_step: '' }), doubleFee);
    assert.equal(t.confidence, 1);
    assert.deepEqual(t.evidence, ['1', '2', '3', '4', '5']);
    assert.equal(t.nextStep, null);
  });
});
