/**
 * Orchestrated runs against Temporal's local development server and a real Postgres (build plan slice 2.4).
 * Runs when CW_TEST_PG_HOST is set and CW_TEST_TEMPORAL=1 (CI sets both); the first run downloads the Temporal CLI.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CancelledFailure, WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { CANCELLED_MESSAGE, PERF_RESULTS_TYPE, PERF_SUMMARY_TYPE } from '@chainwright/engine';
import { agentApp, k6Installed, startAppiumStandIn, type AppiumStandIn } from '@chainwright/engine/testing';
import type { ArtifactStore } from '@chainwright/runs';
import { startFlowRun } from './client.js';
import { createTestDb, createTestRun, EXAMPLE_FILE, exampleFlowSource, flowFrom, startFakeApi, temporalSkip, type FakeApi, type TestDb } from './test-support.js';
import { createWorkers, type RunningWorkers } from './worker.js';

const flow = (id: string, lines: string[]): ReturnType<typeof flowFrom> => flowFrom([`flow: ${id}`, `id: ${id}`, ...lines, ''].join('\n'));
const api = (id: string, path: string, extra: string[] = []): string[] => [`  - id: ${id}`, '    channel: api', `    request: { url: "\${env.baseUrl}${path}" }`, ...extra];

async function stepsOf(
  t: TestDb,
  runFlowId: string,
): Promise<{ step_id: string; status: string; message: string | null; evidence: unknown; attempts: number }[]> {
  return await t.db
    .selectFrom('run_steps')
    .select(['step_id', 'status', 'message', 'evidence', 'attempts'])
    .where('run_flow_id', '=', runFlowId)
    .orderBy('flow_step')
    .execute();
}

/** Durations (ms) of the durable timers a workflow started, from its history. */
async function timersOf(handle: { fetchHistory(): Promise<{ events?: { timerStartedEventAttributes?: { startToFireTimeout?: { seconds?: unknown } | null } | null }[] | null }> }): Promise<number[]> {
  const history = await handle.fetchHistory();
  return (history.events ?? [])
    .map((e) => e.timerStartedEventAttributes?.startToFireTimeout?.seconds)
    .filter((s) => s !== undefined && s !== null)
    .map((s) => Number(s) * 1000);
}

describe('orchestrated runs with in-process workers (integration)', { skip: temporalSkip }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let fake: FakeApi;
  let workers: RunningWorkers;
  let running: Promise<void>;

  before(async () => {
    t = await createTestDb();
    fake = await startFakeApi();
    env = await TestWorkflowEnvironment.createLocal();
    workers = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId: 'test-worker' });
    running = workers.run();
  });

  after(async () => {
    workers?.shutdown();
    await running;
    await env?.teardown();
    await fake?.close();
    await t?.close();
  });

  it('runs the example flow one activity per step and stores every step', async () => {
    const { runFlowIds } = await createTestRun(t.db, [{ file: EXAMPLE_FILE, flow: flowFrom(await exampleFlowSource()) }], { env: { baseUrl: fake.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const result = await (await startFlowRun(env.client, `flow-${id}`, { runFlowId: id })).result();
    assert.deepEqual(result, { runFlowId: id, flowId: 'examples.public-api-smoke', status: 'passed', steps: 3 });
    assert.deepEqual(
      (await stepsOf(t, id)).map((s) => `${s.step_id}:${s.status}`),
      ['create_post:passed', 'get_author:passed', 'list_posts:passed'],
    );
  });

  it('keeps one browser for a run across web steps, on the worker that holds it', async () => {
    const web = flow('t.web', [
      'steps:',
      '  - id: open',
      '    channel: web',
      '    actions: [{ goto: /page }, { click: { role: button, name: Press } }]',
      '  - id: check',
      '    channel: web',
      '    actions: [{ expect: { target: { text: Clicked }, visible: true } }]',
    ]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'web.flow.yaml', flow: web }], { web: { baseUrl: fake.baseUrl, screenshots: 'off' } });
    const id = runFlowIds[0] ?? '';
    const result = await (await startFlowRun(env.client, `flow-${id}`, { runFlowId: id })).result();
    const steps = await stepsOf(t, id);
    assert.equal(result.status, 'passed', JSON.stringify(steps.map((s) => s.message)));
    assert.equal(workers.workerQueue, 'chainwright-web/test-worker');
  });

  it('runs cleanup after a cancellation and marks the flow run cancelled', async () => {
    const f = flow('t.cancel', ['steps:', ...api('first', '/fast'), ...api('stuck', '/hang'), ...api('after', '/fast'), 'teardown:', ...api('tidy', '/fast')]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'cancel.flow.yaml', flow: f }], { env: { baseUrl: fake.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const handle = await startFlowRun(env.client, `flow-${id}`, { runFlowId: id, heartbeatTimeoutMs: 3_000 });
    await fake.reached('/hang');
    await handle.cancel();
    await assert.rejects(handle.result(), (e: unknown) => e instanceof WorkflowFailedError && e.cause instanceof CancelledFailure);

    const steps = await stepsOf(t, id);
    assert.deepEqual(
      steps.map((s) => `${s.step_id}:${s.status}`),
      ['first:passed', 'stuck:error', 'after:skipped', 'tidy:passed'],
    );
    assert.equal(steps[1]?.message, CANCELLED_MESSAGE);
    assert.equal(steps[2]?.message, 'Skipped because the run was cancelled');
    const rf = await t.db.selectFrom('run_flows').select('status').where('id', '=', id).executeTakeFirstOrThrow();
    assert.equal(rf.status, 'cancelled');
  });
});

describe('USSD steps and queues no worker serves (integration)', { skip: temporalSkip }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let fake: FakeApi;
  let workers: RunningWorkers;
  let running: Promise<void>;

  before(async () => {
    t = await createTestDb();
    fake = await startFakeApi();
    env = await TestWorkflowEnvironment.createLocal();
    // No telco worker: USSD steps have no one to run them.
    workers = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId: 'no-telco', queues: ['flows', 'api'] });
    running = workers.run();
  });

  after(async () => {
    workers?.shutdown();
    await running;
    await env?.teardown();
    await fake?.close();
    await t?.close();
  });

  const ussdFlow = (id: string): ReturnType<typeof flowFrom> =>
    flow(id, [
      'steps:',
      '  - id: dial',
      '    channel: ussd',
      '    inputs: ["1"]',
      '    expect: { finalScreen: "contains:4500" }',
      ...api('after', '/fast'),
      'teardown:',
      ...api('cleanup', '/fast'),
    ]);

  it('ends a step whose queue no worker serves in error naming the queue, and still cleans up', async () => {
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'ussd.flow.yaml', flow: ussdFlow('t.unserved') }], {
      env: { baseUrl: fake.baseUrl },
      ussd: { url: `${fake.baseUrl}/ussd`, serviceCode: '*123#', msisdn: '254700000001' },
    });
    const id = runFlowIds[0] ?? '';
    const result = await (await startFlowRun(env.client, `flow-${id}`, { runFlowId: id, queueWaitMs: 2_000 })).result();
    // A flow run with a step in error has failed; the step itself says why.
    assert.equal(result.status, 'failed');
    const steps = await stepsOf(t, id);
    assert.deepEqual(
      steps.map((s) => `${s.step_id}:${s.status}`),
      ['dial:error', 'after:skipped', 'cleanup:passed'],
    );
    assert.equal(
      steps[0]?.message,
      'No worker took this step from the "chainwright-telco" queue, so it did not run. Start a worker that serves it (CW_WORKER_QUEUES including telco, or not set, which serves every queue).',
    );
    assert.equal(fake.hits.get('/ussd'), undefined, 'the USSD application was never called');
  });

  it("runs a USSD step on a telco worker with the environment's ussd: section", async () => {
    const telco = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId: 'telco', queues: ['telco'] });
    const telcoRunning = telco.run();
    try {
      const { runFlowIds } = await createTestRun(t.db, [{ file: 'ussd.flow.yaml', flow: ussdFlow('t.ussd') }], {
        env: { baseUrl: fake.baseUrl },
        ussd: { url: `${fake.baseUrl}/ussd`, serviceCode: '*123#', msisdn: '254700000001' },
      });
      const id = runFlowIds[0] ?? '';
      const result = await (await startFlowRun(env.client, `flow-${id}`, { runFlowId: id })).result();
      assert.equal(result.status, 'passed');
      const steps = await stepsOf(t, id);
      assert.deepEqual(steps.map((s) => `${s.step_id}:${s.status}`), ['dial:passed', 'after:passed', 'cleanup:passed']);
      assert.match(JSON.stringify(steps[0]?.evidence), /Your balance is 4500/);
      assert.equal(fake.hits.get('/ussd'), 2, 'dialled once and replied once');
    } finally {
      telco.shutdown();
      await telcoRunning;
    }
  });
});

describe('mobile steps on the mobile queue (integration)', { skip: temporalSkip }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let appium: AppiumStandIn;
  let workers: RunningWorkers;
  let running: Promise<void>;
  const stored = new Map<string, string>();
  const artifacts: ArtifactStore = {
    put: async (key, _body, contentType) => {
      stored.set(key, contentType);
    },
    link: async (key) => ({ url: `https://files.test/${key}`, expiresAt: '2030-01-01T00:00:00.000Z' }),
  };

  before(async () => {
    t = await createTestDb();
    appium = await startAppiumStandIn(agentApp());
    env = await TestWorkflowEnvironment.createLocal();
    workers = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId: 'mobile', queues: ['flows', 'mobile'], artifacts });
    running = workers.run();
  });

  after(async () => {
    workers?.shutdown();
    await running;
    await env?.teardown();
    await appium?.close();
    await t?.close();
  });

  it('runs a mobile flow step by step on one Appium session, stores the screenshots, and ends the session', async () => {
    const mobileFlow = flow('t.mobile', [
      'steps:',
      '  - id: sign_in',
      '    channel: mobile',
      '    actions:',
      '      - launch',
      '      - fill: { target: { placeholder: Agent ID }, value: A-204 }',
      '      - fill: { target: { testId: pin }, value: "4321" }',
      '      - tap: { role: button, name: Log in }',
      // A second activity: it passes only if it carries on with the signed-in session.
      '  - id: balance',
      '    channel: mobile',
      '    actions:',
      '      - expect: { target: { label: Balance }, contains: "12,500" }',
    ]);
    const { runId, runFlowIds } = await createTestRun(t.db, [{ file: 'mobile.flow.yaml', flow: mobileFlow }], {
      mobile: { server: appium.url, appPackage: 'com.demo.agent', appActivity: '.MainActivity', actionTimeout: '2s' },
    });
    const id = runFlowIds[0] ?? '';
    const opened = appium.capabilities.length;
    const result = await (await startFlowRun(env.client, `flow-${id}`, { runFlowId: id })).result();
    const steps = await stepsOf(t, id);
    assert.equal(result.status, 'passed', JSON.stringify(steps.map((s) => s.message)));
    assert.deepEqual(steps.map((s) => `${s.step_id}:${s.status}`), ['sign_in:passed', 'balance:passed']);
    assert.equal(appium.capabilities.length - opened, 1, 'one Appium session for the run');
    assert.equal(appium.open(), 0, 'finishing the flow ended the session');
    for (const [i, step] of steps.entries()) {
      const shot = (step.evidence as { kind: string; artifact?: { key: string } }[]).find((e) => e.kind === 'screenshot');
      assert.ok(shot?.artifact, `step ${step.step_id} has a stored screenshot`);
      assert.ok(shot.artifact.key.startsWith(`runs/${runId}/${id}/step-${i + 1}/`));
      assert.equal(stored.get(shot.artifact.key), 'image/png');
    }
  });
});

describe('load tests on the perf queue (integration)', { skip: temporalSkip || (k6Installed() ? false : 'k6 is not installed (CI installs it)') }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let target: Server;
  let url = '';
  let workers: RunningWorkers;
  let running: Promise<void>;

  before(async () => {
    t = await createTestDb();
    target = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    env = await TestWorkflowEnvironment.createLocal();
    // Only the flows and perf queues: the load test cannot run anywhere else.
    workers = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId: 'perf', queues: ['flows', 'perf'] });
    running = workers.run();
  });

  after(async () => {
    workers?.shutdown();
    await running;
    await env?.teardown();
    target?.closeAllConnections();
    await new Promise((r) => target?.close(r));
    await t?.close();
  });

  it('runs a perf step with k6 on the perf queue and keeps its summary and requests over time', async () => {
    const loadFlow = flow('t.load', [
      'steps:',
      '  - id: load',
      '    channel: perf',
      '    request: { url: "${env.target}/" }',
      '    profile: { users: 2, duration: 3s, thresholds: { errors: 1% } }',
    ]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'load.flow.yaml', flow: loadFlow }], { env: { target: url }, perf: { hosts: ['127.0.0.1'] } });
    const id = runFlowIds[0] ?? '';
    const result = await (await startFlowRun(env.client, `flow-${id}`, { runFlowId: id })).result();
    const steps = await stepsOf(t, id);
    assert.equal(result.status, 'passed', JSON.stringify(steps.map((s) => s.message)));
    const evidence = steps[0]?.evidence as { contentType?: string; content: string }[];
    assert.match(evidence.find((e) => e.contentType === PERF_SUMMARY_TYPE)?.content ?? '', /requests from 2 users/);
    assert.ok((JSON.parse(evidence.find((e) => e.contentType === PERF_RESULTS_TYPE)?.content ?? '{"series":[]}') as { series: unknown[] }).series.length >= 1);
  });
});

describe('a worker killed mid-run (integration)', { skip: temporalSkip }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let fake: FakeApi;
  const children: ChildProcess[] = [];

  /** Starts the real worker process (dist/main.js) and resolves when it serves its queues. */
  const startWorkerProcess = (): Promise<ChildProcess> =>
    new Promise((resolveStarted, reject) => {
      const child = spawn(process.execPath, [resolve(process.cwd(), 'services/orchestrator/dist/main.js')], {
        env: {
          ...process.env,
          CW_TEMPORAL_ADDRESS: env.address,
          CW_DB_HOST: t.settings.host,
          CW_DB_PORT: String(t.settings.port),
          CW_DB_USER: t.settings.user,
          CW_DB_PASSWORD: t.settings.password,
          CW_DB_NAME: t.settings.database,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let output = '';
      const onData = (chunk: Buffer): void => {
        output += chunk.toString();
        if (output.includes('serving chainwright-flows')) resolveStarted(child);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', (c: Buffer) => (output += c.toString()));
      child.on('exit', (code) => reject(new Error(`The worker exited early (code ${code}): ${output}`)));
    });

  before(async () => {
    t = await createTestDb();
    fake = await startFakeApi();
    env = await TestWorkflowEnvironment.createLocal();
  });

  after(async () => {
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    await env?.teardown();
    await fake?.close();
    await t?.close();
  });

  it('finishes the run on a new worker after the first one is killed mid-step', async () => {
    const f = flow('t.crash', ['steps:', ...api('first', '/fast'), ...api('slow', '/slow-once'), ...api('last', '/fast')]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'crash.flow.yaml', flow: f }], { env: { baseUrl: fake.baseUrl } });
    const id = runFlowIds[0] ?? '';

    const first = await startWorkerProcess();
    const handle = await startFlowRun(env.client, `flow-${id}`, { runFlowId: id, heartbeatTimeoutMs: 3_000 });
    await fake.reached('/slow-once');
    first.kill('SIGKILL');
    await new Promise((r) => first.once('exit', r));

    await startWorkerProcess();
    const result = await handle.result();
    assert.equal(result.status, 'passed');

    const steps = await stepsOf(t, id);
    assert.deepEqual(
      steps.map((s) => `${s.step_id}:${s.status}`),
      ['first:passed', 'slow:passed', 'last:passed'],
      'each step is stored once, in order',
    );
    assert.equal(fake.hits.get('/slow-once'), 2, 'the slow step reached the system under test twice');
    assert.match(JSON.stringify(steps[1]?.evidence), /ran again \(attempt 2\)/);
  });
});

describe('a long SMS wait across a worker restart (integration)', { skip: temporalSkip }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let fake: FakeApi;
  let workers: RunningWorkers | undefined;
  let running: Promise<void> | undefined;

  before(async () => {
    t = await createTestDb();
    fake = await startFakeApi();
    env = await TestWorkflowEnvironment.createLocal();
  });

  after(async () => {
    workers?.shutdown();
    await running;
    await env?.teardown();
    await fake?.close();
    await t?.close();
  });

  const start = async (workerId: string): Promise<void> => {
    workers = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId });
    running = workers.run();
  };

  it('checks briefly, waits in durable timers, and finds the SMS on a new worker after a restart', async () => {
    const f = flow('t.sms', [
      'steps:',
      '  - id: receipt',
      '    channel: sms',
      '    waitFor: { to: "254700000001", contains: TX9F2K, timeout: 2m }',
      "    extract: { ref: 'regex:(TX\\w+)' }",
      ...api('after', '/fast'),
    ]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'sms.flow.yaml', flow: f }], {
      env: { baseUrl: fake.baseUrl },
      sms: { inbox: fake.baseUrl, pollInterval: '500ms' },
    });
    const id = runFlowIds[0] ?? '';
    await start('sms-1');
    const handle = await startFlowRun(env.client, `flow-${id}`, { runFlowId: id, heartbeatTimeoutMs: 3_000 });
    // The first check ran; then the step waits in a timer, holding no worker.
    for (let i = 0; i < 200 && (await timersOf(handle)).length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await timersOf(handle), [10_000]);
    workers?.shutdown();
    await running;

    fake.sendSms('254700000001', 'Cash-out TX9F2K: KES 500 paid to agent 40211.');
    await start('sms-2');
    const result = await handle.result();
    assert.equal(result.status, 'passed');
    const steps = await stepsOf(t, id);
    assert.deepEqual(steps.map((s) => `${s.step_id}:${s.status}:${s.attempts}`), ['receipt:passed:1', 'after:passed:1'], 'one stored result for the whole wait');
    assert.match(JSON.stringify(steps[0]?.evidence), /Cash-out TX9F2K/);
    const rf = await t.db.selectFrom('run_flows').select('state').where('id', '=', id).executeTakeFirstOrThrow();
    assert.deepEqual((rf.state as { memory?: unknown }).memory, { sms: { taken: ['sms-1'] } });
  });
});

describe('durable waits between retries (integration)', { skip: temporalSkip }, () => {
  let env: TestWorkflowEnvironment;
  let t: TestDb;
  let fake: FakeApi;
  let workers: RunningWorkers;
  let running: Promise<void>;

  before(async () => {
    t = await createTestDb();
    fake = await startFakeApi();
    // Time-skipping server: while the test waits for a result, timers fire at once when nothing else is running.
    env = await TestWorkflowEnvironment.createTimeSkipping();
    workers = await createWorkers({ connection: env.nativeConnection, db: t.db, workerId: 'skip-worker' });
    running = workers.run();
  });

  after(async () => {
    workers?.shutdown();
    await running;
    await env?.teardown();
    await fake?.close();
    await t?.close();
  });

  it('waits 10 minutes twice between attempts in durable timers, holding no worker', async () => {
    const f = flow('t.wait', ['steps:', ...api('until_ready', '/third-time/wait', ['    retry: { attempts: 5, delay: 10m }', '    assert: { status: 200 }']), ...api('next', '/fast')]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'wait.flow.yaml', flow: f }], { env: { baseUrl: fake.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const started = Date.now();
    const handle = await startFlowRun(env.client, `flow-${id}`, { runFlowId: id });
    const result = await handle.result();

    // A worker sleeping through the waits would take 20 minutes; the timers are skipped only because no
    // activity is running while they wait.
    assert.ok(Date.now() - started < 60_000, `took ${Date.now() - started} ms`);
    assert.equal(result.status, 'passed');
    assert.deepEqual(await timersOf(handle), [600_000, 600_000]);
    assert.equal(fake.hits.get('/third-time/wait'), 3);
    const steps = await stepsOf(t, id);
    assert.deepEqual(
      steps.map((s) => `${s.step_id}:${s.status}:${s.attempts}`),
      ['until_ready:passed:3', 'next:passed:1'],
      'one stored result per step, with every attempt counted',
    );
  });

  it('runs cleanup when the run is cancelled while a step waits to retry', async () => {
    const f = flow('t.waitcancel', [
      'steps:',
      ...api('until_ready', '/third-time/cancel', ['    retry: { attempts: 5, delay: 10m }', '    assert: { status: 200 }']),
      ...api('after', '/fast'),
      'teardown:',
      ...api('tidy', '/fast'),
    ]);
    const { runFlowIds } = await createTestRun(t.db, [{ file: 'waitcancel.flow.yaml', flow: f }], { env: { baseUrl: fake.baseUrl } });
    const id = runFlowIds[0] ?? '';
    const handle = await startFlowRun(env.client, `flow-${id}`, { runFlowId: id });
    // Time only moves while the test waits for a result, so the workflow stays in its first 10-minute wait.
    for (let i = 0; i < 100 && (await timersOf(handle)).length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await timersOf(handle), [600_000]);
    await handle.cancel();
    await assert.rejects(handle.result(), (e: unknown) => e instanceof WorkflowFailedError && e.cause instanceof CancelledFailure);

    const steps = await stepsOf(t, id);
    assert.deepEqual(
      steps.map((s) => `${s.step_id}:${s.status}:${s.attempts}`),
      ['until_ready:error:1', 'after:skipped:0', 'tidy:passed:1'],
    );
    assert.equal(steps[0]?.message, CANCELLED_MESSAGE);
    assert.equal(fake.hits.get('/third-time/cancel'), 1, 'no attempt after the cancellation');
    const rf = await t.db.selectFrom('run_flows').select('status').where('id', '=', id).executeTakeFirstOrThrow();
    assert.equal(rf.status, 'cancelled');
  });
});
