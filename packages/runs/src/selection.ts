/**
 * Turns a run request into the flows to run, with the same rules as `cw run`: paths and tag filters select
 * flows, files that cannot run are reported and fail the run, and `row` picks one dataset row of one flow.
 * Shared by the API (runs started over HTTP) and the orchestrator (runs started by a schedule, slice 2.8).
 */
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { FlowSourceError, MAX_PARALLEL_FLOWS, SEED_RULE, findFlowFiles, isInside, isValidSeed, loadFlowFile, newSeed, summariseErrors, type HealMode, type SuiteEntry, type SuiteProblem } from '@chainwright/engine';
import { describeTagFilter, isDataPool, isDataQuery, isDataSetRef, isEmptyTagFilter, matchesTags, parseTagFilter, type Flow } from '@chainwright/flow-schema';

/** What to run, as `POST /v1/projects/:projectId/runs` and schedules take it. */
export interface RunRequest {
  /** Files or folders inside the project's flows folder. Default: the whole folder. */
  paths?: string[];
  tags?: string[];
  excludeTags?: string[];
  /** Run only this dataset row (1-based). */
  row?: number;
  failFast?: boolean;
  /** How many flows may run at the same time (1 to 16; ADR 0036). Default 1: one after another. */
  parallelFlows?: number;
  /** The seed for generated values (ADR 0047). Default: a new one, so schedules and checks get fresh values. */
  seed?: string;
  /** What web actions do when their element is missing, over the environment's `web.heal` (ADR 0048). */
  heal?: HealMode;
}

/** What is stored in `runs.selection`. */
export interface RunSelection {
  paths: string[];
  tags: string[];
  excludeTags: string[];
  row: number | null;
  failFast: boolean;
  /** How many flows may run at the same time (ADR 0036). */
  parallelFlows: number;
  /** The seed of the run's generated values (ADR 0047); rerun with it to get the same values. */
  seed: string;
  /** The run option `heal` (ADR 0048), when the request set it; otherwise each environment's `web.heal` applies. */
  heal?: HealMode;
  /**
   * The stored data sets the run read, by name, with the sha256 of their rows when it started (ADR 0047). Set by
   * resolveDataSets; absent when the run uses none.
   */
  dataSets?: Record<string, string>;
}

export interface PreparedRun {
  /** Suite name, as `cw run` names it. */
  name: string;
  entries: SuiteEntry[];
  problems: SuiteProblem[];
  selection: RunSelection;
}

/** The selection cannot run. `status` and `code` are what the API answers with; the message says how to fix it. */
export class RunSelectionError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RunSelectionError';
  }
}

/**
 * The project's flows folder: `flowsPath` inside the flows root (CW_FLOWS_ROOT). Paths that leave the root,
 * including through symbolic links, are refused.
 */
export async function projectFolder(flowsRoot: string, project: { slug: string; flows_path: string }): Promise<string> {
  const folder = resolve(flowsRoot, project.flows_path);
  if (!(await isInside(flowsRoot, folder))) {
    throw new RunSelectionError(
      409,
      'flows_path_outside_root',
      `Project "${project.slug}" has flowsPath "${project.flows_path}", which leads outside the flows folder (CW_FLOWS_ROOT). ` +
        `Change it with PATCH /v1/projects/${project.slug}.`,
    );
  }
  const info = await stat(folder).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new RunSelectionError(
      409,
      'flows_folder_not_found',
      `Project "${project.slug}" keeps its flows in "${project.flows_path}", but that folder does not exist inside CW_FLOWS_ROOT. ` +
        `Create the folder, mount it into the API (and the orchestrator, for schedules), or change flowsPath with PATCH /v1/projects/${project.slug}.`,
    );
  }
  return folder;
}

/**
 * Loads and filters the selected flows. Paths and datasets must stay inside `flowsRoot`.
 * Throws RunSelectionError when the selection cannot run at all.
 */
export async function prepareRun(request: RunRequest, folder: string, flowsRoot: string, projectSlug: string): Promise<PreparedRun> {
  const selection: RunSelection = {
    paths: request.paths ?? ['.'],
    tags: request.tags ?? [],
    excludeTags: request.excludeTags ?? [],
    row: request.row ?? null,
    failFast: request.failFast ?? false,
    parallelFlows: request.parallelFlows ?? 1,
    seed: request.seed ?? newSeed(),
    ...(request.heal !== undefined ? { heal: request.heal } : {}),
  };
  if (!isValidSeed(selection.seed)) throw new RunSelectionError(400, 'invalid_request', `seed: ${SEED_RULE}; got "${selection.seed}".`);
  if (!Number.isInteger(selection.parallelFlows) || selection.parallelFlows < 1 || selection.parallelFlows > MAX_PARALLEL_FLOWS) {
    throw new RunSelectionError(400, 'invalid_request', `parallelFlows must be a whole number from 1 to ${MAX_PARALLEL_FLOWS}; got ${String(request.parallelFlows)}.`);
  }
  for (const p of selection.paths) {
    if (!(await isInside(folder, resolve(folder, p)))) {
      throw new RunSelectionError(400, 'invalid_request', `The path "${p}" leads outside the project's flows folder.`);
    }
  }

  let files: string[];
  try {
    files = await findFlowFiles(selection.paths, folder);
  } catch (e) {
    if (e instanceof FlowSourceError) {
      throw new RunSelectionError(
        400,
        'path_not_found',
        `${e.message} (in the flows folder of project "${projectSlug}"). See the flows with GET /v1/projects/${projectSlug}/flows.`,
      );
    }
    throw e;
  }
  if (files.length === 0) {
    throw new RunSelectionError(400, 'no_flows_match', `No *.flow.yaml files found in: ${selection.paths.join(', ')}.`);
  }

  const filter = parseTagFilter(selection.tags, selection.excludeTags);
  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, folder, { root: flowsRoot })));
  const problems: SuiteProblem[] = loaded.filter((l) => !l.flow).map((l) => ({ file: l.rel, message: summariseErrors(l) }));
  // Flows whose dataset is a database query or a stored data set have no rows yet: resolveQueryRows and
  // resolveDataSets fill them in.
  // Flows that lease from a pool get the pool's rows from resolveDataSets too, and lease one per run when it starts.
  const entries: SuiteEntry[] = loaded
    .filter((l) => l.flow && matchesTags(l.flow.tags, filter))
    .map((l) => {
      const flow = l.flow as Flow;
      return {
        file: l.rel,
        flow,
        rows: l.rows,
        rowNumbers: l.rows?.map((_, i) => i + 1),
        ...(flow.parallelRows !== undefined ? { rowConcurrency: flow.parallelRows } : {}),
      };
    });

  if (entries.length === 0 && problems.length === 0) {
    throw new RunSelectionError(
      400,
      'no_flows_match',
      `No flows match ${describeTagFilter(filter)} (${files.length} flow file(s) checked). See them with GET /v1/projects/${projectSlug}/flows.`,
    );
  }

  if (selection.row !== null) {
    const only = entries[0];
    if (entries.length !== 1 || problems.length > 0 || !only) {
      throw new RunSelectionError(
        400,
        'invalid_request',
        `row works with one flow, but the selection has ${entries.length + problems.length} flow file(s). Select one file in paths.`,
      );
    }
    if (isDataPool(only.flow.data)) {
      throw new RunSelectionError(400, 'invalid_request', `row does not apply to ${only.file}: it leases whichever row of the pool "${only.flow.data.pool}" is free.`);
    }
    if (!only.rows && (isDataQuery(only.flow.data) || isDataSetRef(only.flow.data))) {
      // The rows come from a query or a data set when the run starts; resolveQueryRows and resolveDataSets keep only this one.
      only.rowNumbers = [selection.row];
      return { name: isEmptyTagFilter(filter) ? 'chainwright' : describeTagFilter(filter), entries, problems, selection };
    }
    if (!only.rows) throw new RunSelectionError(400, 'invalid_request', `row needs a dataset, but ${only.file} has no data: section.`);
    const picked = only.rows[selection.row - 1];
    if (!picked) {
      throw new RunSelectionError(400, 'invalid_request', `row ${selection.row} is out of range; ${only.file} has ${only.rows.length} data row(s).`);
    }
    only.rows = [picked];
    only.rowNumbers = [selection.row];
  }

  return { name: isEmptyTagFilter(filter) ? 'chainwright' : describeTagFilter(filter), entries, problems, selection };
}
