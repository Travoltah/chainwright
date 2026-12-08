/**
 * Flows whose dataset comes from a database query, started through the API (build plan 6.5b, ADR 0035): the query
 * runs with the run's environment before the run executes (in-process) or is snapshotted (Temporal). Runs against
 * the test Postgres; skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import { createDatabase } from '../db/database.js';
import { pgServer, pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const queryFlow = (table: string): string =>
  [
    'flow: From the database',
    'id: test.query-rows',
    'data:',
    `  query: SELECT name AS _label, id FROM ${table} WHERE team = :team ORDER BY id`,
    '  params: { team: "${env.team}" }',
    'steps:',
    '  - { id: get, channel: api, request: { url: "${env.baseUrl}/users/${data.id}" }, assert: { status: 200 } }',
    '',
  ].join('\n');

for (const mode of RUN_MODES) describe(`flows with a dataset from a query (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  const table = `cw_query_rows_${randomBytes(4).toString('hex')}`;
  const admin = createDatabase(pgServer);
  const requested: string[] = [];

  before(async () => {
    await sql`create table ${sql.table(table)} (id int, name text, team text)`.execute(admin);
    await sql`insert into ${sql.table(table)} values (1, 'Ann', 'red'), (2, 'Ben', 'red'), (3, 'Cy', 'blue')`.execute(admin);
    server = createServer((req, res) => {
      requested.push(req.url ?? '');
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    root = await mkdtemp(join(tmpdir(), 'cw-api-query-data-'));
    await mkdir(join(root, 'team'));
    await writeFile(join(root, 'team', 'from-db.flow.yaml'), queryFlow(table));
    await writeFile(join(root, 'team', 'broken-query.flow.yaml'), queryFlow(`${table}_missing`).replace('test.query-rows', 'test.broken-query'));
    await writeFile(join(root, 'team', 'plain.flow.yaml'), ['flow: Plain', 'id: test.plain', 'steps:', '  - { id: get, channel: api, request: { url: "${env.baseUrl}/plain" } }', ''].join('\n'));
    api = await startTestApi({
      executor: mode,
      bootstrapToken: OWNER,
      flowsRoot: root,
      secretProvider: { resolve: async (names): Promise<Record<string, string>> => (names.includes('db_password') ? { db_password: pgServer.password } : {}), missingHint: () => 'test hint' },
    });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    const res = await api.call('PUT', '/v1/projects/team/environments/local', {
      token: OWNER,
      body: {
        env: { baseUrl, team: 'red' },
        databases: { default: { host: pgServer.host, port: pgServer.port, database: 'postgres', user: pgServer.user, passwordSecret: 'db_password' } },
        secrets: ['db_password'],
      },
    });
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
  });

  after(async () => {
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
    await sql`drop table if exists ${sql.table(table)}`.execute(admin);
    await admin.destroy();
  });

  it('runs the flow once per row the query returns, and reports a query that fails as a file that cannot run', async () => {
    const res = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', wait: true } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const run = (await api.call('GET', `/v1/runs/${(res.body as RunView).id}`, { token: OWNER })).body as RunDetail;
    assert.equal(run.status, 'failed', 'the broken query fails the run');
    const summary = run.summary as { flows: { flowId: string; status: string; rows?: { row: number; label: string }[] }[]; problems: { file: string; message: string }[] };
    assert.deepEqual(summary.flows.map((f) => [f.flowId, f.status]), [['test.query-rows', 'passed'], ['test.plain', 'passed']]);
    assert.deepEqual(summary.flows[0]?.rows?.map((r) => [r.row, r.label]), [[1, 'Ann'], [2, 'Ben']]);
    assert.deepEqual(summary.problems.map((p) => p.file), ['broken-query.flow.yaml']);
    assert.match(summary.problems[0]?.message ?? '', /^The data query failed: .*does not exist/);
    assert.deepEqual(run.steps.filter((s) => s.flowId === 'test.query-rows').map((s) => [s.row, s.rowLabel, s.status]), [[1, 'Ann', 'passed'], [2, 'Ben', 'passed']]);
    assert.ok(requested.includes('/users/1') && requested.includes('/users/2') && !requested.includes('/users/3'));
  });

  it('runs one row of the query when asked, and explains a row the query did not return', async () => {
    const one = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths: ['from-db.flow.yaml'], row: 2, wait: true } });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    const run = (await api.call('GET', `/v1/runs/${(one.body as RunView).id}`, { token: OWNER })).body as RunDetail;
    assert.equal(run.status, 'passed');
    assert.deepEqual(run.steps.map((s) => [s.row, s.rowLabel]), [[2, 'Ben']]);

    const missing = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths: ['from-db.flow.yaml'], row: 9, wait: true } });
    const failed = (await api.call('GET', `/v1/runs/${(missing.body as RunView).id}`, { token: OWNER })).body as RunDetail;
    assert.equal(failed.status, 'failed');
    assert.match(JSON.stringify(failed.summary), /row 9 is out of range; the data query returned 2 row\(s\)/);
  });
});
