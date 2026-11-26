/** Starting flow runs from other services (the API uses this from slice 2.5). */
import type { Client, WorkflowHandle } from '@temporalio/client';
import type { flowRun } from './workflows.js';
import { FLOWS_QUEUE, type FlowRunInput } from './types.js';

/** Starts the flowRun workflow with the run id as its workflow id. */
export async function startFlowRun(client: Client, input: FlowRunInput, taskQueue = FLOWS_QUEUE): Promise<WorkflowHandle<typeof flowRun>> {
  return await client.workflow.start<typeof flowRun>('flowRun', { taskQueue, workflowId: input.runId, args: [input] });
}
