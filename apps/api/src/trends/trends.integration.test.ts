/**
 * Trends and flakiness through the API (build plan 21.2, ADR 0064), from recorded runs in ClickHouse: a test that
 * passed and failed on one commit is marked flaky, one a commit broke is not, nor is a data row that always fails next
 * to one that always passes; without commits, alternating results are. Pass rates, durations, days and steps come
 * back as recorded. A run through the API shows up in the trends once it is copied. Without ClickHouse the API says
 * how to set it up. Needs Postgres (CW_TEST_PG_HOST) and ClickHouse (CW_TEST_CH_HOST).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ClickHouseSettings } from '../config.js';
import * as S from '../openapi/schemas.js';
import { chSkip, startTestApi, testClickHouse, type TestApi } from '../test-support.js';
import { ClickHouse } from './clickhouse.js';
import { TABLES, writeTrendRows, type TrendRows } from './copy.js';
import type { StepTrends, Trends } from './trends.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const DAY = 86_400_000;

interface Recorded {
  test: string;
  commit: string;
  /** Days ago it finished. */
  ago: number;
  status: 'passed' | 'failed' | 'skipped';
  environment?: string;
  row?: number;
  duration?: number;
}

describe('trends and flakiness (integration)', { skip: chSkip }, () => {
  let api: TestApi;
  let target: Server;
  let root: string;
  let settings: ClickHouseSettings;
  let clickhouse: ClickHouse;
  let projectId: string;
  const runIds = new Map<string, string[]>();

  /** Records one run of one test, with two steps, as the copier would write it. */
  const record = async (r: Recorded, index: number): Promise<void> => {
    const runId = randomUUID();
    runIds.set(`${r.test}@${r.commit}`, [...(runIds.get(`${r.test}@${r.commit}`) ?? []), runId]);
    // Spread over the day, in order, so the newest is the last recorded.
    const finished = new Date(Date.now() - r.ago * DAY - 3_600_000 + index * 1_000).toISOString();
    const shared = { run_id: runId, project_id: projectId, project: 'trends', environment: r.environment ?? 'staging', commit: r.commit, finished_at: finished, copied_at: finished };
    const duration = r.duration ?? 100;
    const rows: TrendRows = {
      runs: [{ ...shared, trigger: 'api', status: r.status, queued_at: finished, started_at: finished, duration_ms: duration, tests: 1, steps: 2, failed_steps: r.status === 'failed' ? 1 : 0 }],
      tests: [{ ...shared, test: r.test, flow_id: r.test.replace('.flow.yaml', ''), row_number: r.row ?? 0, row_label: '', status: r.status, steps: 2, duration_ms: duration }],
      steps: [
        { ...shared, test: r.test, flow_id: 'f', row_number: r.row ?? 0, step_id: 'sign_in', position: 1, phase: 'steps', channel: 'web', status: 'passed', attempts: 1, duration_ms: duration - 40 },
        { ...shared, test: r.test, flow_id: 'f', row_number: r.row ?? 0, step_id: 'pay', position: 2, phase: 'steps', channel: 'api', status: r.status, attempts: 1, duration_ms: 40 },
      ],
      load_slices: [],
    };
    await writeTrendRows(clickhouse, rows);
  };

  before(async () => {
    target = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    settings = await testClickHouse();
    clickhouse = new ClickHouse(settings);
    for (const statement of TABLES) await clickhouse.command(statement);

    root = await mkdtemp(join(tmpdir(), 'cw-api-trends-read-'));
    await mkdir(join(root, 'flows'));
    await writeFile(join(root, 'flows', 'ping.flow.yaml'), `flow: Ping\nid: trends.ping\nsteps:\n  - id: ping\n    channel: api\n    request: { url: "\${env.baseUrl}/ping" }\n`);
    api = await startTestApi({ bootstrapToken: OWNER, flowsRoot: root, clickhouse: settings });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'trends', name: 'Trends', flowsPath: 'flows' } });
    await api.call('PUT', '/v1/projects/trends/environments/live', { token: OWNER, body: { env: { baseUrl: `http://127.0.0.1:${(target.address() as AddressInfo).port}` } } });
    projectId = (await api.db.selectFrom('projects').select('id').where('slug', '=', 'trends').executeTakeFirstOrThrow()).id;

    const recorded: Recorded[] = [
      // Passed twice on c1, then passed and failed on c2: flaky.
      { test: 'login.flow.yaml', commit: 'c1', ago: 3, status: 'passed', duration: 200 },
      { test: 'login.flow.yaml', commit: 'c1', ago: 3, status: 'passed', duration: 220 },
      { test: 'login.flow.yaml', commit: 'c2', ago: 1, status: 'passed', duration: 240 },
      { test: 'login.flow.yaml', commit: 'c2', ago: 1, status: 'failed', duration: 900 },
      // Passed on c1; c2 broke it and it stayed broken: failing, not flaky.
      { test: 'pay.flow.yaml', commit: 'c1', ago: 3, status: 'passed' },
      { test: 'pay.flow.yaml', commit: 'c1', ago: 3, status: 'passed' },
      { test: 'pay.flow.yaml', commit: 'c2', ago: 1, status: 'failed' },
      { test: 'pay.flow.yaml', commit: 'c2', ago: 1, status: 'failed' },
      // Row 1 always passes and row 2 always fails, on the same commit: not flaky. A skipped result does not count.
      { test: 'rows.flow.yaml', commit: 'c2', ago: 1, status: 'passed', row: 1 },
      { test: 'rows.flow.yaml', commit: 'c2', ago: 1, status: 'failed', row: 2 },
      { test: 'rows.flow.yaml', commit: 'c2', ago: 1, status: 'passed', row: 1 },
      { test: 'rows.flow.yaml', commit: 'c2', ago: 1, status: 'failed', row: 2 },
      { test: 'rows.flow.yaml', commit: 'c2', ago: 1, status: 'skipped', row: 1 },
      // In dev, with no commits: pass, fail, pass, fail, pass is flaky.
      ...(['passed', 'failed', 'passed', 'failed', 'passed'] as const).map((status) => ({ test: 'login.flow.yaml', commit: '', ago: 2, status, environment: 'dev' })),
      // Outside the 30-day window.
      { test: 'old.flow.yaml', commit: 'c0', ago: 45, status: 'failed' },
    ];
    for (const [i, r] of recorded.entries()) await record(r, i);
  });

  after(async () => {
    await api?.close();
    target?.closeAllConnections();
    await new Promise((r) => target?.close(r));
    if (settings) await new ClickHouse({ ...settings, database: 'default' }).command(`DROP DATABASE IF EXISTS ${settings.database}`).catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true });
  });

  const trends = async (query: string): Promise<Trends> => {
    const res = await api.call('GET', `/v1/projects/trends/trends${query}`, { token: OWNER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    S.Trends.parse(res.body);
    return res.body as Trends;
  };

  it('marks the test that passed and failed on one commit as flaky, and not the one a commit broke', async () => {
    const t = await trends('?environment=staging');
    assert.deepEqual(t.environments, ['dev', 'staging']);
    assert.deepEqual(
      t.tests.map((x) => [x.test, x.flakiness.flaky, x.passRate]),
      [
        ['login.flow.yaml', true, 0.75],
        ['pay.flow.yaml', false, 0.5],
        ['rows.flow.yaml', false, 0.5],
      ],
      'flaky first, then by pass rate; old.flow.yaml is outside the window',
    );
    const [login, pay, rows] = t.tests;
    assert.deepEqual(login?.flakiness, { flaky: true, score: 0.5, basis: 'commit', commits: [{ commit: 'c2', passed: 1, failed: 1, runIds: runIds.get('login.flow.yaml@c2') }], flips: 0 });
    assert.deepEqual([login?.results, login?.passed, login?.failed], [4, 3, 1]);
    assert.equal(login?.last.status, 'failed');
    assert.equal(login?.last.runId, runIds.get('login.flow.yaml@c2')?.[1]);
    assert.deepEqual(
      login?.recent.map((r) => [r.status, r.runId]),
      [
        ['failed', runIds.get('login.flow.yaml@c2')?.[1]],
        ['passed', runIds.get('login.flow.yaml@c2')?.[0]],
        ['passed', runIds.get('login.flow.yaml@c1')?.[1]],
        ['passed', runIds.get('login.flow.yaml@c1')?.[0]],
      ],
      'newest first, each linking to its run',
    );
    assert.deepEqual(login?.daily.map((d) => [d.results, d.passed, d.passRate]), [[2, 2, 1], [2, 1, 0.5]], 'two days, oldest first');
    assert.equal(login?.durationMs.median, 230);
    assert.deepEqual([pay?.flakiness.flaky, pay?.flakiness.score, pay?.flakiness.basis], [false, 0, 'commit']);
    assert.deepEqual([rows?.results, rows?.flakiness.flaky], [4, false], 'the skipped result does not count; rows are judged apart');
  });

  it('marks alternating results as flaky where runs have no commit, and reads one environment or all', async () => {
    const dev = await trends('?environment=dev');
    assert.equal(dev.tests.length, 1);
    assert.deepEqual([dev.tests[0]?.flakiness.flaky, dev.tests[0]?.flakiness.basis, dev.tests[0]?.flakiness.flips], [true, 'sequence', 3]);
    const all = await trends('?days=7');
    assert.equal(all.environment, null);
    assert.deepEqual(all.tests.find((x) => x.test === 'login.flow.yaml')?.results, 9, 'staging and dev together');
    assert.equal((await trends('?days=60')).tests.some((x) => x.test === 'old.flow.yaml'), true);
  });

  it("gives a test's steps with their pass rates and durations", async () => {
    const res = await api.call('GET', '/v1/projects/trends/trends/steps?test=login.flow.yaml&environment=staging', { token: OWNER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const steps = S.StepTrends.parse(res.body) as StepTrends;
    assert.deepEqual(
      steps.steps.map((s) => [s.stepId, s.channel, s.position, s.results, s.passRate]),
      [
        ['sign_in', 'web', 1, 4, 1],
        ['pay', 'api', 2, 4, 0.75],
      ],
    );
    assert.equal(steps.steps[0]?.daily.length, 2);
    const missing = await api.call('GET', '/v1/projects/trends/trends/steps?test=nope.flow.yaml', { token: OWNER });
    assert.equal(missing.status, 404);
    assert.match(JSON.stringify(missing.body), /Test \\"nope.flow.yaml\\" has no results in the last 30 days/);
    const bad = await api.call('GET', '/v1/projects/trends/trends?days=0', { token: OWNER });
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.body), /days is at least 1/);
  });

  it('includes a run through the API once it is copied', async () => {
    const run = (await api.call('POST', '/v1/projects/trends/runs', { token: OWNER, body: { environment: 'live', paths: ['ping.flow.yaml'], wait: true } })).body as { status: string };
    assert.equal(run.status, 'passed');
    const until = Date.now() + 30_000;
    for (;;) {
      const live = await trends('?environment=live');
      if (live.tests.length) {
        assert.deepEqual([live.tests[0]?.test, live.tests[0]?.results, live.tests[0]?.passRate, live.tests[0]?.flakiness.basis], ['ping.flow.yaml', 1, 1, null]);
        break;
      }
      if (Date.now() > until) assert.fail('the run did not show up in the trends within 30 seconds');
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  it('says how to set ClickHouse up when the API has none', async () => {
    const plain = await startTestApi({ bootstrapToken: OWNER });
    try {
      await plain.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'none', name: 'None', flowsPath: 'flows' } });
      const res = await plain.call('GET', '/v1/projects/none/trends', { token: OWNER });
      assert.equal(res.status, 503);
      assert.match(JSON.stringify(res.body), /Trends need ClickHouse, and this API has none\. Set CW_CLICKHOUSE_HOST/);
    } finally {
      await plain.close();
    }
  });
});
