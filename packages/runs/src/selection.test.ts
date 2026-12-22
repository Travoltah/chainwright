/** prepareRun: what a run request selects. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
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

  it('refuses flows that lease from a pool until the control plane leases rows (11.4b), running the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-runs-pool-'));
    try {
      await writeFile(join(dir, 'plain.flow.yaml'), flow('plain', ''));
      await writeFile(join(dir, 'pool.flow.yaml'), flow('pool', 'data: { pool: agents }\n'));
      const prepared = await prepareRun({}, dir, dir, 'p');
      assert.deepEqual(prepared.entries.map((e) => e.file), ['plain.flow.yaml']);
      assert.deepEqual(prepared.problems, [
        { file: 'pool.flow.yaml', message: 'runs through the API cannot lease rows from a pool yet. Run this flow with cw run, which leases pool rows within its own process.' },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
