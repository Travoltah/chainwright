import { sql, type Kysely } from 'kysely';

/** Projects may take their flows from Azure Repos too (build plan 24.3e, ADR 0075). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table projects drop constraint projects_repo_provider_value`.execute(db);
  await sql`alter table projects add constraint projects_repo_provider_value check (repo_provider in ('github', 'gitlab', 'bitbucket', 'azure-repos'))`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table projects drop constraint projects_repo_provider_value`.execute(db);
  await sql`alter table projects add constraint projects_repo_provider_value check (repo_provider in ('github', 'gitlab', 'bitbucket'))`.execute(db);
}
