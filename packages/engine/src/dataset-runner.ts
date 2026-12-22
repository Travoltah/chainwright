/**
 * Runs a flow once per data row. Each row is a separate run with its own saved values,
 * so nothing leaks between rows; adapters (and their database pools) are shared. Rows run one after another
 * unless `concurrency` lets several run at the same time.
 * Behaviour is documented in docs/architecture/engine.md ("Data rows").
 */
import { rowLabel, type DataRow, type Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import { EngineError } from './errors.js';
import { newSeed } from './generate.js';
import { runFlow, type RunEvent, type RunOptions, type RunResult, type RunStatus } from './runner.js';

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
  /** The seed every row's `${gen.*}` values came from (ADR 0047). */
  seed?: string;
}

export type RowEvent =
  | { type: 'row:start'; row: number; total: number; label: string }
  | { type: 'row:end'; run: RowRun; total: number };

/** The data row a step event belongs to. */
export interface RowRef {
  row: number;
  label: string;
}

export interface DatasetRunOptions extends RunOptions {
  onRow?: (event: RowEvent) => void;
  /** Receives every step event, with the row it belongs to (rows that run together interleave their events). */
  onEvent?: (event: RunEvent, row?: RowRef) => void;
  /** How many rows may run at the same time. Default 1: one after another. */
  concurrency?: number;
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
  // One seed for every row; each row's values differ because its row number is part of their place.
  const seed = options.seed ?? newSeed();
  const runs: RowRun[] = [];
  const limit = Math.max(1, Math.min(Math.floor(options.concurrency ?? 1), rows.length));
  const runRow = async (i: number): Promise<void> => {
    const data = rows[i] ?? {};
    const row = options.rowNumbers?.[i] ?? i + 1;
    const label = rowLabel(data, row - 1);
    const ref: RowRef = { row, label };
    options.onRow?.({ type: 'row:start', row, total: rows.length, label });
    const { onEvent, ...rest } = options;
    const result = await runFlow(flow, { ...rest, adapters, seed, row, data: { ...options.data, ...data }, ...(onEvent ? { onEvent: (e: RunEvent) => onEvent(e, ref) } : {}) });
    const run: RowRun = { row, label, result };
    runs[i] = run;
    options.onRow?.({ type: 'row:end', run, total: rows.length });
  };
  try {
    // Each worker takes the next row that has not started. A cancelled run starts no more rows, and nor does
    // one where a row threw; the rows still running finish before the error is passed on.
    let next = 0;
    let thrown = false;
    const worker = async (): Promise<void> => {
      while (next < rows.length && !thrown && !options.signal?.aborted) {
        try {
          await runRow(next++);
        } catch (e) {
          thrown = true;
          throw e;
        }
      }
    };
    const ended = await Promise.allSettled(Array.from({ length: limit }, worker));
    const failure = ended.find((e): e is PromiseRejectedResult => e.status === 'rejected');
    if (failure) throw failure.reason;
  } finally {
    if (ownsAdapters) await adapters.close();
  }
  // Rows that never started (after a cancellation) leave gaps; results stay in dataset order.
  const done = runs.filter((r): r is RowRun => r !== undefined);
  return {
    flowId: flow.id,
    flowName: flow.flow,
    status: combineStatus(done.map((r) => r.result.status)),
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    rows: done,
    seed,
  };
}
