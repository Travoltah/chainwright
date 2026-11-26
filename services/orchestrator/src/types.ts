/**
 * Inputs and outputs of the orchestrator's workflows and activities. Imported by workflow code, so it must
 * not import Node modules or the engine at run time (type imports only).
 */
import type { RunStatus, StepStatus } from '@chainwright/engine';

/** Task queue for workflows and, in the walking skeleton, for the whole-flow activity (ADR 0017). */
export const FLOWS_QUEUE = 'chainwright-flows';

/**
 * One flow to run. Walking skeleton (slice 2.3): the flow travels as YAML text. Slice 2.4 replaces this with
 * ids that point at the flow snapshot and run state in Postgres, so history holds only ids and statuses.
 * Never put secret values here; list secret names and the worker resolves them.
 */
export interface FlowRunInput {
  /** The run id; also the workflow id. */
  runId: string;
  /** Where the flow came from, for messages. */
  file: string;
  /** The flow file's YAML text. */
  flowSource: string;
  env?: Record<string, unknown>;
  data?: Record<string, unknown>;
  databases?: unknown;
  web?: unknown;
  /** Secrets the environment lists; the worker adds every ${secrets.x} the flow uses. */
  secretNames?: string[];
}

/** A step's outcome without evidence or extracted values, which stay out of Temporal history. */
export interface StepOutcome {
  id: string;
  phase: string;
  status: StepStatus;
  attempts: number;
  durationMs: number;
  message?: string;
}

export interface FlowRunOutput {
  runId: string;
  flowId: string;
  status: RunStatus;
  durationMs: number;
  steps: StepOutcome[];
}

/** The activities workflows call. */
export interface FlowActivities {
  runWholeFlow(input: FlowRunInput): Promise<FlowRunOutput>;
}
