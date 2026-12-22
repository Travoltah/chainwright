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
import { LeaseCancelled, LocalPoolLeaser, PoolWaitError, type PoolLease, type PoolLeaser, type PoolUse } from './pool.js';
import { runFlow, type RunEvent, type RunOptions, type RunResult, type RunStatus } from './runner.js';

export interface RowRun {
  /**
   * 1-based row number in the dataset; for a pool, the leased row's position in the pool, or 0 when the run waited
   * too long and got no row (its result's `error` says so).
   */
  row: number;
  label: string;
  result: RunResult;
  /** The pool row this run leased (ADR 0047): the pool and the row's key. */
  lease?: { pool: string; key: string };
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
  /**
   * Lease the rows from a pool (ADR 0047): `rows` are then every row of the pool, the flow runs `take` times, and
   * each run leases a free row before it starts and releases it after teardown.
   */
  pool?: PoolUse;
  /** Who leases pool rows. Default: a {@link LocalPoolLeaser} for this call only. */
  leaser?: PoolLeaser;
  /** Names this flow in the message of a run that waited too long for a pool row. Default: the flow's id. */
  holder?: string;
}

/** Combines row statuses: failed if any row failed, incomplete if any was incomplete, else passed. */
export function combineStatus(statuses: RunStatus[]): RunStatus {
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('incomplete')) return 'incomplete';
  return 'passed';
}

export async function runFlowForRows(flow: Flow, rows: DataRow[], options: DatasetRunOptions = {}): Promise<DatasetRunResult> {
  if (rows.length === 0) throw new EngineError(options.pool ? `The pool "${options.pool.name}" has no rows to lease` : 'The dataset has no rows to run');
  const ownsAdapters = options.adapters === undefined;
  const adapters = options.adapters ?? createDefaultAdapters({ secrets: options.secrets });
  const startedAt = new Date();
  // One seed for every row; each row's values differ because its row number is part of their place.
  const seed = options.seed ?? newSeed();
  const pool = options.pool;
  const leaser = pool ? (options.leaser ?? new LocalPoolLeaser()) : undefined;
  // A pool flow runs `take` times, each on the row it leases; otherwise once per row.
  const total = pool ? pool.take : rows.length;
  const runs: RowRun[] = [];
  const limit = Math.max(1, Math.min(Math.floor(options.concurrency ?? 1), total));
  const { onEvent, onRow, ...runOptions } = options;
  const runRow = async (i: number): Promise<void> => {
    let lease: PoolLease | undefined;
    if (pool && leaser) {
      const waitedFrom = Date.now();
      try {
        lease = await leaser.lease({ pool: pool.name, rows, waitMs: pool.waitMs, holder: options.holder ?? flow.id, signal: options.signal });
      } catch (e) {
        // A cancelled run starts no more rows; one that waited too long fails without running a step.
        if (e instanceof LeaseCancelled) return;
        if (!(e instanceof PoolWaitError)) throw e;
        // Row 0: the run got no row. Its label says which run it was.
        const label = `Run ${i + 1} of ${total}: no free row in the pool "${pool.name}"`;
        const result: RunResult = {
          flowId: flow.id,
          flowName: flow.flow,
          status: 'failed',
          startedAt: new Date(waitedFrom).toISOString(),
          durationMs: Date.now() - waitedFrom,
          steps: [],
          seed,
          error: e.message,
        };
        onRow?.({ type: 'row:start', row: 0, total, label });
        runs[i] = { row: 0, label, result };
        onRow?.({ type: 'row:end', run: runs[i] as RowRun, total });
        return;
      }
    }
    try {
      const data = lease ? lease.data : (rows[i] ?? {});
      const row = lease ? lease.row : (options.rowNumbers?.[i] ?? i + 1);
      const label = lease ? lease.label : rowLabel(data, row - 1);
      const ref: RowRef = { row, label };
      onRow?.({ type: 'row:start', row, total, label });
      const result = await runFlow(flow, {
        ...runOptions,
        adapters,
        seed,
        row,
        data: { ...options.data, ...data },
        ...(onEvent ? { onEvent: (e: RunEvent) => onEvent(e, ref) } : {}),
      });
      const run: RowRun = { row, label, result, ...(lease ? { lease: { pool: lease.pool, key: lease.key } } : {}) };
      runs[i] = run;
      onRow?.({ type: 'row:end', run, total });
    } finally {
      await lease?.release();
    }
  };
  try {
    // Each worker takes the next row that has not started. A cancelled run starts no more rows, and nor does
    // one where a row threw; the rows still running finish before the error is passed on.
    let next = 0;
    let thrown = false;
    const worker = async (): Promise<void> => {
      while (next < total && !thrown && !options.signal?.aborted) {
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
