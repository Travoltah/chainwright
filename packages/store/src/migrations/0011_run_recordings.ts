import { sql, type Kysely } from 'kysely';

/**
 * Run recordings (build plan slice 6.7b, ADR 0038): the browser videos and Playwright traces of one flow run (or one
 * data row), kept as evidence entries like a step's. Orchestrated runs link the row to their flow run, once each.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('run_recordings')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('run_id', 'uuid', (c) => c.notNull().references('runs.id').onDelete('cascade'))
    .addColumn('run_flow_id', 'uuid', (c) => c.unique().references('run_flows.id').onDelete('cascade'))
    .addColumn('flow_id', 'text', (c) => c.notNull())
    .addColumn('flow_file', 'text')
    .addColumn('row_number', 'integer')
    .addColumn('row_label', 'text')
    .addColumn('evidence', 'jsonb', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  await db.schema.createIndex('run_recordings_run').on('run_recordings').column('run_id').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('run_recordings').ifExists().execute();
}
