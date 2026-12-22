import { sql, type Kysely } from 'kysely';

/**
 * Pool leases (build plan 11.4b, ADR 0047): a row of a pool held by one flow run of one run. The unique constraint on
 * project, pool and row key is what makes a lease exclusive; a lease whose `expires_at` has passed may be taken over.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('pool_leases')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('pool', 'text', (c) => c.notNull())
    .addColumn('row_key', 'text', (c) => c.notNull())
    .addColumn('row_label', 'text', (c) => c.notNull())
    .addColumn('run_id', 'uuid', (c) => c.notNull().references('runs.id').onDelete('cascade'))
    .addColumn('flow_file', 'text', (c) => c.notNull())
    .addColumn('leased_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('expires_at', 'timestamptz', (c) => c.notNull())
    .addUniqueConstraint('pool_leases_project_pool_key', ['project_id', 'pool', 'row_key'])
    .execute();
  await db.schema.createIndex('pool_leases_run').on('pool_leases').column('run_id').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('pool_leases').ifExists().execute();
}
