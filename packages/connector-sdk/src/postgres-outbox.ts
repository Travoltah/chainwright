import { sql } from 'kysely';
import type { Db, OutboxRow } from '@chainwright/store';
import type { DeliveryOutcome, OutboxEntry, OutboxStore } from './outbox.js';

/**
 * The outbox in the control-plane database (`connector_outbox`, migration 0006). The unique key on connector and
 * idempotency key makes a second add return the first entry; `for update skip locked` lets several workers claim
 * due entries without taking the same one.
 */
export class PostgresOutboxStore implements OutboxStore {
  constructor(private readonly db: Db) {}

  async add(e: Parameters<OutboxStore['add']>[0], now: Date): Promise<{ entry: OutboxEntry; created: boolean }> {
    const inserted = await this.db
      .insertInto('connector_outbox')
      .values({
        connector: e.connector,
        operation: e.operation,
        idempotency_key: e.idempotencyKey,
        project_id: e.projectId,
        payload: JSON.stringify(e.payload),
        max_attempts: e.maxAttempts,
        next_attempt_at: e.nextAttemptAt,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) => oc.columns(['connector', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst();
    if (inserted) return { entry: toEntry(inserted), created: true };
    const existing = await this.find(e.connector, e.idempotencyKey);
    if (!existing) throw new Error('The outbox entry could not be added or found; try again.');
    return { entry: existing, created: false };
  }

  async find(connector: string, idempotencyKey: string): Promise<OutboxEntry | undefined> {
    const row = await this.db.selectFrom('connector_outbox').selectAll().where('connector', '=', connector).where('idempotency_key', '=', idempotencyKey).executeTakeFirst();
    return row ? toEntry(row) : undefined;
  }

  async claim(now: Date, leaseUntil: Date, limit: number): Promise<OutboxEntry[]> {
    const rows = await sql<OutboxRow>`
      update connector_outbox
         set status = 'delivering', locked_until = ${leaseUntil}, attempts = attempts + 1, updated_at = ${now}
       where id in (
         select id from connector_outbox
          where (status = 'pending' and next_attempt_at <= ${now})
             or (status = 'delivering' and locked_until <= ${now})
          order by next_attempt_at
          limit ${limit}
          for update skip locked)
      returning *`.execute(this.db);
    return rows.rows.map(toEntry).sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime());
  }

  async finish(id: string, attempt: number, outcome: DeliveryOutcome, now: Date): Promise<boolean> {
    const base = { status: outcome.status, locked_until: null, updated_at: now };
    const update =
      outcome.status === 'delivered'
        ? { ...base, result: outcome.result === null ? null : JSON.stringify(outcome.result), last_error: null, delivered_at: now }
        : outcome.status === 'pending'
          ? { ...base, last_error: outcome.error, next_attempt_at: outcome.nextAttemptAt }
          : { ...base, last_error: outcome.error };
    const res = await this.db
      .updateTable('connector_outbox')
      .set(update)
      .where('id', '=', id)
      .where('status', '=', 'delivering')
      .where('attempts', '=', attempt)
      .executeTakeFirst();
    return Number(res.numUpdatedRows) === 1;
  }
}

function toEntry(r: OutboxRow): OutboxEntry {
  return {
    id: r.id,
    connector: r.connector,
    operation: r.operation,
    idempotencyKey: r.idempotency_key,
    projectId: r.project_id,
    payload: r.payload,
    status: r.status,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    nextAttemptAt: new Date(r.next_attempt_at),
    lockedUntil: r.locked_until ? new Date(r.locked_until) : null,
    lastError: r.last_error,
    result: r.result,
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
    deliveredAt: r.delivered_at ? new Date(r.delivered_at) : null,
  };
}
