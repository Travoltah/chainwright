import type { Db } from '../db/database.js';
import type { Environment } from '../db/types.js';
import { ApiError } from '../errors.js';
import { ENVIRONMENT_NAME } from './content.js';

/** Finds a project's environment by name, or answers 404 naming the environments that do exist. */
export async function findEnvironment(db: Db, projectId: string, slug: string, name: string): Promise<Environment> {
  const row = ENVIRONMENT_NAME.test(name)
    ? await db.selectFrom('environments').selectAll().where('project_id', '=', projectId).where('name', '=', name).executeTakeFirst()
    : undefined;
  if (row) return row;
  const names = (
    await db.selectFrom('environments').select('name').where('project_id', '=', projectId).orderBy('name').limit(20).execute()
  ).map((r) => r.name);
  throw new ApiError(
    404,
    'environment_not_found',
    `Environment "${name}" does not exist in project "${slug}". ` +
      (names.length > 0
        ? `Pick one of: ${names.join(', ')}, or create it with PUT /v1/projects/${slug}/environments/${name}.`
        : `The project has no environments yet. Create one with PUT /v1/projects/${slug}/environments/<name>.`),
  );
}
