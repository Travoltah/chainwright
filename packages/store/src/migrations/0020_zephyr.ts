import type { Kysely } from 'kysely';

/**
 * Zephyr Scale (build plan 15.3, ADR 0054). `projects.zephyr` holds where a project's results go in Zephyr Scale (the name
 * of the secret with the API token, never the token) and which tests are which test cases. `runs.zephyr_at` is set once a
 * finished run's results are handed to the outbox, so each run is sent once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').addColumn('zephyr', 'jsonb').execute();
  await db.schema.alterTable('runs').addColumn('zephyr_at', 'timestamptz').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('runs').dropColumn('zephyr_at').execute();
  await db.schema.alterTable('projects').dropColumn('zephyr').execute();
}
