/**
 * Runs flows in Temporal workers (ADR 0017, build plan slice 2.5). Starting a run stores a snapshot of its flows
 * and rows and starts the suiteRun workflow, whose id is the run id. The workers store every step and the final
 * result; this process only waits for the workflow when the caller asked to wait.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { notifyRun, QUEUES, rowLimits, snapshotSuite, WORKFLOWS, type SuiteRunInput, type SuiteRunOutput } from '@chainwright/runs';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { DATABASE } from '../injection.js';
import type { RunExecutor, RunJob } from './executor.js';

export const TEMPORAL_CLIENT = Symbol('TEMPORAL_CLIENT');

@Injectable()
export class TemporalRunExecutor implements RunExecutor {
  readonly inProcess = false;
  private readonly logger = new Logger('Runs');
  /** Runs this process is still starting (snapshot stored, workflow not yet started). */
  private readonly starting = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(TEMPORAL_CLIENT) private readonly client: Client,
  ) {}

  async start(job: RunJob): Promise<void> {
    try {
      const starting = (async () => {
        const groups = await snapshotSuite(this.db, job.runId, job.entries);
        const input: SuiteRunInput = { runId: job.runId, name: job.name, groups, failFast: job.failFast, problems: job.problems, ...rowLimits(job.entries) };
        return await this.client.workflow.start<(input: SuiteRunInput) => Promise<SuiteRunOutput>>(WORKFLOWS.suiteRun, {
          taskQueue: QUEUES.flows,
          workflowId: job.runId,
          args: [input],
        });
      })();
      this.starting.set(job.runId, starting.catch(() => undefined));
      const handle = await starting.finally(() => this.starting.delete(job.runId));
      await handle.result();
    } catch (e) {
      // A cancelled run is already finished by the workflow; anything else that ends it early is an error.
      const reason = e instanceof Error ? (e.cause instanceof Error ? `${e.message}: ${e.cause.message}` : e.message) : String(e);
      const updated = await this.db
        .updateTable('runs')
        .set({
          status: 'error',
          finished_at: sql<Date>`now()`,
          message: `The run stopped because of a problem in Chainwright, not in the system under test: ${reason}`,
        })
        .where('id', '=', job.runId)
        .where('finished_at', 'is', null)
        .returning('id')
        .execute()
        .catch(() => []);
      if (updated.length > 0) {
        this.logger.error(`Run ${job.runId} stopped: ${reason}`);
        await notifyRun(this.db, job.runId).catch(() => undefined);
      }
    }
  }

  /** Cancels the run's workflow; the workflow runs cleanup and stores the run as cancelled. Works from any API instance. */
  async cancel(runId: string): Promise<boolean> {
    await this.starting.get(runId);
    try {
      await this.client.workflow.getHandle(runId).cancel();
      return true;
    } catch (e) {
      if (e instanceof WorkflowNotFoundError) return false;
      throw e;
    }
  }
}
