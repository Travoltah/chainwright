import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { checkHealth, ConnectorRegistry, MemoryOutboxStore, Outbox } from '@chainwright/connector-sdk';
import { isXrayApiUrl, ISSUE_KEY, XrayClient, XrayError } from './client.js';
import { executionSummary, executionUrl, marker, testComment, xrayConnector, xrayStatusOf, type XrayPayload, type XrayResult } from './connector.js';
import { startFakeXray, type FakeXray } from './testing.js';

const result = (over: Partial<XrayResult> = {}): XrayResult => ({
  testKey: 'PAY-1',
  test: 'smoke/cash-out.flow.yaml',
  flowName: 'Agent cash-out',
  status: 'passed',
  durationMs: 1_250,
  step: null,
  cause: null,
  rows: null,
  ...over,
});

describe('Xray results against a stand-in', () => {
  let xray: FakeXray;
  let outbox: Outbox;
  const secrets: Record<string, string> = {};
  const target = () => ({ apiUrl: xray.apiUrl, clientIdSecret: 'xray_client_id', clientSecretSecret: 'xray_client_secret', projectKey: 'PAY', jiraSite: 'https://acme.atlassian.net' });
  const payload = (over: Partial<XrayPayload> = {}): XrayPayload => ({
    target: target(),
    runId: '11111111-1111-4111-8111-111111111111',
    project: 'payments',
    environment: 'staging',
    startedBy: 'A schedule',
    finishedAt: '2026-12-29T09:05:00.000Z',
    runUrl: 'https://studio.example/projects/payments/runs/11111111-1111-4111-8111-111111111111',
    results: [
      result(),
      result({ testKey: 'PAY-2', test: 'smoke/balance.flow.yaml', flowName: 'Balance', status: 'failed', durationMs: 300, step: 'The balance goes down', cause: 'rows[0].balance was 1000, not 490.' }),
      result({ testKey: 'PAY-3', test: 'smoke/users.flow.yaml', flowName: 'Users', status: 'incomplete', rows: { passed: 2, total: 3 } }),
    ],
    ...over,
  });
  const enqueue = (key: string, p: XrayPayload = payload()) => outbox.enqueue({ connector: 'xray', operation: 'results', idempotencyKey: key, payload: p as unknown as Record<string, unknown> });

  before(async () => {
    xray = await startFakeXray();
    secrets['xray_client_id'] = xray.clientId;
    secrets['xray_client_secret'] = xray.clientSecret;
    outbox = new Outbox({
      store: new MemoryOutboxStore(),
      connectors: new ConnectorRegistry([xrayConnector()]),
      context: () => ({ settings: {}, secret: async (name) => secrets[name], log: () => undefined }),
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
    });
  });
  after(async () => xray?.close());

  it('imports a test execution with a result per mapped test, linking back to the run', async () => {
    await enqueue('xray:run-1');
    const [r] = await outbox.deliverDue();
    assert.equal(r?.outcome, 'delivered', r?.error ?? '');
    const [execution] = xray.executions();
    assert.deepEqual((await outbox.find('xray', 'xray:run-1'))?.result, { executionKey: 'PAY-101', url: 'https://acme.atlassian.net/browse/PAY-101', results: 3 });
    assert.equal(execution?.summary, 'Chainwright: payments on staging, 2026-12-29 09:05 UTC');
    assert.match(execution?.description ?? '', /1 of 3 tests passed\.\n[\s\S]*Open the run in Chainwright: https:\/\/studio\.example\/projects\/payments\/runs\/1111/);
    assert.ok(execution?.description.includes(marker('xray:run-1')));
    assert.deepEqual(execution?.tests.map((t) => [t.testKey, t.status]), [['PAY-1', 'PASSED'], ['PAY-2', 'FAILED'], ['PAY-3', 'TODO']]);
    assert.match(execution?.tests[0]?.comment ?? '', /^Passed in Chainwright in 1\.3 s\.\nTest: Agent cash-out \(smoke\/cash-out\.flow\.yaml\)\.\nOpen the run in Chainwright: https:/);
    assert.match(execution?.tests[1]?.comment ?? '', /^Failed in Chainwright at "The balance goes down": rows\[0\]\.balance was 1000, not 490\./);
    assert.match(execution?.tests[2]?.comment ?? '', /2 of 3 data rows passed\./);
  });

  it('never adds a test execution twice when an answer is lost or an import fails', async () => {
    xray.loseNextImportAnswer();
    await enqueue('xray:run-2');
    assert.equal((await outbox.deliverDue())[0]?.outcome, 'pending');
    xray.failImports(503);
    const [second] = await outbox.deliverDue();
    assert.match(second?.error ?? '', /HTTP 503/);
    assert.equal((await outbox.deliverDue())[0]?.outcome, 'delivered');
    const mine = xray.executions().filter((e) => e.description.includes(marker('xray:run-2')));
    assert.equal(mine.length, 1, 'exactly one test execution');
    assert.deepEqual(mine[0]?.tests.map((t) => t.testKey), ['PAY-1', 'PAY-2', 'PAY-3']);

    const sink = xrayConnector().sinks!['results']!;
    const again = await sink({ payload: payload() as unknown as Record<string, unknown>, idempotencyKey: 'xray:run-2', attempt: 4 }, { settings: {}, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal((again as { executionKey?: string }).executionKey, mine[0]?.key, 'the same test execution');
    assert.equal(xray.executions().filter((e) => e.description.includes(marker('xray:run-2'))).length, 1);
    assert.equal(xray.executions().find((e) => e.key === mine[0]?.key)?.tests.length, 3, 'no result twice');
  });

  it('gives up at once on an unknown test or project, and waits for a missing secret', async () => {
    await enqueue('xray:run-3', payload({ results: [result({ testKey: 'PAY-99' })] }));
    await enqueue('xray:run-4', payload({ target: { ...target(), projectKey: 'NOPE' } }));
    await enqueue('xray:run-5', payload({ target: { ...target(), clientSecretSecret: 'missing_secret' } }));
    const reports = await outbox.deliverDue();
    assert.deepEqual(reports.map((r) => r.outcome), ['dead', 'dead', 'pending']);
    assert.match(reports[0]?.error ?? '', /Test with key PAY-99 not found/);
    assert.match(reports[2]?.error ?? '', /The Xray secret "missing_secret" is not set/);
  });

  it('checks the project, and explains a wrong API key or an unreachable API', async () => {
    const client = new XrayClient({ apiUrl: xray.apiUrl, clientId: xray.clientId, clientSecret: xray.clientSecret });
    assert.equal((await client.project('PAY')).key, 'PAY');
    await assert.rejects(client.project('NOPE'), (e: unknown) => e instanceof XrayError && e.code === 'xray_not_found' && /no project NOPE/.test(e.message));
    await assert.rejects(new XrayClient({ apiUrl: xray.apiUrl, clientId: xray.clientId, clientSecret: 'wrong' }).project('PAY'), (e: unknown) => e instanceof XrayError && e.code === 'xray_auth' && !e.retry);
    await assert.rejects(new XrayClient({ apiUrl: 'http://127.0.0.1:9/api/v2', clientId: 'a', clientSecret: 'b' }).project('PAY'), (e: unknown) => e instanceof XrayError && e.code === 'xray_unreachable' && e.retry);
    const health = (settings: Record<string, unknown>) => checkHealth(xrayConnector(), { settings, secret: async (n) => secrets[n], log: () => undefined });
    const settings = { apiUrl: xray.apiUrl, clientIdSecret: 'xray_client_id', clientSecretSecret: 'xray_client_secret', projectKey: 'PAY' };
    assert.equal((await health(settings)).state, 'ok');
    assert.match((await health({ ...settings, clientIdSecret: 'nope' })).message ?? '', /"nope" is not set/);
    assert.equal((await health({})).state, 'down');
  });
});

describe('Xray helpers', () => {
  it('read issue keys, API addresses and statuses', () => {
    assert.ok(ISSUE_KEY.test('PAY-12'));
    assert.ok(!ISSUE_KEY.test('PAY-T12') && !ISSUE_KEY.test('pay-12'));
    assert.equal(isXrayApiUrl('https://eu.xray.cloud.getxray.app/api/v2'), true);
    assert.equal(isXrayApiUrl('http://xray.cloud.getxray.app/api/v2'), false, 'no API key over plain HTTP to another host');
    assert.deepEqual([xrayStatusOf('passed'), xrayStatusOf('failed'), xrayStatusOf('incomplete')], ['PASSED', 'FAILED', 'TODO']);
  });

  it('name the test execution, and say where the run is when the studio address is not set', () => {
    const p: XrayPayload = { target: { apiUrl: 'https://xray.cloud.getxray.app/api/v2', clientIdSecret: 'a', clientSecretSecret: 'b', projectKey: 'PAY', jiraSite: null }, runId: 'r-1', project: 'payments', environment: null, startedBy: 'amina', finishedAt: '2026-12-29T09:05:00.000Z', runUrl: null, results: [] };
    assert.equal(executionSummary(p), 'Chainwright: payments, 2026-12-29 09:05 UTC');
    assert.equal(executionUrl(p.target, 'PAY-101'), null);
    assert.equal(executionUrl({ ...p.target, jiraSite: 'https://acme.atlassian.net/' }, 'PAY-101'), 'https://acme.atlassian.net/browse/PAY-101');
    assert.match(testComment(result({ status: 'failed' }), p), /^Failed in Chainwright: a check failed\.\n[\s\S]*Run r-1 in Chainwright project payments\.$/);
  });
});
