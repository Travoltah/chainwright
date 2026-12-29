import type { Kysely } from 'kysely';

/**
 * Xray (build plan 15.3b, ADR 0055). `projects.xray` holds where a project's results go in Xray (the names of the
 * secrets with the API key, never the key) and which tests are which Xray tests. `runs.xray_at` is set once a finished
 * run's results are handed to the outbox, so each run is sent once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').addColumn('xray', 'jsonb').execute();
  await db.schema.alterTable('runs').addColumn('xray_at', 'timestamptz').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('runs').dropColumn('xray_at').execute();
  await db.schema.alterTable('projects').dropColumn('xray').execute();
}
