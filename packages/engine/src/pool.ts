/**
 * Pools (ADR 0047): a data set whose rows are leased, one flow run at a time. The engine asks a {@link PoolLeaser}
 * for a row before each run of a pool flow and releases it after teardown. `cw run` uses {@link LocalPoolLeaser},
 * which leases within its own process; runs through the control plane lease in Postgres (build plan 11.4b).
 * Behaviour is documented in docs/architecture/engine.md ("Pools").
 */
import { isDataPool, parseDuration, poolRowKey, rowLabel, type DataRow, type Flow } from '@chainwright/flow-schema';
import { EngineError } from './errors.js';

/** How a flow uses a pool: its name, how many runs (each on its own row) and how long each waits for a row. */
export interface PoolUse {
  name: string;
  take: number;
  waitMs: number;
}

/** The pool a flow leases from, or undefined when its data: is not a pool. */
export function poolUseOf(flow: Flow): PoolUse | undefined {
  const data = flow.data;
  if (!isDataPool(data)) return undefined;
  return { name: data.pool, take: data.take, waitMs: parseDuration(data.wait) };
}

export interface LeaseRequest {
  pool: string;
  /** Every row of the pool, in order. */
  rows: DataRow[];
  waitMs: number;
  /** Who is asking, named in the message of anyone who waits too long (for example the flow's file). */
  holder: string;
  /** Stops waiting: the lease request then fails with {@link LeaseCancelled}. */
  signal?: AbortSignal;
}

/** A row held by one run until {@link PoolLease.release}. */
export interface PoolLease {
  pool: string;
  /** The row's `_key`, or its 1-based position when the pool has no `_key` column. */
  key: string;
  /** 1-based position of the row in the pool. */
  row: number;
  label: string;
  data: DataRow;
  release(): Promise<void>;
}

export interface PoolLeaser {
  /** Leases a free row, waiting up to `waitMs` for one; throws {@link PoolWaitError} when none comes free. */
  lease(request: LeaseRequest): Promise<PoolLease>;
}

/** No row of the pool came free in time. The message names the pool and who holds its rows. */
export class PoolWaitError extends EngineError {
  override readonly name = 'PoolWaitError';
}

/** The run was cancelled while it waited for a pool row. */
export class LeaseCancelled extends EngineError {
  override readonly name = 'LeaseCancelled';
}

/** "10m", "90s" or "250ms" for messages. */
export function describeWait(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

/** The message for a run that waited `waitMs` for a row of `pool` while `holders` held them. */
export function poolWaitMessage(pool: string, waitMs: number, holders: string[]): string {
  const held = holders.length > 0 ? ` Its rows are held by ${[...new Set(holders)].join(', ')}.` : '';
  return `No row of the pool "${pool}" came free within ${describeWait(waitMs)}.${held} Add rows to the pool, raise wait, or run fewer flows or rows at the same time.`;
}

interface Waiter {
  /** The rows the waiting run may take, and who it is. */
  rows: DataRow[];
  holder: string;
  resolve(lease: PoolLease): void;
}

/**
 * Leases pool rows within this process. Parallel rows and flows of one `cw run` never hold the same row; separate
 * processes do not coordinate. A released row goes to the run that has waited longest.
 */
export class LocalPoolLeaser implements PoolLeaser {
  /** Held rows by pool, then key: who holds each. */
  private readonly held = new Map<string, Map<string, string>>();
  private readonly waiting = new Map<string, Waiter[]>();

  async lease(request: LeaseRequest): Promise<PoolLease> {
    const { pool, rows, waitMs, holder, signal } = request;
    if (rows.length === 0) throw new EngineError(`The pool "${pool}" has no rows to lease`);
    if (signal?.aborted) throw new LeaseCancelled(`The run was cancelled while it waited for a row of the pool "${pool}"`);
    const held = this.heldIn(pool);
    const free = rows.findIndex((row, i) => !held.has(poolRowKey(row, i)));
    if (free >= 0) return this.take(pool, rows, free, holder);

    return new Promise<PoolLease>((resolve, reject) => {
      const queue = this.waiting.get(pool) ?? [];
      this.waiting.set(pool, queue);
      const leave = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
      };
      const waiter: Waiter = {
        rows,
        holder,
        resolve: (lease) => {
          leave();
          resolve(lease);
        },
      };
      const onAbort = (): void => {
        leave();
        reject(new LeaseCancelled(`The run was cancelled while it waited for a row of the pool "${pool}"`));
      };
      const timer = setTimeout(() => {
        leave();
        reject(new PoolWaitError(poolWaitMessage(pool, waitMs, [...held.values()])));
      }, waitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
  }

  private heldIn(pool: string): Map<string, string> {
    const found = this.held.get(pool);
    if (found) return found;
    const created = new Map<string, string>();
    this.held.set(pool, created);
    return created;
  }

  private take(pool: string, rows: DataRow[], index: number, holder: string): PoolLease {
    const data = rows[index] as DataRow;
    const key = poolRowKey(data, index);
    this.heldIn(pool).set(key, holder);
    let released = false;
    return {
      pool,
      key,
      row: index + 1,
      label: rowLabel(data, index),
      data,
      release: async () => {
        if (released) return;
        released = true;
        this.release(pool, key, index);
      },
    };
  }

  /** Frees a row, handing it straight to the run that has waited longest, if any. */
  private release(pool: string, key: string, index: number): void {
    this.heldIn(pool).delete(key);
    const next = this.waiting.get(pool)?.[0];
    if (!next) return;
    // Find the freed row by key in the waiter's own list of the pool's rows.
    const at = next.rows.findIndex((row, i) => poolRowKey(row, i) === key);
    next.resolve(this.take(pool, next.rows, at >= 0 ? at : index, next.holder));
  }
}
