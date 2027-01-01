import { sql, type Kysely } from 'kysely';

/** Projects may take their flows from GitLab as well as GitHub (build plan 24.2b, ADR 0073). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table projects drop constraint projects_repo_provider_value`.execute(db);
  await sql`alter table projects add constraint projects_repo_provider_value check (repo_provider in ('github', 'gitlab'))`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table projects drop constraint projects_repo_provider_value`.execute(db);
  await sql`alter table projects add constraint projects_repo_provider_value check (repo_provider in ('github'))`.execute(db);
}
