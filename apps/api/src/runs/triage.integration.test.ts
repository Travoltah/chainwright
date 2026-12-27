/**
 * Triage by rules (build plan 12.5, ADR 0048 section 6): after a failed run finishes, each failing test is
 * classified and returned with the run. An unreachable system and a 503 are `environment`, a test that failed here
 * before and passed since is `flaky`, and anything else is not classified. A passing run is triaged with nothing to
 * say. In both executor modes. Needs Postgres (CW_TEST_PG_HOST).
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const flow = `flow: Ping the core
id: test.triage-ping
steps:
  - id: ping
    channel: api
    request: { url: "\${env.baseUrl}/ping" }
    assert: { status: 200 }
`;

for (const mode of RUN_MODES) describe(`triage by rules (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let status = 200;

  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: status === 200 }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // A port nothing listens on: opened and closed again.
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const downUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise((r) => closed.close(r));

    root = await mkdtemp(join(tmpdir(), 'cw-api-triage-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'ping.flow.yaml'), flow);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'triage', name: 'Triage', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/triage/environments/staging', { token: OWNER, body: { env: { baseUrl } } });
    await api.call('PUT', '/v1/projects/triage/environments/down', { token: OWNER, body: { env: { baseUrl: downUrl } } });
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  /** Runs the test and waits for its triage. */
  const run = async (environment: string, answer: number): Promise<RunDetail> => {
    status = answer;
    const started = (await api.call('POST', '/v1/projects/triage/runs', { token: OWNER, body: { environment, paths: ['ping.flow.yaml'], wait: true } })).body as RunView;
    const until = Date.now() + 30_000;
    for (;;) {
      const detail = (await api.call('GET', `/v1/runs/${started.id}`, { token: OWNER })).body as RunDetail;
      if (detail.triage !== null) return detail;
      if (Date.now() > until) assert.fail(`run ${started.id} was not triaged within 30 seconds`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it('triages a passing run with nothing to say', async () => {
    const passed = await run('staging', 200);
    assert.equal(passed.status, 'passed');
    assert.deepEqual(passed.triage, []);
  });

  it('leaves a product failure with no history behind it not classified', async () => {
    const failed = await run('staging', 500);
    assert.equal(failed.status, 'failed');
    assert.deepEqual(
      failed.triage?.map((t) => [t.test, t.stepId, t.category, t.source, t.summary]),
      [['ping.flow.yaml', 'ping', null, 'none', 'Not classified: no rule fits this failure.']],
    );
  });

  it('calls a failure flaky when the test failed at that step before and passed since', async () => {
    assert.equal((await run('staging', 200)).status, 'passed');
    const failed = await run('staging', 500);
    const [t] = failed.triage ?? [];
    assert.equal(t?.category, 'flaky');
    assert.equal(t?.rule, 'flaky_history');
    assert.equal(t?.confidence, 0.9);
    assert.match(t?.summary ?? '', /in its last 3 results in the staging environment, it failed here 1 time and passed 2\.$/);
  });

  it('calls an unreachable system and a 503 an environment problem, and never changes the result', async () => {
    const down = await run('down', 200);
    assert.equal(down.status, 'failed');
    const [unreachable] = down.triage ?? [];
    assert.equal(unreachable?.category, 'environment');
    assert.equal(unreachable?.rule, 'unreachable');
    assert.match(unreachable?.evidence[0] ?? '', /^fetch failed: connect ECONNREFUSED 127\.0\.0\.1:\d+$/);
    assert.equal(unreachable?.nextStep, 'Check that the down environment is up and reachable from where the tests run, then run them again.');

    const unavailable = await run('staging', 503);
    assert.equal(unavailable.status, 'failed');
    assert.deepEqual(
      unavailable.triage?.map((t) => [t.category, t.rule]),
      [['environment', 'gateway_status']],
    );
  });
});
