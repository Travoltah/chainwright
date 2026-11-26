import { sql, type Kysely } from 'kysely';

/**
 * Orchestrated runs (build plan slice 2.4, ADR 0017). A snapshot of each flow (and data row) a run executes,
 * its JSON run state between steps, the environment as it was when the run started, and links from step
 * results back to the flow run that produced them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('runs')
    .addColumn('environment_config', 'jsonb')
    .addColumn('secret_names', sql`text[]`, (c) => c.notNull().defaultTo(sql`'{}'::text[]`))
    .execute();

  await db.schema
    .createTable('run_flows')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('run_id', 'uuid', (c) => c.notNull().references('runs.id').onDelete('cascade'))
    .addColumn('position', 'integer', (c) => c.notNull())
    .addColumn('file', 'text', (c) => c.notNull())
    .addColumn('flow', 'jsonb', (c) => c.notNull())
    .addColumn('row_number', 'integer')
    .addColumn('row_label', 'text')
    .addColumn('row_data', 'jsonb')
    .addColumn('state', 'jsonb', (c) => c.notNull())
    .addColumn('status', 'text')
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('finished_at', 'timestamptz')
    .addUniqueConstraint('run_flows_run_position', ['run_id', 'position'])
    .addCheckConstraint('run_flows_status_value', sql`status is null or status in ('passed', 'failed', 'incomplete', 'cancelled')`)
    .execute();

  await db.schema
    .alterTable('run_steps')
    .addColumn('run_flow_id', 'uuid', (c) => c.references('run_flows.id').onDelete('cascade'))
    .addColumn('flow_step', 'integer')
    .execute();
  await db.schema.createIndex('run_steps_run_flow_step').on('run_steps').columns(['run_flow_id', 'flow_step']).unique().execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex('run_steps_run_flow_step').ifExists().execute();
  await db.schema.alterTable('run_steps').dropColumn('flow_step').dropColumn('run_flow_id').execute();
  await db.schema.dropTable('run_flows').ifExists().execute();
  await db.schema.alterTable('runs').dropColumn('secret_names').dropColumn('environment_config').execute();
}
