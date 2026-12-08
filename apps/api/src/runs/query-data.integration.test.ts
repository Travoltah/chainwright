/**
 * Flows whose dataset comes from a database query, started through the API: refused with a plain reason until the
 * API can read such datasets (build plan 6.5b). Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ErrorBody } from '../errors.js';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

for (const mode of RUN_MODES) describe(`flows with a dataset from a query (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;

  before(async () => {
    server = createServer((_req, res) => res.end('{}'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    root = await mkdtemp(join(tmpdir(), 'cw-api-query-data-'));
    await mkdir(join(root, 'team'));
    await writeFile(
      join(root, 'team', 'from-db.flow.yaml'),
      ['flow: From the database', 'id: test.query-rows', 'data:', '  query: SELECT id FROM users LIMIT 5', 'steps:', '  - { id: get, channel: api, request: { url: "${env.baseUrl}/users/${data.id}" } }', ''].join('\n'),
    );
    await writeFile(join(root, 'team', 'plain.flow.yaml'), ['flow: Plain', 'id: test.plain', 'steps:', '  - { id: get, channel: api, request: { url: "${env.baseUrl}/x" } }', ''].join('\n'));
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('runs the other flows and fails the run with a plain reason', async () => {
    const res = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', wait: true } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const run = (await api.call('GET', `/v1/runs/${(res.body as RunView).id}`, { token: OWNER })).body as RunDetail;
    assert.equal(run.status, 'failed');
    const summary = run.summary as { flows: { flowId: string; status: string }[]; problems: { file: string; message: string }[] };
    assert.deepEqual(summary.flows.map((f) => [f.flowId, f.status]), [['test.plain', 'passed']]);
    assert.equal(summary.problems[0]?.file, 'from-db.flow.yaml');
    assert.match(summary.problems[0]?.message ?? '', /reads its dataset from a database query, which runs started through the API cannot do yet. Run it with cw run/);
  });

  it('refuses one row of such a flow with the same reason', async () => {
    const res = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths: ['from-db.flow.yaml'], row: 1 } });
    assert.equal(res.status, 400);
    assert.match((res.body as ErrorBody).error.message, /from-db\.flow\.yaml: This flow reads its dataset from a database query/);
  });
});
