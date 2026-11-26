/**
 * Inputs and outputs of the orchestrator's workflows and activities (ADR 0017). Imported by workflow code, so
 * it must not import Node modules or the engine at run time (type imports only). Payloads carry ids, positions
 * and statuses only: flows, run state and results live in Postgres.
 */
import type { StepStatus } from '@chainwright/engine';
import type { FlowRunStatus } from '@chainwright/store';
import { QUEUES, type QueueName, type RunProblem, type SuiteRunOutput } from '@chainwright/runs/workflow-api';

export { QUEUES, WORKFLOWS, type QueueName, type RunProblem, type SuiteRunInput, type SuiteRunOutput } from '@chainwright/runs/workflow-api';
export const QUEUE_NAMES = Object.keys(QUEUES) as QueueName[];

/** The task queue a step of this channel runs on. */
export function queueForChannel(channel: string): string {
  switch (channel) {
    case 'api':
    case 'db':
      return QUEUES.api;
    case 'web':
      return QUEUES.web;
    case 'ussd':
    case 'sms':
      return QUEUES.telco;
    case 'mobile':
      return QUEUES.mobile;
    case 'perf':
      return QUEUES.perf;
    default:
      return QUEUES.api;
  }
}

/** Input of the flowRun workflow: one flow (or one data row of a flow) stored in run_flows. */
export interface FlowRunInput {
  runFlowId: string;
  /** How long a step may go without a heartbeat before Temporal gives it to another worker. Default 30 s. */
  heartbeatTimeoutMs?: number;
}

export interface PlannedStep {
  stepId: string;
  channel: string;
  /** The engine's time budget for the step (timeouts and retries), in milliseconds. */
  budgetMs: number;
}

export interface FlowPlan {
  runFlowId: string;
  flowId: string;
  steps: PlannedStep[];
}

export interface StepInput {
  runFlowId: string;
  /** The step's position in setup, steps, teardown. */
  position: number;
  /** The run was cancelled: skip main steps, still run teardown. */
  cancelled?: boolean;
  /** The worker that held this run's browser is gone: web steps end in error without running. */
  browserLost?: boolean;
}

export interface StepReport {
  position: number;
  stepId: string;
  status: StepStatus;
  /** Later main steps will be skipped. */
  blocked: boolean;
  /** For web steps: the queue of the worker that now holds this run's browser. */
  workerQueue?: string;
  /** The step ran again because an earlier attempt's worker was lost. */
  repeated?: boolean;
}

export interface FlowRunOutput {
  runFlowId: string;
  flowId: string;
  status: FlowRunStatus;
  steps: number;
}

/** Activities on the flows queue. */
export interface FlowActivities {
  planFlow(runFlowId: string): Promise<FlowPlan>;
  finishFlow(input: { runFlowId: string; cancelled: boolean }): Promise<FlowRunOutput>;
  /** Stores the run's status, summary and JUnit report from its stored steps. */
  finishRun(input: { runId: string; name: string; problems: RunProblem[]; cancelled: boolean }): Promise<SuiteRunOutput>;
}

/** Activities on the channel queues (and the flows queue, for steps whose browser was lost). */
export interface StepActivities {
  runStep(input: StepInput): Promise<StepReport>;
  /** Closes the run's browser on the worker that holds it. */
  endRun(runFlowId: string): Promise<void>;
}

export type Activities = FlowActivities & StepActivities;
