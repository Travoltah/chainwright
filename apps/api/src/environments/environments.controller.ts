import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import { writeAudit } from '../audit.js';
import { CurrentPrincipal, RequireRole, type Principal } from '../auth/principal.js';
import type { Db } from '../db/database.js';
import type { Environment } from '../db/types.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { findProject } from '../projects/lookup.js';
import { ZodPipe } from '../validation.js';
import { checkEnvironment, ENVIRONMENT_NAME, EnvironmentBody, type EnvironmentConfig } from './content.js';

export interface EnvironmentView extends EnvironmentConfig {
  id: string;
  name: string;
  /** Names of the secrets the environment needs. Values are never stored. */
  secrets: string[];
  createdAt: string;
  updatedAt: string;
}

function environmentView(e: Environment): EnvironmentView {
  return {
    id: e.id,
    name: e.name,
    ...(e.config as EnvironmentConfig),
    secrets: e.secret_names,
    createdAt: e.created_at.toISOString(),
    updatedAt: e.updated_at.toISOString(),
  };
}

function checkName(name: string): void {
  if (!ENVIRONMENT_NAME.test(name)) {
    throw new ApiError(
      400,
      'invalid_request',
      `"${name}" is not a valid environment name. Use letters, digits, dots, dashes and underscores, starting with a letter or digit, up to 63 characters, for example "staging".`,
    );
  }
}

/**
 * /v1/projects/:projectId/environments (build plan slice 1.5). An environment holds what an `--env-file`
 * holds; secret values are refused.
 */
@Controller('projects/:projectId/environments')
export class EnvironmentsController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  @Get()
  async list(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<{ environments: EnvironmentView[] }> {
    const project = await findProject(this.db, ref, principal);
    const rows = await this.db.selectFrom('environments').selectAll().where('project_id', '=', project.id).orderBy('name').execute();
    return { environments: rows.map(environmentView) };
  }

  @Get(':name')
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('name') name: string,
  ): Promise<EnvironmentView> {
    const project = await findProject(this.db, ref, principal);
    return environmentView(await this.find(project.id, project.slug, name));
  }

  /** Creates the environment (201) or replaces all of its content (200). */
  @Put(':name')
  @RequireRole('admin')
  async put(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Param('name') name: string,
    @Body(new ZodPipe(EnvironmentBody)) body: EnvironmentBody,
    @Res({ passthrough: true }) res: Response,
  ): Promise<EnvironmentView> {
    checkName(name);
    const project = await findProject(this.db, ref, principal);
    const checked = checkEnvironment(body);
    if (!checked.ok) {
      const summary = checked.issues.map((i) => i.message).join(' ');
      throw new ApiError(
        400,
        checked.code,
        checked.code === 'secret_value'
          ? `The environment contains secret values, which Chainwright never stores. ${summary}`
          : `The environment is not valid. ${summary}`,
        { issues: checked.issues },
      );
    }
    const { config, secretNames } = checked.value;
    const details = { project: project.slug, name, sections: Object.keys(config), secretNames };

    const { row, created } = await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('environments')
        .select('id')
        .where('project_id', '=', project.id)
        .where('name', '=', name)
        .forUpdate()
        .executeTakeFirst();
      const saved = existing
        ? await trx
            .updateTable('environments')
            .set({ config: JSON.stringify(config), secret_names: secretNames, updated_at: sql<Date>`now()` })
            .where('id', '=', existing.id)
            .returningAll()
            .executeTakeFirstOrThrow()
        : await trx
            .insertInto('environments')
            .values({ project_id: project.id, name, config: JSON.stringify(config), secret_names: secretNames })
            // Two requests creating the same environment at once: the second one replaces the first.
            .onConflict((oc) =>
              oc.constraint('environments_project_name').doUpdateSet({
                config: JSON.stringify(config),
                secret_names: secretNames,
                updated_at: sql<Date>`now()`,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: existing ? 'environment.update' : 'environment.create',
        targetType: 'environment',
        targetId: saved.id,
        details,
      });
      return { row: saved, created: !existing };
    });
    res.status(created ? 201 : 200);
    return environmentView(row);
  }

  @Delete(':name')
  @RequireRole('admin')
  @HttpCode(204)
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('name') name: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const env = await this.find(project.id, project.slug, name);
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('environments').where('id', '=', env.id).execute();
      await writeAudit(trx, principal, {
        action: 'environment.delete',
        targetType: 'environment',
        targetId: env.id,
        details: { project: project.slug, name },
      });
    });
  }

  private async find(projectId: string, slug: string, name: string): Promise<Environment> {
    const row = ENVIRONMENT_NAME.test(name)
      ? await this.db.selectFrom('environments').selectAll().where('project_id', '=', projectId).where('name', '=', name).executeTakeFirst()
      : undefined;
    if (!row) {
      const names = (
        await this.db.selectFrom('environments').select('name').where('project_id', '=', projectId).orderBy('name').limit(20).execute()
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
    return row;
  }
}
