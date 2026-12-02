/**
 * Projects that take their flows from a GitHub repository (build plan slice 5.2), against a stand-in GitHub (local
 * bare repositories and a fake REST API with a real app key pair) and a real Postgres. Skipped unless
 * CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FlowListing } from '@chainwright/engine';
import { startFakeGitHub, type FakeGitHub } from '@chainwright/github/testing';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { RepositoryView } from './repository.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

function flow(id: string, url: string): string {
  return `flow: ${id}\nid: git.${id}\ntags: [git]\nsteps:\n  - id: ping\n    name: The system answers\n    channel: api\n    request: { url: "${url}/ping" }\n    assert: { status: 200 }\n`;
}

describe('flows from a GitHub repository (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let gh: FakeGitHub;
  let target: Server;
  let url = '';
  let reposDir = '';
  let runner = '';
  let first = '';

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const files = async () => ((await call('GET', '/v1/projects/payments/flows')).body as { flows: FlowListing[] }).flows.map((f) => f.file).sort();
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;

  before(async () => {
    target = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;

    gh = await startFakeGitHub();
    first = gh.addRepo('acme/payments-tests', { installationId: '9001' }, { 'tests/cash-out.flow.yaml': flow('cash-out', url), 'README.md': '# Payments tests\n' });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-repos-it-'));
    api = await startTestApi({ bootstrapToken: OWNER, reposDir, github: { appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl } });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'not-here' })).status, 201);
    runner = ((await call('POST', '/v1/tokens', { name: 'ci', role: 'runner' })).body as { token: string }).token;
  });

  after(async () => {
    await api?.close();
    await gh?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (reposDir) await rm(reposDir, { recursive: true, force: true });
  });

  it('starts unlinked, and refuses a repository the app is not installed on or a folder it does not have', async () => {
    const none = await call('GET', '/v1/projects/payments/repository');
    assert.equal(none.status, 404);
    assert.equal(error(none).code, 'no_repository');

    const other = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'other' });
    assert.equal(other.status, 409);
    assert.equal(error(other).code, 'app_not_installed');
    assert.match(error(other).message, /not installed on acme\/other/);

    const folder = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests', path: 'flows' });
    assert.equal(folder.status, 409);
    assert.equal(error(folder).code, 'repository_path_not_found');
    assert.equal(((await call('GET', '/v1/projects/payments')).body as { repository: unknown }).repository, null, 'nothing was linked');

    const bad = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests', path: '../x', branch: 'a..b' });
    assert.equal(bad.status, 400);
  });

  it('links the repository (Admin only), pulls its default branch and lists its flows', async () => {
    const refused = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests' }, runner);
    assert.equal(refused.status, 403);

    const res = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests.git', path: './tests/' });
    assert.equal(res.status, 200);
    const view = res.body as RepositoryView;
    assert.deepEqual({ ...view, syncedAt: typeof view.syncedAt }, {
      provider: 'github',
      owner: 'acme',
      repo: 'payments-tests',
      branch: 'main',
      path: 'tests',
      commit: first,
      syncedAt: 'string',
      syncError: null,
    });
    const project = (await call('GET', '/v1/projects/payments')).body as { repository: RepositoryView };
    assert.equal(project.repository.commit, first);
    assert.deepEqual(await files(), ['cash-out.flow.yaml']);
    const source = await call('GET', '/v1/projects/payments/flows/source?file=cash-out.flow.yaml');
    assert.equal(source.status, 200);
  });

  it('refuses to save a flow of a linked project, because the next pull would lose it', async () => {
    const res = await call('PUT', '/v1/projects/payments/flows/source', { file: 'new.flow.yaml', content: flow('new', url), hash: null });
    assert.equal(res.status, 409);
    assert.equal(error(res).code, 'flows_from_git');
    assert.match(error(res).message, /takes its flows from acme\/payments-tests/);
  });

  it('shows a new commit after a sync (Runner may sync), and runs the synced flows', async () => {
    const second = gh.commit('acme/payments-tests', { 'tests/balance.flow.yaml': flow('balance', url) });
    assert.deepEqual(await files(), ['cash-out.flow.yaml'], 'nothing changes before the pull');

    const synced = await call('POST', '/v1/projects/payments/repository/sync', undefined, runner);
    assert.equal(synced.status, 200);
    assert.equal((synced.body as RepositoryView).commit, second);
    assert.deepEqual(await files(), ['balance.flow.yaml', 'cash-out.flow.yaml']);

    const started = await call('POST', '/v1/projects/payments/runs', { paths: ['balance.flow.yaml'] }, runner);
    assert.equal(started.status, 202);
    let run = (await call('GET', `/v1/runs/${(started.body as { id: string }).id}`)).body as { status: string; summary: { flows: { file: string; status: string }[] } };
    for (let i = 0; i < 100 && ['queued', 'running'].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = (await call('GET', `/v1/runs/${(started.body as { id: string }).id}`)).body as typeof run;
    }
    assert.equal(run.status, 'passed');
    assert.deepEqual(run.summary.flows.map((f) => [f.file, f.status]), [['balance.flow.yaml', 'passed']]);
  });

  it('keeps the last good commit when a pull fails, and says why', async () => {
    const good = ((await call('GET', '/v1/projects/payments/repository')).body as RepositoryView).commit;
    gh.commit('acme/payments-tests', { 'tests/cash-out.flow.yaml': null, 'tests/balance.flow.yaml': null });
    const res = await call('POST', '/v1/projects/payments/repository/sync');
    assert.equal(res.status, 409);
    assert.equal(error(res).code, 'repository_path_not_found');
    const view = (await call('GET', '/v1/projects/payments/repository')).body as RepositoryView;
    assert.equal(view.commit, good);
    assert.match(view.syncError ?? '', /has no folder "tests"/);
    assert.deepEqual(await files(), ['balance.flow.yaml', 'cash-out.flow.yaml'], 'the flows of the last good commit are still served');

    gh.commit('acme/payments-tests', { 'tests/cash-out.flow.yaml': flow('cash-out', url) });
    const fixed = (await call('POST', '/v1/projects/payments/repository/sync')).body as RepositoryView;
    assert.equal(fixed.syncError, null);
    assert.deepEqual(await files(), ['cash-out.flow.yaml']);
  });

  it('follows another branch when linked to it', async () => {
    const feature = gh.commit('acme/payments-tests', { 'tests/feature.flow.yaml': flow('feature', url) }, { branch: 'feature/new' });
    const res = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests', branch: 'feature/new', path: 'tests' });
    assert.equal(res.status, 200);
    assert.equal((res.body as RepositoryView).commit, feature);
    assert.ok((await files()).includes('feature.flow.yaml'));
    const missing = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests', branch: 'nope', path: 'tests' });
    assert.equal(missing.status, 409);
    assert.equal(error(missing).code, 'branch_not_found');
  });

  it('unlinks: the flows come from flowsPath again, the checkouts are removed, and every change is audited', async () => {
    const project = (await call('GET', '/v1/projects/payments')).body as { id: string };
    assert.ok(await stat(join(reposDir, project.id)));
    assert.equal((await call('DELETE', '/v1/projects/payments/repository', undefined, runner)).status, 403);
    assert.equal((await call('DELETE', '/v1/projects/payments/repository')).status, 204);
    assert.equal(((await call('GET', '/v1/projects/payments')).body as { repository: unknown }).repository, null);
    const listing = await call('GET', '/v1/projects/payments/flows');
    assert.equal(listing.status, 409);
    assert.equal(error(listing).code, 'flows_folder_not_found');
    assert.equal(await stat(join(reposDir, project.id)).catch(() => undefined), undefined);
    assert.equal((await call('DELETE', '/v1/projects/payments/repository')).status, 404);

    const audit = await api.db.selectFrom('audit_log').select('action').where('target_id', '=', project.id).where('action', 'like', 'project.repository.%').orderBy('id').execute();
    assert.deepEqual(
      audit.map((a) => a.action),
      ['project.repository.link', 'project.repository.link', 'project.repository.unlink'],
    );
  });
});
