/**
 * Runs a flow once per data row. Each row is a separate run with its own saved values,
 * so nothing leaks between rows; adapters (and their database pools) are shared.
 * Behaviour is documented in docs/architecture/engine.md ("Data rows").
 */
import { rowLabel, type DataRow, type Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import { EngineError } from './errors.js';
import { runFlow, type RunOptions, type RunResult, type RunStatus } from './runner.js';

export interface RowRun {
  /** 1-based row number in the dataset. */
  row: number;
  label: string;
  result: RunResult;
}

export interface DatasetRunResult {
  flowId: string;
  flowName: string;
  status: RunStatus;
  startedAt: string;
  durationMs: number;
  rows: RowRun[];
}

export type RowEvent =
  | { type: 'row:start'; row: number; total: number; label: string }
  | { type: 'row:end'; run: RowRun; total: number };

export interface DatasetRunOptions extends RunOptions {
  onRow?: (event: RowEvent) => void;
  /** Row numbers in the original dataset for each entry of `rows` (1-based). Defaults to 1..n. */
  rowNumbers?: number[];
}

/** Combines row statuses: failed if any row failed, incomplete if any was incomplete, else passed. */
export function combineStatus(statuses: RunStatus[]): RunStatus {
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('incomplete')) return 'incomplete';
  return 'passed';
}

export async function runFlowForRows(flow: Flow, rows: DataRow[], options: DatasetRunOptions = {}): Promise<DatasetRunResult> {
  if (rows.length === 0) throw new EngineError('The dataset has no rows to run');
  const ownsAdapters = options.adapters === undefined;
  const adapters = options.adapters ?? createDefaultAdapters({ secrets: options.secrets });
  const startedAt = new Date();
  const runs: RowRun[] = [];
  try {
    for (let i = 0; i < rows.length; i++) {
      // A cancelled run starts no more rows.
      if (options.signal?.aborted) break;
      const data = rows[i] ?? {};
      const row = options.rowNumbers?.[i] ?? i + 1;
      const label = rowLabel(data, row - 1);
      options.onRow?.({ type: 'row:start', row, total: rows.length, label });
      const result = await runFlow(flow, { ...options, adapters, data: { ...options.data, ...data } });
      const run: RowRun = { row, label, result };
      runs.push(run);
      options.onRow?.({ type: 'row:end', run, total: rows.length });
    }
  } finally {
    if (ownsAdapters) await adapters.close();
  }
  return {
    flowId: flow.id,
    flowName: flow.flow,
    status: combineStatus(runs.map((r) => r.result.status)),
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    rows: runs,
  };
}
