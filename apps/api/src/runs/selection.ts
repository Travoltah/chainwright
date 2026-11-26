/**
 * Turns a run request into the flows to run, with the same rules as `cw run`: paths and tag filters select
 * flows, files that cannot run are reported and fail the run, and `row` picks one dataset row of one flow.
 */
import { resolve } from 'node:path';
import { FlowSourceError, findFlowFiles, isInside, loadFlowFile, summariseErrors, type SuiteEntry, type SuiteProblem } from '@chainwright/engine';
import { describeTagFilter, isEmptyTagFilter, matchesTags, parseTagFilter, type Flow } from '@chainwright/flow-schema';
import { z } from 'zod';
import { ApiError } from '../errors.js';

const RelativePath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((p) => !/^([\\/]|[A-Za-z]:)/.test(p) && !p.split(/[\\/]/).includes('..'), 'paths are relative to the project\'s flows folder, without ".." segments');

/** Body of `POST /v1/projects/:projectId/runs`. */
export const StartRunBody = z.strictObject({
  /** Files or folders inside the project's flows folder. Default: the whole folder. */
  paths: z.array(RelativePath).min(1).max(100).optional(),
  /** Each entry is one group of tags, for example "smoke,payments"; a flow must match every group. */
  tags: z.array(z.string()).max(20).optional(),
  excludeTags: z.array(z.string()).max(20).optional(),
  /** Environment name. Without one, flows run with no env, data defaults, databases or web settings. */
  environment: z.string().min(1).optional(),
  /** Run only this dataset row (1-based). Needs a selection of exactly one flow with a dataset. */
  row: z.number().int().min(1).optional(),
  failFast: z.boolean().optional(),
  /** Answer when the run has finished instead of straight away. */
  wait: z.boolean().optional(),
});
export type StartRunBody = z.infer<typeof StartRunBody>;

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

/**
 * Loads and filters the selected flows. Paths and datasets must stay inside `flowsRoot`.
 * Throws ApiError 400 when the selection cannot run at all.
 */
export async function prepareRun(body: StartRunBody, folder: string, flowsRoot: string, projectSlug: string): Promise<PreparedRun> {
  const selection: RunSelection = {
    paths: body.paths ?? ['.'],
    tags: body.tags ?? [],
    excludeTags: body.excludeTags ?? [],
    row: body.row ?? null,
    failFast: body.failFast ?? false,
  };
  for (const p of selection.paths) {
    if (!(await isInside(folder, resolve(folder, p)))) {
      throw new ApiError(400, 'invalid_request', `The path "${p}" leads outside the project's flows folder.`);
    }
  }

  let files: string[];
  try {
    files = await findFlowFiles(selection.paths, folder);
  } catch (e) {
    if (e instanceof FlowSourceError) {
      throw new ApiError(400, 'path_not_found', `${e.message} (in the flows folder of project "${projectSlug}"). See the flows with GET /v1/projects/${projectSlug}/flows.`);
    }
    throw e;
  }
  if (files.length === 0) {
    throw new ApiError(400, 'no_flows_match', `No *.flow.yaml files found in: ${selection.paths.join(', ')}.`);
  }

  const filter = parseTagFilter(selection.tags, selection.excludeTags);
  const loaded = await Promise.all(files.map((f) => loadFlowFile(f, folder, { root: flowsRoot })));
  const problems: SuiteProblem[] = loaded.filter((l) => !l.flow).map((l) => ({ file: l.rel, message: summariseErrors(l) }));
  const entries: SuiteEntry[] = loaded
    .filter((l) => l.flow && matchesTags(l.flow.tags, filter))
    .map((l) => ({ file: l.rel, flow: l.flow as Flow, rows: l.rows, rowNumbers: l.rows?.map((_, i) => i + 1) }));

  if (entries.length === 0 && problems.length === 0) {
    throw new ApiError(
      400,
      'no_flows_match',
      `No flows match ${describeTagFilter(filter)} (${files.length} flow file(s) checked). See them with GET /v1/projects/${projectSlug}/flows.`,
    );
  }

  if (selection.row !== null) {
    const only = entries[0];
    if (entries.length !== 1 || problems.length > 0 || !only) {
      throw new ApiError(400, 'invalid_request', `row works with one flow, but the selection has ${entries.length + problems.length} flow file(s). Select one file in paths.`);
    }
    if (!only.rows) throw new ApiError(400, 'invalid_request', `row needs a dataset, but ${only.file} has no data: section.`);
    const picked = only.rows[selection.row - 1];
    if (!picked) {
      throw new ApiError(400, 'invalid_request', `row ${selection.row} is out of range; ${only.file} has ${only.rows.length} data row(s).`);
    }
    only.rows = [picked];
    only.rowNumbers = [selection.row];
  }

  return { name: isEmptyTagFilter(filter) ? 'chainwright' : describeTagFilter(filter), entries, problems, selection };
}
