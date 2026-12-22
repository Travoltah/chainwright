/**
 * Pools through the API (build plan 11.4b, ADR 0047): runs lease rows of a stored data set in Postgres, so two runs
 * never use the same row at the same time. Skipped unless CW_TEST_PG_HOST is set. In-process runs lease; Temporal
 * runs list pool flows as problems until 11.4c.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { tryLease } from '@chainwright/runs';
import { sql } from 'kysely';
import { markInterruptedRuns } from '../runs/executor.js';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from '../runs/runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const flow = (id: string, ms: number, data = '{ pool: agents }'): string => `flow: Pool ${id}
id: test.pool.${id}
data: ${data}
steps:
  - id: login
    channel: api
    request: { url: "\${env.baseUrl}/agent/\${data._key}/${ms}" }
    assert: { status: 200 }
`;

for (const mode of RUN_MODES) describe(`pools (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  /** Requests being answered now, and the most there were at once. */
  let busy = 0;
  let mostBusy = 0;

  before(async () => {
    server = createServer((req, res) => {
      const ms = Number(/^\/agent\/[^/]+\/(\d+)$/.exec(req.url ?? '')?.[1] ?? 0);
      busy++;
      mostBusy = Math.max(mostBusy, busy);
      setTimeout(() => {
        busy--;
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      }, ms);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-pools-'));
    await mkdir(join(root, 'team'));
    await writeFile(join(root, 'team', 'slow.flow.yaml'), flow('slow', 400));
    await writeFile(join(root, 'team', 'impatient.flow.yaml'), flow('impatient', 0, '{ pool: agents, wait: 100ms }'));
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
    const put = await api.call('PUT', '/v1/projects/team/data-sets/agents', { token: OWNER, body: { rows: [{ _key: 'A7', _label: 'Agent 7' }] } });
    assert.equal(put.status, 201, JSON.stringify(put.body));
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function finished(id: string): Promise<RunDetail> {
    let run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    for (let i = 0; i < 400 && ['queued', 'running'].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    }
    return run;
  }

  const start = async (paths: string[]): Promise<string> => {
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return (started.body as RunView).id;
  };

  if (mode === 'temporal') {
    it('lists pool flows as problems, since Temporal runs do not lease yet', async () => {
      const run = await finished(await start(['slow.flow.yaml']));
      assert.equal(run.status, 'failed');
      assert.match(JSON.stringify(run.summary), /runs through Temporal cannot lease rows from a pool yet/);
    });
    return;
  }

  it('runs two parallel runs on a one-row pool one after the other, never together', async () => {
    mostBusy = 0;
    const [a, b] = await Promise.all([start(['slow.flow.yaml']), start(['slow.flow.yaml'])]);
    const runs = await Promise.all([finished(a), finished(b)]);
    for (const run of runs) assert.equal(run.status, 'passed', JSON.stringify([run.message, run.summary]));
    assert.equal(mostBusy, 1, 'the two runs never used the agent at the same time');
    const rows = runs.map((r) => (r.summary as { flows: { rows?: unknown[] }[] }).flows[0]?.rows);
    assert.deepEqual(rows[0], [{ row: 1, label: 'Agent 7', status: 'passed', lease: { pool: 'agents', key: 'A7' } }]);
    assert.ok(runs.every((r) => (r.selection['dataSets'] as Record<string, string>)['agents']));
    const left = await api.db.selectFrom('pool_leases').selectAll().execute();
    assert.deepEqual(left, [], 'leases are released when the runs end');
  });

  it('fails a run that waits longer than wait, naming the run that holds the row', async () => {
    const holder = await start(['slow.flow.yaml']);
    // Let the slow run take the row first.
    for (let i = 0; i < 100; i++) {
      if ((await api.db.selectFrom('pool_leases').select('id').execute()).length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const impatient = await finished(await start(['impatient.flow.yaml']));
    assert.equal(impatient.status, 'failed');
    const text = JSON.stringify(impatient.summary);
    assert.match(text, /No row of the pool \\"agents\\" came free within 100ms\. Its rows are held by slow\.flow\.yaml \(run [0-9a-f]{8}\)/);
    assert.ok(text.includes(holder.slice(0, 8)));
    const junit = await fetch(`${api.base}/v1/runs/${impatient.id}/junit`, { headers: { authorization: `Bearer ${OWNER}` } });
    assert.match(await junit.text(), /<error message="No row of the pool/);
    assert.equal((await finished(holder)).status, 'passed');
  });

  it('refuses row for a pool flow, and says when the pool does not exist', async () => {
    const row = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths: ['slow.flow.yaml'], row: 1 } });
    assert.equal(row.status, 400);
    assert.match(JSON.stringify(row.body), /row does not apply to slow\.flow\.yaml: it leases whichever row of the pool \\"agents\\" is free/);

    await writeFile(join(root, 'team', 'nobody.flow.yaml'), flow('nobody', 0, '{ pool: nobody }'));
    const missing = await finished(await start(['nobody.flow.yaml']));
    assert.equal(missing.status, 'failed');
    assert.match(JSON.stringify(missing.summary), /the pool \\"nobody\\" does not exist in project \\"team\\"/);
  });

  it('takes over an expired lease, and frees the leases of runs interrupted by a restart', async () => {
    const project = await api.db.selectFrom('projects').select('id').where('slug', '=', 'team').executeTakeFirstOrThrow();
    const runId = await start(['nobody.flow.yaml']);
    await finished(runId);
    const rows = [{ _key: 'A7' }];
    const input = { projectId: project.id, runId, pool: 'agents', rows, holder: 'x.flow.yaml', leaseMs: 60_000 };
    const first = await tryLease(api.db, input);
    assert.ok(first);
    assert.equal(await tryLease(api.db, input), undefined, 'a held row is not leased twice');
    await api.db.updateTable('pool_leases').set({ expires_at: sql<Date>`now() - interval '1 second'` }).execute();
    const again = await tryLease(api.db, { ...input, holder: 'y.flow.yaml' });
    assert.ok(again && again.id !== first.id, 'an expired lease is taken over');

    await api.db.updateTable('runs').set({ status: 'running' }).where('id', '=', runId).execute();
    assert.equal(await markInterruptedRuns(api.db), 1);
    assert.deepEqual(await api.db.selectFrom('pool_leases').selectAll().execute(), []);
  });
});
