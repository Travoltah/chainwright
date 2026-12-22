/**
 * Pool leases in Postgres (build plan 11.4b, ADR 0047), for runs through the control plane. A lease is a row of
 * `pool_leases`; the unique constraint on project, pool and row key makes it exclusive across runs, API instances
 * and workers. Taking a row is one statement: insert the lease, or take over one that has expired. A held lease
 * is renewed every minute and lasts 5 minutes, so the rows of a run that crashed come free on their own.
 */
import { LeaseCancelled, PoolWaitError, poolWaitMessage, type LeaseRequest, type PoolLease, type PoolLeaser } from '@chainwright/engine';
import { poolRowKey, rowLabel, type DataRow } from '@chainwright/flow-schema';
import type { Db, RunFlowPool } from '@chainwright/store';
import { sql } from 'kysely';
import { notifyRun } from './results.js';

/** How long a lease lasts without being renewed. */
export const LEASE_MS = 5 * 60_000;
/** How often a held lease is renewed. */
export const RENEW_MS = 60_000;

export interface PostgresLeaserOptions {
  projectId: string;
  runId: string;
  leaseMs?: number;
  renewMs?: number;
  /** How often a waiting run looks for a free row. Default 1 s. */
  pollMs?: number;
}

const after = (ms: number) => sql<Date>`now() + ${ms} * interval '1 millisecond'`;

/**
 * Tries to lease one free row of the pool: the first row, in pool order, with no lease or an expired one.
 * Returns the row's index, the lease id, or undefined when every row is held.
 */
export async function tryLease(
  db: Db,
  input: { projectId: string; runId: string; pool: string; rows: DataRow[]; holder: string; leaseMs: number },
): Promise<{ index: number; id: string } | undefined> {
  const held = await db
    .selectFrom('pool_leases')
    .select('row_key')
    .where('project_id', '=', input.projectId)
    .where('pool', '=', input.pool)
    .where('expires_at', '>=', sql<Date>`now()`)
    .execute();
  const busy = new Set(held.map((h) => h.row_key));
  for (const [index, row] of input.rows.entries()) {
    const key = poolRowKey(row, index);
    if (busy.has(key)) continue;
    const values = {
      project_id: input.projectId,
      pool: input.pool,
      row_key: key,
      row_label: rowLabel(row, index),
      run_id: input.runId,
      flow_file: input.holder,
      leased_at: sql<Date>`now()`,
      expires_at: after(input.leaseMs),
    };
    // Another run may take the same row between the select and here: then nothing is returned, and the next row is tried.
    const taken = await db
      .insertInto('pool_leases')
      .values(values)
      .onConflict((oc) =>
        oc
          .constraint('pool_leases_project_pool_key')
          .doUpdateSet({
            id: sql<string>`gen_random_uuid()`,
            row_label: values.row_label,
            run_id: values.run_id,
            flow_file: values.flow_file,
            leased_at: sql<Date>`now()`,
            expires_at: after(input.leaseMs),
          })
          .where('pool_leases.expires_at', '<', sql<Date>`now()`),
      )
      .returning('id')
      .executeTakeFirst();
    if (taken) return { index, id: taken.id };
  }
  return undefined;
}

/** Who holds the pool's rows now, for the message of a run that waited too long: "flows/a.flow.yaml (run 1a2b3c4d)". */
export async function poolHolders(db: Db, projectId: string, pool: string): Promise<string[]> {
  const rows = await db
    .selectFrom('pool_leases')
    .select(['flow_file', 'run_id'])
    .where('project_id', '=', projectId)
    .where('pool', '=', pool)
    .where('expires_at', '>=', sql<Date>`now()`)
    .orderBy('leased_at')
    .execute();
  return rows.map((r) => `${r.flow_file} (run ${r.run_id.slice(0, 8)})`);
}

/** Frees the leases of these runs (runs that ended without releasing them, such as after a restart). */
export async function releaseRunLeases(db: Db, runIds: string[]): Promise<number> {
  if (runIds.length === 0) return 0;
  const removed = await db.deleteFrom('pool_leases').where('run_id', 'in', runIds).executeTakeFirst();
  return Number(removed.numDeletedRows);
}

/** Leases pool rows of one run in Postgres; parallel flows and rows of every run share the same leases. */
export class PostgresPoolLeaser implements PoolLeaser {
  private readonly leaseMs: number;
  private readonly renewMs: number;
  private readonly pollMs: number;

  constructor(
    private readonly db: Db,
    private readonly options: PostgresLeaserOptions,
  ) {
    this.leaseMs = options.leaseMs ?? LEASE_MS;
    this.renewMs = options.renewMs ?? RENEW_MS;
    this.pollMs = options.pollMs ?? 1000;
  }

  async lease(request: LeaseRequest): Promise<PoolLease> {
    const { pool, rows, waitMs, holder, signal } = request;
    const deadline = Date.now() + waitMs;
    const cancelled = (): LeaseCancelled => new LeaseCancelled(`The run was cancelled while it waited for a row of the pool "${pool}"`);
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const got = await tryLease(this.db, { projectId: this.options.projectId, runId: this.options.runId, pool, rows, holder, leaseMs: this.leaseMs });
      if (got) return this.held(pool, rows, got.index, got.id);
      const left = deadline - Date.now();
      if (left <= 0) throw new PoolWaitError(poolWaitMessage(pool, waitMs, await poolHolders(this.db, this.options.projectId, pool)));
      await pause(Math.min(this.pollMs, left), signal);
    }
  }

  private held(pool: string, rows: DataRow[], index: number, id: string): PoolLease {
    const data = rows[index] as DataRow;
    // Renewing keeps the lease while the flow runs; a renewal that fails is tried again at the next tick.
    const timer = setInterval(() => {
      void this.db
        .updateTable('pool_leases')
        .set({ expires_at: after(this.leaseMs) })
        .where('id', '=', id)
        .execute()
        .catch(() => undefined);
    }, this.renewMs);
    timer.unref();
    let released = false;
    return {
      pool,
      key: poolRowKey(data, index),
      row: index + 1,
      label: rowLabel(data, index),
      data,
      release: async () => {
        if (released) return;
        released = true;
        clearInterval(timer);
        await this.db.deleteFrom('pool_leases').where('id', '=', id).execute();
      },
    };
  }
}

/** Waits `ms`, or less when the signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Leases a row for one flow run of a pool flow in Temporal (build plan 11.4c): the lease and the leased row are stored
 * on the flow run in one transaction, so calling it again (a retried activity) returns the lease it already holds.
 * Returns undefined when every row of the pool is held.
 */
export async function leaseFlowRunRow(db: Db, runFlowId: string, leaseMs = LEASE_MS): Promise<{ leaseId: string; row: number } | undefined> {
  return await db.transaction().execute(async (trx) => {
    const flowRun = await trx
      .selectFrom('run_flows')
      .innerJoin('runs', 'runs.id', 'run_flows.run_id')
      .select(['run_flows.run_id', 'run_flows.file', 'run_flows.pool', 'run_flows.lease_id', 'run_flows.row_number', 'run_flows.state', 'runs.project_id'])
      .where('run_flows.id', '=', runFlowId)
      .forUpdate('run_flows')
      .executeTakeFirst();
    if (!flowRun?.pool) throw new Error(`Flow run ${runFlowId} does not lease from a pool. It may have been deleted with its project.`);
    if (flowRun.lease_id !== null) return { leaseId: flowRun.lease_id, row: flowRun.row_number ?? 0 };
    const pool = flowRun.pool as RunFlowPool;
    const rows = pool.rows as DataRow[];
    const got = await tryLease(trx, { projectId: flowRun.project_id, runId: flowRun.run_id, pool: pool.name, rows, holder: flowRun.file, leaseMs });
    if (!got) return undefined;
    const data = rows[got.index] as DataRow;
    const row = got.index + 1;
    await trx
      .updateTable('run_flows')
      .set({
        lease_id: got.id,
        row_number: row,
        row_label: rowLabel(data, got.index),
        row_data: JSON.stringify(data),
        // Generated values depend on the row (ADR 0047), so the starting state gets the leased row.
        state: JSON.stringify({ ...flowRun.state, row }),
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', runFlowId)
      .execute();
    return { leaseId: got.id, row };
  });
}

/** Keeps a lease for another `leaseMs`. False when it is gone (released, or expired and taken over). */
export async function renewLease(db: Db, leaseId: string, leaseMs = LEASE_MS): Promise<boolean> {
  const renewed = await db.updateTable('pool_leases').set({ expires_at: after(leaseMs) }).where('id', '=', leaseId).executeTakeFirst();
  return Number(renewed.numUpdatedRows) > 0;
}

/** Frees one lease. Freeing a lease that is already gone does nothing. */
export async function releaseLease(db: Db, leaseId: string): Promise<void> {
  await db.deleteFrom('pool_leases').where('id', '=', leaseId).execute();
}

/**
 * Ends a flow run of a pool flow that found no free row within `wait`: it ran no step, and its error names who holds
 * the rows, as in-process runs do (row 0, "Run 2 of 3: no free row in the pool ...").
 */
export async function failPoolWait(db: Db, runFlowId: string): Promise<void> {
  const flowRun = await db
    .selectFrom('run_flows')
    .innerJoin('runs', 'runs.id', 'run_flows.run_id')
    .select(['run_flows.run_id', 'run_flows.pool', 'runs.project_id'])
    .where('run_flows.id', '=', runFlowId)
    .executeTakeFirst();
  if (!flowRun?.pool) throw new Error(`Flow run ${runFlowId} does not lease from a pool. It may have been deleted with its project.`);
  const pool = flowRun.pool as RunFlowPool;
  const message = poolWaitMessage(pool.name, pool.waitMs, await poolHolders(db, flowRun.project_id, pool.name));
  await db
    .updateTable('run_flows')
    .set({
      row_number: 0,
      row_label: `Run ${pool.run} of ${pool.of}: no free row in the pool "${pool.name}"`,
      error: message,
      status: 'failed',
      finished_at: sql<Date>`now()`,
      updated_at: sql<Date>`now()`,
    })
    .where('id', '=', runFlowId)
    .execute();
  await notifyRun(db, flowRun.run_id);
}
