import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findFlowFiles, FlowSourceError, isInside, listingOf, loadFlowFile } from './flow-source.js';

const flow = (id: string, extra = ''): string => `flow: Flow ${id}
id: ${id}
tags: [smoke]
${extra}
steps:
  - id: ping
    channel: api
    request:
      url: "https://example.com/\${data.userId}"
    assert:
      status: 200
`;

describe('flow sources', () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-flow-source-'));
    await mkdir(join(dir, 'root', 'project', 'nested'), { recursive: true });
    await mkdir(join(dir, 'root', 'project', 'node_modules'), { recursive: true });
    await writeFile(join(dir, 'outside.csv'), 'userId\n1\n');
    await writeFile(join(dir, 'root', 'project', 'users.csv'), 'userId\n1\n2\n');
    await writeFile(join(dir, 'root', 'project', 'a.flow.yaml'), flow('a', 'data: users.csv'));
    await writeFile(join(dir, 'root', 'project', 'nested', 'b.flow.yml'), flow('b', 'data: ../../../outside.csv'));
    await writeFile(join(dir, 'root', 'project', 'broken.flow.yaml'), 'flow: Broken\nsteps: 3\n');
    await writeFile(join(dir, 'root', 'project', 'node_modules', 'skip.flow.yaml'), flow('skip'));
    await writeFile(join(dir, 'root', 'project', 'notes.yaml'), 'not a flow');
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('finds flow files in sorted order and skips node_modules', async () => {
    const project = join(dir, 'root', 'project');
    const files = await findFlowFiles(['.'], project);
    assert.deepEqual(
      files.map((f) => f.slice(project.length + 1).replaceAll('\\', '/')),
      ['a.flow.yaml', 'broken.flow.yaml', 'nested/b.flow.yml'],
    );
  });

  it('names a path that does not exist', async () => {
    await assert.rejects(findFlowFiles(['missing'], dir), (e: unknown) => e instanceof FlowSourceError && /Path not found: missing/.test(e.message));
  });

  it('tells whether a path is inside a folder', async () => {
    const root = join(dir, 'root');
    assert.ok(await isInside(root, root));
    assert.ok(await isInside(root, join(root, 'project', 'a.flow.yaml')));
    assert.ok(!(await isInside(root, join(dir, 'outside.csv'))));
    assert.ok(!(await isInside(join(dir, 'ro'), root)), 'a folder whose name starts the same is not inside');
  });

  it('lists a valid flow with its rows, using / in paths', async () => {
    const project = join(dir, 'root', 'project');
    const listing = listingOf(await loadFlowFile(join(project, 'a.flow.yaml'), project));
    assert.deepEqual(listing, { file: 'a.flow.yaml', id: 'a', name: 'Flow a', tags: ['smoke'], channels: ['api'], steps: 1, rows: 2, issues: [] });
    const nested = listingOf(await loadFlowFile(join(project, 'nested', 'b.flow.yml'), project));
    assert.equal(nested.file, 'nested/b.flow.yml');
  });

  it('refuses datasets outside the root only when a root is given', async () => {
    const project = join(dir, 'root', 'project');
    const file = join(project, 'nested', 'b.flow.yml');
    assert.ok((await loadFlowFile(file, project)).flow, 'the CLI may read any dataset');
    const confined = listingOf(await loadFlowFile(file, project, { root: join(dir, 'root') }));
    assert.ok('invalid' in confined);
    assert.match(confined.invalid, /outside the flows folder/);
  });

  it('lists a broken file with its first error and every issue', async () => {
    const project = join(dir, 'root', 'project');
    const listing = listingOf(await loadFlowFile(join(project, 'broken.flow.yaml'), project));
    assert.ok('invalid' in listing);
    assert.match(listing.invalid, /error\(s\); first:/);
    assert.ok(listing.issues.length > 0 && listing.issues.every((i) => i.level === 'error' || i.level === 'warning'));
  });
});
