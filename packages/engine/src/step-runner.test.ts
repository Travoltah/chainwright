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
  endRun,
  finishRun,
  runFlow,
  runNextStep,
  startRun,
  stepsInOrder,
  type RunEvent,
  type RunResult,
  type RunState,
  type StepResult,
} from './runner.js';

const SECRET = 'pin-4711-secret';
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
