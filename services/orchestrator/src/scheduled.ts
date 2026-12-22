/**
 * Runs started by schedules (build plan slice 2.8, ADR 0019). When a Temporal schedule fires, the scheduledRun
 * workflow asks a worker to store a run the way the API stores one: the schedule's selection is read against
 * the flows folder as it is now, and the flows are snapshotted. A selection that can no longer run (a deleted
 * environment, a missing folder) still stores a run, ended in `error` with a message saying how to fix it.
 */
import type { SecretProvider } from '@chainwright/engine';
import { notifyRun, prepareRun, withDataSets, withoutPools, projectFlows, resolveQueryRows, flowLimit, rowLimits, RunSelectionError, snapshotSuite, type RunRequest } from '@chainwright/runs';
import type { Db } from '@chainwright/store';
import { sql } from 'kysely';
import type { ScheduledStart } from './types.js';

const NO_SECRETS: SecretProvider = {
  resolve: async () => ({}),
  missingHint: () => 'This worker has no secrets folder. Set CW_SECRETS_DIR on the orchestrator and restart it.',
};

/** Used when the worker has no CW_FLOWS_ROOT. */
export const NO_FLOWS_ROOT =
  'This orchestrator worker has no flows folder, so it cannot start scheduled runs. Set CW_FLOWS_ROOT on the orchestrator to the same flows folder the API reads, and restart it.';

export async function startScheduledRun(
  db: Db,
  flowsRoot: string | undefined,
  input: { scheduleId: string; runId: string },
  reposDir?: string,
  /** Secrets for datasets from database queries; the worker's secrets folder. */
  secrets: SecretProvider = NO_SECRETS,
): Promise<ScheduledStart> {
  const schedule = await db
    .selectFrom('schedules')
    .innerJoin('projects', 'projects.id', 'schedules.project_id')
    .select([
      'schedules.id',
      'schedules.name',
      'schedules.environment_name',
      'schedules.selection',
      'schedules.project_id',
      'projects.slug',
      'projects.flows_path',
      'projects.repo_provider',
      'projects.repo_owner',
      'projects.repo_name',
      'projects.repo_path',
      'projects.repo_commit',
    ])
    .where('schedules.id', '=', input.scheduleId)
    .executeTakeFirst();
  if (!schedule) {
    return { status: 'not_run', reason: `Schedule ${input.scheduleId} no longer exists, so it started no run. Delete its Temporal schedule if it is still there.` };
  }

  const environment =
    schedule.environment_name === null
      ? undefined
      : await db
          .selectFrom('environments')
          .selectAll()
          .where('project_id', '=', schedule.project_id)
          .where('name', '=', schedule.environment_name)
          .executeTakeFirst();
  const request = schedule.selection as RunRequest;

  // The run id comes from the workflow, so a repeated call finds the run it stored before.
  await db
    .insertInto('runs')
    .values({
      id: input.runId,
      project_id: schedule.project_id,
      environment_id: environment?.id ?? null,
      environment_name: schedule.environment_name,
      selection: JSON.stringify(request),
      trigger: 'schedule',
      created_by: `schedule:${schedule.name}`,
      environment_config: JSON.stringify(environment?.config ?? {}),
      secret_names: environment?.secret_names ?? [],
      schedule_id: schedule.id,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

  try {
    if (schedule.environment_name !== null && environment === undefined) {
      throw new RunSelectionError(
        409,
        'environment_not_found',
        `Environment "${schedule.environment_name}" no longer exists in project "${schedule.slug}". Create it again with ` +
          `PUT /v1/projects/${schedule.slug}/environments/${schedule.environment_name}, or change the schedule's environment with ` +
          `PATCH /v1/projects/${schedule.slug}/schedules/${schedule.name}.`,
      );
    }
    if (!schedule.repo_provider && flowsRoot === undefined) throw new RunSelectionError(409, 'no_flows_root', NO_FLOWS_ROOT);
    // A project linked to a repository reads the commit it was last synced to (ADR 0030).
    const { folder, root } = await projectFlows({ flowsRoot, reposDir }, { ...schedule, id: schedule.project_id });
    // Scheduled runs go through Temporal, which does not lease pool rows yet (build plan 11.4c).
    const selected = withoutPools(await withDataSets(await prepareRun(request, folder, root, schedule.slug), db, { id: schedule.project_id, slug: schedule.slug }));
    // Datasets from database queries are read now, with the schedule's environment (ADR 0035).
    const config = (environment?.config ?? {}) as { env?: Record<string, unknown>; databases?: unknown };
    const prepared = { ...selected, ...(await resolveQueryRows(selected, config, environment?.secret_names ?? [], secrets)) };
    const groups = await db.transaction().execute(async (trx) => {
      // A repeated call replaces the snapshot it stored before; no step has run yet, suiteRun starts after this.
      await trx.deleteFrom('run_flows').where('run_id', '=', input.runId).execute();
      await trx.updateTable('runs').set({ selection: JSON.stringify(prepared.selection) }).where('id', '=', input.runId).execute();
      return await snapshotSuite(trx, input.runId, prepared.entries, prepared.selection.seed);
    });
    return {
      status: 'ready',
      run: { runId: input.runId, name: prepared.name, groups, failFast: prepared.selection.failFast, problems: prepared.problems, ...rowLimits(prepared.entries), ...flowLimit(prepared.selection.parallelFlows, groups.length) },
    };
  } catch (e) {
    if (!(e instanceof RunSelectionError)) throw e;
    const reason = `Schedule "${schedule.name}" could not start this run: ${e.message}`;
    await failRun(db, { runId: input.runId, reason });
    return { status: 'not_run', runId: input.runId, reason };
  }
}

/** Ends an unfinished run in `error`. Does nothing to a run that has finished or does not exist. */
export async function failRun(db: Db, input: { runId: string; reason: string }): Promise<void> {
  const updated = await db
    .updateTable('runs')
    .set({ status: 'error', finished_at: sql<Date>`now()`, message: input.reason })
    .where('id', '=', input.runId)
    .where('finished_at', 'is', null)
    .returning('id')
    .execute();
  if (updated.length > 0) await notifyRun(db, input.runId);
}
