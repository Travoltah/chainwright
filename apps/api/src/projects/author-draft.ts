/**
 * Runs the AI Author on a flow the studio is editing (build plan slice 4.5, ADR 0027). Nothing is saved: the studio
 * shows the proposals and questions, and saves the text when the person accepts it.
 */
import { dirname, resolve } from 'node:path';
import { authorFlow, AuthorError, type StepAuthorResult, type StepCompiler } from '@chainwright/author';
import { loadDataset } from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import { ApiError } from '../errors.js';
import { checkFlowPath, MAX_FLOW_BYTES } from './flow-file.js';

export interface DraftRequest {
  /** Where the flow is (or will be) saved, inside the project folder: datasets are found next to it. */
  file: string;
  content: string;
  /** Steps to compile, by id. Default: every step that has only a plain-English intent. */
  stepIds?: string[];
}

export interface DraftValues {
  /** Names under env: in the chosen environment. */
  envKeys: string[];
  /** Secret names the chosen environment needs. */
  secretNames: string[];
}

export interface DraftOutcome {
  /** The flow text with every accepted proposal written in. */
  source: string;
  changed: boolean;
  model: string;
  results: StepAuthorResult[];
}

export async function authorDraft(folder: string, root: string, request: DraftRequest, values: DraftValues, compiler: StepCompiler): Promise<DraftOutcome> {
  const file = checkFlowPath(request.file);
  if (Buffer.byteLength(request.content, 'utf8') > MAX_FLOW_BYTES) {
    throw new ApiError(413, 'flow_too_large', 'The flow is larger than 1 MB. Split it into smaller flows.');
  }
  const parsed = parseFlow(request.content);
  if (!parsed.flow) {
    const issues = parsed.issues.filter((i) => i.level === 'error').map((i) => ({ field: i.path, message: i.message, line: i.line ?? null }));
    throw new ApiError(400, 'invalid_flow', `Fix the flow's errors before asking the Author: ${issues.map((i) => i.message).join('; ')}.`, { issues });
  }

  // Dataset columns, so the Author can use ${data.<column>}. A dataset that cannot be read is left out here;
  // validating the flow reports it.
  let dataColumns: string[] = [];
  if (typeof parsed.flow.data === 'string') {
    const rows = await loadDataset(parsed.flow.data, dirname(resolve(folder, file)), { root }).catch(() => []);
    dataColumns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  }

  try {
    const outcome = await authorFlow(request.content, {
      compiler,
      ...(request.stepIds && request.stepIds.length > 0 ? { stepIds: request.stepIds } : {}),
      available: { envKeys: values.envKeys, secretNames: values.secretNames, dataColumns },
    });
    return { source: outcome.source, changed: outcome.changed, model: compiler.model, results: outcome.results };
  } catch (e) {
    if (e instanceof AuthorError) throw new ApiError(400, 'author_request', e.message);
    throw e;
  }
}
