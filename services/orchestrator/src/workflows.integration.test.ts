/**
 * The walking skeleton against Temporal's local development server (build plan slice 2.3). Runs when
 * CW_TEST_TEMPORAL=1 (CI sets it); the first run downloads the Temporal CLI.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import type { Worker } from '@temporalio/worker';
import { createActivities } from './activities.js';
import { startFlowRun } from './client.js';
import { EXAMPLE_FILE, exampleFlowSource, startFakePublicApi } from './test-support.js';
import { FLOWS_QUEUE } from './types.js';
import { createWorker } from './worker.js';

const enabled = process.env['CW_TEST_TEMPORAL'] === '1';

describe('flowRun workflow (integration)', { skip: enabled ? false : 'set CW_TEST_TEMPORAL=1 to run' }, () => {
  let env: TestWorkflowEnvironment;
  let worker: Worker;
  let running: Promise<void>;
  let api: Awaited<ReturnType<typeof startFakePublicApi>>;

  before(async () => {
    api = await startFakePublicApi();
    env = await TestWorkflowEnvironment.createLocal();
    worker = await createWorker({ connection: env.nativeConnection, taskQueue: FLOWS_QUEUE, activities: createActivities() });
    running = worker.run();
  });

  after(async () => {
    worker?.shutdown();
    await running;
    await env?.teardown();
    await api?.close();
  });

  it('runs the example flow through Temporal', async () => {
    const handle = await startFlowRun(env.client, {
      runId: 'test-run-example',
      file: EXAMPLE_FILE,
      flowSource: await exampleFlowSource(),
      env: { baseUrl: api.baseUrl },
    });
    assert.equal(handle.workflowId, 'test-run-example');
    const result = await handle.result();
    assert.equal(result.status, 'passed');
    assert.deepEqual(
      result.steps.map((s) => `${s.id}:${s.status}`),
      ['create_post:passed', 'get_author:passed', 'list_posts:passed'],
    );
  });

  it('fails the workflow at once for an invalid flow, with the reason', async () => {
    const handle = await startFlowRun(env.client, { runId: 'test-run-invalid', file: 'bad.flow.yaml', flowSource: 'flow: Bad\nsteps: 3\n' });
    await assert.rejects(handle.result(), (e: unknown) => {
      assert.ok(e instanceof WorkflowFailedError);
      // Temporal wraps it: workflow failed -> activity failed -> our InvalidFlow failure with the plain message.
      const messages: string[] = [];
      for (let c: unknown = e; c instanceof Error; c = c.cause) messages.push(c.message);
      assert.ok(messages.some((m) => /bad\.flow\.yaml cannot run/.test(m)), messages.join(' / '));
      return true;
    });
  });
});
