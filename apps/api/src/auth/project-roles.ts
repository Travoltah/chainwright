/**
 * Roles per project for people (build plan 23.2a, ADR 0067): a project can give a signed-in person a role of its own,
 * which replaces their Keycloak role inside that project, higher or lower. API tokens keep the role they were made
 * with.
 */
import type { Db } from '../db/database.js';
import type { Role } from '../db/types.js';
import { ApiError } from '../errors.js';
import { UUID } from '../projects/lookup.js';
import type { Principal } from './principal.js';

/** Keycloak's usernames: lowercase, starting with a letter or digit. */
export const USERNAME = /^[a-z0-9][a-z0-9._@+-]{0,254}$/;

/** A username as Keycloak stores it (lowercase), or a 400 with a plain message. */
export function checkUsername(raw: string): string {
  const username = raw.trim().toLowerCase();
  if (!USERNAME.test(username)) {
    throw new ApiError(
      400,
      'invalid_request',
      `"${raw}" is not a Keycloak username. Use the person's username as Keycloak shows it: letters, digits, dots, dashes, underscores, @ and +, starting with a letter or digit.`,
    );
  }
  return username;
}

/** The role a project gives this person, if any. */
export async function projectRoleOf(db: Db, projectId: string, username: string): Promise<Role | undefined> {
  const row = await db.selectFrom('project_roles').select('role').where('project_id', '=', projectId).where('username', '=', username).executeTakeFirst();
  return row?.role;
}

/**
 * The caller as they act inside one project: a signed-in person with a role there takes it in place of their Keycloak
 * role. Anyone else is unchanged.
 */
export async function inProject(db: Db, principal: Principal, projectId: string): Promise<Principal> {
  if (principal.kind !== 'user' || principal.username === undefined) return principal;
  const role = await projectRoleOf(db, projectId, principal.username);
  return role === undefined ? principal : { ...principal, role, roleFrom: 'project' };
}

/**
 * The project a request is about, from its route: `:projectId` (id or slug), or `:runId` on /v1/runs/... routes. Null
 * when the route has neither or nothing matches; the route itself then answers 404 as before.
 */
export async function projectOfRequest(db: Db, params: Record<string, string | undefined>): Promise<string | null> {
  const ref = params['projectId'];
  if (ref !== undefined) {
    const row = await db
      .selectFrom('projects')
      .select('id')
      .where((eb) => (UUID.test(ref) ? eb.or([eb('id', '=', ref), eb('slug', '=', ref)]) : eb('slug', '=', ref)))
      .executeTakeFirst();
    return row?.id ?? null;
  }
  const runId = params['runId'];
  if (runId !== undefined && UUID.test(runId)) {
    const row = await db.selectFrom('runs').select('project_id').where('id', '=', runId).executeTakeFirst();
    return row?.project_id ?? null;
  }
  return null;
}
