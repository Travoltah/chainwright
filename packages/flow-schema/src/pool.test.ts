/** `data: { pool }` (ADR 0047): the flow format and pool row keys. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findPoolKeyProblems, poolRowKey } from './dataset.js';
import { parseFlow } from './parse.js';
import { isDataPool, isDataSetRef } from './schema.js';

const step = 'steps:\n  - { id: s, channel: api, request: { url: "http://x/${data.msisdn}" } }\n';
const messages = (text: string): string => parseFlow(`flow: X\nid: x\n${text}\n${step}`).issues.map((i) => i.message).join('\n');

describe('data: { pool }', () => {
  it('leases one row and waits 10m unless take and wait say otherwise', () => {
    const plain = parseFlow(`flow: X\nid: x\ndata: { pool: agents }\n${step}`);
    assert.ok(plain.flow, JSON.stringify(plain.issues));
    assert.ok(isDataPool(plain.flow.data) && !isDataSetRef(plain.flow.data));
    assert.deepEqual(plain.flow.data, { pool: 'agents', take: 1, wait: '10m' });

    const set = parseFlow(`flow: X\nid: x\ndata: { pool: agents_ke, take: 3, wait: 90s }\n${step}`);
    assert.deepEqual(set.flow?.data, { pool: 'agents_ke', take: 3, wait: '90s' });
    assert.equal(set.issues.length, 0);
  });

  it('explains a bad name, take or wait', () => {
    assert.match(messages('data: { pool: Agents KE }'), /Data set names use lower-case letters/);
    assert.match(messages('data: { pool: agents, take: 0 }'), /take must be a whole number from 1 to 16/);
    assert.match(messages('data: { pool: agents, take: 17 }'), /take must be a whole number from 1 to 16/);
    assert.match(messages('data: { pool: agents, take: 1.5 }'), /take must be a whole number from 1 to 16/);
    assert.match(messages('data: { pool: agents, wait: 61m }'), /wait must be a duration of at most 60m/);
    assert.match(messages('data: { pool: agents, wait: soon }'), /wait must be a duration of at most 60m/);
    assert.equal(messages('data: { pool: agents, wait: 60m }'), '');
    assert.match(messages('data: { pool: agents, rows: 2 }'), /Unrecognized key: "rows"/);
  });
});

describe('pool row keys', () => {
  it('uses the _key column, else the row position', () => {
    assert.equal(poolRowKey({ _key: 'agent-7' }, 0), 'agent-7');
    assert.equal(poolRowKey({ _key: 42 }, 0), '42');
    assert.equal(poolRowKey({ msisdn: '254700000001' }, 2), '3');
    assert.equal(poolRowKey({ _key: '  ' }, 4), '5');
  });

  it('refuses two rows with the same key, naming both', () => {
    assert.deepEqual(findPoolKeyProblems([{ _key: 'a' }, { _key: 'b' }], 'agents'), []);
    assert.deepEqual(findPoolKeyProblems([{ _key: 'a' }, { _key: 'b' }, { _key: 'a' }], 'agents'), [
      'Pool agents: rows 1 and 3 have the same _key "a". Each row of a pool needs its own _key, since a lease holds one key.',
    ]);
    // A _key of "2" in row 1 clashes with row 2, whose key is its position.
    assert.equal(findPoolKeyProblems([{ _key: '2' }, {}], 'agents').length, 1);
  });
});
