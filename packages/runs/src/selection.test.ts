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

  it('reports flows that use a data set with a plain message, and runs the rest', async () => {
    const prepared = await prepareRun({}, root, root, 'p');
    assert.deepEqual(prepared.entries.map((e) => e.file), ['plain.flow.yaml']);
    assert.equal(prepared.problems[0]?.file, 'agents.flow.yaml');
    assert.match(prepared.problems[0]?.message ?? '', /uses the data set "agents", but runs through the control plane cannot read data sets yet/);
  });
});
