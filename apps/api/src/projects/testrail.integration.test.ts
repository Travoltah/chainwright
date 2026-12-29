/**
 * TestRail results (build plan 15.2, ADR 0053), against a TestRail stand-in and a real Postgres: linking checks the
 * key, the project and the suite; a finished run adds one test run with a result for each test mapped to a case (by
 * `requirement: TestRail:C..` or the link's `cases`), linking back to the run. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeTestRail, type FakeTestRail, type FakeTestRailRun } from '@chainwright/testrail/testing';
import type { ErrorBody } from '../errors.js';
import type { RunDetail } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

describe('TestRail results (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let testrail: FakeTestRail;
  let target: Server;
  let root = '';

  const call = (method: string, path: string, body?: unknown) => api.call(method, path, { token: OWNER, ...(body === undefined ? {} : { body }) });
  const run = async (): Promise<string> => {
    const res = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { id: string }).id;
  };
  /** Waits until TestRail has `count` test runs and the last has results, then a little longer, so a second send would show. */
  const runs = async (count: number): Promise<FakeTestRailRun[]> => {
    const until = Date.now() + 15_000;
    while (testrail.runs().length < count || (testrail.runs().at(-1)?.results.length ?? 0) === 0) {
      if (Date.now() > until) assert.fail(`TestRail has ${testrail.runs().length} test runs, not ${count}; calls: ${testrail.calls.slice(-6).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    return testrail.runs();
  };

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/balance' ? 500 : 200).end('{}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    testrail = await startFakeTestRail({ projects: { 1: { name: 'Payments', suites: { 1: [101, 102, 103] } }, 2: { name: 'Big', suites: { 5: [501], 6: [601] } } } });
    root = await mkdtemp(join(tmpdir(), 'cw-testrail-it-'));
    await mkdir(join(root, 'flows', 'smoke'), { recursive: true });
    const flow = (name: string, id: string, path: string, requirement?: string) =>
      `flow: ${name}\nid: ${id}\n${requirement ? `requirement: ${requirement}\n` : ''}steps:\n  - id: call\n    name: The service answers\n    channel: api\n    request: { url: "${url}/${path}" }\n    assert: { status: 200 }\n`;
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), flow('Agent cash-out', 'tr.cash-out', 'cash-out', 'TestRail:C101'));
    await writeFile(join(root, 'flows', 'smoke', 'balance.flow.yaml'), flow('Balance', 'tr.balance', 'balance'));
    await writeFile(join(root, 'flows', 'smoke', 'other.flow.yaml'), flow('Not in TestRail', 'tr.other', 'other', 'JIRA:PAY-412'));
    await mkdir(join(root, 'secrets'));
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets'), studioUrl: 'https://studio.example' });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await testrail?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('links a TestRail project once its key, project and suite check out', async () => {
    const link = { site: testrail.site, email: testrail.email, projectId: 1, cases: { 'tr.balance': 'C102' } };
    const missing = await call('PUT', '/v1/projects/payments/testrail', link);
    assert.equal(missing.status, 409);
    assert.match((missing.body as ErrorBody).error.message, /The secret "testrail_api_key" with the TestRail API key is not set\./);

    await writeFile(join(root, 'secrets', 'testrail_api_key'), `${testrail.key}\n`);
    const badCase = await call('PUT', '/v1/projects/payments/testrail', { ...link, cases: { 'tr.balance': 'PAY-1' } });
    assert.equal(badCase.status, 400);
    assert.match((badCase.body as ErrorBody).error.message, /cases\.tr\.balance: "PAY-1" is not a TestRail case id\. Write it as C12 or 12\.$/);
    const noProject = await call('PUT', '/v1/projects/payments/testrail', { ...link, projectId: 9 });
    assert.equal((noProject.body as ErrorBody).error.code, 'testrail_not_found');
    const needsSuite = await call('PUT', '/v1/projects/payments/testrail', { ...link, projectId: 2 });
    assert.match((needsSuite.body as ErrorBody).error.message, /keeps its cases in several suites\. Say which with suiteId/);
    const otherSuite = await call('PUT', '/v1/projects/payments/testrail', { ...link, suiteId: 5 });
    assert.match((otherSuite.body as ErrorBody).error.message, /Suite 5 belongs to another TestRail project/);
    const wrongKey = await call('PUT', '/v1/projects/payments/testrail', { ...link, email: 'someone@acme.example' });
    assert.equal((wrongKey.body as ErrorBody).error.code, 'testrail_auth');

    const set = await call('PUT', '/v1/projects/payments/testrail', link);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual({ ...(set.body as Record<string, unknown>), since: undefined }, { site: testrail.site, email: testrail.email, keySecret: 'testrail_api_key', projectId: 1, suiteId: null, cases: { 'tr.balance': 102 }, since: undefined });
  });

  it('sends a run to one TestRail test run: a result per mapped test, linking back to the run (the 15.2 done-when)', async () => {
    const runId = await run();
    const [sent] = await runs(1);
    assert.deepEqual(sent?.caseIds, [102, 101], 'only the mapped tests, in run order');
    assert.match(sent?.name ?? '', /^Chainwright: payments, \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    const link = `https://studio.example/projects/payments/runs/${runId}`;
    assert.ok(sent?.description.includes(`[Open the run in Chainwright](${link})`), sent?.description);
    assert.match(sent?.description ?? '', /1 of 2 tests passed\./);
    const byCase = new Map(sent?.results.map((r) => [r.caseId, r]));
    assert.equal(byCase.get(101)?.statusId, 1);
    assert.equal(byCase.get(102)?.statusId, 5);
    assert.match(byCase.get(102)?.comment ?? '', /^Failed in Chainwright at "The service answers": /);
    assert.ok(byCase.get(101)?.comment.includes(link), 'each result links back too');

    const detail = (await call('GET', `/v1/runs/${runId}`)).body as RunDetail;
    assert.deepEqual(detail.testRail, { state: 'sent', testRunId: sent?.id, url: `${testrail.site}/index.php?/runs/view/${sent?.id}`, results: 2, error: null });
    assert.equal(testrail.runs().length, 1, 'sent once');
  });

  it('sends nothing for a run with no mapped test, and nothing once unlinked', async () => {
    assert.equal((await call('PUT', '/v1/projects/payments/testrail', { site: testrail.site, email: testrail.email, projectId: 1 })).status, 200);
    await writeFile(join(root, 'flows', 'smoke', 'cash-out.flow.yaml'), 'flow: Agent cash-out\nid: tr.cash-out\nsteps:\n  - id: call\n    channel: api\n    request: { url: "http://127.0.0.1:1" }\n');
    const quiet = await run();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(testrail.runs().length, 1);
    assert.equal(((await call('GET', `/v1/runs/${quiet}`)).body as RunDetail).testRail, null);

    assert.equal((await call('DELETE', '/v1/projects/payments/testrail')).status, 204);
    assert.equal((await call('GET', '/v1/projects/payments/testrail')).status, 404);
  });
});
