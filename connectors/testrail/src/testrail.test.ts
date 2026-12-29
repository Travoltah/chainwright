import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { checkHealth, ConnectorRegistry, MemoryOutboxStore, Outbox } from '@chainwright/connector-sdk';
import { caseIdOf, isTestRailSite, TestRailClient, TestRailError } from './client.js';
import { elapsedOf, marker, resultComment, statusIdOf, testRailConnector, testRunName, type ResultsPayload, type TestRailResult } from './connector.js';
import { startFakeTestRail, type FakeTestRail } from './testing.js';

const result = (over: Partial<TestRailResult> = {}): TestRailResult => ({
  caseId: 101,
  test: 'smoke/cash-out.flow.yaml',
  flowName: 'Agent cash-out',
  status: 'passed',
  durationMs: 65_400,
  step: null,
  cause: null,
  rows: null,
  ...over,
});

describe('TestRail results against a stand-in TestRail', () => {
  let testrail: FakeTestRail;
  let outbox: Outbox;
  const secrets: Record<string, string> = {};
  const target = () => ({ site: testrail.site, email: testrail.email, keySecret: 'testrail_api_key', projectId: 1, suiteId: null });
  const payload = (over: Partial<ResultsPayload> = {}): ResultsPayload => ({
    target: target(),
    runId: '11111111-1111-4111-8111-111111111111',
    project: 'payments',
    environment: 'staging',
    startedBy: 'A schedule',
    finishedAt: new Date().toISOString(),
    runUrl: 'https://studio.example/projects/payments/runs/11111111-1111-4111-8111-111111111111',
    results: [
      result(),
      result({ caseId: 102, test: 'smoke/balance.flow.yaml', flowName: 'Balance', status: 'failed', durationMs: 300, step: 'The balance goes down', cause: 'rows[0].balance was 1000, not 490.' }),
      result({ caseId: 103, test: 'smoke/users.flow.yaml', flowName: 'Users', status: 'incomplete', rows: { passed: 2, total: 3 } }),
    ],
    ...over,
  });
  const enqueue = (key: string, p: ResultsPayload = payload()) => outbox.enqueue({ connector: 'testrail', operation: 'results', idempotencyKey: key, payload: p as unknown as Record<string, unknown> });

  before(async () => {
    testrail = await startFakeTestRail({ projects: { 1: { name: 'Payments', suites: { 1: [101, 102, 103, 104] } }, 2: { name: 'Big', suites: { 5: [501], 6: [601] } } } });
    secrets['testrail_api_key'] = testrail.key;
    outbox = new Outbox({
      store: new MemoryOutboxStore(),
      connectors: new ConnectorRegistry([testRailConnector()]),
      context: () => ({ settings: {}, secret: async (name) => secrets[name], log: () => undefined }),
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
    });
  });
  after(async () => testrail?.close());

  it('adds a test run with the mapped cases and a result for each, linking back to the run', async () => {
    await enqueue('testrail:run-1');
    const [r] = await outbox.deliverDue();
    assert.equal(r?.outcome, 'delivered', r?.error ?? '');
    assert.deepEqual((await outbox.find('testrail', 'testrail:run-1'))?.result, { testRunId: 1, url: `${testrail.site}/index.php?/runs/view/1`, results: 3 });
    const [run] = testrail.runs();
    assert.match(run?.name ?? '', /^Chainwright: payments on staging, \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    assert.deepEqual(run?.caseIds, [101, 102, 103]);
    assert.match(run?.description ?? '', /1 of 3 tests passed\.[\s\S]*\[Open the run in Chainwright\]\(https:\/\/studio\.example\/projects\/payments\/runs\/1111/);
    assert.ok(run?.description.includes(marker('testrail:run-1')));
    assert.deepEqual(run?.results.map((x) => [x.caseId, x.statusId, x.elapsed]), [[101, 1, '1m 5s'], [102, 5, undefined], [103, 4, '1m 5s']]);
    assert.match(run?.results[0]?.comment ?? '', /^Passed in Chainwright\.\n\nTest: Agent cash-out \(smoke\/cash-out\.flow\.yaml\)\.\n\n\[Open the run in Chainwright\]\(https:\/\/studio\.example/);
    assert.match(run?.results[1]?.comment ?? '', /^Failed in Chainwright at "The balance goes down": rows\[0\]\.balance was 1000, not 490\./);
    assert.match(run?.results[2]?.comment ?? '', /^Not run completely: some steps are plain English[\s\S]* 2 of 3 data rows passed\./);
  });

  it('never adds a run twice: a lost answer is found by its marker, and results already there are not added again', async () => {
    testrail.loseNextRunAnswer();
    await enqueue('testrail:run-2');
    const [first] = await outbox.deliverDue();
    assert.equal(first?.outcome, 'pending');
    testrail.failResults(503);
    const [second] = await outbox.deliverDue();
    assert.equal(second?.outcome, 'pending');
    assert.match(second?.error ?? '', /HTTP 503/);
    const [third] = await outbox.deliverDue();
    assert.equal(third?.outcome, 'delivered', third?.error ?? '');
    const mine = testrail.runs().filter((r) => r.description.includes(marker('testrail:run-2')));
    assert.equal(mine.length, 1, 'exactly one test run');
    assert.equal(mine[0]?.results.length, 3);

    // Delivered again (at least once), it finds the run and its results and adds nothing.
    const sink = testRailConnector().sinks!['results']!;
    await sink({ payload: payload() as unknown as Record<string, unknown>, idempotencyKey: 'testrail:run-2', attempt: 4 }, { settings: {}, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal(testrail.runs().filter((r) => r.description.includes(marker('testrail:run-2'))).length, 1);
    assert.equal(testrail.runs().find((r) => r.description.includes(marker('testrail:run-2')))?.results.length, 3, 'no results twice');
  });

  it('gives up at once on cases TestRail does not have or a missing suite, and waits for a missing key', async () => {
    await enqueue('testrail:run-3', payload({ results: [result({ caseId: 999 })] }));
    await enqueue('testrail:run-4', payload({ target: { ...target(), projectId: 2 }, results: [result({ caseId: 501 })] }));
    await enqueue('testrail:run-5', payload({ target: { ...target(), keySecret: 'missing_key' } }));
    const reports = await outbox.deliverDue();
    assert.deepEqual(reports.map((r) => r.outcome), ['dead', 'dead', 'pending']);
    assert.match(reports[0]?.error ?? '', /invalid case IDs: 999/);
    assert.match(reports[1]?.error ?? '', /suite_id is a required field/);
    assert.match(reports[2]?.error ?? '', /The TestRail API key secret "missing_key" is not set/);
    await enqueue('testrail:run-6', payload({ target: { ...target(), projectId: 2, suiteId: 5 }, results: [result({ caseId: 501 })] }));
    await outbox.deliverDue();
    assert.equal((await outbox.find('testrail', 'testrail:run-6'))?.status, 'delivered', 'with the suite it works');
  });

  it('checks the account, the project and the suite, and explains a wrong key', async () => {
    const client = new TestRailClient({ site: testrail.site, email: testrail.email, key: testrail.key });
    assert.equal((await client.user(testrail.email)).name, 'QA Bot');
    assert.deepEqual(await client.project(1), { id: 1, name: 'Payments', multipleSuites: false });
    assert.equal((await client.project(2)).multipleSuites, true);
    assert.deepEqual(await client.suite(5), { id: 5, name: 'Suite 5', projectId: 2 });
    await assert.rejects(client.project(9), (e: unknown) => e instanceof TestRailError && e.code === 'testrail_not_found' && /no project 9/.test(e.message));
    await assert.rejects(client.suite(9), (e: unknown) => e instanceof TestRailError && e.code === 'testrail_not_found');
    const wrong = new TestRailClient({ site: testrail.site, email: testrail.email, key: 'wrong' });
    await assert.rejects(wrong.project(1), (e: unknown) => e instanceof TestRailError && e.code === 'testrail_auth' && !e.retry);
    const down = new TestRailClient({ site: 'http://127.0.0.1:9', email: 'a@b.example', key: 'k' });
    await assert.rejects(down.project(1), (e: unknown) => e instanceof TestRailError && e.code === 'testrail_unreachable' && e.retry);

    const health = (settings: Record<string, unknown>) => checkHealth(testRailConnector(), { settings, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal((await health({ site: testrail.site, email: testrail.email, keySecret: 'testrail_api_key' })).state, 'ok');
    assert.match((await health({ site: testrail.site, email: testrail.email, keySecret: 'nope' })).message ?? '', /"nope" is not set/);
    assert.equal((await health({})).state, 'down');
  });
});

describe('TestRail helpers', () => {
  it('read case ids, sites, statuses and durations', () => {
    assert.deepEqual(['C12', 'c7', ' 42 ', 'C0', 'TR-1', '12a'].map(caseIdOf), [12, 7, 42, undefined, undefined, undefined]);
    assert.equal(caseIdOf(5), 5);
    assert.equal(isTestRailSite('https://acme.testrail.io'), true);
    assert.equal(isTestRailSite('http://acme.testrail.io'), false, 'no key over plain HTTP to another host');
    assert.equal(isTestRailSite('https://user:pw@acme.testrail.io'), false);
    assert.equal(isTestRailSite('http://localhost:8080'), true);
    assert.deepEqual([statusIdOf('passed'), statusIdOf('failed'), statusIdOf('incomplete')], [1, 5, 4]);
    assert.deepEqual([elapsedOf(400), elapsedOf(1000), elapsedOf(65_400), elapsedOf(3_600_000), elapsedOf(3_725_000)], [undefined, '1s', '1m 5s', '1h', '1h 2m 5s']);
  });

  it('say where to find the run when the studio address is not set', () => {
    const p: ResultsPayload = { target: { site: 'https://a.testrail.io', email: 'a@b.example', keySecret: 'k', projectId: 1, suiteId: null }, runId: 'r-1', project: 'payments', environment: null, startedBy: 'amina', finishedAt: '2026-12-29T09:05:00.000Z', runUrl: null, results: [] };
    assert.equal(testRunName(p), 'Chainwright: payments, 2026-12-29 09:05 UTC');
    assert.match(resultComment(result({ status: 'failed' }), p), /Failed in Chainwright: a check failed\.[\s\S]*Run r-1 in Chainwright project payments\./);
  });
});
