/** The test data pages' helpers (build plan 11.5). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dataSetBody, heldFor, leaseState, rowsAsCsv, showCell, type PoolLeaseView } from './data-sets.ts';

describe('test data pages', () => {
  it('turns the form into a PUT body, or says what to fix next to each field', () => {
    assert.deepEqual(dataSetBody({ name: ' agents ', format: 'csv', content: '_key\nA7' }, true).body, { content: '_key\nA7', format: 'csv' });
    const bad = dataSetBody({ name: 'new', format: 'xml', content: ' ' }, true);
    assert.equal(bad.body, undefined);
    assert.match(bad.errors.fields['name'] ?? '', /uses "new" for its own pages/);
    assert.equal(bad.errors.fields['format'], 'Choose CSV, YAML or JSON.');
    assert.match(bad.errors.fields['content'] ?? '', /header line/);
    assert.match(dataSetBody({ name: '-x', format: 'json', content: '[]' }, false).errors.fields['name'] ?? '', /starting with a letter or digit/);
    assert.ok(dataSetBody({ name: 'new', format: 'json', content: '[]' }, false).body, 'an existing data set may be called new');
  });

  it('writes rows as CSV, quoting cells that need it', () => {
    assert.equal(
      rowsAsCsv(['_key', 'note', 'pin'], [{ _key: 'A7', note: 'says "hi", twice', pin: 'secret:a7_pin' }, { _key: 'A8', pin: null }]),
      '_key,note,pin\nA7,"says ""hi"", twice",secret:a7_pin\nA8,,',
    );
    assert.equal(showCell(''), '–');
    assert.equal(showCell(false), 'false');
  });

  it('says how long a lease has been held and what it means', () => {
    const now = new Date('2026-12-22T10:00:00Z');
    assert.equal(heldFor('2026-12-22T09:59:30Z', now), 'for less than a minute');
    assert.equal(heldFor('2026-12-22T09:57:00Z', now), 'for 3 min');
    assert.equal(heldFor('2026-12-22T08:55:00Z', now), 'for 1 h 5 min');
    assert.equal(heldFor('2026-12-22T08:00:00Z', now), 'for 2 h');
    const lease = { expired: false } as PoolLeaseView;
    assert.match(leaseState(lease), /^Held/);
    assert.match(leaseState({ ...lease, expired: true }), /^Expired/);
  });
});
