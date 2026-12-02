import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { RunSelectionError } from './selection.js';
import { commitFolder, projectFlows, type ProjectSource } from './sources.js';

const COMMIT = 'b'.repeat(40);
const ID = '3f0c2f8e-0000-4000-8000-00000000000a';

describe('projectFlows', () => {
  let dir: string;
  const linked: ProjectSource = { id: ID, slug: 'pay', flows_path: 'x', repo_provider: 'github', repo_owner: 'acme', repo_name: 'tests', repo_path: 'flows', repo_commit: COMMIT };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof RunSelectionError ? `${e.status} ${e.code}` : String(e)));

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-sources-'));
    await mkdir(join(dir, 'root', 'team'), { recursive: true });
    await mkdir(join(commitFolder(join(dir, 'repos'), ID, COMMIT), 'flows'), { recursive: true });
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads a folder project inside CW_FLOWS_ROOT, as before', async () => {
    const r = await projectFlows({ flowsRoot: join(dir, 'root') }, { id: ID, slug: 'team', flows_path: 'team' });
    assert.deepEqual(r, { folder: join(dir, 'root', 'team'), root: join(dir, 'root'), commit: null });
    assert.equal(await code(projectFlows({}, { id: ID, slug: 'team', flows_path: 'team' })), '409 no_flows_root');
  });

  it("reads a linked project from its commit's checkout, with the checkout as the root", async () => {
    const r = await projectFlows({ reposDir: join(dir, 'repos') }, linked);
    const checkout = commitFolder(join(dir, 'repos'), ID, COMMIT);
    assert.deepEqual(r, { folder: join(checkout, 'flows'), root: checkout, commit: COMMIT });
  });

  it('explains each reason a linked project cannot be read', async () => {
    assert.equal(await code(projectFlows({ flowsRoot: dir }, linked)), '409 no_repos_dir');
    assert.equal(await code(projectFlows({ reposDir: join(dir, 'repos') }, { ...linked, repo_commit: null })), '409 repository_not_synced');
    assert.equal(await code(projectFlows({ reposDir: join(dir, 'repos') }, { ...linked, repo_commit: 'c'.repeat(40) })), '409 checkout_missing');
    assert.equal(await code(projectFlows({ reposDir: join(dir, 'repos') }, { ...linked, repo_path: '../../..' })), '409 flows_path_outside_root');
    assert.throws(() => commitFolder(dir, ID, '../x'), /not a full commit id/);
  });
});
