/** The step activities against a real Postgres (skipped unless CW_TEST_PG_HOST is set). */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { runFlow, type RunState } from '@chainwright/engine';
import { agentApp, startAppiumStandIn } from '@chainwright/engine/testing';
import { createActivities, unservedMessage } from './activities.js';
import { createTestDb, createTestRun, EXAMPLE_FILE, exampleFlowSource, flowFrom, pgSkip, startFakeApi, type FakeApi, type TestDb } from './test-support.js';
import type { Activities } from './types.js';

const SECRET = 'worker-secret-value-42';

const cleanupFlow = flowFrom(
  [
    'flow: Cleanup',
    'id: t.cleanup',
    'steps:',
    '  - id: one',
    '    channel: api',
    '    request: { url: "${env.baseUrl}/fast" }',
    '  - id: two',
    '    channel: api',
    '    request: { url: "${env.baseUrl}/fast" }',
    'teardown:',
    '  - id: tidy',
    '    channel: api',
    '    request: { url: "${env.baseUrl}/fast" }',
    '  - id: browser',
    '    channel: web',
    '    actions: [{ goto: /page }]',
    '',
  ].join('\n'),
);

const tokenFlow = flowFrom(
  [
    'flow: Token',
    'id: t.token',
    'steps:',
    '  - id: whoami',
    '    channel: api',
    '    request: { url: "${env.baseUrl}/whoami", headers: { X-Token: "${secrets.api_token}" } }',
    '    assert: { status: 200, body.token: "${secrets.api_token}" }',
    '',
  ].join('\n'),
);

describe('orchestrator activities (integration)', { skip: pgSkip }, () => {
  let t: TestDb;
  let api: FakeApi;
  let acts: Activities;
  const call = <A extends unknown[], R>(fn: (...args: A) => Promise<R>, ...args: A): Promise<R> => new MockActivityEnvironment().run(fn, ...args);
  const stored = (runFlowId: string): Promise<{ step_id: string; status: string }[]> =>
    t.db.selectFrom('run_steps').select(['step_id', 'status']).where('run_flow_id', '=', runFlowId).orderBy('flow_step').execute();

  before(async () => {
    t = await createTestDb();
    api = await startFakeApi();
    acts = createActivities({ db: t.db, secrets: { resolve: async () => ({ api_token: SECRET }), missingHint: () => 'test hint' } });
  });

  after(async () => {
    await api?.close();
    await t?.close();
  });

  it('plans a flow with each step channel and time budget', async () => {
    const { runFlowIds } = await createTestRun(t.db, [{ file: EXAMPLE_FILE, flow: flowFrom(await exampleFlowSource()) }], { env: { baseUrl: api.baseUrl } });
    const plan = await call(acts.planFlow, runFlowIds[0] ?? '');
    assert.equal(plan.flowId, 'examples.public-api-smoke');
    // list_posts: two attempts of 15 s with a 1 s delay; each runStep call runs one attempt (the delay is a durable timer).
    assert.deepEqual(
      plan.steps.map((s) => [s.stepId, s.channel, s.budgetMs]),
      [
        ['create_post', 'api', 30_000],
        ['get_author', 'api', 30_000],
        ['list_posts', 'api', 15_000],
      ],
    );
  });

  it('runs the example flow step by step with the same results as runFlow, storing each step', async () => {
    const flow = flowFrom(await exampleFlowSource());
    const { runId, runFlowIds } = await createTestRun(t.db, [{ file: EXAMPLE_FILE, flow }], { env: { baseUrl: api.baseUrl } });
    const id = runFlowIds[0] ?? '';
    for (let position = 0; position < 3; position++) await call(acts.runStep, { runFlowId: id, position });
    const out = await call(acts.finishFlow, { runFlowId: id, cancelled: false });
    assert.equal(out.status, 'passed');

    const direct = await runFlow(flow, { env: { baseUrl: api.baseUrl } });
    const stored = await t.db.selectFrom('run_steps').selectAll().where('run_id', '=', runId).orderBy('position').execute();
    assert.deepEqual(
      stored.map((s) => [s.position, s.flow_step, s.step_id, s.status, s.attempts, s.message]),
      direct.steps.map((s, i) => [i, i, s.id, s.status, s.attempts, s.message ?? null]),
    );
    const run = await t.db.selectFrom('runs').select(['status', 'started_at']).where('id', '=', runId).executeTakeFirstOrThrow();
    assert.equal(run.status, 'running', 'the run is marked running; the API finishes it');
    const rf = await t.db.selectFrom('run_flows').select(['state', 'status']).where('id', '=', id).executeTakeFirstOrThrow();
    assert.equal((rf.state as unknown as RunState).next, 3);
    assert.equal(rf.status, 'passed');
  });

  it('runs one attempt per call for a step that retries after a delay, and answers a repeated call from the database', async () => {
    const f = flowFrom(
      'flow: W\nid: t.w\nsteps:\n  - id: wait\n    channel: api\n    retry: { attempts: 4, delay: 10m }\n' +
        '    request: { url: "${env.baseUrl}/third-time/acts" }\n    assert: { status: 200 }\n',
    );
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'w.flow.yaml', flow: f }], { env: { baseUrl: api.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const first = await call(acts.runStep, { runFlowId: id, position: 0 });
    assert.deepEqual({ retryInMs: first.retryInMs, attempts: first.attempts, status: first.status }, { retryInMs: 600_000, attempts: 1, status: 'failed' });
    const again = await call(acts.runStep, { runFlowId: id, position: 0 });
    assert.deepEqual(again, { ...first, repeated: true });
    assert.equal(api.hits.get('/third-time/acts'), 1, 'the repeated call did not reach the system under test');
    assert.equal((await stored(id)).length, 0, 'nothing is stored as a result until the step ends');

    const second = await call(acts.runStep, { runFlowId: id, position: 0, attempt: 1 });
    assert.equal(second.attempts, 2);
    const third = await call(acts.runStep, { runFlowId: id, position: 0, attempt: 2 });
    assert.deepEqual({ status: third.status, attempts: third.attempts, retryInMs: third.retryInMs }, { status: 'passed', attempts: 3, retryInMs: undefined });
    assert.deepEqual((await stored(id)).map((s) => `${s.step_id}:${s.status}`), ['wait:passed']);
  });

  it('answers a repeated call for a finished step from the database, without running it again', async () => {
    const { runId, runFlowIds } = await createTestRun(t.db, [{ file: 'c.flow.yaml', flow: cleanupFlow }], { env: { baseUrl: api.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const before = api.hits.get('/fast') ?? 0;
    const first = await call(acts.runStep, { runFlowId: id, position: 0 });
    const again = await call(acts.runStep, { runFlowId: id, position: 0 });
    assert.equal(first.status, 'passed');
    assert.deepEqual(again, { ...first, repeated: true });
    assert.equal((api.hits.get('/fast') ?? 0) - before, 1, 'the system under test was called once');
    const rows = await t.db.selectFrom('run_steps').select('id').where('run_id', '=', runId).execute();
    assert.equal(rows.length, 1);
  });

  it('refuses steps out of order and unknown flow runs without retrying', async () => {
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'c.flow.yaml', flow: cleanupFlow }], { env: { baseUrl: api.baseUrl } });
    for (const input of [
      { runFlowId: runFlowIds[0] ?? '', position: 2 },
      { runFlowId: '00000000-0000-0000-0000-000000000000', position: 0 },
    ]) {
      await assert.rejects(call(acts.runStep, input), (e: unknown) => {
        assert.ok(e instanceof ApplicationFailure);
        assert.equal(e.type, 'InvalidRunState');
        assert.equal(e.nonRetryable, true);
        return true;
      });
    }
  });

  it('after a cancellation, skips main steps and still runs cleanup; a lost browser ends web steps in error', async () => {
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'c.flow.yaml', flow: cleanupFlow }], { env: { baseUrl: api.baseUrl } });
    const id = runFlowIds[0] ?? '';
    await call(acts.runStep, { runFlowId: id, position: 0 });
    const skipped = await call(acts.runStep, { runFlowId: id, position: 1, cancelled: true });
    const tidy = await call(acts.runStep, { runFlowId: id, position: 2, cancelled: true });
    const browser = await call(acts.runStep, { runFlowId: id, position: 3, cancelled: true, browserLost: true });
    assert.deepEqual([skipped.status, tidy.status, browser.status], ['skipped', 'passed', 'error']);
    const steps = await t.db.selectFrom('run_steps').select(['step_id', 'message']).where('run_flow_id', '=', id).orderBy('flow_step').execute();
    assert.equal(steps[1]?.message, 'Skipped because the run was cancelled');
    assert.match(steps[3]?.message ?? '', /browser for this run was lost/);
    assert.equal((await call(acts.finishFlow, { runFlowId: id, cancelled: true })).status, 'cancelled');
  });

  it('notes in the evidence when a step ran again after a lost worker', async () => {
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'c.flow.yaml', flow: cleanupFlow }], { env: { baseUrl: api.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const report = await new MockActivityEnvironment({ attempt: 2 }).run(acts.runStep, { runFlowId: id, position: 0 });
    assert.equal(report.repeated, true);
    const step = await t.db.selectFrom('run_steps').select('evidence').where('run_flow_id', '=', id).executeTakeFirstOrThrow();
    assert.match(JSON.stringify(step.evidence), /ran again \(attempt 2\)/);
  });

  it('resolves secrets in the worker and stores only masked values', async () => {
    const { runId, runFlowIds } = await createTestRun(t.db, [{ file: 't.flow.yaml', flow: tokenFlow }], { env: { baseUrl: api.baseUrl } });
    const report = await call(acts.runStep, { runFlowId: runFlowIds[0] ?? '', position: 0 });
    assert.equal(report.status, 'passed');
    const text = JSON.stringify(await t.db.selectFrom('run_steps').selectAll().where('run_id', '=', runId).execute());
    assert.ok(!text.includes(SECRET));
    assert.ok(text.includes('••••'));
    const state = JSON.stringify(await t.db.selectFrom('run_flows').select('state').where('run_id', '=', runId).execute());
    assert.ok(!state.includes(SECRET), 'no secret value in the stored run state');
  });

  it('carries a mobile run on to another worker on the same Appium session, and ends it when the flow finishes', async () => {
    const appium = await startAppiumStandIn(agentApp());
    try {
      const flow = flowFrom(
        [
          'flow: Agent',
          'id: t.mobile',
          'steps:',
          '  - id: sign_in',
          '    channel: mobile',
          '    actions:',
          '      - fill: { target: { placeholder: Agent ID }, value: A-204 }',
          '      - fill: { target: { testId: pin }, value: "4321" }',
          '      - tap: { role: button, name: Log in }',
          '  - id: balance',
          '    channel: mobile',
          '    actions:',
          '      - expect: { target: { label: Balance }, contains: "12,500" }',
          '',
        ].join('\n'),
      );
      const { runFlowIds } = await createTestRun(t.db, [{ file: 'mobile.flow.yaml', flow }], {
        mobile: { server: appium.url, appPackage: 'com.demo.agent', appActivity: '.MainActivity', actionTimeout: '1s', screenshots: 'off' },
      });
      const id = runFlowIds[0] ?? '';
      const other = createActivities({ db: t.db });
      assert.equal((await call(acts.runStep, { runFlowId: id, position: 0 })).status, 'passed');
      assert.equal(appium.open(), 1, 'the session outlives the activity');
      const second = await call(other.runStep, { runFlowId: id, position: 1 });
      assert.equal(second.status, 'passed', JSON.stringify(await stored(id)));
      assert.equal(appium.capabilities.length, 1, 'one Appium session for the run');
      assert.equal((await call(other.finishFlow, { runFlowId: id, cancelled: false })).status, 'passed');
      assert.equal(appium.open(), 0, 'finishing the flow ended the session');
    } finally {
      await appium.close();
    }
  });
});

describe('unservedMessage', () => {
  it('names the queue and the CW_WORKER_QUEUES value that serves it', () => {
    assert.equal(
      unservedMessage('chainwright-telco'),
      'No worker took this step from the "chainwright-telco" queue, so it did not run. Start a worker that serves it (CW_WORKER_QUEUES including telco, or not set, which serves every queue).',
    );
    assert.equal(unservedMessage('custom'), 'No worker took this step from the "custom" queue, so it did not run. Start a worker that serves it.');
  });
});
