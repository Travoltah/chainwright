import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { runFlow } from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import { createActivities } from './activities.js';
import { EXAMPLE_FILE, exampleFlowSource, startFakePublicApi } from './test-support.js';

const SECRET = 'worker-secret-value-42';
const tokenFlow = [
  'flow: Token',
  'id: t.token',
  'steps:',
  '  - id: whoami',
  '    channel: api',
  '    request: { url: "${env.baseUrl}/whoami", headers: { X-Token: "${secrets.api_token}" } }',
  '    assert: { status: 200, body.token: "${secrets.api_token}" }',
  '',
].join('\n');

describe('orchestrator activities', () => {
  let api: Awaited<ReturnType<typeof startFakePublicApi>>;

  before(async () => {
    api = await startFakePublicApi();
  });

  after(async () => {
    await api.close();
  });

  it('runs the example flow with the same step results as runFlow', async () => {
    const source = await exampleFlowSource();
    const out = await createActivities().runWholeFlow({ runId: 'r1', file: EXAMPLE_FILE, flowSource: source, env: { baseUrl: api.baseUrl } });
    const flow = parseFlow(source).flow;
    assert.ok(flow);
    const direct = await runFlow(flow, { env: { baseUrl: api.baseUrl } });
    assert.equal(out.status, 'passed');
    assert.equal(out.flowId, 'examples.public-api-smoke');
    assert.deepEqual(
      out.steps.map((s) => [s.id, s.phase, s.status, s.attempts, s.message]),
      direct.steps.map((s) => [s.id, s.phase, s.status, s.attempts, s.message]),
    );
    assert.ok(!JSON.stringify(out).includes('Sincere@april.biz'), 'extracted values and evidence stay out of the output');
  });

  it('resolves secrets in the worker and masks them', async () => {
    const activities = createActivities({ secrets: { resolve: async () => ({ api_token: SECRET }), missingHint: () => '' } });
    const out = await activities.runWholeFlow({ runId: 'r2', file: 't.flow.yaml', flowSource: tokenFlow, env: { baseUrl: api.baseUrl } });
    assert.equal(out.status, 'passed');
    assert.ok(!JSON.stringify(out).includes(SECRET));
  });

  it('says how to give the worker secrets when it has none', async () => {
    const out = await createActivities().runWholeFlow({ runId: 'r3', file: 't.flow.yaml', flowSource: tokenFlow, env: { baseUrl: api.baseUrl } });
    assert.equal(out.status, 'failed');
    assert.match(out.steps[0]?.message ?? '', /Secret "api_token" is not set\. This worker has no secrets folder\. Set CW_SECRETS_DIR/);
  });

  it('refuses invalid flows and data rows without retrying', async () => {
    const activities = createActivities();
    const rows = ['flow: Rows', 'id: t.rows', 'data: [{ a: 1 }]', 'steps:', '  - id: s', '    channel: api', '    request: { url: "http://x" }', ''].join('\n');
    for (const [source, pattern] of [
      ['flow: Broken\nsteps: 3\n', /bad\.flow\.yaml cannot run/],
      [rows, /data: section/],
    ] as const) {
      await assert.rejects(activities.runWholeFlow({ runId: 'r4', file: 'bad.flow.yaml', flowSource: source }), (e: unknown) => {
        assert.ok(e instanceof ApplicationFailure);
        assert.equal(e.type, 'InvalidFlow');
        assert.equal(e.nonRetryable, true);
        assert.match(e.message, pattern);
        return true;
      });
    }
  });
});
