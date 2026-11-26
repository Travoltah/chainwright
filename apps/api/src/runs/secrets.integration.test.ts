/**
 * Secrets on the server (build plan slice 1.9): a flow using ${secrets.x} runs through the API with the value
 * from the secrets folder, and the value appears nowhere in the database or the events.
 * Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sql } from 'kysely';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const PIN = 'pin-from-the-secrets-folder-8765';

const flow = (id: string, secret: string): string => `flow: Uses ${secret}
id: ${id}
steps:
  - id: login
    channel: api
    request:
      method: POST
      url: "\${env.baseUrl}/login"
      body: { pin: "\${secrets.${secret}}" }
    assert:
      status: 200
      body.echo: "\${secrets.${secret}}"
`;

for (const mode of RUN_MODES) describe(`secrets on the server (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let secretsDir: string;

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        const pin = (JSON.parse(body || '{}') as { pin?: string }).pin;
        res.statusCode = pin === PIN ? 200 : 401;
        res.end(JSON.stringify({ echo: pin, message: `checked ${pin}` }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-secrets-'));
    secretsDir = join(root, 'secrets');
    await mkdir(join(root, 'flows'));
    await mkdir(secretsDir);
    await writeFile(join(secretsDir, 'login_pin'), `${PIN}\n`);
    await writeFile(join(root, 'flows', 'login.flow.yaml'), flow('test.login', 'login_pin'));
    await writeFile(join(root, 'flows', 'missing.flow.yaml'), flow('test.missing', 'not_in_folder'));

    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, secretsDir });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'bank', name: 'Bank', flowsPath: 'flows' } });
    // The environment does not list login_pin: secrets the flows use are found automatically.
    await api.call('PUT', '/v1/projects/bank/environments/staging', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  let runId = '';

  it('runs a flow that uses ${secrets.x} with the value from the secrets folder', async () => {
    const res = await api.call('POST', '/v1/projects/bank/runs', {
      token: OWNER,
      body: { paths: ['login.flow.yaml'], environment: 'staging', wait: true },
    });
    const run = res.body as RunView;
    runId = run.id;
    assert.equal(run.status, 'passed', 'the server received the right PIN');
  });

  it('keeps the value out of every table', async () => {
    for (const table of ['projects', 'environments', 'runs', 'run_steps', 'audit_log', 'api_tokens']) {
      const { rows } = await sql<{ text: string | null }>`select string_agg(t::text, ' ') as text from ${sql.table(table)} t`.execute(api.db);
      assert.ok(!(rows[0]?.text ?? '').includes(PIN), `no secret value in ${table}`);
    }
    const steps = (await api.call('GET', `/v1/runs/${runId}`, { token: OWNER })).body as RunDetail;
    assert.match(JSON.stringify(steps.steps), /••••/, 'the value is masked in the stored evidence');
  });

  it('keeps the value out of the events and the JUnit report', async () => {
    const events = await fetch(`${api.base}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${OWNER}` } });
    const text = await events.text();
    assert.match(text, /event: run:finished/);
    assert.ok(!text.includes(PIN));
    const junit = await api.call('GET', `/v1/runs/${runId}/junit`, { token: OWNER });
    assert.ok(!(junit.body as string).includes(PIN));
  });

  it('says how to add a secret that is not in the folder', async () => {
    const run = (await api.call('POST', '/v1/projects/bank/runs', { token: OWNER, body: { paths: ['missing.flow.yaml'], environment: 'staging', wait: true } }))
      .body as RunView;
    assert.equal(run.status, 'failed');
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(detail.steps[0]?.status, 'error');
    assert.match(detail.steps[0]?.message ?? '', /Secret "not_in_folder" is not set\. Add a file named "not_in_folder" .* to the secrets folder/);
  });
});

for (const mode of RUN_MODES) describe(`secrets without a secrets folder (integration, ${mode})`, { skip: pgSkip }, () => {
  it('explains that CW_SECRETS_DIR is not set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cw-api-nosecrets-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'login.flow.yaml'), flow('test.login', 'login_pin'));
    const api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    try {
      await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'bank', name: 'Bank', flowsPath: 'flows' } });
      await api.call('PUT', '/v1/projects/bank/environments/staging', { token: OWNER, body: { env: { baseUrl: 'http://127.0.0.1:1' } } });
      const run = (await api.call('POST', '/v1/projects/bank/runs', { token: OWNER, body: { environment: 'staging', wait: true } })).body as RunView;
      const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
      assert.match(detail.steps[0]?.message ?? '', /This (API|worker) has no secrets folder\. Set CW_SECRETS_DIR/);
    } finally {
      await api.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
