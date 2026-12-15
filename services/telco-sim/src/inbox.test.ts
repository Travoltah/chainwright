import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, PartJoiner, sameNumber } from './inbox.js';

describe('Inbox', () => {
  it('lists messages newest first, by number with or without +', () => {
    let now = 1_000;
    const inbox = new Inbox(10, () => now);
    inbox.add({ from: 'DemoMoney', to: '254700000001', text: 'first', via: 'http' });
    now = 2_000;
    inbox.add({ from: 'DemoMoney', to: '254700000002', text: 'other', via: 'smpp' });
    now = 3_000;
    const last = inbox.add({ from: 'DemoMoney', to: '+254 700 000001', text: 'second', via: 'smpp' });
    assert.equal(last.receivedAt, new Date(3_000).toISOString());
    assert.match(last.id, /^[0-9a-f]{10}$/);
    assert.deepEqual(inbox.list({ to: '+254700000001' }).map((m) => m.text), ['second', 'first']);
    assert.deepEqual(inbox.list({ limit: 2 }).map((m) => m.text), ['second', 'other']);
  });

  it('counts only messages from `since` on', () => {
    let now = 1_000;
    const inbox = new Inbox(10, () => now);
    inbox.add({ from: 'a', to: '1', text: 'old', via: 'http' });
    now = 5_000;
    inbox.add({ from: 'a', to: '1', text: 'new', via: 'http' });
    assert.deepEqual(inbox.list({ since: 5_000 }).map((m) => m.text), ['new']);
    assert.deepEqual(inbox.list({ since: 5_001 }), []);
  });

  it('keeps only the latest `max` messages', () => {
    const inbox = new Inbox(3);
    for (let i = 1; i <= 5; i++) inbox.add({ from: 'a', to: '1', text: String(i), via: 'http' });
    assert.equal(inbox.size, 3);
    assert.deepEqual(inbox.list().map((m) => m.text), ['5', '4', '3']);
  });

  it('compares numbers without spaces, dashes or a leading +', () => {
    assert.equal(sameNumber('+254 700-000 001'), '254700000001');
  });
});

describe('PartJoiner', () => {
  it('joins parts in any order once all have arrived', () => {
    const j = new PartJoiner();
    assert.equal(j.add('a', '1', { ref: 1, total: 3, seq: 3 }, 'C'), undefined);
    assert.equal(j.add('a', '1', { ref: 1, total: 3, seq: 1 }, 'A'), undefined);
    assert.equal(j.add('b', '1', { ref: 1, total: 3, seq: 2 }, 'x'), undefined);
    assert.equal(j.add('a', '1', { ref: 1, total: 3, seq: 2 }, 'B'), 'ABC');
    assert.equal(j.waiting, 1);
  });

  it('drops a message whose parts do not all arrive in time', () => {
    let now = 0;
    const j = new PartJoiner(1_000, () => now);
    j.add('a', '1', { ref: 2, total: 2, seq: 1 }, 'A');
    now = 2_000;
    assert.equal(j.add('a', '1', { ref: 2, total: 2, seq: 2 }, 'B'), undefined);
    assert.equal(j.waiting, 1);
  });
});
