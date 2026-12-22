/**
 * Pools through the API (build plans 11.4b and 11.4c, ADR 0047): runs lease rows of a stored data set in Postgres, so
 * two runs never use the same row at the same time, whether they run in-process or in Temporal. Skipped unless
 * CW_TEST_PG_HOST is set; Temporal mode also needs CW_TEST_TEMPORAL=1.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { toJUnitXml, type SuiteEntry } from '@chainwright/engine';
import type { Flow } from '@chainwright/flow-schema';
import { failPoolWait, leaseFlowRunRow, releaseLease, renewLease, snapshotSuite, storedSuite, summarise, tryLease } from '@chainwright/runs';
import { sql } from 'kysely';
import { markInterruptedRuns } from '../runs/executor.js';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from '../runs/runs.controller.js';
import type { DataSetSummary, PoolLeaseView } from './data-sets.controller.js';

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
    // Long enough that a run in Temporal starts and asks for the row while the slow run holds it.
    await writeFile(join(root, 'team', 'slow.flow.yaml'), flow('slow', 1500));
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
    // A run in Temporal waiting for a row looks again every 15 seconds.
    for (let i = 0; i < 1200 && ['queued', 'running'].includes(run.status); i++) {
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
    for (let i = 0; i < 500; i++) {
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

  it('lists the leases of a pool and releases one by hand (studio, build plan 11.5)', async () => {
    const holder = await start(['slow.flow.yaml']);
    let leases: PoolLeaseView[] = [];
    for (let i = 0; i < 500 && leases.length === 0; i++) {
      leases = ((await api.call('GET', '/v1/projects/team/data-sets/agents/leases', { token: OWNER })).body as { leases: PoolLeaseView[] }).leases;
      if (leases.length === 0) await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(
      leases.map((l) => [l.rowKey, l.rowLabel, l.runId, l.flowFile, l.expired]),
      [['A7', 'Agent 7', holder, 'slow.flow.yaml', false]],
    );
    const list = (await api.call('GET', '/v1/projects/team/data-sets', { token: OWNER })).body as { dataSets: DataSetSummary[] };
    assert.equal(list.dataSets.find((d) => d.name === 'agents')?.leased, 1);

    const viewer = (await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'pool-reader', role: 'viewer' } })).body as { token: string };
    const path = `/v1/projects/team/data-sets/agents/leases/${leases[0]?.id}`;
    assert.equal((await api.call('GET', '/v1/projects/team/data-sets/agents/leases', { token: viewer.token })).status, 200, 'viewers see leases');
    assert.equal((await api.call('DELETE', path, { token: viewer.token })).status, 403, 'only Authors release them');
    assert.equal((await api.call('DELETE', path, { token: OWNER })).status, 204);
    const again = await api.call('DELETE', path, { token: OWNER });
    assert.equal(again.status, 404);
    assert.match(JSON.stringify(again.body), /It may have been released when its run ended/);
    assert.equal((await api.call('DELETE', '/v1/projects/team/data-sets/agents/leases/not-a-lease', { token: OWNER })).status, 404);
    const audit = await api.db.selectFrom('audit_log').select('details').where('action', '=', 'pool_lease.release').execute();
    assert.deepEqual(audit.map((a) => (a.details as { runId: string }).runId), [holder]);
    // The run that held the row goes on and ends as usual.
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

  if (mode === 'in-process') {
    it('leases rows for flow runs in Temporal, once each, and stores the run that got none', async () => {
      const project = await api.db.selectFrom('projects').select('id').where('slug', '=', 'team').executeTakeFirstOrThrow();
      const runId = await start(['nobody.flow.yaml']);
      await finished(runId);
      await api.db.deleteFrom('run_flows').where('run_id', '=', runId).execute();
      const poolFlow = { flow: 'Pool t', id: 'test.pool.t', data: { pool: 'agents' }, steps: [] } as unknown as Flow;
      const entry: SuiteEntry = { file: 't.flow.yaml', flow: poolFlow, rows: [{ _key: 'A7', _label: 'Agent 7' }], pool: { name: 'agents', take: 2, waitMs: 100 } };
      const [ids] = await snapshotSuite(api.db, runId, [entry], 'seed-1');
      assert.equal(ids?.length, 2, 'one flow run per take');
      const [first, second] = ids as [string, string];

      const lease = await leaseFlowRunRow(api.db, first);
      assert.deepEqual(await leaseFlowRunRow(api.db, first), lease, 'asking again returns the same lease');
      assert.equal(await leaseFlowRunRow(api.db, second), undefined, 'the only row is held');
      const stored = await api.db.selectFrom('run_flows').selectAll().where('id', '=', first).executeTakeFirstOrThrow();
      assert.equal(stored.row_number, 1);
      assert.equal(stored.row_label, 'Agent 7');
      assert.equal((stored.state as { row: number }).row, 1, 'generated values use the leased row');
      assert.ok(lease && (await renewLease(api.db, lease.leaseId)));

      await failPoolWait(api.db, second);
      const suite = await storedSuite(api.db, runId, 'r', []);
      // The first flow run ran no step yet, so only the one that got no row is listed.
      const rows = (summarise(suite)['flows'] as { rows: { row: number; label: string; status: string; error?: string }[] }[])[0]?.rows ?? [];
      assert.deepEqual(rows.map((r) => [r.row, r.label, r.status]), [[0, 'Run 2 of 2: no free row in the pool "agents"', 'failed']]);
      assert.equal(rows[0]?.error, `No row of the pool "agents" came free within 100ms. Its rows are held by t.flow.yaml (run ${runId.slice(0, 8)}). Add rows to the pool, raise wait, or run fewer flows or rows at the same time.`);
      assert.match(toJUnitXml(suite), /<error message="No row of the pool/);

      await releaseLease(api.db, lease?.leaseId ?? '');
      assert.equal(await renewLease(api.db, lease?.leaseId ?? ''), false, 'a released lease is gone');
      assert.deepEqual(await api.db.selectFrom('pool_leases').selectAll().execute(), []);
    });
  }
});
