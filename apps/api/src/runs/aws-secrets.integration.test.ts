/**
 * Secrets from AWS Secrets Manager (build plan 23.1b): a flow using ${secrets.x} runs through the API, in process and
 * in the orchestrator's workers, with the value from a stand-in Secrets Manager that accepts only correctly signed
 * requests; the value appears nowhere in the database. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AwsSecretsManagerProvider, readSecretSettings } from '@chainwright/runs';
import { startSecretsManagerStandIn, type SecretsManagerStandIn } from '@chainwright/runs/testing';
import { sql } from 'kysely';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const flow = (secret: string): string => `flow: Uses ${secret}
id: test.${secret.replaceAll('_', '-')}
steps:
  - id: login
    channel: api
    request:
      method: POST
      url: "\${env.baseUrl}/login"
      body: { pin: "\${secrets.${secret}}" }
    assert:
      status: 200
`;

for (const mode of RUN_MODES) describe(`secrets from AWS Secrets Manager (integration, ${mode})`, { skip: pgSkip }, () => {
  const pin = `pin-from-aws-${randomBytes(4).toString('hex')}`;
  const secretId = 'teams/payments';
  let standIn: SecretsManagerStandIn;
  let api: TestApi;
  let server: Server;
  let root: string;

  before(async () => {
    standIn = await startSecretsManagerStandIn({ [secretId]: JSON.stringify({ login_pin: pin }) });

    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        res.statusCode = (JSON.parse(body || '{}') as { pin?: string }).pin === pin ? 200 : 401;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-aws-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'login.flow.yaml'), flow('login_pin'));
    await writeFile(join(root, 'flows', 'missing.flow.yaml'), flow('not_in_aws'));

    // The settings a deployment uses; the credentials are the stand-in's, given directly so the test leaves the
    // process environment alone.
    const problems: string[] = [];
    const settings = readSecretSettings({ CW_SECRETS_PROVIDER: 'aws', CW_AWS_REGION: 'eu-west-1', CW_AWS_SECRET_ID: secretId, CW_AWS_SECRETS_ENDPOINT: standIn.endpoint }, problems);
    assert.deepEqual(problems, []);
    assert.ok(settings?.provider === 'aws');
    const secretProvider = new AwsSecretsManagerProvider(settings.aws, standIn.credentials);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, secretProvider });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'bank', name: 'Bank', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/bank/environments/staging', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
    await standIn?.close();
  });

  it('runs a flow with the value from Secrets Manager, read with a signed request, and keeps it out of every table', async () => {
    standIn.requests.length = 0;
    const run = (await api.call('POST', '/v1/projects/bank/runs', { token: OWNER, body: { paths: ['login.flow.yaml'], environment: 'staging', wait: true } })).body as RunView;
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(run.status, 'passed', `the server received the PIN stored in Secrets Manager: ${JSON.stringify(detail.summary?.problems ?? detail.steps[0] ?? null)}`);
    for (const table of ['projects', 'environments', 'runs', 'run_steps', 'audit_log']) {
      const { rows } = await sql<{ text: string | null }>`select string_agg(t::text, ' ') as text from ${sql.table(table)} t`.execute(api.db);
      assert.ok(!(rows[0]?.text ?? '').includes(pin), `no secret value in ${table}`);
    }
    assert.ok(standIn.requests.length >= 1, 'the stand-in accepted a signed request');
    assert.ok(standIn.requests.every((r) => r.secretId === secretId && /\/eu-west-1\/secretsmanager\/aws4_request$/.test(r.scope)));
  });

  it('says which secret to add a missing name to', async () => {
    const run = (await api.call('POST', '/v1/projects/bank/runs', { token: OWNER, body: { paths: ['missing.flow.yaml'], environment: 'staging', wait: true } })).body as RunView;
    assert.equal(run.status, 'failed');
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(detail.steps[0]?.status, 'error');
    assert.match(detail.steps[0]?.message ?? '', /Secret "not_in_aws" is not set\. Add the key "not_in_aws" to the secret "teams\/payments" in AWS Secrets Manager \(eu-west-1\)/);
  });
});
