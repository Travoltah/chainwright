/**
 * Pull request checks (build plan slice 5.4, ADR 0032).
 *
 * - PUT    /v1/projects/:projectId/repository/checks  chooses the tests (and environment) that run on pull requests
 *                                                      into the linked branch (Admin).
 * - DELETE /v1/projects/:projectId/repository/checks  turns pull request checks off (Admin).
 * - POST   /v1/webhooks/github                         the GitHub App's webhook, signed with CW_GITHUB_WEBHOOK_SECRET:
 *                                                      a pull request runs the checks on its head commit, a push to
 *                                                      the linked branch pulls it.
 *
 * A check reports a commit status on the pull request: pending when the run starts, then the result. Both go through
 * the connector outbox, and the result only after the pending status is out, so GitHub never shows them in the wrong
 * order.
 */
import { Body, Controller, Delete, HttpCode, Inject, Injectable, Logger, Param, Post, Put, Req, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { ConnectorRegistry, GITHUB_WEBHOOK, Outbox, PostgresOutboxStore, receiveWebhook, type Connector, type TriggerDecision, type WebhookEvent } from '@chainwright/connector-sdk';
import { checkoutCommit, githubConnector, pushedBranch, webhookRepository, type CommitState, type CommitStatusPayload, type PullRequestReport, type PullRequestSettings } from '@chainwright/github';
import { sql } from 'kysely';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, Public, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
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

const POLL_MS = 2_000;

@Injectable()
export class PullRequestChecks implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('PullRequestChecks');
  private readonly outbox: Outbox;
  private readonly registry = new ConnectorRegistry();
  private readonly working = new Set<Promise<void>>();
  private poller: { stop(): Promise<void> } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(RUN_EXECUTOR) private readonly executor: RunExecutor,
    @Inject(RepositorySync) private readonly repos: RepositorySync,
  ) {
    this.outbox = new Outbox({
      store: new PostgresOutboxStore(db),
      connectors: this.registry,
      context: () => ({
        settings: {},
        secret: async (name) => (name === 'CW_GITHUB_WEBHOOK_SECRET' ? config.githubWebhookSecret : undefined),
        log: (message) => this.logger.log(message),
      }),
    });
  }

  onApplicationBootstrap(): void {
    if (!this.config.github) return;
    const every = this.config.checksPollMs ?? POLL_MS;
    this.poller = this.outbox.poll(every, (err) => this.logger.warn(`Delivering to GitHub failed: ${err instanceof Error ? err.message : String(err)}`));
    this.timer = setInterval(() => {
      this.sweeping ??= this.reportFinished()
        .catch((err: unknown) => this.logger.warn(`Reporting finished checks failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => (this.sweeping = undefined));
    }, every);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await Promise.allSettled([...this.working]);
    await this.sweeping;
    await this.poller?.stop();
  }

  /** The GitHub connector, registered for the outbox the first time it is needed. */
  private connector(): Connector {
    const known = this.registry.get('github');
    if (known) return known;
    const c = githubConnector(this.repos.github());
    this.registry.register(c);
    return c;
  }

  /** Verifies a webhook and acts on it for every project linked to its repository. */
  async receive(raw: { headers: Request['headers']; body: Buffer | undefined }): Promise<WebhookAnswer> {
    if (!this.config.github) throw new ApiError(409, 'github_not_configured', 'This API is not connected to GitHub, so it does not take GitHub webhooks. Set up the GitHub App first (see the GitHub guide).');
    if (!this.config.githubWebhookSecret) {
      throw new ApiError(503, 'webhooks_not_configured', 'This API has no webhook secret, so it cannot check that a webhook came from GitHub. Set CW_GITHUB_WEBHOOK_SECRET on the API to the secret set in the GitHub App, and restart it.');
    }
    if (raw.body === undefined) throw new ApiError(400, 'webhook_invalid', 'The webhook was not sent as JSON. In the GitHub App\'s settings, the webhook must send application/json.');
    const receipt = receiveWebhook(GITHUB_WEBHOOK, { headers: raw.headers, body: raw.body }, this.config.githubWebhookSecret);
    if (!receipt.ok) throw new ApiError(receipt.status, receipt.status === 401 ? 'webhook_refused' : 'webhook_invalid', receipt.message);
    const event = receipt.event;
    const answer = (message: string | undefined, results: WebhookAnswer['results'] = []): WebhookAnswer => ({ event: event.name, deliveryId: event.deliveryId ?? null, ...(message ? { message } : {}), results });

    if (event.name === 'ping') return answer('Chainwright received the ping; webhooks from this app are set up.');
    if (event.name !== 'pull_request' && event.name !== 'push') {
      return answer(`Chainwright does not act on "${event.name}" events; the app needs only Pull request and Push events.`);
    }
    const where = webhookRepository(event.body);
    if (!where) return answer('The webhook names no repository.');
    const projects = await this.db
      .selectFrom('projects')
      .selectAll()
      .where('repo_provider', '=', 'github')
      .where(sql<boolean>`lower(repo_owner) = lower(${where.owner}) and lower(repo_name) = lower(${where.repo})`)
      .orderBy('slug')
      .execute();
    if (projects.length === 0) return answer(`No project is linked to ${where.owner}/${where.repo}.`);

    const results: WebhookAnswer['results'] = [];
    for (const project of projects) {
      if (event.name === 'push') {
        const branch = pushedBranch(event.body);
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
      const decision = await this.connector().triggers!['pull_request']!(event, {
        settings: this.settingsOf(project) as unknown as Record<string, unknown>,
        secret: async () => undefined,
        log: (message) => this.logger.log(message),
      });
      if (decision.action === 'ignore') {
        results.push({ project: project.slug, action: 'ignore', reason: decision.reason });
        continue;
      }
      this.track(this.runCheck(project, decision, event));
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
  private async runCheck(project: Project, decision: Extract<TriggerDecision, { action: 'run' }>, event: WebhookEvent): Promise<void> {
    const report = decision.reportTo as unknown as PullRequestReport;
    const pr = report.pullRequest;
    const key = `pr:${pr.number}:${report.sha}`;
    const installationId = project.repo_installation_id ?? '';
    const status = (state: CommitState, description: string, idempotencyKey: string, runId?: string) =>
      this.outbox.enqueue({
        connector: 'github',
        operation: 'commit_status',
        idempotencyKey,
        projectId: project.id,
        payload: { owner: report.owner, repo: report.repo, sha: report.sha, installationId, state, context: report.context, description, ...this.link(project.slug, runId) } satisfies CommitStatusPayload as unknown as Record<string, unknown>,
      });
    try {
      const done = await this.db.selectFrom('runs').select('id').where('project_id', '=', project.id).where('trigger_key', '=', key).executeTakeFirst();
      if (done) return;
      this.connector();
      const app = this.repos.github();
      await checkoutCommit({
        reposDir: this.config.reposDir,
        projectId: project.id,
        cloneUrl: app.cloneUrl(report.owner, report.repo),
        commit: report.sha,
        token: await app.installationToken(installationId),
        protect: project.repo_commit ? [project.repo_commit] : [],
      });
      const flows = await projectFlows(this.config, { ...project, repo_commit: report.sha });
      const started = await startRun(this.db, this.executor, {
        project,
        environment: decision.environment,
        request: decision.selection,
        flows,
        trigger: 'pull_request',
        createdBy: `github:${pr.author ?? 'unknown'}`,
        triggerKey: key,
        triggerDetails: { repository: `${report.owner}/${report.repo}`, number: pr.number, title: pr.title, url: pr.url, commit: report.sha, author: pr.author },
        reportTo: { ...report, installationId },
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
   * (or given up on), so the two never reach GitHub in the wrong order.
   */
  async reportFinished(): Promise<void> {
    this.connector();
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
      const pending = await this.outbox.find('github', `run:${r.id}:pending`);
      if (pending && pending.status !== 'delivered' && pending.status !== 'dead') continue;
      const to = r.report_to as unknown as PullRequestReport & { installationId: string };
      const { state, description } = finalStatus(r);
      await this.outbox.enqueue({
        connector: 'github',
        operation: 'commit_status',
        idempotencyKey: `run:${r.id}:final`,
        projectId: r.project_id,
        payload: { owner: to.owner, repo: to.repo, sha: to.sha, installationId: to.installationId, state, context: to.context, description, ...this.link(r.slug, r.id) } satisfies CommitStatusPayload as unknown as Record<string, unknown>,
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
    return this.checks.receive({ headers: req.headers, body: req.rawBody });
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
