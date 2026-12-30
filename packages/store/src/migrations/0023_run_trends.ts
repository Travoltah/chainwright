import { sql, type Kysely } from 'kysely';

/**
 * Copying finished runs to ClickHouse for trends and flakiness (build plan 21.1, ADR 0064). A run records the commit
 * its tests came from when it starts; the API's sweep sets `trends_at` once the run's rows are in ClickHouse, and counts
 * the runs ClickHouse refused in `trends_failures`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('runs')
    .addColumn('commit', 'text')
    .addColumn('trends_at', 'timestamptz')
    .addColumn('trends_failures', 'integer', (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema.createIndex('runs_to_copy').on('runs').column('finished_at').where(sql.ref('trends_at'), 'is', null).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex('runs_to_copy').ifExists().execute();
  await db.schema.alterTable('runs').dropColumn('trends_failures').dropColumn('trends_at').dropColumn('commit').execute();
}
