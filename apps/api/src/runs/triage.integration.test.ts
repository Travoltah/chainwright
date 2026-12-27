/**
 * Triage by rules (build plan 12.5, ADR 0048 section 6): after a failed run finishes, each failing test is
 * classified and returned with the run. An unreachable system and a 503 are `environment`, a test that failed here
 * before and passed since is `flaky`, and anything else is not classified. A passing run is triaged with nothing to
 * say. In both executor modes. Needs Postgres (CW_TEST_PG_HOST).
 *
 * Triage by model (12.5b): through a stand-in LLM gateway, a failure no rule fits is classified by the model's
 * answer, failures with the same step and message share one call, and a run makes at most ten.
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
const GATEWAY_TOKEN = 'gateway-token-for-tests-only-0123';
process.env['CW_GATEWAY_TOKEN'] = GATEWAY_TOKEN;

/** The answer the stand-in gateway gives for every triage call: the shape the triage route's schema asks for. */
const ANSWER = {
  category: 'product_bug',
  confidence: 0.8,
  summary: 'The core answered 500 to a ping that passed before, so the product broke.',
  evidence: ['status: expected 200, got 500'],
  next_step: 'Look at the core service logs for the failing request.',
};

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

for (const mode of RUN_MODES) describe(`triage by model (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let gateway: Server;
  let root: string;
  const asked: { task: string; project: string | undefined; input: { test: string; step: { id: string } } }[] = [];

  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(req.url === '/ping' ? 500 : 404, { 'content-type': 'application/json' });
      res.end('{"ok":false}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // A stand-in LLM gateway with POST /v1/complete, the way the real one answers.
    gateway = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        if (req.url !== '/v1/complete' || req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end('{"error":{"code":"auth","message":"no"}}');
        }
        const request = JSON.parse(body) as { task: string; messages: { content: string }[] };
        asked.push({ task: request.task, project: req.headers['x-chainwright-project'] as string | undefined, input: JSON.parse(request.messages[0]?.content ?? '{}') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: JSON.stringify(ANSWER), stop: 'end', provider: 'stand-in', model: 'stand-in-triage', usage: { inputTokens: 100, outputTokens: 50 } }));
      });
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-triage-model-'));
    await mkdir(join(root, 'flows', 'many'), { recursive: true });
    await writeFile(join(root, 'flows', 'ping.flow.yaml'), flow);
    // Twelve tests that fail differently, and two that fail the same way as each other.
    for (let i = 1; i <= 12; i++) await writeFile(join(root, 'flows', 'many', `t${i}.flow.yaml`), flow.replace('test.triage-ping', `test.many-${i}`).replace('id: ping', `id: ping_${i}`));
    for (const twin of ['a', 'b']) await writeFile(join(root, 'flows', `twin-${twin}.flow.yaml`), flow.replace('test.triage-ping', `test.twin-${twin}`));
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, gatewayUrl });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'triage-model', name: 'Triage model', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/triage-model/environments/staging', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    for (const s of [server, gateway]) {
      s?.closeAllConnections();
      await new Promise((r) => s?.close(r));
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  const triaged = async (paths: string[]): Promise<RunDetail> => {
    const started = (await api.call('POST', '/v1/projects/triage-model/runs', { token: OWNER, body: { environment: 'staging', paths, wait: true } })).body as RunView;
    const until = Date.now() + 30_000;
    for (;;) {
      const detail = (await api.call('GET', `/v1/runs/${started.id}`, { token: OWNER })).body as RunDetail;
      if (detail.triage !== null) return detail;
      if (Date.now() > until) assert.fail(`run ${started.id} was not triaged within 30 seconds`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it("classifies a failure no rule fits by the model's answer, through the gateway's triage route", async () => {
    asked.length = 0;
    const run = await triaged(['ping.flow.yaml']);
    assert.equal(run.status, 'failed', 'triage never changes the result');
    assert.deepEqual(
      run.triage?.map((t) => [t.test, t.category, t.confidence, t.source, t.rule, t.summary, t.nextStep]),
      [['ping.flow.yaml', 'product_bug', 0.8, 'model', null, ANSWER.summary, ANSWER.next_step]],
    );
    assert.deepEqual(asked.map((a) => [a.task, a.project, a.input.test, a.input.step.id]), [['triage', 'triage-model', 'ping.flow.yaml', 'ping']]);
  });

  it('asks once for failures with the same step and message, and at most ten times for a run', async () => {
    asked.length = 0;
    const twins = await triaged(['twin-a.flow.yaml', 'twin-b.flow.yaml']);
    assert.deepEqual(twins.triage?.map((t) => [t.test, t.category]), [['twin-a.flow.yaml', 'product_bug'], ['twin-b.flow.yaml', 'product_bug']]);
    assert.equal(asked.length, 1, 'one call for the same step and message');

    asked.length = 0;
    const many = await triaged(['many']);
    assert.equal(many.triage?.length, 12);
    assert.equal(asked.length, 10);
    const limited = many.triage?.filter((t) => t.category === null) ?? [];
    assert.equal(limited.length, 2);
    for (const t of limited) assert.equal(t.summary, 'Not classified: the run reached its limit of 10 triage calls to the model.');
  });
});
