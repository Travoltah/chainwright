import { sql, type Kysely } from 'kysely';

/**
 * Proposed fixes from self-healing (build plan 12.4, ADR 0048 section 5): one row per project, flow file, step,
 * action and new target. Later runs that find the same fix update the row (`seen`, the latest run) instead of adding
 * one. A rejected row stays, so the same fix is neither proposed again nor used by `heal: use`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('heal_proposals')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('flow_file', 'text', (c) => c.notNull())
    .addColumn('step_id', 'text', (c) => c.notNull())
    .addColumn('action_index', 'integer', (c) => c.notNull())
    .addColumn('from_target', 'jsonb', (c) => c.notNull())
    .addColumn('to_target', 'jsonb', (c) => c.notNull())
    .addColumn('to_key', 'text', (c) => c.notNull())
    .addColumn('description', 'text', (c) => c.notNull())
    .addColumn('score', 'real', (c) => c.notNull())
    .addColumn('evidence', 'jsonb', (c) => c.notNull())
    .addColumn('best', 'jsonb', (c) => c.notNull())
    .addColumn('before_picture', 'text')
    .addColumn('after_screenshot', 'jsonb')
    .addColumn('status', 'text', (c) => c.notNull().defaultTo('proposed').check(sql`status in ('proposed', 'accepted', 'rejected', 'stale')`))
    .addColumn('seen', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('first_run_id', 'uuid', (c) => c.references('runs.id').onDelete('set null'))
    .addColumn('last_run_id', 'uuid', (c) => c.references('runs.id').onDelete('set null'))
    .addColumn('decided_by', 'text')
    .addColumn('decided_at', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('heal_proposals_fix', ['project_id', 'flow_file', 'step_id', 'action_index', 'to_key'])
    .execute();
  await db.schema.createIndex('heal_proposals_open').on('heal_proposals').columns(['project_id', 'status', 'updated_at']).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('heal_proposals').ifExists().execute();
}
