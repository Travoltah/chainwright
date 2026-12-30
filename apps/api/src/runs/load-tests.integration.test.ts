/**
 * Load tests through the API (build plan 20.3a, ADR 0063): a flow with a `perf` step runs in both executor modes
 * (in the API process, and on the orchestrator's perf queue), and the run keeps the load test summary and the
 * requests over time inline, for the run page. Environments take a perf: section but not perf.k6, which is the
 * worker's own setting. Needs Postgres (CW_TEST_PG_HOST) and k6 on the PATH (CI installs it).
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PERF_RESULTS_TYPE, PERF_SUMMARY_TYPE, type LoadTestResults } from '@chainwright/engine';
import { k6Installed } from '@chainwright/engine/testing';
import { pgEnabled, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const loadFlow = `flow: Balance under load
id: test.load
steps:
  - id: balance
    channel: api
    request: { url: "\${env.target}/balance" }
    assert: { status: 200 }
  - id: load
    channel: perf
    request: { from: balance }
    profile: { users: 2, duration: 3s, thresholds: { p95: 2s, errors: 1% } }
`;

const skip = !pgEnabled ? 'set CW_TEST_PG_HOST to run' : !k6Installed() ? 'k6 is not installed (CI installs it)' : false;

interface StepEvidence {
  kind: string;
  label: string;
  content: string;
  contentType?: string;
}

for (const mode of RUN_MODES) describe(`load tests (integration, ${mode})`, { skip }, () => {
  let api: TestApi;
  let target: Server;
  let root: string;
  let requests = 0;

  before(async () => {
    target = createServer((_req, res) => {
      requests++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"balance":100}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    root = await mkdtemp(join(tmpdir(), 'cw-api-load-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'load.flow.yaml'), loadFlow);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'load', name: 'Load', flowsPath: 'flows' } });
    const saved = await api.call('PUT', '/v1/projects/load/environments/staging', { token: OWNER, body: { env: { target: url }, perf: { hosts: ['127.0.0.1'], maxUsers: 5 } } });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
  });

  after(async () => {
    await api?.close();
    target?.closeAllConnections();
    await new Promise((r) => target?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('runs the load test and keeps its summary and requests over time with the run', async () => {
    const before = requests;
    const run = (await api.call('POST', '/v1/projects/load/runs', { token: OWNER, body: { environment: 'staging', wait: true } })).body as RunView;
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(detail.status, 'passed', JSON.stringify(detail.steps.map((s) => s.message)));
    assert.ok(requests - before > 10, `the load test sent its requests (${requests - before})`);
    const load = detail.steps.find((s) => s.stepId === 'load');
    const evidence = (load?.evidence ?? []) as StepEvidence[];
    const summary = evidence.find((e) => e.contentType === PERF_SUMMARY_TYPE);
    assert.match(summary?.content ?? '', /^\d+ requests from 2 users in .+\nResponse times: .+\n✓ p95 2s\n✓ errors 1%$/);
    const { result, series } = JSON.parse(evidence.find((e) => e.contentType === PERF_RESULTS_TYPE)?.content ?? '{}') as LoadTestResults;
    assert.ok(series.length >= 1, 'requests over time');
    assert.equal(series.reduce((n, b) => n + b.requests, 0), result.requests);
  });

  it('refuses perf.k6 in an environment, and checks the perf: section like --env-file', async () => {
    const k6 = await api.call('PUT', '/v1/projects/load/environments/bad', { token: OWNER, body: { perf: { hosts: ['127.0.0.1'], k6: '/tmp/anything' } } });
    assert.equal(k6.status, 400);
    assert.match(JSON.stringify(k6.body), /perf\.k6 is not set in an environment here/);
    const hosts = await api.call('PUT', '/v1/projects/load/environments/bad', { token: OWNER, body: { perf: { hosts: [] } } });
    assert.equal(hosts.status, 400);
    assert.match(JSON.stringify(hosts.body), /perf\.hosts: List at least one host/);
  });
});
