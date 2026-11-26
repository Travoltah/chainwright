/** Starting flow runs from other services (the API uses this from slice 2.5). */
import type { Client, WorkflowHandle } from '@temporalio/client';
import type { flowRun } from './workflows.js';
import { QUEUES, type FlowRunInput } from './types.js';

/** Starts the flowRun workflow for one stored flow run. */
export async function startFlowRun(client: Client, workflowId: string, input: FlowRunInput): Promise<WorkflowHandle<typeof flowRun>> {
  return await client.workflow.start<typeof flowRun>('flowRun', { taskQueue: QUEUES.flows, workflowId, args: [input] });
}
