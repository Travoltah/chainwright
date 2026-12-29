import type { Kysely } from 'kysely';

/**
 * TestRail (build plan 15.2, ADR 0053). `projects.testrail` holds where a project's results go in TestRail (the name
 * of the secret with the API key, never the key) and which tests are which cases. `runs.testrail_at` is set once a
 * finished run's results are handed to the outbox, so each run is sent once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').addColumn('testrail', 'jsonb').execute();
  await db.schema.alterTable('runs').addColumn('testrail_at', 'timestamptz').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('runs').dropColumn('testrail_at').execute();
  await db.schema.alterTable('projects').dropColumn('testrail').execute();
}
