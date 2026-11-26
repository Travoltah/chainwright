/** Creating and connecting workers (ADR 0017). */
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { FlowActivities } from './types.js';
import { FLOWS_QUEUE } from './types.js';

export const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows.js', import.meta.url));

export interface WorkerOptions {
  connection: NativeConnection;
  namespace?: string;
  taskQueue?: string;
  activities: FlowActivities;
}

/** A worker that runs the flow workflows and the activities on one task queue. */
export async function createWorker(options: WorkerOptions): Promise<Worker> {
  return await Worker.create({
    connection: options.connection,
    namespace: options.namespace ?? 'default',
    taskQueue: options.taskQueue ?? FLOWS_QUEUE,
    workflowsPath: WORKFLOWS_PATH,
    activities: options.activities,
  });
}

/** Thrown when the worker cannot reach Temporal; the message says what to check. */
export class TemporalUnreachableError extends Error {
  override readonly name = 'TemporalUnreachableError';
}

/** Connects to Temporal, retrying while it starts (for example in Docker Compose). */
export async function connectToTemporal(
  address: string,
  options: { attempts?: number; delayMs?: number } = {},
): Promise<NativeConnection> {
  const attempts = options.attempts ?? 30;
  const delayMs = options.delayMs ?? 2_000;
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await NativeConnection.connect({ address });
    } catch (e) {
      last = e;
      if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new TemporalUnreachableError(
    `The orchestrator cannot reach Temporal at ${address} after ${attempts} attempt(s). ` +
      `Check that Temporal is running and that CW_TEMPORAL_ADDRESS is right. Last error: ${(last as Error)?.message ?? String(last)}`,
  );
}
