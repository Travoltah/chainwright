/**
 * Secrets from HashiCorp Vault (build plan 23.1a): a flow using ${secrets.x} runs through the API, in process and in
 * the orchestrator's workers, with the value from a key/value secret in a real Vault, which appears nowhere in the
 * database. Skipped unless CW_TEST_PG_HOST, CW_TEST_VAULT_ADDR and CW_TEST_VAULT_TOKEN (a dev server's root token)
 * are set.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { readSecretSettings, secretProviderFrom } from '@chainwright/runs';
import { sql } from 'kysely';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const VAULT_ADDR = process.env['CW_TEST_VAULT_ADDR'];
const VAULT_TOKEN = process.env['CW_TEST_VAULT_TOKEN'];
const vaultSkip = pgSkip || (VAULT_ADDR && VAULT_TOKEN ? false : 'set CW_TEST_VAULT_ADDR and CW_TEST_VAULT_TOKEN to run the Vault tests');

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

for (const mode of RUN_MODES) describe(`secrets from Vault (integration, ${mode})`, { skip: vaultSkip }, () => {
  const pin = `pin-from-vault-${randomBytes(4).toString('hex')}`;
  // A path of its own, so parallel test files and earlier runs do not meet.
  const path = `chainwright-test/${mode}-${randomBytes(4).toString('hex')}`;
  let api: TestApi;
  let server: Server;
  let root: string;

  before(async () => {
    const res = await fetch(`${VAULT_ADDR}/v1/secret/data/${path}`, {
      method: 'POST',
      headers: { 'x-vault-token': VAULT_TOKEN as string, 'content-type': 'application/json' },
      body: JSON.stringify({ data: { login_pin: pin } }),
    });
    assert.equal(res.status, 200, await res.text());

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

    root = await mkdtemp(join(tmpdir(), 'cw-api-vault-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'login.flow.yaml'), flow('login_pin'));
    await writeFile(join(root, 'flows', 'missing.flow.yaml'), flow('not_in_vault'));

    // The provider comes from the same settings a deployment uses.
    const problems: string[] = [];
    const settings = readSecretSettings({ CW_SECRETS_PROVIDER: 'vault', CW_VAULT_ADDR: VAULT_ADDR, CW_VAULT_TOKEN: VAULT_TOKEN, CW_VAULT_PATH: path }, problems);
    assert.deepEqual(problems, []);
    assert.ok(settings);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, secretProvider: secretProviderFrom(settings) });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'bank', name: 'Bank', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/bank/environments/staging', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
    if (VAULT_ADDR) await fetch(`${VAULT_ADDR}/v1/secret/metadata/${path}`, { method: 'DELETE', headers: { 'x-vault-token': VAULT_TOKEN as string } });
  });

  it('runs a flow with the value from Vault, and keeps it out of every table', async () => {
    const run = (await api.call('POST', '/v1/projects/bank/runs', { token: OWNER, body: { paths: ['login.flow.yaml'], environment: 'staging', wait: true } })).body as RunView;
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(run.status, 'passed', `the server received the PIN stored in Vault: ${JSON.stringify(detail.summary?.problems ?? detail.steps[0] ?? null)}`);
    for (const table of ['projects', 'environments', 'runs', 'run_steps', 'audit_log']) {
      const { rows } = await sql<{ text: string | null }>`select string_agg(t::text, ' ') as text from ${sql.table(table)} t`.execute(api.db);
      assert.ok(!(rows[0]?.text ?? '').includes(pin), `no secret value in ${table}`);
    }
  });

  it('says where in Vault to add a secret that is not there', async () => {
    const run = (await api.call('POST', '/v1/projects/bank/runs', { token: OWNER, body: { paths: ['missing.flow.yaml'], environment: 'staging', wait: true } })).body as RunView;
    assert.equal(run.status, 'failed');
    const detail = (await api.call('GET', `/v1/runs/${run.id}`, { token: OWNER })).body as RunDetail;
    assert.equal(detail.steps[0]?.status, 'error');
    assert.match(detail.steps[0]?.message ?? '', new RegExp(`Secret "not_in_vault" is not set\\. Add the key "not_in_vault" to the secret/${path} secret in Vault`));
  });
});
