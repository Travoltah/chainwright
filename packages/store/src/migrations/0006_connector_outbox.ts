import { sql, type Kysely } from 'kysely';

/**
 * The connector outbox (build plan slice 5.1, ADR 0029). Every write to an outside service (a Jira defect, a commit
 * status, a Slack message) is a row here first, keyed by connector and idempotency key, so a retry or a second
 * enqueue never writes twice. Workers claim due rows with a lease; a crashed worker's lease runs out and the row is
 * claimed again.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('connector_outbox')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('connector', 'text', (c) => c.notNull())
    .addColumn('operation', 'text', (c) => c.notNull())
    .addColumn('idempotency_key', 'text', (c) => c.notNull())
    .addColumn('project_id', 'uuid', (c) => c.references('projects.id').onDelete('cascade'))
    .addColumn('payload', 'jsonb', (c) => c.notNull())
    .addColumn('status', 'text', (c) => c.notNull().defaultTo('pending'))
    .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
    .addColumn('max_attempts', 'integer', (c) => c.notNull())
    .addColumn('next_attempt_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('locked_until', 'timestamptz')
    .addColumn('last_error', 'text')
    .addColumn('result', 'jsonb')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('delivered_at', 'timestamptz')
    .addUniqueConstraint('connector_outbox_key', ['connector', 'idempotency_key'])
    .addCheckConstraint('connector_outbox_status_value', sql`status in ('pending', 'delivering', 'delivered', 'dead')`)
    .execute();
  await db.schema.createIndex('connector_outbox_due').on('connector_outbox').columns(['status', 'next_attempt_at']).execute();
  await db.schema.createIndex('connector_outbox_project').on('connector_outbox').column('project_id').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('connector_outbox').ifExists().execute();
}
