/** Creating and connecting workers (ADR 0017). */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { SecretProvider } from '@chainwright/engine';
import type { ArtifactStore, TextEmbedder } from '@chainwright/runs';
import type { Db } from '@chainwright/store';
import { createActivities } from './activities.js';
import { AdapterPool } from './pool.js';
import { QUEUE_NAMES, QUEUES, type QueueName } from './types.js';

export const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows.js', import.meta.url));

export interface WorkersOptions {
  connection: NativeConnection;
  namespace?: string;
  db: Db;
  secrets?: SecretProvider;
  /** Where screenshots and transcripts are uploaded. Without it, screenshots are not kept. */
  artifacts?: ArtifactStore;
  /** The flows folder, for runs started by schedules. Without it, scheduled runs end in error. */
  flowsRoot?: string;
  /** CW_REPOS_DIR: checkouts of linked repositories. */
  reposDir?: string;
  /** Queues to serve. Default: all of them. */
  queues?: QueueName[];
  /** The embedding model healing uses for a project, by its slug (the LLM gateway). Without it, rules alone. */
  embedderFor?: (project: string) => TextEmbedder;
  /** A name for this worker, used in its own queue. Default: host name, process id and random letters. */
  workerId?: string;
}

export interface RunningWorkers {
  /** This worker's own queue (web steps of runs whose browser it holds), when it serves the web queue. */
  workerQueue: string | undefined;
  /** Runs until shutdown() and then closes every browser this worker held. */
  run(): Promise<void>;
  shutdown(): void;
}

/** Creates one Temporal worker per queue served, all sharing one set of activities and one browser pool. */
export async function createWorkers(options: WorkersOptions): Promise<RunningWorkers> {
  const queues = options.queues ?? QUEUE_NAMES;
  const namespace = options.namespace ?? 'default';
  const workerId = options.workerId ?? `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`;
  const workerQueue = queues.includes('web') ? `${QUEUES.web}/${workerId}` : undefined;
  const pool = new AdapterPool();
  const activities = createActivities({
    db: options.db,
    pool,
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.flowsRoot !== undefined ? { flowsRoot: options.flowsRoot } : {}),
    ...(options.reposDir !== undefined ? { reposDir: options.reposDir } : {}),
    ...(options.embedderFor ? { embedderFor: options.embedderFor } : {}),
    ...(workerQueue !== undefined ? { workerQueue } : {}),
  });

  const taskQueues = [...queues.map((q) => QUEUES[q]), ...(workerQueue !== undefined ? [workerQueue] : [])];
  const workers = await Promise.all(
    taskQueues.map((taskQueue) =>
      Worker.create({
        connection: options.connection,
        namespace,
        taskQueue,
        activities,
        // A cancellation reaches a running step with the next heartbeat; send them often so it stops within seconds.
        defaultHeartbeatThrottleInterval: '1 second',
        maxHeartbeatThrottleInterval: '2 seconds',
        ...(taskQueue === QUEUES.flows ? { workflowsPath: WORKFLOWS_PATH } : {}),
      }),
    ),
  );

  return {
    workerQueue,
    run: async () => {
      try {
        await Promise.all(workers.map((w) => w.run()));
      } finally {
        await pool.closeAll();
      }
    },
    shutdown: () => {
      for (const w of workers) if (w.getState() === 'RUNNING') w.shutdown();
    },
  };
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
