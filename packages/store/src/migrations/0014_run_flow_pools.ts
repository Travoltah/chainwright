import { type Kysely } from 'kysely';

/**
 * Pools in Temporal (build plan 11.4c, ADR 0047). A flow run of a pool flow stores the pool it leases from (name,
 * wait, every row as the run started), the lease it holds once it has a row, and why it got none when it waited
 * longer than `wait`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('run_flows')
    .addColumn('pool', 'jsonb')
    .addColumn('lease_id', 'uuid')
    .addColumn('error', 'text')
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('run_flows').dropColumn('pool').dropColumn('lease_id').dropColumn('error').execute();
}
