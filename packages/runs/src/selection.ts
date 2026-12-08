/**
 * Turns a run request into the flows to run, with the same rules as `cw run`: paths and tag filters select
 * flows, files that cannot run are reported and fail the run, and `row` picks one dataset row of one flow.
 * Shared by the API (runs started over HTTP) and the orchestrator (runs started by a schedule, slice 2.8).
 */
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { FlowSourceError, findFlowFiles, isInside, loadFlowFile, summariseErrors, type SuiteEntry, type SuiteProblem } from '@chainwright/engine';
import { describeTagFilter, isDataQuery, isEmptyTagFilter, matchesTags, parseTagFilter, type Flow } from '@chainwright/flow-schema';

/** Why a flow whose dataset comes from a database query cannot run through the API yet. */
export const QUERY_DATA_NOT_YET =
  'This flow reads its dataset from a database query, which runs started through the API cannot do yet. Run it with cw run, or give it a dataset file or inline rows.';

/** What to run, as `POST /v1/projects/:projectId/runs` and schedules take it. */
export interface RunRequest {
  /** Files or folders inside the project's flows folder. Default: the whole folder. */
  paths?: string[];
  tags?: string[];
  excludeTags?: string[];
  /** Run only this dataset row (1-based). */
  row?: number;
  failFast?: boolean;
}

/** What is stored in `runs.selection`. */
export interface RunSelection {
  paths: string[];
  tags: string[];
  excludeTags: string[];
  row: number | null;
  failFast: boolean;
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
  };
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
  const matching = loaded.filter((l) => l.flow && matchesTags(l.flow.tags, filter));
  // Datasets from a database query are read by cw run only, for now (build plan 6.5b brings them to the API).
  for (const l of matching.filter((m) => isDataQuery(m.flow?.data))) problems.push({ file: l.rel, message: QUERY_DATA_NOT_YET });
  const entries: SuiteEntry[] = matching
    .filter((l) => !isDataQuery(l.flow?.data))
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
    const query = problems.find((p) => p.message === QUERY_DATA_NOT_YET);
    if (query && entries.length + problems.length === 1) throw new RunSelectionError(400, 'invalid_request', `${query.file}: ${QUERY_DATA_NOT_YET}`);
    const only = entries[0];
    if (entries.length !== 1 || problems.length > 0 || !only) {
      throw new RunSelectionError(
        400,
        'invalid_request',
        `row works with one flow, but the selection has ${entries.length + problems.length} flow file(s). Select one file in paths.`,
      );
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
