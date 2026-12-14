import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkAssertions, looseEqual } from './assert.js';
import { runExtract } from './extract.js';
import { getPath } from './path.js';
import { Masker } from './mask.js';

const data = {
  status: 200,
  body: { state: 'COMPLETED', amount: '500.00', items: [{ id: 'a' }, { id: 'b' }], note: null },
};

describe('checkAssertions', () => {
  const pass = (spec: Record<string, unknown>): boolean[] => checkAssertions(spec, data).map((a) => a.pass);

  it('compares numbers and numeric text loosely', () => {
    assert.deepEqual(pass({ status: 200, 'body.amount': 500, 'body.state': 'COMPLETED' }), [true, true, true]);
    assert.deepEqual(pass({ status: '201' }), [false]);
  });
  it('supports matchers', () => {
    assert.deepEqual(
      pass({
        'body.state': 'contains:PLET',
        status: 'gte:200',
        'body.items[1].id': 'matches:^b$',
        'body.amount': 'lt:1000',
      }),
      [true, true, true, true],
    );
    assert.deepEqual(pass({ status: 'not:200', 'body.missing': 'exists', 'body.note': 'absent' }), [false, false, true]);
    // A space after the colon, as a model wrote it in the demo, is not part of the value.
    assert.deepEqual(pass({ 'body.state': 'eq: COMPLETED', status: 'not: 500 ', 'body.amount': 'eq: 500' }), [true, true, true]);
  });
  it('explains failures in plain words', () => {
    const [r] = checkAssertions({ 'body.state': 'REVERSED' }, data);
    assert.equal(r?.message, 'body.state: expected to be "REVERSED", got "COMPLETED"');
    const [m] = checkAssertions({ 'body.nothing': 1 }, data);
    assert.equal(m?.message, 'body.nothing: expected to be 1, got nothing');
  });
  it('compares objects deeply', () => {
    assert.ok(looseEqual({ a: [1, 2] }, { a: [1, 2] }));
    assert.ok(!looseEqual({ a: [1, 2] }, { a: [2, 1] }));
  });
});

describe('runExtract and getPath', () => {
  const output = { data, text: 'Transaction successful. Ref TX9F2K. Fee 10.00' };
  it('reads paths, with or without a $ prefix', () => {
    assert.equal(runExtract('body.items[0].id', output), 'a');
    assert.equal(runExtract('$.body.state', output), 'COMPLETED');
    assert.equal(runExtract('path:status', output), 200);
    assert.equal(getPath(data, 'body.items[5].id').found, false);
  });
  it('captures the first group of a pattern', () => {
    assert.equal(runExtract('regex:Ref (\\w+)', output), 'TX9F2K');
    assert.equal(runExtract('regex:Fee [\\d.]+', output), 'Fee 10.00');
  });
  it('fails clearly when nothing matches', () => {
    assert.throws(() => runExtract('regex:Balance (\\d+)', output), /did not match/);
    assert.throws(() => runExtract('body.ref', output), /Nothing found at "body.ref"/);
  });
});

describe('Masker', () => {
  it('hides secrets, longest first, and ignores very short values', () => {
    const m = new Masker(['4321', '43210000', 'ab']);
    assert.equal(m.mask('pin 4321 and 43210000 and ab'), 'pin •••• and •••• and ab');
    assert.deepEqual(m.maskDeep({ a: ['x4321'], n: 4321 }), { a: ['x••••'], n: 4321 });
  });
});
