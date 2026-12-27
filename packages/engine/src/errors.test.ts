import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { errorMessage } from './errors.js';

describe('errorMessage', () => {
  it('adds the cause of a network failure', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
    assert.equal(errorMessage(new TypeError('fetch failed', { cause: refused })), 'fetch failed: connect ECONNREFUSED 127.0.0.1:1');
    const many = new AggregateError([new Error('connect ECONNREFUSED ::1:1'), new Error('connect ECONNREFUSED 127.0.0.1:1')], '');
    assert.equal(errorMessage(new TypeError('fetch failed', { cause: many })), 'fetch failed: connect ECONNREFUSED ::1:1');
    assert.equal(errorMessage(new TypeError('fetch failed', { cause: Object.assign(new Error(''), { code: 'ENOTFOUND' }) })), 'fetch failed: ENOTFOUND');
  });

  it('keeps a message that already says its cause, and plain values', () => {
    assert.equal(errorMessage(new Error('Timed out: socket hang up', { cause: new Error('socket hang up') })), 'Timed out: socket hang up');
    assert.equal(errorMessage(new Error('Plain')), 'Plain');
    assert.equal(errorMessage('text'), 'text');
  });
});
