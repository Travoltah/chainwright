import { sql, type Kysely } from 'kysely';

/**
 * Triage of failed runs (build plan 12.5, ADR 0048 section 6): one row per failing test of a run, with its category
 * (null when nothing classified it), and `runs.triaged_at` once a run is done. Runs that finished before this
 * migration count as triaged, so only new failures are looked at.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('run_triage')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('run_id', 'uuid', (c) => c.notNull().references('runs.id').onDelete('cascade'))
    .addColumn('test', 'text', (c) => c.notNull())
    .addColumn('step_id', 'text', (c) => c.notNull())
    .addColumn('category', 'text', (c) => c.check(sql`category in ('product_bug', 'test_needs_update', 'environment', 'flaky')`))
    .addColumn('confidence', 'real')
    .addColumn('summary', 'text', (c) => c.notNull())
    .addColumn('evidence', 'jsonb', (c) => c.notNull())
    .addColumn('next_step', 'text')
    .addColumn('source', 'text', (c) => c.notNull().check(sql`source in ('rule', 'model', 'none')`))
    .addColumn('rule', 'text')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('run_triage_test', ['run_id', 'test'])
    .execute();
  await db.schema.alterTable('runs').addColumn('triaged_at', 'timestamptz').execute();
  await sql`update runs set triaged_at = finished_at where finished_at is not null`.execute(db);
  await db.schema.createIndex('runs_to_triage').on('runs').column('finished_at').where(sql.ref('triaged_at'), 'is', null).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex('runs_to_triage').ifExists().execute();
  await db.schema.alterTable('runs').dropColumn('triaged_at').execute();
  await db.schema.dropTable('run_triage').ifExists().execute();
}
