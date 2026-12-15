/**
 * What the API and the orchestrator agree on to start and run workflows (ADR 0017). No imports, so workflow code
 * can use it (import from '@chainwright/runs/workflow-api').
 */

/** Task queues. Workflows and run-level activities use `flows`; steps go to the queue of their channel. */
export const QUEUES = {
  flows: 'chainwright-flows',
  api: 'chainwright-api',
  web: 'chainwright-web',
  telco: 'chainwright-telco',
  mobile: 'chainwright-mobile',
  perf: 'chainwright-perf',
} as const;
export type QueueName = keyof typeof QUEUES;

/** Workflow type names. */
export const WORKFLOWS = { suiteRun: 'suiteRun', flowRun: 'flowRun', scheduledRun: 'scheduledRun' } as const;

/**
 * Input of the scheduledRun workflow, which a Temporal schedule starts each time it fires (slice 2.8, ADR 0019).
 * The schedule's id is also the id of its row in the schedules table; everything else is read from there.
 */
export interface ScheduledRunInput {
  scheduleId: string;
}

export interface ScheduledRunOutput {
  /** The run the schedule started; null when the schedule no longer exists. */
  runId: string | null;
  status: 'passed' | 'failed' | 'incomplete' | 'cancelled' | 'error' | 'not_run';
}

/** A file that could not run (invalid flow, unreadable dataset); it makes the run fail. */
export interface RunProblem {
  file: string;
  message: string;
}

/** Input of the suiteRun workflow, whose id is the run id. Ids and names only: everything else is in Postgres. */
export interface SuiteRunInput {
  runId: string;
  /** Suite name, as `cw run` names it, for the summary and JUnit report. */
  name: string;
  /** One group per flow, in run order; each group lists the flow runs of its data rows (or just one). */
  groups: string[][];
  /** Stop after the first flow that fails; the rest are listed as not run. */
  failFast: boolean;
  problems: RunProblem[];
  /**
   * Per group, how many of its rows may run at the same time (the flow's parallelRows; ADR 0034). Left out when
   * every flow runs its rows one at a time, so runs started before it existed replay unchanged.
   */
  parallelRows?: number[];
  /**
   * How many groups (flows) may run at the same time (ADR 0036). Left out when they run one after another, so runs
   * started before it existed replay unchanged.
   */
  parallelFlows?: number;
  /** How long a step may go without a heartbeat before Temporal gives it to another worker. Default 30 s. */
  heartbeatTimeoutMs?: number;
  /** How long a step waits for a worker on its queue before it ends in error naming the queue. Default 10 minutes. */
  queueWaitMs?: number;
}

export interface SuiteRunOutput {
  runId: string;
  status: 'passed' | 'failed' | 'incomplete' | 'cancelled';
}

/** Postgres NOTIFY channel; the payload is a run id whose stored events changed. */
export const RUN_EVENTS_CHANNEL = 'chainwright_run_events';
