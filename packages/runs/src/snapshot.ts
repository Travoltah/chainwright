/**
 * Storing what an orchestrated run executes (ADR 0017, decision 3): a snapshot of each flow and row, and its
 * starting RunState, so editing a flow never changes a run in flight. The API calls this when a run starts.
 */
import { randomUUID } from 'node:crypto';
import { startRun } from '@chainwright/engine';
import { rowLabel, type DataRow, type Flow } from '@chainwright/flow-schema';
import type { SuiteEntry } from '@chainwright/engine';
import type { Db, RunFlowPool } from '@chainwright/store';

export interface FlowSnapshot {
  /** Order within the run. */
  position: number;
  file: string;
  flow: Flow;
  row?: { number: number; label: string; data: DataRow };
  /** A run of a pool flow: it leases its row when it starts, so it has no row yet (ADR 0047). */
  pool?: RunFlowPool;
}

/** The run's seed for generated values (ADR 0047), kept in each flow run's starting state. */
export type RunSeed = string | undefined;

/** Inserts one run_flows row per snapshot and returns their ids, in order. */
export async function snapshotFlows(db: Db, runId: string, snapshots: FlowSnapshot[], seed?: RunSeed): Promise<string[]> {
  const rows = snapshots.map((s) => {
    const id = randomUUID();
    return {
      id,
      run_id: runId,
      position: s.position,
      file: s.file,
      flow: JSON.stringify(s.flow),
      row_number: s.row?.number ?? null,
      row_label: s.row?.label ?? null,
      row_data: s.row ? JSON.stringify(s.row.data) : null,
      pool: s.pool ? JSON.stringify(s.pool) : null,
      // The run state's id is the flow run's id, so adapters key per-run state (the browser) by it. The seed and row
      // make each flow run's generated values (ADR 0047).
      state: JSON.stringify(startRun(s.flow, { runId: id, row: s.row?.number ?? null, ...(seed !== undefined ? { seed } : {}) })),
    };
  });
  if (rows.length > 0) await db.insertInto('run_flows').values(rows).execute();
  return rows.map((r) => r.id);
}

/**
 * The suiteRun input's `parallelRows`: per entry (so per group), how many rows may run at once. Empty when every
 * entry runs its rows one at a time, so the workflow input stays as it was before parallel rows (ADR 0034).
 */
export function rowLimits(entries: SuiteEntry[]): { parallelRows?: number[] } {
  // A pool flow runs `take` times (ADR 0047).
  const limits = entries.map((e) => (e.rows ? Math.max(1, Math.min(e.rowConcurrency ?? 1, e.pool ? e.pool.take : e.rows.length)) : 1));
  return limits.some((n) => n > 1) ? { parallelRows: limits } : {};
}

/**
 * The suiteRun input's `parallelFlows` (ADR 0036): left out when flows run one after another, so the workflow input
 * stays as it was before parallel flows.
 */
export function flowLimit(parallelFlows: number, groups: number): { parallelFlows?: number } {
  const limit = Math.max(1, Math.min(parallelFlows, groups));
  return limit > 1 ? { parallelFlows: limit } : {};
}

/**
 * Snapshots for a suite: one per flow, or one per data row for flows with a dataset, in run order. Returns the
 * flow run ids grouped by flow, as the suiteRun workflow takes them.
 */
export async function snapshotSuite(db: Db, runId: string, entries: SuiteEntry[], seed?: RunSeed): Promise<string[][]> {
  const snapshots: FlowSnapshot[] = [];
  const sizes: number[] = [];
  for (const entry of entries) {
    const pool = entry.pool;
    if (pool && entry.rows) {
      // `take` flow runs, each leasing whichever row is free when it starts (ADR 0047).
      for (let k = 0; k < pool.take; k++) {
        snapshots.push({
          position: snapshots.length,
          file: entry.file,
          flow: entry.flow,
          pool: { name: pool.name, waitMs: pool.waitMs, rows: entry.rows, run: k + 1, of: pool.take },
        });
      }
      sizes.push(pool.take);
    } else if (entry.rows) {
      entry.rows.forEach((data, i) => {
        const number = entry.rowNumbers?.[i] ?? i + 1;
        snapshots.push({ position: snapshots.length, file: entry.file, flow: entry.flow, row: { number, label: rowLabel(data, number - 1), data } });
      });
      sizes.push(entry.rows.length);
    } else {
      snapshots.push({ position: snapshots.length, file: entry.file, flow: entry.flow });
      sizes.push(1);
    }
  }
  const ids = await snapshotFlows(db, runId, snapshots, seed);
  const groups: string[][] = [];
  let at = 0;
  for (const size of sizes) {
    groups.push(ids.slice(at, at + size));
    at += size;
  }
  return groups;
}
