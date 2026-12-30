/**
 * Starting a run: stores it with its selection and environment and hands it to the executor. Shared by
 * `POST /v1/projects/:projectId/runs` and pull request checks (slice 5.4), so both start runs the same way.
 */
import { withDataSets, type RunRequest } from '@chainwright/runs';
import type { Db } from '../db/database.js';
import type { Project, Run } from '../db/types.js';
import { findEnvironment } from '../environments/lookup.js';
import type { RunExecutor, RunJob } from './executor.js';
import { prepareRun } from './selection.js';

export interface StartRun {
  project: Pick<Project, 'id' | 'slug'>;
  /** Environment name; undefined runs without one. */
  environment?: string | undefined;
  request: RunRequest;
  /** Where the flows are: the project's folder (or a commit's checkout) and the root nothing may leave. */
  flows: { folder: string; root: string };
  trigger: 'api' | 'mcp' | 'pull_request';
  createdBy: string;
  /** Names the event that started the run; a second run with the same key in the project is not started. */
  triggerKey?: string;
  triggerDetails?: Record<string, unknown>;
  /** Where the result is reported when the run finishes (slice 5.4). */
  reportTo?: Record<string, unknown>;
  /** The commit the flows come from: a pull request's, or the one a linked project was pulled at (ADR 0064). */
  commit?: string | null;
}

export interface StartedRun {
  run: Run;
  /** How many flows (or dataset rows) the run has, and files that cannot run. */
  entries: number;
  problems: number;
  /** Settles when the run has finished. */
  finished: Promise<void>;
}

/**
 * Prepares and starts a run. Throws the API's errors for an unknown environment or a selection that cannot run.
 * Returns undefined when `triggerKey` already started a run in the project.
 */
export async function startRun(db: Db, executor: RunExecutor, input: StartRun): Promise<StartedRun | undefined> {
  const environment = input.environment !== undefined ? await findEnvironment(db, input.project.id, input.project.slug, input.environment) : null;
  // Rows of stored data sets are copied in now, so the run keeps them whatever happens to the data set later.
  const prepared = await withDataSets(await prepareRun(input.request, input.flows.folder, input.flows.root, input.project.slug), db, input.project);

  const run = await db
    .insertInto('runs')
    .values({
      project_id: input.project.id,
      environment_id: environment?.id ?? null,
      environment_name: environment?.name ?? null,
      selection: JSON.stringify(prepared.selection),
      trigger: input.trigger,
      created_by: input.createdBy,
      environment_config: JSON.stringify(environment?.config ?? {}),
      secret_names: environment?.secret_names ?? [],
      trigger_key: input.triggerKey ?? null,
      trigger_details: input.triggerDetails ? JSON.stringify(input.triggerDetails) : null,
      report_to: input.reportTo ? JSON.stringify(input.reportTo) : null,
      commit: input.commit ?? null,
    })
    .onConflict((oc) => oc.columns(['project_id', 'trigger_key']).where('trigger_key', 'is not', null).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (!run) return undefined;

  const job: RunJob = {
    runId: run.id,
    projectId: input.project.id,
    queuedAt: run.queued_at,
    name: prepared.name,
    entries: prepared.entries,
    problems: prepared.problems,
    failFast: prepared.selection.failFast,
    parallelFlows: prepared.selection.parallelFlows,
    seed: prepared.selection.seed,
    ...(prepared.selection.heal ? { heal: prepared.selection.heal } : {}),
    environment: environment?.config ?? {},
    secretNames: environment?.secret_names ?? [],
  };
  return { run, entries: prepared.entries.length, problems: prepared.problems.length, finished: executor.start(job) };
}
