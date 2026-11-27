import { sql, type Kysely } from 'kysely';

/**
 * Schedules (build plan slice 2.8, ADR 0019). Each row is a Temporal schedule with the same id; the row is what
 * the API lists and what a scheduled run reads when it fires. Runs remember the schedule that started them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('schedules')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('cron', 'text', (c) => c.notNull())
    .addColumn('timezone', 'text', (c) => c.notNull().defaultTo('UTC'))
    .addColumn('environment_name', 'text')
    .addColumn('selection', 'jsonb', (c) => c.notNull())
    .addColumn('paused', 'boolean', (c) => c.notNull().defaultTo(false))
    .addColumn('created_by', 'text', (c) => c.notNull())
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('schedules_project_name', ['project_id', 'name'])
    .execute();

  await db.schema
    .alterTable('runs')
    .addColumn('schedule_id', 'uuid', (c) => c.references('schedules.id').onDelete('set null'))
    .execute();
  await db.schema.createIndex('runs_schedule').on('runs').columns(['schedule_id', 'queued_at']).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex('runs_schedule').ifExists().execute();
  await db.schema.alterTable('runs').dropColumn('schedule_id').execute();
  await db.schema.dropTable('schedules').ifExists().execute();
}
