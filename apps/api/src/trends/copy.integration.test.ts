/**
 * Copying finished runs to ClickHouse (build plan 21.1, ADR 0064): runs through the API, in both executor modes, appear
 * in ClickHouse's runs, tests and steps tables (and load test slices in load_slices, where k6 is installed). While
 * ClickHouse is down nothing is lost: the run is copied when it answers again. A run copied twice replaces its rows.
 * Needs Postgres (CW_TEST_PG_HOST) and ClickHouse (CW_TEST_CH_HOST).
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { k6Installed } from '@chainwright/engine/testing';
import type { ClickHouseSettings } from '../config.js';
import { chSkip, RUN_MODES, startTestApi, testClickHouse, type TestApi } from '../test-support.js';
import type { RunView } from '../runs/runs.controller.js';
import { ClickHouse } from './clickhouse.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const ping = `flow: Ping the core
id: trends.ping
steps:
  - id: ping
    channel: api
    request: { url: "\${env.baseUrl}/ping" }
    assert: { status: 200 }
  - id: again
    channel: api
    request: { url: "\${env.baseUrl}/ping" }
`;

const broken = `flow: Expects a created
id: trends.broken
steps:
  - id: create
    channel: api
    request: { url: "\${env.baseUrl}/ping" }
    assert: { status: 201 }
`;

const load = `flow: Ping under load
id: trends.load
steps:
  - id: load
    channel: perf
    request: { url: "\${env.baseUrl}/ping" }
    profile: { users: 2, duration: 6s }
`;

const hasK6 = k6Installed();

for (const mode of RUN_MODES) describe(`copying finished runs to ClickHouse (integration, ${mode})`, { skip: chSkip }, () => {
  let api: TestApi;
  let target: Server;
  let proxy: Server;
  let root: string;
  let settings: ClickHouseSettings;
  let clickhouse: ClickHouse;
  /** While true, the stand-in in front of ClickHouse answers 503, as ClickHouse does while it starts. */
  let down = false;

  before(async () => {
    target = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;

    settings = await testClickHouse();
    clickhouse = new ClickHouse(settings);
    proxy = createServer((req, res) => {
      if (down) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('Service Unavailable (the test turned ClickHouse off)');
        return;
      }
      const upstream = request({ host: settings.host, port: settings.port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on('error', () => res.writeHead(502).end());
      req.pipe(upstream);
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));

    root = await mkdtemp(join(tmpdir(), 'cw-api-trends-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'ping.flow.yaml'), ping);
    await writeFile(join(root, 'flows', 'broken.flow.yaml'), broken);
    await writeFile(join(root, 'flows', 'load.flow.yaml'), load);
    api = await startTestApi({
      executor: mode,
      bootstrapToken: OWNER,
      flowsRoot: root,
      clickhouse: { ...settings, host: '127.0.0.1', port: (proxy.address() as AddressInfo).port },
    });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'trends', name: 'Trends', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/trends/environments/staging', { token: OWNER, body: { env: { baseUrl }, perf: { hosts: ['127.0.0.1'], maxUsers: 5 } } });
  });

  after(async () => {
    await api?.close();
    for (const server of [target, proxy]) {
      server?.closeAllConnections();
      await new Promise((r) => server?.close(r));
    }
    if (settings) await new ClickHouse({ ...settings, database: 'default' }).command(`DROP DATABASE IF EXISTS ${settings.database}`).catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true });
  });

  const run = async (paths: string[]): Promise<RunView> =>
    (await api.call('POST', '/v1/projects/trends/runs', { token: OWNER, body: { environment: 'staging', paths, wait: true } })).body as RunView;

  /** Waits until the run's row is in ClickHouse (and, with `copiedAfter`, written again since then). */
  const copied = async (runId: string, copiedAfter?: string): Promise<Record<string, unknown>> => {
    const until = Date.now() + 30_000;
    for (;;) {
      const [row] = await clickhouse.query<Record<string, unknown>>(`SELECT * FROM runs FINAL WHERE run_id = '${runId}'`).catch(() => []);
      if (row && (copiedAfter === undefined || String(row['copied_at']) > copiedAfter)) return row;
      if (Date.now() > until) assert.fail(`run ${runId} was not copied to ClickHouse within 30 seconds`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };

  it('copies a finished run with its tests and steps', async () => {
    const started = await run(['ping.flow.yaml', 'broken.flow.yaml']);
    assert.equal(started.status, 'failed');
    const row = await copied(started.id);
    assert.equal(row['project'], 'trends');
    assert.equal(row['environment'], 'staging');
    assert.equal(row['trigger'], 'api');
    assert.equal(row['status'], 'failed');
    assert.equal(row['commit'], '', 'a project reading a plain folder has no commit');
    assert.deepEqual([row['tests'], row['steps'], row['failed_steps']], [2, 3, 1]);

    const tests = await clickhouse.query<{ test: string; status: string; steps: number }>(`SELECT test, status, steps FROM tests FINAL WHERE run_id = '${started.id}' ORDER BY test`);
    assert.deepEqual(tests, [
      { test: 'broken.flow.yaml', status: 'failed', steps: 1 },
      { test: 'ping.flow.yaml', status: 'passed', steps: 2 },
    ]);
    const steps = await clickhouse.query<{ test: string; step_id: string; channel: string; status: string; position: number }>(
      `SELECT test, step_id, channel, status, position FROM steps FINAL WHERE run_id = '${started.id}' ORDER BY position`,
    );
    assert.deepEqual(
      steps.map((s) => `${s.test} ${s.step_id} ${s.channel} ${s.status}`),
      ['broken.flow.yaml create api failed', 'ping.flow.yaml ping api passed', 'ping.flow.yaml again api passed'],
    );
    // The copier marks the run just after ClickHouse has the rows, so wait for the mark.
    const markedBy = Date.now() + 10_000;
    let marked = await api.db.selectFrom('runs').select(['trends_at', 'trends_failures']).where('id', '=', started.id).executeTakeFirstOrThrow();
    while (!marked.trends_at && Date.now() < markedBy) {
      await new Promise((r) => setTimeout(r, 100));
      marked = await api.db.selectFrom('runs').select(['trends_at', 'trends_failures']).where('id', '=', started.id).executeTakeFirstOrThrow();
    }
    assert.ok(marked.trends_at, 'the run is marked copied in Postgres');
    assert.equal(marked.trends_failures, 0);
  });

  it('copies runs that finished while ClickHouse was down once it answers again', async () => {
    down = true;
    const started = await run(['ping.flow.yaml']);
    assert.equal(started.status, 'passed');
    await new Promise((r) => setTimeout(r, 1_500));
    const waiting = await api.db.selectFrom('runs').select(['trends_at', 'trends_failures']).where('id', '=', started.id).executeTakeFirstOrThrow();
    assert.equal(waiting.trends_at, null, 'not marked while ClickHouse is down');
    assert.equal(waiting.trends_failures, 0, 'ClickHouse being down does not count against the run');
    down = false;
    const row = await copied(started.id);
    assert.equal(row['status'], 'passed');
  });

  it('replaces the rows of a run copied again, with what Postgres says now', async () => {
    const started = await run(['ping.flow.yaml']);
    const first = await copied(started.id);
    await api.db.updateTable('runs').set({ trends_at: null, commit: '0123abc' }).where('id', '=', started.id).execute();
    const again = await copied(started.id, String(first['copied_at']));
    assert.equal(again['commit'], '0123abc');
    const [counts] = await clickhouse.query<{ runs: number; steps: number }>(
      `SELECT (SELECT count() FROM runs FINAL WHERE run_id = '${started.id}') AS runs, (SELECT count() FROM steps FINAL WHERE run_id = '${started.id}') AS steps`,
    );
    assert.deepEqual(counts, { runs: 1, steps: 2 }, 'one copy of each row');
    const [step] = await clickhouse.query<{ commit: string }>(`SELECT commit FROM steps FINAL WHERE run_id = '${started.id}' AND position = 1`);
    assert.equal(step?.commit, '0123abc');
  });

  it('copies a load test step as 5-second slices', { skip: hasK6 ? false : 'k6 is not installed' }, async () => {
    const started = await run(['load.flow.yaml']);
    assert.equal(started.status, 'passed');
    await copied(started.id);
    const slices = await clickhouse.query<{ at: number; requests: number; p95: number }>(`SELECT at, requests, p95 FROM load_slices FINAL WHERE run_id = '${started.id}' ORDER BY at`);
    assert.ok(slices.length >= 2, `two or more slices, got ${slices.length}`);
    assert.deepEqual(slices.map((s) => s.at), slices.map((_, i) => i * 5));
    assert.ok(slices.every((s) => s.requests > 0 && s.p95 > 0));
  });
});
