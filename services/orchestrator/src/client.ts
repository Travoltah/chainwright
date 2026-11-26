/** Starting runs from other services. The API starts suiteRun through @chainwright/runs names directly. */
import type { Client, WorkflowHandle } from '@temporalio/client';
import type { flowRun, suiteRun } from './workflows.js';
import { QUEUES, WORKFLOWS, type FlowRunInput, type SuiteRunInput } from './types.js';

/** Starts the flowRun workflow for one stored flow run. */
export async function startFlowRun(client: Client, workflowId: string, input: FlowRunInput): Promise<WorkflowHandle<typeof flowRun>> {
  return await client.workflow.start<typeof flowRun>(WORKFLOWS.flowRun, { taskQueue: QUEUES.flows, workflowId, args: [input] });
}

/** Starts the suiteRun workflow for a stored run; the workflow id is the run id. */
export async function startSuiteRun(client: Client, input: SuiteRunInput): Promise<WorkflowHandle<typeof suiteRun>> {
  return await client.workflow.start<typeof suiteRun>(WORKFLOWS.suiteRun, { taskQueue: QUEUES.flows, workflowId: input.runId, args: [input] });
}
