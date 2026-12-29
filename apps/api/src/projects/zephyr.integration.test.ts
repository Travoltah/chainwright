/**
 * Zephyr Scale results (build plan 15.3, ADR 0054), against a Zephyr Scale stand-in and a real Postgres: linking
 * checks the token and the project; a finished run adds one test cycle with an execution for each test mapped to a
 * test case (by `requirement: Zephyr:PAY-T..` or the link's `cases`), linking back to the run. Skipped unless
 * CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeZephyr, type FakeZephyr, type FakeZephyrCycle } from '@chainwright/zephyr/testing';
import type { ErrorBody } from '../errors.js';
import type { RunDetail } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

describe('Zephyr Scale results (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let zephyr: FakeZephyr;
  let target: Server;
  let root = '';

  const call = (method: string, path: string, body?: unknown) => api.call(method, path, { token: OWNER, ...(body === undefined ? {} : { body }) });
  const run = async (): Promise<string> => {
    const res = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { id: string }).id;
  };
  /** Waits until Zephyr Scale has `count` cycles and the last has `executions` executions, then a little longer. */
  const cycles = async (count: number, executions: number): Promise<FakeZephyrCycle[]> => {
    const until = Date.now() + 15_000;
    while (zephyr.cycles().length < count || (zephyr.cycles().at(-1)?.executions.length ?? 0) < executions) {
      if (Date.now() > until) assert.fail(`Zephyr Scale has ${zephyr.cycles().length} cycles, not ${count}; calls: ${zephyr.calls.slice(-6).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    return zephyr.cycles();
  };

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/balance' ? 500 : 200).end('{}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    zephyr = await startFakeZephyr({ projects: { PAY: ['PAY-T1', 'PAY-T2'] } });
    root = await mkdtemp(join(tmpdir(), 'cw-zephyr-it-'));
    await mkdir(join(root, 'flows', 'smoke'), { recursive: true });
    const flow = (name: string, id: string, path: string, requirement?: string) =>
      `flow: ${name}\nid: ${id}\n${requirement ? `requirement: ${requirement}\n` : ''}steps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "${url}/${path}" }\n    assert: { status: 200 }\n`;
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), flow('Agent cash-out', 'zs.cash-out', 'cash-out', 'Zephyr:PAY-T1'));
    await writeFile(join(root, 'flows', 'smoke', 'balance.flow.yaml'), flow('Balance', 'zs.balance', 'balance'));
    await writeFile(join(root, 'flows', 'smoke', 'other.flow.yaml'), flow('Not in Zephyr', 'zs.other', 'other', 'JIRA:PAY-412'));
    await mkdir(join(root, 'secrets'));
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets'), studioUrl: 'https://studio.example' });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await zephyr?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('links a project once its token and project check out', async () => {
    const link = { apiUrl: zephyr.apiUrl, projectKey: 'PAY', jiraSite: 'https://acme.atlassian.net', cases: { 'zs.balance': 'pay-t2' } };
    const missing = await call('PUT', '/v1/projects/payments/zephyr', link);
    assert.equal(missing.status, 409);
    assert.match((missing.body as ErrorBody).error.message, /The secret "zephyr_api_token" with the Zephyr Scale API access token is not set\./);

    await writeFile(join(root, 'secrets', 'zephyr_api_token'), `${zephyr.token}\n`);
    const badCase = await call('PUT', '/v1/projects/payments/zephyr', { ...link, cases: { 'zs.balance': 'PAY-12' } });
    assert.equal(badCase.status, 400);
    assert.match((badCase.body as ErrorBody).error.message, /test cases are written as the project key, -T and a number, such as PAY-T12/);
    const badUrl = await call('PUT', '/v1/projects/payments/zephyr', { ...link, apiUrl: 'http://zephyr.example/v2' });
    assert.equal(badUrl.status, 400);
    const noProject = await call('PUT', '/v1/projects/payments/zephyr', { ...link, projectKey: 'NOPE' });
    assert.equal((noProject.body as ErrorBody).error.code, 'zephyr_not_found');

    const set = await call('PUT', '/v1/projects/payments/zephyr', link);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual({ ...(set.body as Record<string, unknown>), since: undefined }, { apiUrl: zephyr.apiUrl, tokenSecret: 'zephyr_api_token', projectKey: 'PAY', jiraSite: 'https://acme.atlassian.net', cases: { 'zs.balance': 'PAY-T2' }, since: undefined });
  });

  it('sends a run to one test cycle: an execution per mapped test, linking back to the run (the 15.3 done-when)', async () => {
    const runId = await run();
    const [cycle] = await cycles(1, 2);
    assert.deepEqual(cycle?.executions.map((e) => [e.testCaseKey, e.statusName]), [['PAY-T2', 'Fail'], ['PAY-T1', 'Pass']], 'only the mapped tests, in run order');
    const link = `https://studio.example/projects/payments/runs/${runId}`;
    assert.ok(cycle?.description.includes(`<a href="${link}">Open the run in Chainwright</a>`), cycle?.description);
    assert.match(cycle?.executions[0]?.comment ?? '', /^Failed in Chainwright at "The service answers": /);
    assert.ok(cycle?.executions[1]?.comment.includes(link), 'each execution links back too');

    const detail = (await call('GET', `/v1/runs/${runId}`)).body as RunDetail;
    assert.equal(detail.zephyr?.state, 'sent');
    assert.equal(detail.zephyr?.cycleKey, cycle?.key);
    assert.match(detail.zephyr?.url ?? '', new RegExp(`^https://acme\\.atlassian\\.net/projects/PAY\\?.*#!/testCycle/${cycle?.key}$`));
    assert.equal(detail.testRail, null, 'TestRail is not linked');
    assert.equal(zephyr.cycles().length, 1, 'sent once');
  });

  it('sends nothing for a run with no mapped test, and nothing once unlinked', async () => {
    assert.equal((await call('PUT', '/v1/projects/payments/zephyr', { apiUrl: zephyr.apiUrl, projectKey: 'PAY' })).status, 200);
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), 'flow: Agent cash-out\nid: zs.cash-out\nsteps:\n  - id: call\n    channel: api\n    request: { url: "http://127.0.0.1:1" }\n');
    const quiet = await run();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(zephyr.cycles().length, 1);
    assert.equal(((await call('GET', `/v1/runs/${quiet}`)).body as RunDetail).zephyr, null);
    assert.equal((await call('DELETE', '/v1/projects/payments/zephyr')).status, 204);
    assert.equal((await call('GET', '/v1/projects/payments/zephyr')).status, 404);
  });
});
