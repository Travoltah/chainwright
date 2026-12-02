import { sql, type Kysely } from 'kysely';

/**
 * Projects that take their flows from a Git repository (build plan slice 5.2, ADR 0030). All `repo_*` columns are
 * set together, or none are (the project then reads `flows_path` as before). `repo_commit` is the commit whose
 * checkout the project's flows come from; it only changes after a sync has checked the new commit out in full.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('projects')
    .addColumn('repo_provider', 'text')
    .addColumn('repo_owner', 'text')
    .addColumn('repo_name', 'text')
    .addColumn('repo_branch', 'text')
    .addColumn('repo_path', 'text')
    .addColumn('repo_installation_id', 'text')
    .addColumn('repo_commit', 'text')
    .addColumn('repo_synced_at', 'timestamptz')
    .addColumn('repo_sync_error', 'text')
    .execute();
  await sql`alter table projects add constraint projects_repo_provider_value check (repo_provider in ('github'))`.execute(db);
  await sql`alter table projects add constraint projects_repo_complete check (
    (repo_provider is null) = (repo_owner is null) and (repo_provider is null) = (repo_name is null)
    and (repo_provider is null) = (repo_branch is null) and (repo_provider is null) = (repo_path is null)
    and (repo_provider is null) = (repo_installation_id is null) and (repo_provider is null) = (repo_commit is null))`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table projects drop constraint if exists projects_repo_complete`.execute(db);
  await sql`alter table projects drop constraint if exists projects_repo_provider_value`.execute(db);
  for (const c of ['repo_provider', 'repo_owner', 'repo_name', 'repo_branch', 'repo_path', 'repo_installation_id', 'repo_commit', 'repo_synced_at', 'repo_sync_error']) {
    await db.schema.alterTable('projects').dropColumn(c).execute();
  }
}
