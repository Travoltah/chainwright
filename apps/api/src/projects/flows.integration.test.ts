/** GET /v1/projects/:projectId/flows against a real Postgres (skipped unless CW_TEST_PG_HOST is set). */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type { FlowListing } from '@chainwright/engine';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
// Tests run from the repository root, which has the CLI build and examples/flows.
const repo = process.cwd();
const run = promisify(execFile);

async function cwList(args: string[]): Promise<unknown> {
  const { stdout } = await run(process.execPath, [resolve(repo, 'apps/cli/dist/bin.js'), 'list', '.', '--json', ...args], {
    cwd: resolve(repo, 'examples/flows'),
  });
  return JSON.parse(stdout);
}

describe('project flows (integration)', { skip: pgSkip }, () => {
  let api: TestApi;

  before(async () => {
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: repo });
    const res = await api.call('POST', '/v1/projects', {
      token: OWNER,
      body: { slug: 'examples', name: 'Examples', flowsPath: 'examples/flows' },
    });
    assert.equal(res.status, 201);
  });

  after(async () => {
    await api?.close();
  });

  it('lists the same flows as cw list --json for examples/flows', async () => {
    const res = await api.call('GET', '/v1/projects/examples/flows', { token: OWNER });
    assert.equal(res.status, 200);
    const { flows } = res.body as { flows: FlowListing[] };
    assert.ok(flows.length >= 5);
    assert.deepEqual(flows, await cwList([]));
  });

  it('applies tag filters the way cw list does', async () => {
    const res = await api.call('GET', '/v1/projects/examples/flows?tags=smoke,database&excludeTags=payments', { token: OWNER });
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as { flows: FlowListing[] }).flows, await cwList(['--tags', 'smoke,database', '--exclude-tags', 'payments']));
    const groups = await api.call('GET', '/v1/projects/examples/flows?tags=smoke&tags=payments', { token: OWNER });
    assert.deepEqual((groups.body as { flows: FlowListing[] }).flows, await cwList(['--tags', 'smoke', '--tags', 'payments']));
  });

  it('refuses unknown query parameters', async () => {
    const res = await api.call('GET', '/v1/projects/examples/flows?tag=smoke', { token: OWNER });
    assert.equal(res.status, 400);
  });

  it('explains a flows folder that does not exist', async () => {
    await api.call('PATCH', '/v1/projects/examples', { token: OWNER, body: { flowsPath: 'examples/nowhere' } });
    const res = await api.call('GET', '/v1/projects/examples/flows', { token: OWNER });
    assert.equal(res.status, 409);
    assert.equal((res.body as ErrorBody).error.code, 'flows_folder_not_found');
    assert.match((res.body as ErrorBody).error.message, /examples\/nowhere.*PATCH \/v1\/projects\/examples/);
    await api.call('PATCH', '/v1/projects/examples', { token: OWNER, body: { flowsPath: 'examples/flows' } });
  });

  it('refuses a flowsPath that is absolute', async () => {
    for (const flowsPath of ['/etc', 'C:\\Windows']) {
      const res = await api.call('PATCH', '/v1/projects/examples', { token: OWNER, body: { flowsPath } });
      assert.equal(res.status, 400, flowsPath);
      assert.match((res.body as ErrorBody).error.message, /relative to CW_FLOWS_ROOT/);
    }
  });

  it('refuses a stored flowsPath that leads outside the root', async () => {
    await api.db.updateTable('projects').set({ flows_path: '../outside' }).where('slug', '=', 'examples').execute();
    const res = await api.call('GET', '/v1/projects/examples/flows', { token: OWNER });
    assert.equal(res.status, 409);
    assert.equal((res.body as ErrorBody).error.code, 'flows_path_outside_root');
    await api.db.updateTable('projects').set({ flows_path: 'examples/flows' }).where('slug', '=', 'examples').execute();
  });
});
