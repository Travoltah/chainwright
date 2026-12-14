import type { Kysely, Transaction } from 'kysely';
import type { Principal } from './auth/principal.js';
import type { Database } from './db/types.js';

export interface AuditRecord {
  action: string;
  targetType: string;
  targetId: string | null;
  details?: Record<string, unknown>;
}

/**
 * Writes one audit entry. Pass the transaction that makes the change, so the entry and the change are
 * saved together or not at all (ADR 0016). Never put secret values in `details`.
 */
export async function writeAudit(
  db: Kysely<Database> | Transaction<Database>,
  principal: Pick<Principal, 'actor'>,
  record: AuditRecord,
): Promise<void> {
  await db
    .insertInto('audit_log')
    .values({
      actor: principal.actor,
      action: record.action,
      target_type: record.targetType,
      target_id: record.targetId,
      details: JSON.stringify(record.details ?? {}),
    })
    .execute();
}
