/**
 * Inputs and outputs of the orchestrator's workflows and activities (ADR 0017). Imported by workflow code, so
 * it must not import Node modules or the engine at run time (type imports only). Payloads carry ids, positions
 * and statuses only: flows, run state and results live in Postgres.
 */
import type { StepStatus } from '@chainwright/engine';
import type { FlowRunStatus } from '@chainwright/store';
import { QUEUES, type QueueName, type RunProblem, type SuiteRunInput, type SuiteRunOutput } from '@chainwright/runs/workflow-api';

export {
  QUEUES,
  WORKFLOWS,
  type QueueName,
  type RunProblem,
  type ScheduledRunInput,
  type ScheduledRunOutput,
  type SuiteRunInput,
  type SuiteRunOutput,
} from '@chainwright/runs/workflow-api';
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
  /** How long a step waits for a worker on its queue before it ends in error naming the queue. Default 10 minutes. */
  queueWaitMs?: number;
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
  /** A run of a pool flow (ADR 0047): it leases a row before its first step, waiting up to `waitMs` for one. */
  pool?: { name: string; waitMs: number };
}

/** What leaseRow did: the lease the flow run now holds, or nothing when every row of the pool is held. */
export interface LeaseOutcome {
  leaseId?: string;
}

export interface StepInput {
  runFlowId: string;
  /** The step's position in setup, steps, teardown. */
  position: number;
  /** The run was cancelled: skip main steps, still run teardown. */
  cancelled?: boolean;
  /** The worker that held this run's browser is gone: web steps end in error without running. */
  browserLost?: boolean;
  /** No worker took this step from this queue in time: the step ends in error naming the queue, without running. */
  unservedQueue?: string;
  /** Attempts of this step already made (from the last report's `attempts`); 0 or absent for the first call. */
  attempt?: number;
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
  /**
   * The attempt failed and the step will be tried again after this many milliseconds: the workflow waits in a
   * durable timer (no worker is held) and calls runStep again with `attempt` set to `attempts`.
   */
  retryInMs?: number;
  /** Attempts made so far. */
  attempts?: number;
}

export interface FlowRunOutput {
  runFlowId: string;
  flowId: string;
  status: FlowRunStatus;
  steps: number;
}

/** What startScheduledRun did: the run is stored and ready for suiteRun, or it could not start (and why). */
export type ScheduledStart =
  | { status: 'ready'; run: SuiteRunInput }
  | {
      status: 'not_run';
      /** The run stored as `error` with the reason; absent when the schedule no longer exists. */
      runId?: string;
      reason: string;
    };

/** Activities on the flows queue. */
export interface FlowActivities {
  /**
   * Stores a run for a schedule that fired: reads the schedule, its environment and the flows folder as they are
   * now, and snapshots the selected flows. Calling it again with the same run id prepares the same run again.
   */
  startScheduledRun(input: { scheduleId: string; runId: string }): Promise<ScheduledStart>;
  /** Ends a run that has not finished in `error` with this reason (a problem in Chainwright, not in the flows). */
  failRun(input: { runId: string; reason: string }): Promise<void>;
  planFlow(runFlowId: string): Promise<FlowPlan>;
  /** Leases a free row of the flow run's pool and stores it on the flow run. Calling it again returns the same lease. */
  leaseRow(runFlowId: string): Promise<LeaseOutcome>;
  /** Keeps the lease for another 5 minutes. False when it is gone. */
  renewLease(leaseId: string): Promise<boolean>;
  releaseLease(leaseId: string): Promise<void>;
  /** Ends a flow run that found no free pool row within its wait, with a message naming who holds the rows. */
  failPoolWait(runFlowId: string): Promise<FlowRunOutput>;
  finishFlow(input: { runFlowId: string; cancelled: boolean }): Promise<FlowRunOutput>;
  /** Stores the run's status, summary and JUnit report from its stored steps. */
  finishRun(input: { runId: string; name: string; problems: RunProblem[]; cancelled: boolean }): Promise<SuiteRunOutput>;
}

/** Activities on the channel queues (and the flows queue, for steps whose browser was lost). */
export interface StepActivities {
  runStep(input: StepInput): Promise<StepReport>;
  /** Closes the run's browser on the worker that holds it, storing its videos and traces (ADR 0038). */
  endRun(runFlowId: string): Promise<void>;
}

export type Activities = FlowActivities & StepActivities;
