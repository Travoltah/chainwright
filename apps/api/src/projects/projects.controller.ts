import { Body, Controller, Delete, Get, HttpCode, Inject, Logger, Optional, Param, Patch, Post } from '@nestjs/common';
import type { Client } from '@temporalio/client';
import { sql } from 'kysely';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import { RequireAction } from '../auth/permissions.js';
import type { Db } from '../db/database.js';
import type { Project } from '../db/types.js';
import { ApiError } from '../errors.js';
import { DATABASE } from '../injection.js';
import { TEMPORAL_CLIENT } from '../runs/temporal-executor.js';
import { deleteTemporalSchedule } from '../schedules/schedules.controller.js';
import { ZodPipe } from '../validation.js';
import { removeProjectRepository } from '@chainwright/github';
import type { ApiConfig } from '../config.js';
import { API_CONFIG } from '../injection.js';
import { findProject, isUniqueViolation } from './lookup.js';
import { repositoryView, type RepositoryView } from './repository.js';

const Slug = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'slug uses lowercase letters, digits and dashes, starts with a letter or digit, up to 63 characters, for example "payments"');
const Name = z.string().trim().min(1, 'give the project a name, for example "Payments"').max(200);
const FlowsPath = z
  .string()
  .trim()
  .min(1, 'flowsPath is the folder that holds the project\'s flows, for example "flows/payments"')
  .max(500)
  .refine((p) => !/^([\\/]|[A-Za-z]:)/.test(p), 'flowsPath is relative to CW_FLOWS_ROOT, so it cannot start with / or a drive letter')
  .refine((p) => !p.split(/[\\/]/).includes('..'), 'flowsPath cannot contain ".." segments');

export const CreateProjectBody = z.strictObject({ slug: Slug, name: Name, flowsPath: FlowsPath });
type CreateProjectBody = z.infer<typeof CreateProjectBody>;

export const UpdateProjectBody = z
  .strictObject({ name: Name.optional(), flowsPath: FlowsPath.optional() })
  .refine((b) => b.name !== undefined || b.flowsPath !== undefined, 'send name, flowsPath or both. The slug cannot change');
type UpdateProjectBody = z.infer<typeof UpdateProjectBody>;

export interface ProjectView {
  id: string;
  slug: string;
  name: string;
  flowsPath: string;
  /** The repository the flows come from instead of flowsPath (ADR 0030), or null. */
  repository: RepositoryView | null;
  createdAt: string;
  updatedAt: string;
}

export function projectView(p: Project): ProjectView {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    flowsPath: p.flows_path,
    repository: repositoryView(p),
    createdAt: p.created_at.toISOString(),
    updatedAt: p.updated_at.toISOString(),
  };
}

/** /v1/projects (build plan slice 1.5). `:projectId` accepts the id or the slug. */
@Controller('projects')
export class ProjectsController {
  private readonly logger = new Logger('Projects');

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Optional() @Inject(TEMPORAL_CLIENT) private readonly temporal?: Client,
  ) {}

  @Post()
  @RequireAction('projects.create')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(CreateProjectBody)) body: CreateProjectBody,
  ): Promise<ProjectView> {
    if (principal.projectId !== null) {
      throw new ApiError(403, 'forbidden', 'Your token is limited to one project, so it cannot create projects. Use a token for all projects.');
    }
    try {
      const row = await this.db.transaction().execute(async (trx) => {
        const inserted = await trx
          .insertInto('projects')
          .values({ slug: body.slug, name: body.name, flows_path: body.flowsPath })
          .returningAll()
          .executeTakeFirstOrThrow();
        await writeAudit(trx, principal, {
          action: 'project.create',
          targetType: 'project',
          targetId: inserted.id,
          details: { slug: body.slug, name: body.name, flowsPath: body.flowsPath },
        });
        return inserted;
      });
      return projectView(row);
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ApiError(409, 'project_exists', `A project with the slug "${body.slug}" already exists. Choose another slug.`);
      }
      throw e;
    }
  }

  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<{ projects: ProjectView[] }> {
    let q = this.db.selectFrom('projects').selectAll().orderBy('slug');
    if (principal.projectId !== null) q = q.where('id', '=', principal.projectId);
    return { projects: (await q.execute()).map(projectView) };
  }

  @Get(':projectId')
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<ProjectView> {
    return projectView(await findProject(this.db, ref, principal));
  }

  @Patch(':projectId')
  @RequireAction('projects.update')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Body(new ZodPipe(UpdateProjectBody)) body: UpdateProjectBody,
  ): Promise<ProjectView> {
    const current = await findProject(this.db, ref, principal);
    const changes: Record<string, { from: string; to: string }> = {};
    if (body.name !== undefined && body.name !== current.name) changes['name'] = { from: current.name, to: body.name };
    if (body.flowsPath !== undefined && body.flowsPath !== current.flows_path) {
      changes['flowsPath'] = { from: current.flows_path, to: body.flowsPath };
    }
    if (Object.keys(changes).length === 0) return projectView(current);

    const row = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('projects')
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.flowsPath !== undefined ? { flows_path: body.flowsPath } : {}),
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', current.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, { action: 'project.update', targetType: 'project', targetId: current.id, details: { changes } });
      return updated;
    });
    return projectView(row);
  }

  /**
   * Deletes the project with its environments, schedules, runs and project-limited tokens. The audit log keeps its
   * entries. Its Temporal schedules are deleted too; one left behind starts no run, because its row is gone.
   */
  @Delete(':projectId')
  @RequireAction('projects.delete')
  @HttpCode(204)
  async remove(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const schedules = await this.db.selectFrom('schedules').select('id').where('project_id', '=', project.id).execute();
    await this.db.transaction().execute(async (trx) => {
      await writeAudit(trx, principal, {
        action: 'project.delete',
        targetType: 'project',
        targetId: project.id,
        details: { slug: project.slug, name: project.name },
      });
      await trx.deleteFrom('projects').where('id', '=', project.id).execute();
    });
    if (project.repo_provider) await removeProjectRepository(this.config.reposDir, project.id).catch(() => undefined);
    if (this.temporal) {
      const temporal = this.temporal;
      await Promise.all(
        schedules.map((s) =>
          deleteTemporalSchedule(temporal, s.id).catch((e: unknown) =>
            this.logger.warn(`Could not delete Temporal schedule ${s.id} of deleted project ${project.slug}: ${String(e)}`),
          ),
        ),
      );
    }
  }
}
