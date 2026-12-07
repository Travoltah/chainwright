import type { Kysely } from 'kysely';

/**
 * Jira defects (build plan slice 5.5, ADR 0033). `projects.jira` says where a project's defects go (site, project
 * key, issue type, account and the name of the API token secret; never the token) and since when. `runs.defects_at`
 * is set once a failed run's defects are handed to the outbox, so each run is filed once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').addColumn('jira', 'jsonb').execute();
  await db.schema.alterTable('runs').addColumn('defects_at', 'timestamptz').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('runs').dropColumn('defects_at').execute();
  await db.schema.alterTable('projects').dropColumn('jira').execute();
}
