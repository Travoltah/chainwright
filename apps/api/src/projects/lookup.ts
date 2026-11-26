import { canAccessProject, type Principal } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import type { Project } from '../db/types.js';
import { ApiError } from '../errors.js';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Finds a project by id or slug. Projects outside the caller's scope answer 404, the same as projects that
 * do not exist, so a project-limited token cannot learn which other projects exist.
 */
export async function findProject(db: Db, ref: string, principal: Principal): Promise<Project> {
  const row = await db
    .selectFrom('projects')
    .selectAll()
    .where((eb) => (UUID.test(ref) ? eb.or([eb('id', '=', ref), eb('slug', '=', ref)]) : eb('slug', '=', ref)))
    .executeTakeFirst();
  if (!row || !canAccessProject(principal, row.id)) {
    throw new ApiError(404, 'project_not_found', `No project "${ref}" exists that you can access. Check the project's slug or id.`);
  }
  return row;
}

/** True when a database error is a unique-constraint violation, optionally on a named constraint. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (error === null || typeof error !== 'object') return false;
  const e = error as { code?: unknown; constraint?: unknown };
  return e.code === '23505' && (constraint === undefined || e.constraint === constraint);
}
