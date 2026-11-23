import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asNumber, collectPaths, evaluate, ExpressionError, findTemplates, parseExpression } from './expression.js';
import { parseDuration } from './duration.js';

const values: Record<string, unknown> = {
  amount: 500,
  fee: 10,
  before: { balance: '12,450.00' },
  dial: { txnRef: 'TX9F2K' },
  rows: [{ balance: 11940 }],
};

function resolve(segments: (string | number)[]): unknown {
  let cur: unknown = values;
  for (const s of segments) cur = (cur as Record<string | number, unknown>)[s];
  if (cur === undefined) throw new Error('no value');
  return cur;
}

const run = (src: string): unknown => evaluate(parseExpression(src), resolve);

describe('findTemplates', () => {
  it('finds each ${...} with its position', () => {
    const parts = findTemplates('GET ${env.api}/tx/${ dial.txnRef }');
    assert.deepEqual(
      parts.map((p) => p.source),
      ['env.api', 'dial.txnRef'],
    );
    assert.equal(parts[0]?.start, 4);
  });
  it('rejects an unclosed template', () => {
    assert.throws(() => findTemplates('${dial.txnRef'), ExpressionError);
  });
  it('rejects an empty template', () => {
    assert.throws(() => findTemplates('a ${ } b'), ExpressionError);
  });
});

describe('parseExpression and evaluate', () => {
  it('reads paths with names and indexes', () => {
    assert.equal(run('dial.txnRef'), 'TX9F2K');
    assert.equal(run('rows[0].balance'), 11940);
  });
  it('does arithmetic with the usual precedence', () => {
    assert.equal(run('before.balance - amount - fee'), 11940);
    assert.equal(run('2 + 3 * 4'), 14);
    assert.equal(run('(2 + 3) * 4'), 20);
    assert.equal(run('-amount + 1'), -499);
    assert.equal(run('0.1 + 0.2'), 0.3);
  });
  it('concatenates when a side is not numeric', () => {
    assert.equal(run("'Ref ' + dial.txnRef"), 'Ref TX9F2K');
  });
  it('lists the paths an expression reads', () => {
    assert.deepEqual(collectPaths(parseExpression('before.balance - amount - rows[0].x')), [
      ['before', 'balance'],
      ['amount'],
      ['rows', 0, 'x'],
    ]);
  });
  it('rejects bad syntax with a clear error', () => {
    assert.throws(() => parseExpression('a +'), /ends too early/);
    assert.throws(() => parseExpression('a.'), /Expected a name/);
    assert.throws(() => parseExpression('rows[x]'), /whole number/);
    assert.throws(() => parseExpression('a ; b'), /Unexpected ";"/);
  });
  it('refuses arithmetic on text and division by zero', () => {
    assert.throws(() => run("dial.txnRef - 1"), /not a number/);
    assert.throws(() => run('amount / 0'), /Division by zero/);
  });
});

describe('asNumber', () => {
  it('accepts numbers and numeric strings, including thousands separators', () => {
    assert.equal(asNumber(5), 5);
    assert.equal(asNumber('12.5'), 12.5);
    assert.equal(asNumber('12,450.00'), 12450);
    assert.equal(asNumber('TX9'), undefined);
    assert.equal(asNumber('1,2'), undefined);
  });
});

describe('parseDuration', () => {
  it('converts units to milliseconds', () => {
    assert.equal(parseDuration('500ms'), 500);
    assert.equal(parseDuration('1.5s'), 1500);
    assert.equal(parseDuration('2m'), 120_000);
    assert.throws(() => parseDuration('10 minutes'));
  });
});
