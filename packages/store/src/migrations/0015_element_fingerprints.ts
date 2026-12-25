import { sql, type Kysely } from 'kysely';

/**
 * Element fingerprints (build plan 12.2, ADR 0048): the latest fingerprint of the element each web action used, per
 * project, flow file, step and action, from the last run in which that step passed. `embedding` (pgvector, ADR 0007)
 * is filled the first time a heal needs it; it has no fixed size, because embedding models differ, and no index,
 * because rows are found by key.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  try {
    await sql`create extension if not exists vector`.execute(db);
  } catch (e) {
    throw new Error(
      'Chainwright needs the pgvector extension in its Postgres database (ADR 0007), and it could not be enabled: ' +
        `${(e as Error).message}. Use the pgvector/pgvector:pg16 image (as the Docker Compose file does), or install ` +
        'pgvector on your Postgres server and let the database user create extensions, then start again.',
    );
  }
  await db.schema
    .createTable('element_fingerprints')
    .addColumn('id', 'uuid', (c) => c.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('flow_file', 'text', (c) => c.notNull())
    .addColumn('step_id', 'text', (c) => c.notNull())
    .addColumn('action_index', 'integer', (c) => c.notNull())
    .addColumn('fingerprint', 'jsonb', (c) => c.notNull())
    .addColumn('picture', 'text')
    .addColumn('embedding', sql`vector`)
    .addColumn('embedding_model', 'text')
    .addColumn('run_id', 'uuid', (c) => c.references('runs.id').onDelete('set null'))
    .addColumn('environment', 'text')
    .addColumn('captured_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint('element_fingerprints_place', ['project_id', 'flow_file', 'step_id', 'action_index'])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('element_fingerprints').ifExists().execute();
}
