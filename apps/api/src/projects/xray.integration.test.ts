/**
 * Xray results (build plan 15.3b, ADR 0055), against an Xray stand-in and a real Postgres: linking checks the API key
 * and the project; a finished run imports one test execution with a result for each test mapped to an Xray test (by
 * `requirement: Xray:PAY-..` or the link's `cases`), linking back to the run. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeXray, type FakeXray, type FakeXrayExecution } from '@chainwright/xray/testing';
import type { ErrorBody } from '../errors.js';
import type { RunDetail } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

describe('Xray results (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let xray: FakeXray;
  let target: Server;
  let root = '';

  const call = (method: string, path: string, body?: unknown) => api.call(method, path, { token: OWNER, ...(body === undefined ? {} : { body }) });
  const run = async (): Promise<string> => {
    const res = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { id: string }).id;
  };
  /** Waits until Xray has `count` test executions, then a little longer. */
  const executions = async (count: number): Promise<FakeXrayExecution[]> => {
    const until = Date.now() + 15_000;
    while (xray.executions().length < count) {
      if (Date.now() > until) assert.fail(`Xray has ${xray.executions().length} test executions, not ${count}; calls: ${xray.calls.slice(-6).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    return xray.executions();
  };

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/balance' ? 500 : 200).end('{}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    xray = await startFakeXray({ projects: { PAY: ['PAY-1', 'PAY-2'] } });
    root = await mkdtemp(join(tmpdir(), 'cw-xray-it-'));
    await mkdir(join(root, 'flows', 'smoke'), { recursive: true });
    const flow = (name: string, id: string, path: string, requirement?: string) =>
      `flow: ${name}\nid: ${id}\n${requirement ? `requirement: ${requirement}\n` : ''}steps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "${url}/${path}" }\n    assert: { status: 200 }\n`;
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), flow('Agent cash-out', 'xr.cash-out', 'cash-out', 'Xray:PAY-1'));
    await writeFile(join(root, 'flows', 'smoke', 'balance.flow.yaml'), flow('Balance', 'xr.balance', 'balance'));
    await writeFile(join(root, 'flows', 'smoke', 'other.flow.yaml'), flow('Not in Xray', 'xr.other', 'other', 'PAY-2'));
    await mkdir(join(root, 'secrets'));
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets'), studioUrl: 'https://studio.example' });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await xray?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('links a project once its API key and project check out', async () => {
    const link = { apiUrl: xray.apiUrl, projectKey: 'PAY', jiraSite: 'https://acme.atlassian.net', cases: { 'xr.balance': 'pay-2' } };
    const missing = await call('PUT', '/v1/projects/payments/xray', link);
    assert.equal(missing.status, 409);
    assert.match((missing.body as ErrorBody).error.message, /The secret "xray_client_id" with the Xray API key's client id is not set\./);

    await writeFile(join(root, 'secrets', 'xray_client_id'), `${xray.clientId}\n`);
    await writeFile(join(root, 'secrets', 'xray_client_secret'), 'not-the-secret');
    const wrongKey = await call('PUT', '/v1/projects/payments/xray', link);
    assert.equal((wrongKey.body as ErrorBody).error.code, 'xray_auth');
    await writeFile(join(root, 'secrets', 'xray_client_secret'), `${xray.clientSecret}\n`);
    const badCase = await call('PUT', '/v1/projects/payments/xray', { ...link, cases: { 'xr.balance': 'PAY-T2' } });
    assert.equal(badCase.status, 400);
    assert.match((badCase.body as ErrorBody).error.message, /Xray tests are written as their Jira issue key, such as PAY-12/);
    const badUrl = await call('PUT', '/v1/projects/payments/xray', { ...link, apiUrl: 'http://xray.example/api/v2' });
    assert.equal(badUrl.status, 400);
    const noProject = await call('PUT', '/v1/projects/payments/xray', { ...link, projectKey: 'NOPE' });
    assert.equal((noProject.body as ErrorBody).error.code, 'xray_not_found');

    const set = await call('PUT', '/v1/projects/payments/xray', link);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual({ ...(set.body as Record<string, unknown>), since: undefined }, { apiUrl: xray.apiUrl, clientIdSecret: 'xray_client_id', clientSecretSecret: 'xray_client_secret', projectKey: 'PAY', jiraSite: 'https://acme.atlassian.net', cases: { 'xr.balance': 'PAY-2' }, since: undefined });
  });

  it('imports a run as one test execution: a result per mapped test, linking back to the run (the 15.3b done-when)', async () => {
    const runId = await run();
    const [execution] = await executions(1);
    assert.deepEqual(execution?.tests.map((t) => [t.testKey, t.status]), [['PAY-2', 'FAILED'], ['PAY-1', 'PASSED']], 'only the mapped tests, in run order; a bare PAY-2 requirement is not taken');
    const link = `https://studio.example/projects/payments/runs/${runId}`;
    assert.ok(execution?.description.includes(`Open the run in Chainwright: ${link}`), execution?.description);
    assert.match(execution?.tests[0]?.comment ?? '', /^Failed in Chainwright at "The service answers": /);
    assert.ok(execution?.tests[1]?.comment.includes(link), 'each result links back too');

    const detail = (await call('GET', `/v1/runs/${runId}`)).body as RunDetail;
    assert.equal(detail.xray?.state, 'sent');
    assert.equal(detail.xray?.executionKey, execution?.key);
    assert.equal(detail.xray?.url, `https://acme.atlassian.net/browse/${execution?.key}`);
    assert.equal(detail.zephyr, null, 'Zephyr Scale is not linked');
    assert.equal(xray.executions().length, 1, 'sent once');
  });

  it('sends nothing for a run with no mapped test, and nothing once unlinked', async () => {
    assert.equal((await call('PUT', '/v1/projects/payments/xray', { apiUrl: xray.apiUrl, projectKey: 'PAY' })).status, 200);
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), 'flow: Agent cash-out\nid: xr.cash-out\nsteps:\n  - id: call\n    channel: api\n    request: { url: "http://127.0.0.1:1" }\n');
    const quiet = await run();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(xray.executions().length, 1);
    assert.equal(((await call('GET', `/v1/runs/${quiet}`)).body as RunDetail).xray, null);
    assert.equal((await call('DELETE', '/v1/projects/payments/xray')).status, 204);
    assert.equal((await call('GET', '/v1/projects/payments/xray')).status, 404);
  });
});
