/**
 * Pull request checks (build plan slice 5.4, ADR 0032), on any Git host (24.1b, ADR 0072).
 *
 * - PUT    /v1/projects/:projectId/repository/checks  chooses the tests (and environment) that run on pull requests
 *                                                      into the linked branch (Admin).
 * - DELETE /v1/projects/:projectId/repository/checks  turns pull request checks off (Admin).
 * - POST   /v1/webhooks/github                         the GitHub App's webhook, signed with CW_GITHUB_WEBHOOK_SECRET:
 *                                                      a pull request runs the checks on its head commit, a push to
 *                                                      the linked branch pulls it.
 * - POST   /v1/webhooks/gitlab                         GitLab's webhook, with CW_GITLAB_WEBHOOK_SECRET as its secret
 * - POST   /v1/webhooks/bitbucket                      Bitbucket's webhook, signed with CW_BITBUCKET_WEBHOOK_SECRET
 * - POST   /v1/webhooks/azure-repos                    Azure DevOps' service hook, whose basic authentication password
 *                                                      is CW_AZURE_DEVOPS_WEBHOOK_SECRET (24.3e)
 *                                                      token: the same for merge requests and pushes (24.2b).
 *
 * Each Git host has its own webhook route (`/v1/webhooks/<host>`), read through its GitHost. A check reports a commit
 * status on the pull request: pending when the run starts, then the result. Both go through the connector outbox
 * (as the host's connector), and the result only after the pending status is out, so the host never shows them in
 * the wrong order.
 */
import { Body, Controller, Delete, HttpCode, Inject, Injectable, Logger, Param, Post, Put, Req, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Request } from 'express';
import { MAX_PARALLEL_FLOWS } from '@chainwright/engine';
import { z } from 'zod';
import { receiveWebhook, type CommitState, type CommitStatusPayload, type Connector, type PullRequestReport, type PullRequestSettings, type TriggerDecision, type WebhookEvent } from '@chainwright/connector-sdk';
import { checkoutCommit } from '@chainwright/github';
import { sql } from 'kysely';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, Public, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import { ConnectorOutbox } from '../connectors.js';
import type { Db } from '../db/database.js';
import type { Project, PullRequestChecks as Checks } from '../db/types.js';
import { findEnvironment } from '../environments/lookup.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { RUN_EXECUTOR, type RunExecutor } from '../runs/executor.js';
import { prepareRun, RelativePath } from '../runs/selection.js';
import { startRun } from '../runs/start.js';
import { ZodPipe } from '../validation.js';
import { projectFlows } from './flows.controller.js';
import { findProject } from './lookup.js';
import { RepositorySync, repositoryView, type RepositoryView } from './repository.js';

/** Body of `PUT /v1/projects/:projectId/repository/checks`. */
export const ChecksBody = z.strictObject({
  /** The environment the checks run with; null or left out runs without one. */
  environment: z.string().trim().min(1).max(63).nullable().optional(),
  /** Files or folders inside the project's flows folder. Default: the whole folder. */
  paths: z.array(RelativePath).min(1).max(100).optional(),
  tags: z.array(z.string()).max(20).optional(),
  excludeTags: z.array(z.string()).max(20).optional(),
  failFast: z.boolean().optional(),
  /** How many flows may run at the same time (1 to 16; ADR 0036). Default 1. */
  parallelFlows: z.number().int().min(1).max(MAX_PARALLEL_FLOWS).optional(),
});
type ChecksBody = z.infer<typeof ChecksBody>;

/** What the webhook answers: what happened for each project linked to the repository. */
export interface WebhookAnswer {
  event: string;
  deliveryId: string | null;
  /** Set when nothing was looked at, with the reason. */
  message?: string;
  results: { project: string; action: 'run' | 'pull' | 'ignore'; reason?: string }[];
}

/** The commit status context of a project: one check per project on a pull request. */
export const checkContext = (slug: string): string => `chainwright/${slug}`;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What a run's `report_to` holds: where its commit status goes. Runs from before 24.1b have only `installationId`. */
type StoredReport = PullRequestReport & { provider?: string; access?: string; installationId?: string };

/** The Git hosts the API takes webhooks from: whether it is connected, its webhook secret, and what to say when not. */
interface HostWebhook {
  configured(config: ApiConfig): boolean;
  secret(config: ApiConfig): string | undefined;
  notConfigured: string;
  noSecret: string;
}

const WEBHOOKS: Record<string, HostWebhook> = {
  github: {
    configured: (c) => Boolean(c.github),
    secret: (c) => c.githubWebhookSecret,
    notConfigured: 'This API is not connected to GitHub, so it does not take GitHub webhooks. Set up the GitHub App first (see the GitHub guide).',
    noSecret: 'This API has no webhook secret, so it cannot check that a webhook came from GitHub. Set CW_GITHUB_WEBHOOK_SECRET on the API to the secret set in the GitHub App, and restart it.',
  },
  gitlab: {
    configured: (c) => Boolean(c.gitlab),
    secret: (c) => c.gitlabWebhookSecret,
    notConfigured: 'This API is not connected to GitLab, so it does not take GitLab webhooks. Connect it first (see the GitLab guide).',
    noSecret: 'This API has no GitLab webhook secret, so it cannot check that a webhook came from GitLab. Set CW_GITLAB_WEBHOOK_SECRET on the API to the secret token set on the webhook in GitLab, and restart it.',
  },
  bitbucket: {
    configured: (c) => Boolean(c.bitbucket),
    secret: (c) => c.bitbucketWebhookSecret,
    notConfigured: 'This API is not connected to Bitbucket, so it does not take Bitbucket webhooks. Connect it first (see the Bitbucket guide).',
    noSecret: 'This API has no Bitbucket webhook secret, so it cannot check that a webhook came from Bitbucket. Set CW_BITBUCKET_WEBHOOK_SECRET on the API to the secret set on the webhook in Bitbucket, and restart it.',
  },
  'azure-repos': {
    configured: (c) => Boolean(c.azureDevOps),
    secret: (c) => c.azureDevOpsWebhookSecret,
    notConfigured: 'This API is not connected to Azure DevOps, so it does not take Azure DevOps service hooks. Connect it first (see the Azure Repos guide).',
    noSecret: "This API has no Azure DevOps webhook secret, so it cannot check that a service hook came from Azure DevOps. Set CW_AZURE_DEVOPS_WEBHOOK_SECRET on the API to the password of the service hook's basic authentication, and restart it.",
  },
};

/** A commit id in full, as Git writes it; Bitbucket's webhooks name only a short one. */
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

/** The commit status that reports a finished run. */
export function finalStatus(run: { status: string; summary: Record<string, unknown> | null; message: string | null }): { state: CommitState; description: string } {
  const summary = (run.summary ?? {}) as { flows?: { status?: string }[]; problems?: unknown[] };
  const flows = summary.flows ?? [];
  const problems = summary.problems?.length ?? 0;
  const total = flows.length + problems;
  const failing = flows.filter((f) => f.status !== 'passed').length + problems;
  switch (run.status) {
    case 'passed':
      return { state: 'success', description: total === 1 ? 'The test passed.' : `All ${plural(total, 'test')} passed.` };
    case 'failed':
      return { state: 'failure', description: `${failing} of ${plural(total, 'test')} failed.` };
    case 'incomplete':
      return { state: 'failure', description: `The run is incomplete: ${failing} of ${plural(total, 'test')} have steps that are not written yet.` };
    case 'cancelled':
      return { state: 'error', description: 'The run was cancelled before it finished.' };
    default:
      return { state: 'error', description: `The run could not finish: ${run.message ?? 'no reason was recorded'}` };
  }
}

@Injectable()
export class PullRequestChecks implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('PullRequestChecks');
  private readonly working = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(RUN_EXECUTOR) private readonly executor: RunExecutor,
    @Inject(RepositorySync) private readonly repos: RepositorySync,
    @Inject(ConnectorOutbox) private readonly outbox: ConnectorOutbox,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.github && !this.config.gitlab && !this.config.bitbucket && !this.config.azureDevOps) return;
    this.timer = setInterval(() => {
      this.sweeping ??= this.reportFinished()
        .catch((err: unknown) => this.logger.warn(`Reporting finished checks failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, this.outbox.pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await Promise.allSettled([...this.working]);
    await this.sweeping;
  }

  /** The Git host's connector (its commit status sink and pull request trigger), registered on first use. */
  private connector(provider: string): Connector {
    return this.outbox.gitHost(provider);
  }

  /** Verifies a webhook from the Git host `provider` and acts on it for every project linked to its repository. */
  async receive(provider: string, raw: { headers: Request['headers']; body: Buffer | undefined }): Promise<WebhookAnswer> {
    const hook = WEBHOOKS[provider];
    if (!hook) throw new ApiError(404, 'git_host_unknown', `This API takes webhooks from ${Object.keys(WEBHOOKS).join(', ')}; it does not know the Git host "${provider}".`);
    if (!hook.configured(this.config)) throw new ApiError(409, `${provider}_not_configured`, hook.notConfigured);
    const secret = hook.secret(this.config);
    if (!secret) throw new ApiError(503, 'webhooks_not_configured', hook.noSecret);
    const host = this.repos.host(provider);
    if (raw.body === undefined) throw new ApiError(400, 'webhook_invalid', `The webhook was not sent as JSON. In ${host.name}'s webhook settings, the webhook must send application/json.`);
    const receipt = receiveWebhook(host.webhook, { headers: raw.headers, body: raw.body }, secret);
    if (!receipt.ok) throw new ApiError(receipt.status, receipt.status === 401 ? 'webhook_refused' : 'webhook_invalid', receipt.message);
    const event = receipt.event;
    const answer = (message: string | undefined, results: WebhookAnswer['results'] = []): WebhookAnswer => ({ event: event.name, deliveryId: event.deliveryId ?? null, ...(message ? { message } : {}), results });

    const read = host.readEvent(event);
    if (read.kind === 'ping') return answer('Chainwright received the ping; webhooks from this app are set up.');
    if (read.kind === 'other') return answer(`Chainwright does not act on "${read.name}" events; it needs only pull request and push events.`);
    if (read.kind === 'invalid' && !read.repository) return answer(read.reason);
    const where = read.repository!;
    const projects = await this.db
      .selectFrom('projects')
      .selectAll()
      .where('repo_provider', '=', host.id as NonNullable<Project['repo_provider']>)
      .where(sql<boolean>`lower(repo_owner) = lower(${where.owner}) and lower(repo_name) = lower(${where.name})`)
      .orderBy('slug')
      .execute();
    if (projects.length === 0) return answer(`No project is linked to ${where.owner}/${where.name}.`);

    const results: WebhookAnswer['results'] = [];
    for (const project of projects) {
      if (read.kind === 'invalid') {
        results.push({ project: project.slug, action: 'ignore', reason: read.reason });
        continue;
      }
      if (read.kind === 'push') {
        const branch = read.branch;
        if (branch !== project.repo_branch) {
          results.push({ project: project.slug, action: 'ignore', reason: branch ? `The push is to ${branch}; the project takes its tests from ${project.repo_branch}.` : 'The push is not to a branch, or deleted one.' });
          continue;
        }
        this.track(
          this.repos
            .sync(project)
            .then(() => undefined)
            .catch((err: unknown) => this.logger.warn(`Pulling ${project.slug} after a push failed: ${err instanceof Error ? err.message : String(err)}`)),
        );
        results.push({ project: project.slug, action: 'pull' });
        continue;
      }
      const decision = await this.connector(provider).triggers!['pull_request']!(event, {
        settings: this.settingsOf(project) as unknown as Record<string, unknown>,
        secret: async () => undefined,
        log: (message) => this.logger.log(message),
      });
      if (decision.action === 'ignore') {
        results.push({ project: project.slug, action: 'ignore', reason: decision.reason });
        continue;
      }
      this.track(this.runCheck(project, decision, event, provider));
      results.push({ project: project.slug, action: 'run' });
    }
    return answer(undefined, results);
  }

  private settingsOf(project: Project): PullRequestSettings {
    return { branch: project.repo_branch ?? '', checks: project.repo_checks, context: checkContext(project.slug) };
  }

  private track(work: Promise<void>): void {
    this.working.add(work);
    void work.finally(() => this.working.delete(work));
  }

  /** Checks the pull request's commit out and starts the run; reports pending, or an error status when it cannot start. */
  private async runCheck(project: Project, decision: Extract<TriggerDecision, { action: 'run' }>, event: WebhookEvent, provider: string): Promise<void> {
    let report = decision.reportTo as unknown as PullRequestReport;
    const pr = report.pullRequest;
    let key = `pr:${pr.number}:${report.sha}`;
    const access = project.repo_installation_id ?? '';
    const status = (state: CommitState, description: string, idempotencyKey: string, runId?: string) =>
      this.outbox.enqueue({
        connector: provider,
        operation: 'commit_status',
        idempotencyKey,
        projectId: project.id,
        payload: { owner: report.owner, repo: report.repo, sha: report.sha, access, state, context: report.context, description, ...this.link(project.slug, runId) } satisfies CommitStatusPayload as unknown as Record<string, unknown>,
      });
    try {
      // A webhook that names the commit by a short hash (Bitbucket): find the full one first, to check it out and report on it.
      const host = this.repos.host(provider);
      if (!FULL_SHA.test(report.sha) && host.commit) {
        report = { ...report, sha: await host.commit({ owner: report.owner, name: report.repo, access }, report.sha) };
        key = `pr:${pr.number}:${report.sha}`;
      }
      const done = await this.db.selectFrom('runs').select('id').where('project_id', '=', project.id).where('trigger_key', '=', key).executeTakeFirst();
      if (done) return;
      this.connector(provider);
      const clone = await host.clone({ owner: report.owner, name: report.repo, access });
      await checkoutCommit({
        reposDir: this.config.reposDir,
        projectId: project.id,
        cloneUrl: clone.url,
        commit: report.sha,
        ...(clone.token ? { token: clone.token } : {}),
        ...(clone.username ? { username: clone.username } : {}),
        protect: project.repo_commit ? [project.repo_commit] : [],
      });
      const flows = await projectFlows(this.config, { ...project, repo_commit: report.sha });
      const started = await startRun(this.db, this.executor, {
        project,
        environment: decision.environment,
        request: decision.selection,
        flows,
        trigger: 'pull_request',
        createdBy: `${provider}:${pr.author ?? 'unknown'}`,
        triggerKey: key,
        triggerDetails: { provider, repository: `${report.owner}/${report.repo}`, number: pr.number, title: pr.title, url: pr.url, commit: report.sha, author: pr.author },
        reportTo: { ...report, provider, access } satisfies StoredReport,
        commit: report.sha,
      });
      if (!started) return;
      started.finished.catch(() => undefined);
      const env = decision.environment ? ` with ${decision.environment}` : '';
      await status('pending', `Running ${plural(started.entries + started.problems, 'test')}${env}.`, `run:${started.run.id}:pending`, started.run.id);
      this.logger.log(`Pull request #${pr.number} in ${report.owner}/${report.repo} (delivery ${event.deliveryId ?? 'unknown'}) started run ${started.run.id} for ${project.slug}.`);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Pull request #${pr.number} in ${report.owner}/${report.repo} could not be checked for ${project.slug}: ${why}`);
      await status('error', `The tests could not start: ${why}`, `${key}:error`).catch((e: unknown) => this.logger.warn(`The error status could not be queued: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  private link(slug: string, runId: string | undefined): { targetUrl?: string } {
    return this.config.studioUrl && runId ? { targetUrl: `${this.config.studioUrl}/projects/${encodeURIComponent(slug)}/runs/${runId}` } : {};
  }

  /**
   * Queues the result of finished pull request checks. A result waits until its pending status has been delivered
   * (or given up on), so the two never reach the host in the wrong order.
   */
  async reportFinished(): Promise<void> {
    const rows = await this.db
      .selectFrom('runs')
      .innerJoin('projects', 'projects.id', 'runs.project_id')
      .select(['runs.id', 'runs.project_id', 'runs.status', 'runs.summary', 'runs.message', 'runs.report_to', 'projects.slug'])
      .where('runs.report_to', 'is not', null)
      .where('runs.reported_at', 'is', null)
      .where('runs.finished_at', 'is not', null)
      .orderBy('runs.finished_at')
      .limit(20)
      .execute();
    for (const r of rows) {
      const to = r.report_to as unknown as StoredReport;
      const provider = to.provider ?? 'github';
      this.connector(provider);
      const pending = await this.outbox.find(provider, `run:${r.id}:pending`);
      if (pending && pending.status !== 'delivered' && pending.status !== 'dead') continue;
      const { state, description } = finalStatus(r);
      await this.outbox.enqueue({
        connector: provider,
        operation: 'commit_status',
        idempotencyKey: `run:${r.id}:final`,
        projectId: r.project_id,
        payload: { owner: to.owner, repo: to.repo, sha: to.sha, access: to.access ?? to.installationId ?? '', state, context: to.context, description, ...this.link(r.slug, r.id) } satisfies CommitStatusPayload as unknown as Record<string, unknown>,
      });
      await this.db.updateTable('runs').set({ reported_at: new Date() }).where('id', '=', r.id).execute();
    }
  }
}

/** The GitHub App's webhook. Public: it is checked by its signature instead of a token. */
@Controller('webhooks/github')
export class GitHubWebhookController {
  constructor(@Inject(PullRequestChecks) private readonly checks: PullRequestChecks) {}

  @Post()
  @Public()
  @HttpCode(202)
  async receive(@Req() req: Request & { rawBody?: Buffer }): Promise<WebhookAnswer> {
    return this.checks.receive('github', { headers: req.headers, body: req.rawBody });
  }
}

/** GitLab's webhook (ADR 0073). Public: it is checked by its secret token instead of an API token. */
@Controller('webhooks/gitlab')
export class GitLabWebhookController {
  constructor(@Inject(PullRequestChecks) private readonly checks: PullRequestChecks) {}

  @Post()
  @Public()
  @HttpCode(202)
  async receive(@Req() req: Request & { rawBody?: Buffer }): Promise<WebhookAnswer> {
    return this.checks.receive('gitlab', { headers: req.headers, body: req.rawBody });
  }
}

/** Bitbucket Cloud's webhook (ADR 0074). Public: it is checked by its signature instead of an API token. */
@Controller('webhooks/bitbucket')
export class BitbucketWebhookController {
  constructor(@Inject(PullRequestChecks) private readonly checks: PullRequestChecks) {}

  @Post()
  @Public()
  @HttpCode(202)
  async receive(@Req() req: Request & { rawBody?: Buffer }): Promise<WebhookAnswer> {
    return this.checks.receive('bitbucket', { headers: req.headers, body: req.rawBody });
  }
}

/** Azure DevOps' service hook (ADR 0075). Public: it is checked by its basic authentication password instead of an API token. */
@Controller('webhooks/azure-repos')
export class AzureReposWebhookController {
  constructor(@Inject(PullRequestChecks) private readonly checks: PullRequestChecks) {}

  @Post()
  @Public()
  @HttpCode(202)
  async receive(@Req() req: Request & { rawBody?: Buffer }): Promise<WebhookAnswer> {
    return this.checks.receive('azure-repos', { headers: req.headers, body: req.rawBody });
  }
}

@Controller('projects/:projectId/repository/checks')
export class RepositoryChecksController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  /** Chooses what runs on pull requests. Refused when the environment is unknown or the selection matches nothing now. */
  @Put()
  @RequireAction('projects.update')
  async set(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(ChecksBody)) body: ChecksBody): Promise<RepositoryView> {
    const project = await findProject(this.db, ref, principal);
    linked(project);
    const checks: Checks = {
      environment: body.environment ?? null,
      paths: body.paths ?? ['.'],
      tags: body.tags ?? [],
      excludeTags: body.excludeTags ?? [],
      failFast: body.failFast ?? false,
      parallelFlows: body.parallelFlows ?? 1,
    };
    if (checks.environment !== null) await findEnvironment(this.db, project.id, project.slug, checks.environment);
    const { folder, root } = await projectFlows(this.config, project);
    await prepareRun(checks, folder, root, project.slug);
    const row = await this.db.transaction().execute(async (trx) => {
      const updated = await trx.updateTable('projects').set({ repo_checks: JSON.stringify(checks), updated_at: new Date() }).where('id', '=', project.id).returningAll().executeTakeFirstOrThrow();
      await writeAudit(trx, principal, { action: 'project.repository.checks', targetType: 'project', targetId: project.id, details: { project: project.slug, ...checks } });
      return updated;
    });
    return linked(row);
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async off(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    linked(project);
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('projects').set({ repo_checks: null, updated_at: new Date() }).where('id', '=', project.id).execute();
      await writeAudit(trx, principal, { action: 'project.repository.checks.off', targetType: 'project', targetId: project.id, details: { project: project.slug } });
    });
  }
}

function linked(project: Project): RepositoryView {
  const view = repositoryView(project);
  if (!view) {
    throw new ApiError(404, 'no_repository', `Project "${project.slug}" is not linked to a repository, so it has no pull requests to check. Link one with PUT /v1/projects/${project.slug}/repository.`);
  }
  return view;
}
