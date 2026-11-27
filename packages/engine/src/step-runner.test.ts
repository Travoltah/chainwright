/**
 * The step-level API (build plan slice 2.1): a flow run one step at a time, with the state passed through JSON
 * between steps as a Temporal activity would, gives the same results as runFlow.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import {
  CANCELLED_MESSAGE,
  endRun,
  finishRun,
  runFlow,
  runNextStep,
  startRun,
  stepsInOrder,
  stepTimeBudget,
  type RunEvent,
  type RunResult,
  type RunState,
  type StepResult,
} from './runner.js';

const SECRET = 'pin-4711-secret';
const polls = new Map<string, number>();
let server: Server;
let baseUrl = '';

before(async () => {
  server = createServer((req, res) => {
    const json = (status: number, payload: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/cashout') return json(201, { ref: 'TX1', amount: 500 });
    if (req.url === '/transactions/TX1') return json(200, { ref: 'TX1', state: 'COMPLETED' });
    if (req.url === '/login') return json(req.headers['x-pin'] === SECRET ? 200 : 401, { ok: true });
    if (req.url === '/broken') return json(500, { error: 'down' });
    if (req.url === '/reversals') return json(202, { accepted: true });
    if (req.url?.startsWith('/poll/')) {
      // Answers PENDING until the third call for each key.
      const key = req.url.slice('/poll/'.length);
      const n = (polls.get(key) ?? 0) + 1;
      polls.set(key, n);
      return json(200, { state: n >= 3 ? 'DONE' : 'PENDING', call: n });
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const chained = `flow: Cash-out
id: t.cashout
setup:
  - id: login
    channel: api
    request: { url: "\${env.baseUrl}/login", headers: { X-Pin: "\${secrets.pin}" } }
    assert: { status: 200 }
steps:
  - id: cashout
    channel: api
    request: { method: POST, url: "\${env.baseUrl}/cashout" }
    extract: { ref: body.ref }
    assert: { status: 201 }
  - id: check
    channel: api
    request: { url: "\${env.baseUrl}/transactions/\${cashout.ref}" }
    assert: { status: 200, body.state: COMPLETED }
teardown:
  - id: reverse
    channel: api
    request: { method: POST, url: "\${env.baseUrl}/reversals", body: { ref: "\${cashout.ref}" } }
    assert: { status: 202 }
`;

const failing = `flow: Fails early
id: t.fails
steps:
  - id: broken
    channel: api
    request: { url: "\${env.baseUrl}/broken" }
    assert: { status: 200 }
  - id: cashout
    channel: api
    request: { method: POST, url: "\${env.baseUrl}/cashout" }
    extract: { ref: body.ref }
  - id: always
    runAlways: true
    channel: api
    request: { url: "\${env.baseUrl}/transactions/TX1" }
  - id: plain
    channel: api
    intent: Check the balance
teardown:
  - id: reverse
    channel: api
    request: { method: POST, url: "\${env.baseUrl}/reversals", body: { ref: "\${cashout.ref}" } }
`;

/** Results as JSON (as they cross a process boundary), without timings, which differ between two runs. */
const comparable = (steps: StepResult[]): unknown =>
  (JSON.parse(JSON.stringify(steps)) as StepResult[]).map(({ durationMs: _d, evidence, ...rest }) => ({
    ...rest,
    evidence: evidence.map((e) => ({ ...e, label: e.label.replace(/ in \d+ ms$/, ''), content: e.content.replace(/^date: .*$/gim, '') })),
  }));

const describeEvent = (e: RunEvent): string => (e.type === 'step:end' ? `end ${e.result.id}` : e.type === 'step:start' ? `start ${e.step.id}` : e.type);

/** Runs one step per call, with a JSON round trip and fresh adapters each time, like separate activities. */
async function runStepByStep(flow: Flow, secrets: Record<string, string>): Promise<{ result: RunResult; states: string[]; events: RunEvent[] }> {
  let stateJson = JSON.stringify(startRun(flow));
  const states = [stateJson];
  const steps: StepResult[] = [];
  const events: RunEvent[] = [];
  for (;;) {
    const adapters = createDefaultAdapters({ secrets });
    try {
      const next = await runNextStep(flow, JSON.parse(stateJson) as RunState, { env: { baseUrl }, secrets, adapters, onEvent: (e) => events.push(e) });
      if (next === null) {
        await endRun(JSON.parse(stateJson) as RunState, adapters);
        break;
      }
      steps.push(JSON.parse(JSON.stringify(next.result)) as StepResult);
      stateJson = JSON.stringify(next.state);
      states.push(stateJson);
    } finally {
      await adapters.close();
    }
  }
  return { result: finishRun(flow, JSON.parse(stateJson) as RunState, steps), states, events };
}

describe('step-level runner', () => {
  for (const [name, yaml] of [
    ['a passing flow with chained values and cleanup', chained],
    ['a flow that fails, skips, runs always and cleans up', failing],
  ] as const) {
    it(`gives the same results as runFlow for ${name}`, async () => {
      const flow = flowFrom(yaml);
      const secrets = { pin: SECRET };
      const events: RunEvent[] = [];
      const whole = await runFlow(flow, { env: { baseUrl }, secrets, onEvent: (e) => events.push(e) });
      const stepwise = await runStepByStep(flow, secrets);

      assert.equal(stepwise.result.status, whole.status);
      assert.deepEqual(comparable(stepwise.result.steps), comparable(whole.steps));
      assert.deepEqual(stepwise.events.map(describeEvent), events.filter((e) => e.type !== 'run:end').map(describeEvent));
      assert.equal(stepwise.states.length, stepsInOrder(flow).length + 1);
    });
  }

  it('reports the expected statuses for the failing flow', async () => {
    const { result } = await runStepByStep(flowFrom(failing), {});
    assert.equal(result.status, 'failed');
    assert.deepEqual(
      result.steps.map((s) => `${s.id}:${s.status}`),
      ['broken:failed', 'cashout:skipped', 'always:passed', 'plain:skipped', 'reverse:skipped'],
    );
  });

  it('never puts secret values in the state', async () => {
    const { states, result } = await runStepByStep(flowFrom(chained), { pin: SECRET });
    assert.equal(result.status, 'passed', 'the secret reached the server');
    for (const state of states) assert.ok(!state.includes(SECRET));
  });

  it('carries saved values, the next position and the run id in the state', async () => {
    const flow = flowFrom(chained);
    const adapters = createDefaultAdapters({});
    try {
      const first = startRun(flow, { runId: 'run-1' });
      const login = await runNextStep(flow, first, { env: { baseUrl }, secrets: { pin: SECRET }, adapters });
      assert.ok(login);
      const cashout = await runNextStep(flow, login.state, { env: { baseUrl }, adapters });
      assert.ok(cashout);
      assert.deepEqual(first, { ...first, next: 0, stepValues: {} }, 'the input state is not changed');
      assert.equal(cashout.state.runId, 'run-1');
      assert.equal(cashout.state.next, 2);
      assert.equal(cashout.state.stepValues['cashout']?.['ref'], 'TX1');
      assert.equal(cashout.state.blocked, false);
    } finally {
      await adapters.close();
    }
  });

  it('after a cancellation, skips main steps (even runAlways) as cancelled and still runs teardown', async () => {
    const flow = flowFrom(failing);
    const adapters = createDefaultAdapters({});
    try {
      let state = startRun(flow);
      const results: StepResult[] = [];
      for (let next; (next = await runNextStep(flow, state, { env: { baseUrl }, adapters, cancelled: true })) !== null; ) {
        state = next.state;
        results.push(next.result);
      }
      assert.deepEqual(
        results.map((r) => `${r.id}:${r.status}:${r.message ?? ''}`),
        [
          'broken:skipped:Skipped because the run was cancelled',
          'cashout:skipped:Skipped because the run was cancelled',
          'always:skipped:Skipped because the run was cancelled',
          'plain:skipped:Skipped because the run was cancelled',
          'reverse:skipped:Skipped because it needs values from steps that did not run: cashout',
        ],
      );
      assert.equal(state.blocked, true);
    } finally {
      await adapters.close();
    }
  });

  it('stops a running step when its signal is aborted, and blocks the rest', async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/`;
    const flow = flowFrom(`flow: Hang\nid: t.hang\nsteps:\n  - id: stuck\n    channel: api\n    retry: { attempts: 3 }\n    request: { url: "${url}" }\n`);
    const adapters = createDefaultAdapters({});
    const controller = new AbortController();
    try {
      setTimeout(() => controller.abort(), 100);
      const started = Date.now();
      const next = await runNextStep(flow, startRun(flow), { adapters, signal: controller.signal });
      assert.ok(next);
      assert.equal(next.result.status, 'error');
      assert.equal(next.result.message, CANCELLED_MESSAGE);
      assert.equal(next.result.attempts, 1, 'no retry after a cancellation');
      assert.equal(next.state.blocked, true);
      assert.ok(Date.now() - started < 5_000);
    } finally {
      await adapters.close();
      hang.closeAllConnections();
      hang.close();
    }
  });

  it('with durableRetries, returns between attempts so the wait can happen elsewhere', async () => {
    const flow = flowFrom(
      `flow: Poll
id: t.poll
steps:
  - id: wait_done
    channel: api
    retry: { attempts: 5, delay: 10m }
` +
        `    request: { url: "${baseUrl}/poll/durable" }
    assert: { body.state: DONE }
` +
        `  - id: after
    channel: api
    request: { url: "${baseUrl}/transactions/TX1" }
`,
    );
    const adapters = createDefaultAdapters({});
    const events: string[] = [];
    try {
      let state = startRun(flow);
      const waits: number[] = [];
      const started = Date.now();
      let next = await runNextStep(flow, state, { adapters, durableRetries: true, onEvent: (e) => events.push(e.type) });
      while (next?.retryInMs !== undefined) {
        waits.push(next.retryInMs);
        assert.equal(next.state.next, 0, 'the same step runs again');
        state = JSON.parse(JSON.stringify(next.state)) as RunState;
        next = await runNextStep(flow, state, { adapters, durableRetries: true, onEvent: (e) => events.push(e.type) });
      }
      assert.ok(next);
      assert.deepEqual(waits, [600_000, 600_000], 'two 10-minute waits, neither spent in this process');
      assert.ok(Date.now() - started < 5_000);
      assert.equal(next.result.status, 'passed');
      assert.equal(next.result.attempts, 3);
      assert.equal(next.state.next, 1);
      assert.equal(next.state.attempt, undefined, 'the attempt count is cleared once the step ends');
      assert.deepEqual(events, ['step:start', 'step:end'], 'one start and one end for the whole step');
    } finally {
      await adapters.close();
    }
  });

  it('ends a step that was waiting to retry as cancelled, with the attempts it made', async () => {
    const flow = flowFrom(
      `flow: Poll
id: t.poll2
steps:
  - id: wait_done
    channel: api
    retry: { attempts: 5, delay: 10m }
` +
        `    request: { url: "${baseUrl}/poll/cancelled" }
    assert: { body.state: DONE }
` +
        `teardown:
  - id: cleanup
    channel: api
    request: { method: POST, url: "${baseUrl}/reversals" }
`,
    );
    const adapters = createDefaultAdapters({});
    try {
      const first = await runNextStep(flow, startRun(flow), { adapters, durableRetries: true });
      assert.equal(first?.retryInMs, 600_000);
      assert.ok(first);
      const stopped = await runNextStep(flow, first.state, { adapters, durableRetries: true, cancelled: true });
      assert.ok(stopped);
      assert.equal(stopped.result.status, 'error');
      assert.equal(stopped.result.message, CANCELLED_MESSAGE);
      assert.equal(stopped.result.attempts, 1);
      assert.equal(stopped.state.blocked, true);
      const cleanup = await runNextStep(flow, stopped.state, { adapters, durableRetries: true, cancelled: true });
      assert.equal(cleanup?.result.status, 'passed', 'teardown still runs');
    } finally {
      await adapters.close();
    }
  });

  it('cancels a whole run through its signal: the step stops, the rest is skipped, teardown runs uninterrupted', async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/`;
    const flow = flowFrom(
      `flow: Hang
id: t.hang2
steps:
  - id: stuck
    channel: api
    request: { url: "${url}" }
` +
        `  - id: later
    channel: api
    runAlways: true
    request: { url: "${baseUrl}/transactions/TX1" }
` +
        `teardown:
  - id: cleanup
    channel: api
    request: { method: POST, url: "${baseUrl}/reversals" }
`,
    );
    const controller = new AbortController();
    try {
      setTimeout(() => controller.abort(), 100);
      const result = await runFlow(flow, { signal: controller.signal });
      assert.deepEqual(
        result.steps.map((r) => `${r.id}:${r.status}`),
        ['stuck:error', 'later:skipped', 'cleanup:passed'],
      );
      assert.equal(result.steps[0]?.message, CANCELLED_MESSAGE);
    } finally {
      hang.closeAllConnections();
      hang.close();
    }
  });

  it('stops waiting between in-process retries when the run is cancelled', async () => {
    const flow = flowFrom(
      `flow: Poll
id: t.poll3
steps:
  - id: wait_done
    channel: api
    retry: { attempts: 5, delay: 10m }
` +
        `    request: { url: "${baseUrl}/poll/in-process" }
    assert: { body.state: DONE }
`,
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const result = await runFlow(flow, { signal: controller.signal });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(result.steps[0]?.status, 'error');
    assert.equal(result.steps[0]?.message, CANCELLED_MESSAGE);
    assert.equal(result.steps[0]?.attempts, 1);
  });

  it('works out each step time budget from its timeout, retries and delays', () => {
    const flow = flowFrom(
      'flow: B\nid: t.b\nsteps:\n  - id: a\n    channel: api\n    request: { url: "http://x" }\n' +
        '  - id: b\n    channel: api\n    timeout: 5s\n    retry: { attempts: 3, delay: 2s }\n    request: { url: "http://x" }\n',
    );
    assert.deepEqual(
      stepsInOrder(flow).map(({ step }) => stepTimeBudget(step)),
      [30_000, 3 * 5_000 + 2 * 2_000],
    );
    assert.deepEqual(
      stepsInOrder(flow).map(({ step }) => stepTimeBudget(step, undefined, { durableRetries: true })),
      [30_000, 5_000],
      'with durable retries, a call runs one attempt',
    );
  });

  it('returns null after the last step and refuses a state from another flow', async () => {
    const flow = flowFrom(chained);
    const adapters = createDefaultAdapters({});
    try {
      const done: RunState = { ...startRun(flow), next: stepsInOrder(flow).length };
      assert.equal(await runNextStep(flow, done, { adapters }), null);
      await assert.rejects(runNextStep(flowFrom(failing), startRun(flow), { adapters }), /belongs to flow "t.cashout"/);
    } finally {
      await adapters.close();
    }
  });
});
