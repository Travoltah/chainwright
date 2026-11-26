/**
 * Temporal workflows (ADR 0017). Workflow code is deterministic and holds no execution logic: it calls
 * activities, which call the engine. Walking skeleton (slice 2.3): the whole flow is one activity.
 */
import { proxyActivities } from '@temporalio/workflow';
import type { FlowActivities, FlowRunInput, FlowRunOutput } from './types.js';

const { runWholeFlow } = proxyActivities<FlowActivities>({
  startToCloseTimeout: '1 hour',
  // Retries cover lost workers and infrastructure errors; a failed check is a result, not an error.
  retry: { maximumAttempts: 3, nonRetryableErrorTypes: ['InvalidFlow'] },
});

/** Runs one flow and returns its outcome. The workflow id is the run id. */
export async function flowRun(input: FlowRunInput): Promise<FlowRunOutput> {
  return await runWholeFlow(input);
}
