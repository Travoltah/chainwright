import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { createCompiler, type StepCompiler } from '@chainwright/author';
import { projectFlows } from '@chainwright/runs';
import { findFlowFiles, listingOf, loadFlowFile, parseUssdConfig, type FlowListing, type SecretProvider } from '@chainwright/engine';
import { matchesTags, parseTagFilter } from '@chainwright/flow-schema';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { SECRET_PROVIDER } from '../runs/executor.js';
import { ZodPipe } from '../validation.js';
import { authorDraft, type DraftOutcome, type DraftValues, type ExploreSetup } from './author-draft.js';
import { readFlowSource, validateFlowSource, writeFlowSource, type FlowSource, type FlowValidation } from './flow-file.js';
import { linked, myVersion, saveAsPullRequest, type PullRequestSave, type PullRequestView } from './flow-pull-requests.js';
import { findProject } from './lookup.js';
import { RepositorySync } from './repository.js';

const TagList = z.union([z.string(), z.array(z.string())]).optional();
export const FlowsQuery = z.strictObject({ tags: TagList, excludeTags: TagList });
type FlowsQuery = z.infer<typeof FlowsQuery>;
export const FlowSourceQuery = z.strictObject({
  file: z.string().min(1, 'give the flow file, for example payments/cash-out.flow.yaml'),
  version: z.enum(['mine'], { message: 'version is "mine" (your open pull request), or leave it out' }).optional(),
});
type FlowSourceQuery = z.infer<typeof FlowSourceQuery>;

const FlowFile = z.string().min(1, 'give the flow file, for example payments/cash-out.flow.yaml').max(500);
/** Body of PUT /v1/projects/:projectId/flows/source (ADR 0027). */
export const SaveFlowBody = z.strictObject({
  file: FlowFile,
  content: z.string(),
  hash: z.string().regex(/^[0-9a-f]{64}$/, 'send the hash the flow had when you loaded it, or null for a new file').nullable(),
  /** Steps the AI Author wrote in this change; a pull request with any is labelled (ADR 0031). */
  ai: z
    .strictObject({
      model: z.string().trim().min(1, 'ai.model is the model that wrote the steps').max(200),
      steps: z.array(z.string().min(1).max(200)).max(500),
    })
    .optional(),
});
type SaveFlowBody = z.infer<typeof SaveFlowBody>;
/** Body of POST /v1/projects/:projectId/flows/validate (build plan 10.2, ADR 0046). */
export const ValidateFlowBody = z.strictObject({ file: FlowFile, content: z.string() });
type ValidateFlowBody = z.infer<typeof ValidateFlowBody>;
/** Body of POST /v1/projects/:projectId/flows/author. */
export const AuthorDraftBody = z.strictObject({
  file: FlowFile,
  content: z.string(),
  stepIds: z.array(z.string().min(1)).max(20).optional(),
  environment: z.string().min(1).optional(),
  /** Run the earlier steps for real with `environment`, so web steps are written against real pages (ADR 0039). */
  explore: z.boolean().optional(),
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
    @Inject(RepositorySync) private readonly repos: RepositorySync,
    @Inject(SECRET_PROVIDER) private readonly secrets: SecretProvider,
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
  ): Promise<FlowSource & { pullRequest?: PullRequestView | null }> {
    const project = await findProject(this.db, ref, principal);
    const { folder, root } = await projectFlows(this.config, project);
    if (query.version !== 'mine') return readFlowSource(folder, root, query.file);
    // The editor asks for the caller's open pull request, when the project is linked and they have one (ADR 0031).
    const mine = project.repo_provider ? await myVersion(this.db, this.repos.host(project.repo_provider), linked(project), principal.actor, query.file) : undefined;
    if (!mine) return { ...(await readFlowSource(folder, root, query.file)), pullRequest: null };
    return { ...(await readFlowSource(folder, root, query.file, mine.content)), pullRequest: mine.pullRequest };
  }

  /**
   * POST /v1/projects/:projectId/flows/validate (build plan 10.2, ADR 0046): checks a draft as if it were saved at
   * `file`, and stores nothing. Any role may check; the MCP server's validate_flow tool and the studio use it.
   */
  @Post('validate')
  @HttpCode(200)
  async validate(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(ValidateFlowBody)) body: ValidateFlowBody): Promise<FlowValidation> {
    const project = await findProject(this.db, ref, principal);
    const { folder, root } = await projectFlows(this.config, project);
    return validateFlowSource(folder, root, body.file, body.content);
  }

  /** PUT /v1/projects/:projectId/flows/source (build plan slice 4.5): saves a flow file from the studio's editor. */
  @Put('source')
  @RequireAction('flows.write')
  async save(
    @CurrentPrincipal() principal: Principal,
    @Param('projectId') ref: string,
    @Body(new ZodPipe(SaveFlowBody)) body: SaveFlowBody,
    @Res({ passthrough: true }) res: Response,
  ): Promise<FlowSource | PullRequestSave> {
    const project = await findProject(this.db, ref, principal);
    if (project.repo_provider) {
      // The checkout is never written: the save becomes a commit on the caller's branch and a pull request (ADR 0031).
      const saved = await saveAsPullRequest(this.db, this.repos.host(project.repo_provider), linked(project), principal, body);
      await writeAudit(this.db, principal, {
        action: 'flow.pull_request',
        targetType: 'flow',
        targetId: `${project.slug}/${saved.file}`,
        details: {
          project: project.slug,
          file: saved.file,
          repository: `${project.repo_owner}/${project.repo_name}`,
          branch: saved.pullRequest.branch,
          pullRequest: saved.pullRequest.number,
          opened: saved.pullRequest.opened,
          commit: saved.commit,
          hash: saved.hash,
          ...(body.ai ? { aiModel: body.ai.model, aiSteps: body.ai.steps } : {}),
        },
      });
      res.status(saved.pullRequest.opened ? 201 : 200);
      return saved;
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
   * a draft through the LLM gateway. Nothing is saved. With `explore` (slice 6.8b) the earlier steps run for real
   * in this process with the chosen environment.
   */
  @Post('author')
  @HttpCode(200)
  @RequireAction('flows.author')
  async author(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(AuthorDraftBody)) body: AuthorDraftBody): Promise<DraftOutcome> {
    const project = await findProject(this.db, ref, principal);
    const { folder, root } = await projectFlows(this.config, project);
    if (body.explore && !body.environment) {
      throw new ApiError(400, 'explore_needs_environment', 'Choose the environment to explore with: exploring runs the earlier steps against it.');
    }
    const values: DraftValues = { envKeys: [], secretNames: [], connections: [] };
    let config: ExploreSetup['environment'] = {};
    if (body.environment) {
      const env = await this.db
        .selectFrom('environments')
        .select(['config', 'secret_names'])
        .where('project_id', '=', project.id)
        .where('name', '=', body.environment)
        .executeTakeFirst();
      if (!env) throw new ApiError(404, 'environment_not_found', `Environment "${body.environment}" does not exist in project "${project.slug}".`);
      config = env.config as ExploreSetup['environment'];
      values.envKeys = Object.keys(config.env ?? {});
      values.secretNames = env.secret_names;
      values.connections = Object.keys((config.databases as Record<string, unknown> | undefined) ?? {});
      const ussd = parseUssdConfig(config.ussd);
      if (ussd) values.ussd = { ...(ussd.serviceCode ? { serviceCode: ussd.serviceCode } : {}), ...(ussd.msisdn ? { msisdn: ussd.msisdn } : {}) };
    }
    const compiler = this.compilerFor(project.slug);
    if (body.explore) {
      // Exploring runs steps against the environment, so it is in the audit log like a run.
      await writeAudit(this.db, principal, {
        action: 'flow.explore',
        targetType: 'flow',
        targetId: `${project.slug}/${body.file}`,
        details: { project: project.slug, file: body.file, environment: body.environment, steps: body.stepIds ?? [] },
      });
    }
    return authorDraft(folder, root, body, values, compiler, body.explore ? { environment: config, secrets: this.secrets } : undefined);
  }

  private compilerFor(project: string): StepCompiler {
    if (this.config.makeCompiler) return this.config.makeCompiler(project);
    if (!this.config.gatewayUrl) {
      throw new ApiError(503, 'author_unavailable', 'The AI Author is not set up on this API. Set CW_GATEWAY_URL and CW_GATEWAY_TOKEN so it can reach the LLM gateway.');
    }
    return createCompiler({ gateway: this.config.gatewayUrl, project }, process.env);
  }
}
