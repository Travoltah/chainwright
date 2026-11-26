/**
 * Storing what an orchestrated run executes (ADR 0017, decision 3): a snapshot of each flow and row, and its
 * starting RunState, so editing a flow never changes a run in flight. The API calls this when a run starts.
 */
import { randomUUID } from 'node:crypto';
import { startRun } from '@chainwright/engine';
import type { DataRow, Flow } from '@chainwright/flow-schema';
import type { Db } from '@chainwright/store';

export interface FlowSnapshot {
  /** Order within the run. */
  position: number;
  file: string;
  flow: Flow;
  row?: { number: number; label: string; data: DataRow };
}

/** Inserts one run_flows row per snapshot and returns their ids, in order. */
export async function snapshotFlows(db: Db, runId: string, snapshots: FlowSnapshot[]): Promise<string[]> {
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
      // The run state's id is the flow run's id, so adapters key per-run state (the browser) by it.
      state: JSON.stringify(startRun(s.flow, { runId: id })),
    };
  });
  if (rows.length > 0) await db.insertInto('run_flows').values(rows).execute();
  return rows.map((r) => r.id);
}
