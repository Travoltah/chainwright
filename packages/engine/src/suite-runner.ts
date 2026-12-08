/**
 * Runs several flows as one suite, one after another, sharing adapters (and database pools).
 * Behaviour is documented in docs/architecture/engine.md ("Suites").
 */
import type { DataRow, Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import { combineStatus, runFlowForRows, type DatasetRunOptions, type DatasetRunResult } from './dataset-runner.js';
import { runFlow, type RunResult, type RunStatus } from './runner.js';

export interface SuiteEntry {
  /** Where the flow came from, shown in output and reports. */
  file: string;
  flow: Flow;
  /** Data rows; when present the flow runs once per row. */
  rows?: DataRow[];
  rowNumbers?: number[];
  /** How many of the rows may run at the same time (the flow's parallelRows). Default 1. */
  rowConcurrency?: number;
}

/** A flow file that could not be run (invalid, unreadable dataset). It makes the suite fail. */
export interface SuiteProblem {
  file: string;
  message: string;
}

export interface SuiteFlowResult {
  file: string;
  flowId: string;
  flowName: string;
  status: RunStatus;
  durationMs: number;
  result: RunResult | DatasetRunResult;
}

export interface SuiteRunResult {
  name: string;
  status: RunStatus;
  startedAt: string;
  durationMs: number;
  flows: SuiteFlowResult[];
  problems: SuiteProblem[];
  /** Files not run because --fail-fast stopped the suite. */
  notRun: string[];
}

export type SuiteEvent =
  | { type: 'flow:start'; index: number; total: number; entry: SuiteEntry }
  | { type: 'flow:end'; index: number; total: number; result: SuiteFlowResult };

export interface SuiteRunOptions extends Omit<DatasetRunOptions, 'rowNumbers' | 'concurrency'> {
  name?: string;
  /** Stop after the first flow that fails; remaining flows are listed as not run. */
  failFast?: boolean;
  /** Problems found while preparing the suite; they are reported and make it fail. */
  problems?: SuiteProblem[];
  onFlow?: (event: SuiteEvent) => void;
}

export async function runSuite(entries: SuiteEntry[], options: SuiteRunOptions = {}): Promise<SuiteRunResult> {
  const { name = 'chainwright', failFast = false, problems = [], onFlow, ...runOptions } = options;
  const ownsAdapters = runOptions.adapters === undefined;
  const adapters = runOptions.adapters ?? createDefaultAdapters({ secrets: runOptions.secrets });
  const startedAt = new Date();
  const flows: SuiteFlowResult[] = [];
  const notRun: string[] = [];
  let stopped = false;

  try {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index] as SuiteEntry;
      // A cancelled run starts no more flows.
      if (stopped || runOptions.signal?.aborted) {
        notRun.push(entry.file);
        continue;
      }
      onFlow?.({ type: 'flow:start', index, total: entries.length, entry });
      const shared = { ...runOptions, adapters };
      const result = entry.rows
        ? await runFlowForRows(entry.flow, entry.rows, { ...shared, rowNumbers: entry.rowNumbers, concurrency: entry.rowConcurrency })
        : await runFlow(entry.flow, shared);
      const flowResult: SuiteFlowResult = {
        file: entry.file,
        flowId: entry.flow.id,
        flowName: entry.flow.flow,
        status: result.status,
        durationMs: result.durationMs,
        result,
      };
      flows.push(flowResult);
      onFlow?.({ type: 'flow:end', index, total: entries.length, result: flowResult });
      if (failFast && result.status === 'failed') stopped = true;
    }
  } finally {
    if (ownsAdapters) await adapters.close();
  }

  const status: RunStatus = problems.length > 0 ? 'failed' : combineStatus(flows.map((f) => f.status));
  return {
    name,
    status,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    flows,
    problems,
    notRun,
  };
}
