import type { Kysely } from 'kysely';

/**
 * Notifications (build plan 14.1, ADR 0051). `projects.notifications` holds a project's chat channels (the names of
 * the secrets that reach them, never the secrets) and the rules that say which finished runs post to them.
 * `runs.notified_at` is set once a finished run's messages are handed to the outbox, so each run posts once.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').addColumn('notifications', 'jsonb').execute();
  await db.schema.alterTable('runs').addColumn('notified_at', 'timestamptz').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('runs').dropColumn('notified_at').execute();
  await db.schema.alterTable('projects').dropColumn('notifications').execute();
}
