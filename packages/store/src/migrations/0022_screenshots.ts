import { sql, type Kysely } from 'kysely';

/**
 * Screenshot reviews and approved baselines (build plan 16.1b, ADR 0057). A visual check that fails in a run through
 * the API or the orchestrator opens (or updates) one review per project, flow, screenshot and browser, with the
 * screenshot, the baseline and the difference. Approving it copies the screenshot into `screenshot_baselines`, which
 * later runs compare with. Pictures are PNGs, base64.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('screenshot_baselines')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('flow_file', 'text', (c) => c.notNull())
    .addColumn('flow_id', 'text', (c) => c.notNull())
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('variant', 'text', (c) => c.notNull())
    .addColumn('png', 'text', (c) => c.notNull())
    .addColumn('approved_by', 'text', (c) => c.notNull())
    .addColumn('approved_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('review_id', 'uuid')
    .addUniqueConstraint('screenshot_baselines_key', ['project_id', 'flow_file', 'flow_id', 'name', 'variant'])
    .execute();
  await db.schema
    .createTable('screenshot_reviews')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('flow_file', 'text', (c) => c.notNull())
    .addColumn('flow_id', 'text', (c) => c.notNull())
    .addColumn('step_id', 'text', (c) => c.notNull())
    .addColumn('name', 'text', (c) => c.notNull())
    .addColumn('variant', 'text', (c) => c.notNull())
    .addColumn('outcome', 'text', (c) => c.notNull().check(sql`outcome in ('missing', 'changed')`))
    .addColumn('ratio', 'real')
    .addColumn('screenshot', 'text', (c) => c.notNull())
    .addColumn('baseline', 'text')
    .addColumn('difference', 'text')
    .addColumn('status', 'text', (c) => c.notNull().defaultTo('open').check(sql`status in ('open', 'approved', 'dismissed')`))
    .addColumn('seen', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('first_run_id', 'uuid', (c) => c.references('runs.id').onDelete('set null'))
    .addColumn('last_run_id', 'uuid', (c) => c.references('runs.id').onDelete('set null'))
    .addColumn('decided_by', 'text')
    .addColumn('decided_at', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('screenshot_reviews_key', ['project_id', 'flow_file', 'flow_id', 'name', 'variant'])
    .execute();
  await db.schema.createIndex('screenshot_reviews_open').on('screenshot_reviews').columns(['project_id', 'status', 'updated_at']).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('screenshot_reviews').ifExists().execute();
  await db.schema.dropTable('screenshot_baselines').ifExists().execute();
}
