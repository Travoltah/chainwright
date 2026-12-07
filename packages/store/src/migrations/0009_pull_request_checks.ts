import { sql, type Kysely } from 'kysely';

/**
 * Pull request checks (build plan slice 5.4, ADR 0032). `projects.repo_checks` says which tests run on pull
 * requests into the linked branch. A run started by a pull request keeps the pull request in `trigger_details`, and
 * `trigger_key` (unique per project) stops a repeated webhook from starting it twice. `report_to` says where the
 * result goes when the run finishes (a commit status); `reported_at` is set once it is handed to the outbox.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('projects').addColumn('repo_checks', 'jsonb').execute();
  await db.schema
    .alterTable('runs')
    .addColumn('trigger_key', 'text')
    .addColumn('trigger_details', 'jsonb')
    .addColumn('report_to', 'jsonb')
    .addColumn('reported_at', 'timestamptz')
    .execute();
  await sql`create unique index runs_trigger_key on runs (project_id, trigger_key) where trigger_key is not null`.execute(db);
  await sql`create index runs_to_report on runs (finished_at) where report_to is not null and reported_at is null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists runs_to_report`.execute(db);
  await sql`drop index if exists runs_trigger_key`.execute(db);
  for (const c of ['trigger_key', 'trigger_details', 'report_to', 'reported_at']) await db.schema.alterTable('runs').dropColumn(c).execute();
  await db.schema.alterTable('projects').dropColumn('repo_checks').execute();
}
