import { sql, type Kysely } from 'kysely';

/**
 * Roles per project for people (build plan 23.2a, ADR 0067). A row gives a person, by their Keycloak username, a role
 * inside one project that replaces their Keycloak role there.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('project_roles')
    .addColumn('project_id', 'uuid', (c) => c.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('username', 'text', (c) => c.notNull())
    .addColumn('role', 'text', (c) => c.notNull())
    .addColumn('granted_by', 'text', (c) => c.notNull())
    .addColumn('granted_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint('project_roles_pkey', ['project_id', 'username'])
    .addCheckConstraint('project_roles_role_value', sql`role in ('viewer', 'runner', 'author', 'admin', 'owner')`)
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('project_roles').ifExists().execute();
}
