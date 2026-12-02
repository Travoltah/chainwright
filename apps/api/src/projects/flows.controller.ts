import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { createCompiler, type StepCompiler } from '@chainwright/author';
import { projectFlows } from '@chainwright/runs';
import { findFlowFiles, listingOf, loadFlowFile, type FlowListing } from '@chainwright/engine';
import { matchesTags, parseTagFilter } from '@chainwright/flow-schema';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { authorDraft, type DraftOutcome } from './author-draft.js';
import { readFlowSource, writeFlowSource, type FlowSource } from './flow-file.js';
import { findProject } from './lookup.js';

const TagList = z.union([z.string(), z.array(z.string())]).optional();
export const FlowsQuery = z.strictObject({ tags: TagList, excludeTags: TagList });
type FlowsQuery = z.infer<typeof FlowsQuery>;
export const FlowSourceQuery = z.strictObject({ file: z.string().min(1, 'give the flow file, for example payments/cash-out.flow.yaml') });
type FlowSourceQuery = z.infer<typeof FlowSourceQuery>;

const FlowFile = z.string().min(1, 'give the flow file, for example payments/cash-out.flow.yaml').max(500);
/** Body of PUT /v1/projects/:projectId/flows/source (ADR 0027). */
export const SaveFlowBody = z.strictObject({
  file: FlowFile,
  content: z.string(),
  hash: z.string().regex(/^[0-9a-f]{64}$/, 'send the hash the flow had when you loaded it, or null for a new file').nullable(),
});
type SaveFlowBody = z.infer<typeof SaveFlowBody>;
/** Body of POST /v1/projects/:projectId/flows/author. */
export const AuthorDraftBody = z.strictObject({
  file: FlowFile,
  content: z.string(),
  stepIds: z.array(z.string().min(1)).max(20).optional(),
  environment: z.string().min(1).optional(),
});
type AuthorDraftBody = z.infer<typeof AuthorDraftBody>;

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export { projectFolder, projectFlows } from '@chainwright/runs';

/** GET /v1/projects/:projectId/flows (build plan slice 1.6): the same entries as `cw list --json`. */
@Controller('projects/:projectId/flows')
export class FlowsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  @Get()
  async list(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(FlowsQuery, 'query string')) query: FlowsQuery,
  ): Promise<{ flows: FlowListing[] }> {
    const project = await findProject(this.db, ref, principal);
    const { folder, root } = await projectFlows(this.config, project);
    const filter = parseTagFilter(asList(query.tags), asList(query.excludeTags));
    const files = await findFlowFiles([folder], folder);
    const loaded = await Promise.all(files.map((f) => loadFlowFile(f, folder, { root })));
    const matched = loaded.filter((l) => !l.flow || matchesTags(l.flow.tags, filter));
    return { flows: matched.map(listingOf) };
  }

  /** GET /v1/projects/:projectId/flows/source?file=... (build plan slice 4.3): one flow file for the flow view. */
  @Get('source')
  async source(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Query(new ZodPipe(FlowSourceQuery, 'query string')) query: FlowSourceQuery,
  ): Promise<FlowSource> {
    const project = await findProject(this.db, ref, principal);
    const { folder, root } = await projectFlows(this.config, project);
    return readFlowSource(folder, root, query.file);
  }

  /** PUT /v1/projects/:projectId/flows/source (build plan slice 4.5): saves a flow file from the studio's editor. */
  @Put('source')
  @RequireAction('flows.write')
  async save(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Body(new ZodPipe(SaveFlowBody)) body: SaveFlowBody,
    @Res({ passthrough: true }) res: Response,
  ): Promise<FlowSource> {
    const project = await findProject(this.db, ref, principal);
    if (project.repo_provider) {
      // Until studio saves become pull requests (build plan 5.3), the checkout is read-only: a save would be lost at the next pull.
      throw new ApiError(
        409,
        'flows_from_git',
        `Project "${project.slug}" takes its flows from ${project.repo_owner}/${project.repo_name}, so they cannot be saved here. Change the flow in the repository, then sync the project.`,
      );
    }
    const { folder, root } = await projectFlows(this.config, project);
    const { created, source } = await writeFlowSource(folder, root, body.file, body.content, body.hash);
    await writeAudit(this.db, principal, {
      action: created ? 'flow.create' : 'flow.update',
      targetType: 'flow',
      targetId: `${project.slug}/${source.file}`,
      details: { project: project.slug, file: source.file, bytes: Buffer.byteLength(source.content, 'utf8'), hash: source.hash },
    });
    res.status(created ? 201 : 200);
    return source;
  }

  /**
   * POST /v1/projects/:projectId/flows/author (build plan slice 4.5): the AI Author compiles plain-English steps of
   * a draft through the LLM gateway. Nothing is saved.
   */
  @Post('author')
  @HttpCode(200)
  @RequireAction('flows.author')
  async author(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(AuthorDraftBody)) body: AuthorDraftBody): Promise<DraftOutcome> {
    const project = await findProject(this.db, ref, principal);
    const { folder, root } = await projectFlows(this.config, project);
    const values = { envKeys: [] as string[], secretNames: [] as string[] };
    if (body.environment) {
      const env = await this.db
        .selectFrom('environments')
        .select(['config', 'secret_names'])
        .where('project_id', '=', project.id)
        .where('name', '=', body.environment)
        .executeTakeFirst();
      if (!env) throw new ApiError(404, 'environment_not_found', `Environment "${body.environment}" does not exist in project "${project.slug}".`);
      values.envKeys = Object.keys((env.config as { env?: Record<string, unknown> }).env ?? {});
      values.secretNames = env.secret_names;
    }
    return authorDraft(folder, root, body, values, this.compilerFor(project.slug));
  }

  private compilerFor(project: string): StepCompiler {
    if (this.config.makeCompiler) return this.config.makeCompiler(project);
    if (!this.config.gatewayUrl) {
      throw new ApiError(503, 'author_unavailable', 'The AI Author is not set up on this API. Set CW_GATEWAY_URL and CW_GATEWAY_TOKEN so it can reach the LLM gateway.');
    }
    return createCompiler({ gateway: this.config.gatewayUrl, project }, process.env);
  }
}
