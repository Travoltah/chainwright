import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { checkHealth, ConnectorRegistry, MemoryOutboxStore, Outbox } from '@chainwright/connector-sdk';
import { caseKeyOf, isZephyrApiUrl, ZephyrClient, ZephyrError } from './client.js';
import { cycleName, cycleUrl, escapeHtml, executionComment, marker, statusNameOf, zephyrConnector, type ZephyrPayload, type ZephyrResult } from './connector.js';
import { startFakeZephyr, type FakeZephyr } from './testing.js';

const result = (over: Partial<ZephyrResult> = {}): ZephyrResult => ({
  caseKey: 'PAY-T1',
  test: 'smoke/cash-out.flow.yaml',
  flowName: 'Agent cash-out',
  status: 'passed',
  durationMs: 1_250,
  step: null,
  cause: null,
  rows: null,
  ...over,
});

describe('Zephyr Scale results against a stand-in', () => {
  let zephyr: FakeZephyr;
  let outbox: Outbox;
  const secrets: Record<string, string> = {};
  const target = () => ({ apiUrl: zephyr.apiUrl, tokenSecret: 'zephyr_api_token', projectKey: 'PAY', jiraSite: 'https://acme.atlassian.net' });
  const payload = (over: Partial<ZephyrPayload> = {}): ZephyrPayload => ({
    target: target(),
    runId: '11111111-1111-4111-8111-111111111111',
    project: 'payments',
    environment: 'staging',
    startedBy: 'A schedule',
    finishedAt: '2026-12-29T09:05:00.000Z',
    runUrl: 'https://studio.example/projects/payments/runs/11111111-1111-4111-8111-111111111111',
    results: [
      result(),
      result({ caseKey: 'PAY-T2', test: 'smoke/balance.flow.yaml', flowName: 'Balance <old>', status: 'failed', durationMs: 300, step: 'The balance goes down', cause: 'rows[0].balance was 1000, not 490.' }),
      result({ caseKey: 'PAY-T3', test: 'smoke/users.flow.yaml', flowName: 'Users', status: 'incomplete', rows: { passed: 2, total: 3 } }),
    ],
    ...over,
  });
  const enqueue = (key: string, p: ZephyrPayload = payload()) => outbox.enqueue({ connector: 'zephyr', operation: 'results', idempotencyKey: key, payload: p as unknown as Record<string, unknown> });

  before(async () => {
    zephyr = await startFakeZephyr();
    secrets['zephyr_api_token'] = zephyr.token;
    outbox = new Outbox({
      store: new MemoryOutboxStore(),
      connectors: new ConnectorRegistry([zephyrConnector()]),
      context: () => ({ settings: {}, secret: async (name) => secrets[name], log: () => undefined }),
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
    });
  });
  after(async () => zephyr?.close());

  it('adds a test cycle with an execution per mapped case, linking back to the run', async () => {
    await enqueue('zephyr:run-1');
    const [r] = await outbox.deliverDue();
    assert.equal(r?.outcome, 'delivered', r?.error ?? '');
    const [cycle] = zephyr.cycles();
    assert.deepEqual((await outbox.find('zephyr', 'zephyr:run-1'))?.result, { cycleKey: 'PAY-R1', url: cycleUrl(target(), 'PAY-R1'), results: 3 });
    assert.equal(cycle?.name, 'Chainwright: payments on staging, 2026-12-29 09:05 UTC');
    assert.match(cycle?.description ?? '', /1 of 3 tests passed\.<br>[\s\S]*<a href="https:\/\/studio\.example\/projects\/payments\/runs\/1111[^"]*">Open the run in Chainwright<\/a>/);
    assert.ok(cycle?.description.includes(marker('zephyr:run-1')));
    assert.deepEqual(cycle?.executions.map((e) => [e.testCaseKey, e.statusName, e.executionTime]), [['PAY-T1', 'Pass', 1250], ['PAY-T2', 'Fail', 300], ['PAY-T3', 'Not Executed', 1250]]);
    assert.match(cycle?.executions[1]?.comment ?? '', /^Failed in Chainwright at "The balance goes down": rows\[0\]\.balance was 1000, not 490\.<br>Test: Balance &lt;old&gt; \(smoke\/balance\.flow\.yaml\)\.<br><a href=/);
    assert.match(cycle?.executions[2]?.comment ?? '', /2 of 3 data rows passed\./);
  });

  it('never adds a cycle or an execution twice when an answer is lost or a post fails', async () => {
    zephyr.loseNextCycleAnswer();
    await enqueue('zephyr:run-2');
    assert.equal((await outbox.deliverDue())[0]?.outcome, 'pending');
    zephyr.failExecutions(503);
    const [second] = await outbox.deliverDue();
    assert.match(second?.error ?? '', /HTTP 503/);
    assert.equal((await outbox.deliverDue())[0]?.outcome, 'delivered');
    const mine = zephyr.cycles().filter((c) => c.description.includes(marker('zephyr:run-2')));
    assert.equal(mine.length, 1, 'exactly one cycle');
    assert.deepEqual(mine[0]?.executions.map((e) => e.testCaseKey), ['PAY-T1', 'PAY-T2', 'PAY-T3']);

    const sink = zephyrConnector().sinks!['results']!;
    await sink({ payload: payload() as unknown as Record<string, unknown>, idempotencyKey: 'zephyr:run-2', attempt: 4 }, { settings: {}, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal(zephyr.cycles().filter((c) => c.description.includes(marker('zephyr:run-2')))[0]?.executions.length, 3, 'no execution twice');
  });

  it('gives up at once on an unknown case or project, and waits for a missing token', async () => {
    await enqueue('zephyr:run-3', payload({ results: [result({ caseKey: 'PAY-T99' })] }));
    await enqueue('zephyr:run-4', payload({ target: { ...target(), projectKey: 'NOPE' } }));
    await enqueue('zephyr:run-5', payload({ target: { ...target(), tokenSecret: 'missing_token' } }));
    const reports = await outbox.deliverDue();
    assert.deepEqual(reports.map((r) => r.outcome), ['dead', 'dead', 'pending']);
    assert.match(reports[0]?.error ?? '', /Test case 'PAY-T99' was not found/);
    assert.match(reports[2]?.error ?? '', /The Zephyr Scale token secret "missing_token" is not set/);
  });

  it('checks the project, and explains a wrong token or an unreachable API', async () => {
    const client = new ZephyrClient({ apiUrl: zephyr.apiUrl, token: zephyr.token });
    assert.deepEqual(await client.project('PAY'), { id: 1, key: 'PAY' });
    await assert.rejects(client.project('NOPE'), (e: unknown) => e instanceof ZephyrError && e.code === 'zephyr_not_found' && /no project NOPE/.test(e.message));
    await assert.rejects(new ZephyrClient({ apiUrl: zephyr.apiUrl, token: 'wrong' }).project('PAY'), (e: unknown) => e instanceof ZephyrError && e.code === 'zephyr_auth' && !e.retry);
    await assert.rejects(new ZephyrClient({ apiUrl: 'http://127.0.0.1:9/v2', token: 't' }).project('PAY'), (e: unknown) => e instanceof ZephyrError && e.code === 'zephyr_unreachable' && e.retry);
    const health = (settings: Record<string, unknown>) => checkHealth(zephyrConnector(), { settings, secret: async (n) => secrets[n], log: () => undefined });
    assert.equal((await health({ apiUrl: zephyr.apiUrl, tokenSecret: 'zephyr_api_token', projectKey: 'PAY' })).state, 'ok');
    assert.match((await health({ apiUrl: zephyr.apiUrl, tokenSecret: 'nope', projectKey: 'PAY' })).message ?? '', /"nope" is not set/);
    assert.equal((await health({})).state, 'down');
  });
});

describe('Zephyr Scale helpers', () => {
  it('read case keys, API addresses, statuses and HTML', () => {
    assert.equal(caseKeyOf('https://api.zephyrscale.smartbear.com/v2/testcases/PAY-T12/versions/1'), 'PAY-T12');
    assert.equal(caseKeyOf(undefined), undefined);
    assert.equal(isZephyrApiUrl('https://eu.api.zephyrscale.smartbear.com/v2'), true);
    assert.equal(isZephyrApiUrl('http://api.zephyrscale.smartbear.com/v2'), false, 'no token over plain HTTP to another host');
    assert.deepEqual([statusNameOf('passed'), statusNameOf('failed'), statusNameOf('incomplete')], ['Pass', 'Fail', 'Not Executed']);
    assert.equal(escapeHtml('<a href="x">&</a>'), '&lt;a href="x"&gt;&amp;&lt;/a&gt;');
  });

  it('name the cycle, and say where the run is when the studio address is not set', () => {
    const p: ZephyrPayload = { target: { apiUrl: 'https://api.zephyrscale.smartbear.com/v2', tokenSecret: 't', projectKey: 'PAY', jiraSite: null }, runId: 'r-1', project: 'payments', environment: null, startedBy: 'amina', finishedAt: '2026-12-29T09:05:00.000Z', runUrl: null, results: [] };
    assert.equal(cycleName(p), 'Chainwright: payments, 2026-12-29 09:05 UTC');
    assert.equal(cycleUrl(p.target, 'PAY-R1'), null);
    assert.match(executionComment(result({ status: 'failed' }), p), /Failed in Chainwright: a check failed\.[\s\S]*Run r-1 in Chainwright project payments\./);
    assert.match(cycleUrl({ ...p.target, jiraSite: 'https://acme.atlassian.net/' }, 'PAY-R1') ?? '', /^https:\/\/acme\.atlassian\.net\/projects\/PAY\?selectedItem=.*#!\/testCycle\/PAY-R1$/);
  });
});
