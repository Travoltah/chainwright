/** prepareRun: what a run request selects. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withoutPools } from './data-sets.js';
import { prepareRun } from './selection.js';

let root = '';
const flow = (id: string, data: string): string =>
  `flow: ${id}\nid: test.${id}\n${data}steps:\n  - { id: s, channel: api, request: { url: "http://127.0.0.1/" } }\n`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cw-runs-selection-'));
  await writeFile(join(root, 'plain.flow.yaml'), flow('plain', ''));
  await writeFile(join(root, 'agents.flow.yaml'), flow('agents', 'data: { set: agents }\n'));
});
after(() => rm(root, { recursive: true, force: true }));

describe('prepareRun', () => {
  it('gives each run a new seed unless one is given', async () => {
    const a = await prepareRun({ paths: ['plain.flow.yaml'] }, root, root, 'p');
    const b = await prepareRun({ paths: ['plain.flow.yaml'] }, root, root, 'p');
    assert.match(a.selection.seed, /^[0-9a-f]{16}$/);
    assert.notEqual(a.selection.seed, b.selection.seed);
    assert.equal((await prepareRun({ paths: ['plain.flow.yaml'], seed: 'again' }, root, root, 'p')).selection.seed, 'again');
  });

  it('leaves flows that use a data set without rows, for resolveDataSets, and defers their row', async () => {
    const prepared = await prepareRun({}, root, root, 'p');
    assert.deepEqual(prepared.entries.map((e) => [e.file, e.rows]), [['agents.flow.yaml', undefined], ['plain.flow.yaml', undefined]]);
    assert.deepEqual(prepared.problems, []);
    const one = await prepareRun({ paths: ['agents.flow.yaml'], row: 3 }, root, root, 'p');
    assert.deepEqual(one.entries[0]?.rowNumbers, [3]);
  });

  it('keeps flows that lease from a pool, for resolveDataSets, and refuses row for them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-runs-pool-'));
    try {
      await writeFile(join(dir, 'plain.flow.yaml'), flow('plain', ''));
      await writeFile(join(dir, 'pool.flow.yaml'), flow('pool', 'data: { pool: agents }\n'));
      const prepared = await prepareRun({}, dir, dir, 'p');
      assert.deepEqual(prepared.entries.map((e) => [e.file, e.rows]), [['plain.flow.yaml', undefined], ['pool.flow.yaml', undefined]]);
      assert.deepEqual(prepared.problems, []);
      await assert.rejects(prepareRun({ paths: ['pool.flow.yaml'], row: 1 }, dir, dir, 'p'), /row does not apply to pool\.flow\.yaml: it leases whichever row of the pool "agents" is free/);
      // Executors that cannot lease (Temporal, until 11.4c) list pool flows as problems.
      const without = withoutPools(prepared);
      assert.deepEqual(without.entries.map((e) => e.file), ['plain.flow.yaml']);
      assert.match(without.problems[0]?.message ?? '', /runs through Temporal cannot lease rows from a pool yet/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
