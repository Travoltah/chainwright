/**
 * Projects that take their flows from a Git repository on GitHub, GitLab, Bitbucket Cloud or Azure Repos (build plan
 * slices 5.2, 24.2b, 24.3b and 24.3e, ADR 0030, ADR 0072, ADR 0073, ADR 0074, ADR 0075).
 *
 * - PUT    /v1/projects/:projectId/repository       links a repository (Admin): finds how the host reaches it (the
 *                                                    GitHub App's installation, the GitLab project's id, the Bitbucket
 *                                                    repository's UUID, the Azure Repos repository's id), pulls the
 *                                                    branch and checks it out before anything is saved.
 * - GET    /v1/projects/:projectId/repository       shows the link, the commit the flows come from and the last sync.
 * - POST   /v1/projects/:projectId/repository/sync  pulls now (Runner).
 * - DELETE /v1/projects/:projectId/repository       unlinks; flows come from flowsPath again (Admin), and pull
 *                                                    request checks are turned off.
 *
 * RepositorySync also pulls every linked repository every CW_GIT_SYNC_SECONDS. A failed pull keeps the flows of the
 * last good commit and records why it failed.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Param, Post, Put, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GitHostError, type GitHost, type RepositoryRef } from '@chainwright/connector-sdk';
import { GitError, GitHubApp, gitHubHost, isBranchName, removeProjectRepository, syncRepository } from '@chainwright/github';
import { AzureReposClient, azureReposHost } from '@chainwright/azure-repos';
import { BitbucketClient, bitbucketHost } from '@chainwright/bitbucket';
import { GitLabClient, gitLabHost } from '@chainwright/gitlab';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import type { GitProvider, Project, PullRequestChecks } from '../db/types.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { findProject } from './lookup.js';

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
/** A GitLab group, with its subgroups: `acme` or `acme/qa/mobile`. */
const GROUP = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})(?:\/[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})){0,19}$/;

/**
 * An Azure DevOps project or repository name: up to 64 letters, digits, spaces and `. _ - ( ) ' &`, starting with a
 * letter or digit and not ending with a space or a dot.
 */
const AZURE_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._()'&-]{0,62}[\p{L}\p{N}_()'&-])?$/u;

/** The Git hosts a project can be linked to, and their names for people. */
export const GIT_HOSTS: Record<GitProvider, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', 'azure-repos': 'Azure Repos' };

export const LinkRepositoryBody = z.strictObject({
  /** Where the repository is: `github` (the default), `gitlab` (ADR 0073), `bitbucket` (ADR 0074) or `azure-repos` (ADR 0075). */
  provider: z.enum(['github', 'gitlab', 'bitbucket', 'azure-repos']).optional(),
  owner: z
    .string()
    .trim()
    .refine(
      (o) => GROUP.test(o) || AZURE_NAME.test(o),
      'owner is the GitHub user or organisation, the GitLab group (with its subgroups, for example "acme/qa"), the Bitbucket workspace or the Azure DevOps project',
    ),
  repo: z
    .string()
    .trim()
    .transform((r) => r.replace(/\.git$/, ''))
    .pipe(z.string().refine((r) => NAME.test(r) || AZURE_NAME.test(r), 'repo is the repository name, for example "payments-tests"')),
  branch: z
    .string()
    .trim()
    .refine(isBranchName, 'branch uses letters, digits, ".", "_", "-" and "/", for example "main"')
    .optional(),
  path: z
    .string()
    .trim()
    .max(500)
    .transform((p) => p.replace(/\\/g, '/').replace(/^\.\/?/, '').replace(/\/+$/, ''))
    .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p), 'path is a folder inside the repository, so it cannot start with / or a drive letter')
    .refine((p) => !p.split('/').includes('..'), 'path cannot contain ".." segments')
    .optional(),
})
  .refine((b) => b.provider === 'gitlab' || b.provider === 'azure-repos' || NAME.test(b.owner), {
    path: ['owner'],
    message: 'owner is a GitHub user or organisation or a Bitbucket workspace, such as "acme"; only GitLab groups have subgroups',
  })
  .refine((b) => b.provider !== 'gitlab' || GROUP.test(b.owner), {
    path: ['owner'],
    message: 'owner is the GitLab group, with its subgroups, for example "acme/qa"',
  })
  .refine((b) => (b.provider === 'azure-repos' ? AZURE_NAME.test(b.owner) : true), {
    path: ['owner'],
    message: 'owner is the Azure DevOps project, for example "Payments"; the organization is set on the API',
  })
  .refine((b) => (b.provider === 'azure-repos' ? AZURE_NAME.test(b.repo) : NAME.test(b.repo)), {
    path: ['repo'],
    message: 'repo is the repository name, for example "payments-tests"',
  });
type LinkRepositoryBody = z.infer<typeof LinkRepositoryBody>;

export interface RepositoryView {
  provider: GitProvider;
  owner: string;
  repo: string;
  branch: string;
  /** The flows folder inside the repository; '' is its top. */
  path: string;
  /** The commit the project's flows come from. */
  commit: string;
  syncedAt: string | null;
  /** Why the last pull failed; the flows still come from `commit`. Null after a pull that worked. */
  syncError: string | null;
  /** What runs on pull requests into `branch` (slice 5.4); null when pull request checks are off. */
  checks: PullRequestChecks | null;
}

export function repositoryView(p: Project): RepositoryView | null {
  if (!p.repo_provider || !p.repo_owner || !p.repo_name || p.repo_branch === null || p.repo_path === null || !p.repo_commit) return null;
  return {
    provider: p.repo_provider,
    owner: p.repo_owner,
    repo: p.repo_name,
    branch: p.repo_branch,
    path: p.repo_path,
    commit: p.repo_commit,
    syncedAt: p.repo_synced_at ? new Date(p.repo_synced_at).toISOString() : null,
    syncError: p.repo_sync_error,
    checks: p.repo_checks ?? null,
  };
}

const NOT_CONFIGURED =
  'This API is not connected to GitHub. Create the Chainwright GitHub App, then set CW_GITHUB_APP_ID and CW_GITHUB_APP_PRIVATE_KEY_FILE on the API and restart it (see the GitHub guide).';
const BITBUCKET_NOT_CONFIGURED =
  'This API is not connected to Bitbucket. Create an access token for the repository, its project or its workspace, then set CW_BITBUCKET_TOKEN_FILE on the API and restart it (see the Bitbucket guide).';
const AZURE_REPOS_NOT_CONFIGURED =
  "This API is not connected to Azure DevOps. Create a personal access token with the Code (read and write) and Code (status) scopes, then set CW_AZURE_DEVOPS_TOKEN_FILE and CW_AZURE_DEVOPS_URL (your organization's address) on the API and restart it (see the Azure Repos guide).";
const GITLAB_NOT_CONFIGURED =
  'This API is not connected to GitLab. Create an access token with the api scope, then set CW_GITLAB_TOKEN_FILE (and CW_GITLAB_URL for a self-managed GitLab) on the API and restart it (see the GitLab guide).';

/** How the project's Git host reaches its repository (ADR 0072). */
export function repositoryRef(p: Project): RepositoryRef {
  if (!p.repo_owner || !p.repo_name || !p.repo_installation_id) {
    throw new ApiError(404, 'no_repository', `Project "${p.slug}" is not linked to a repository.`);
  }
  return { owner: p.repo_owner, name: p.repo_name, access: p.repo_installation_id };
}

/** A Git host or Git failure as the API answers it. */
function apiErrorFrom(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof GitHostError) return new ApiError(err.status, err.code, err.message);
  if (err instanceof GitError) {
    const status = err.code === 'branch_not_found' ? 409 : err.code === 'git_missing' ? 503 : 502;
    return new ApiError(status, err.code, err.message);
  }
  return new ApiError(502, 'sync_failed', `The repository could not be pulled: ${err instanceof Error ? err.message : String(err)}`);
}

@Injectable()
export class RepositorySync implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('RepositorySync');
  private readonly running = new Map<string, Promise<Project>>();
  private app: GitHubApp | undefined;
  private gitlab: GitLabClient | undefined;
  private bitbucketClient: BitbucketClient | undefined;
  private azureClient: AzureReposClient | undefined;
  private hosts = new Map<string, GitHost>();
  private timer: NodeJS.Timeout | undefined;
  private round: Promise<void> | undefined;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  onApplicationBootstrap(): void {
    if ((!this.config.github && !this.config.gitlab && !this.config.bitbucket && !this.config.azureDevOps) || this.config.gitSyncSeconds === 0) return;
    this.timer = setInterval(() => {
      this.round ??= this.syncAll().finally(() => (this.round = undefined));
    }, this.config.gitSyncSeconds * 1000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.round;
    await Promise.allSettled(this.running.values());
  }

  /** The GitHub App client; throws a plain 409 when the API has no app settings. */
  github(): GitHubApp {
    if (!this.config.github) throw new ApiError(409, 'github_not_configured', NOT_CONFIGURED);
    try {
      this.app ??= new GitHubApp(this.config.github);
    } catch (err) {
      throw apiErrorFrom(err);
    }
    return this.app;
  }

  /** The GitLab client; throws a plain 409 when the API has no GitLab settings (ADR 0073). */
  gitLab(): GitLabClient {
    if (!this.config.gitlab) throw new ApiError(409, 'gitlab_not_configured', GITLAB_NOT_CONFIGURED);
    try {
      this.gitlab ??= new GitLabClient(this.config.gitlab);
    } catch (err) {
      throw apiErrorFrom(err);
    }
    return this.gitlab;
  }

  /** The Bitbucket client; throws a plain 409 when the API has no Bitbucket settings (ADR 0074). */
  bitbucket(): BitbucketClient {
    if (!this.config.bitbucket) throw new ApiError(409, 'bitbucket_not_configured', BITBUCKET_NOT_CONFIGURED);
    try {
      this.bitbucketClient ??= new BitbucketClient(this.config.bitbucket);
    } catch (err) {
      throw apiErrorFrom(err);
    }
    return this.bitbucketClient;
  }

  /** The Azure DevOps client; throws a plain 409 when the API has no Azure DevOps settings (ADR 0075). */
  azureRepos(): AzureReposClient {
    if (!this.config.azureDevOps) throw new ApiError(409, 'azure_repos_not_configured', AZURE_REPOS_NOT_CONFIGURED);
    try {
      this.azureClient ??= new AzureReposClient(this.config.azureDevOps);
    } catch (err) {
      throw apiErrorFrom(err);
    }
    return this.azureClient;
  }

  /**
   * The Git host a project's repository is on (ADR 0072), by `projects.repo_provider`; GitHub when none is given.
   * Throws a plain 409 when the API is not connected to that host.
   */
  host(provider: string | null = 'github'): GitHost {
    const id = provider ?? 'github';
    const known = this.hosts.get(id);
    if (known) return known;
    let host: GitHost;
    if (id === 'github') host = gitHubHost(this.github());
    else if (id === 'gitlab') host = gitLabHost(this.gitLab());
    else if (id === 'bitbucket') host = bitbucketHost(this.bitbucket());
    else if (id === 'azure-repos') host = azureReposHost(this.azureRepos());
    else throw new ApiError(409, 'git_host_unknown', `This API does not know the Git host "${id}". It can link repositories on ${Object.values(GIT_HOSTS).join(', ')}.`);
    this.hosts.set(id, host);
    return host;
  }

  /** Pulls the project's repository; one pull per project at a time. Records the result either way. */
  sync(project: Project): Promise<Project> {
    const current = this.running.get(project.id);
    if (current) return current;
    const job = this.pull(project).finally(() => this.running.delete(project.id));
    this.running.set(project.id, job);
    return job;
  }

  /** Pulls every linked repository, one after another. */
  async syncAll(): Promise<void> {
    const linked = await this.db.selectFrom('projects').selectAll().where('repo_provider', 'is not', null).execute();
    for (const p of linked) {
      await this.sync(p).catch((err: unknown) => this.logger.warn(`Project ${p.slug}: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  private async pull(project: Project): Promise<Project> {
    if (!project.repo_owner || !project.repo_name || !project.repo_branch || !project.repo_installation_id) {
      throw new ApiError(404, 'no_repository', `Project "${project.slug}" is not linked to a repository.`);
    }
    try {
      const clone = await this.host(project.repo_provider).clone(repositoryRef(project));
      const result = await syncRepository({
        reposDir: this.config.reposDir,
        projectId: project.id,
        cloneUrl: clone.url,
        branch: project.repo_branch,
        ...(clone.token !== undefined ? { token: clone.token } : {}),
        ...(clone.username !== undefined ? { username: clone.username } : {}),
      });
      await requireFolder(result.folder, project.repo_path ?? '', `${project.repo_owner}/${project.repo_name}`, result.commit);
      return await this.db
        .updateTable('projects')
        .set({ repo_commit: result.commit, repo_synced_at: new Date(), repo_sync_error: null })
        .where('id', '=', project.id)
        .where('repo_provider', 'is not', null)
        .returningAll()
        .executeTakeFirstOrThrow(() => new ApiError(404, 'no_repository', `Project "${project.slug}" was unlinked while it was being pulled.`));
    } catch (err) {
      const e = apiErrorFrom(err);
      await this.db.updateTable('projects').set({ repo_sync_error: e.message }).where('id', '=', project.id).where('repo_provider', 'is not', null).execute();
      throw e;
    }
  }
}

/** The flows folder must exist in the checkout. */
async function requireFolder(checkout: string, path: string, repo: string, commit: string): Promise<void> {
  const info = await stat(resolve(checkout, path)).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new ApiError(409, 'repository_path_not_found', `${repo} has no folder "${path}" at commit ${commit.slice(0, 7)}. Check the path, or leave it out to read flows from the whole repository.`);
  }
}

@Controller('projects/:projectId/repository')
export class RepositoryController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(RepositorySync) private readonly repos: RepositorySync,
  ) {}

  @Get()
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<RepositoryView> {
    const project = await findProject(this.db, ref, principal);
    return this.viewOf(project);
  }

  @Put()
  @RequireAction('projects.update')
  async link(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(LinkRepositoryBody)) body: LinkRepositoryBody): Promise<RepositoryView> {
    const project = await findProject(this.db, ref, principal);
    const provider: GitProvider = body.provider ?? 'github';
    const host = this.repos.host(provider);
    const path = body.path ?? '';
    let installation: string;
    let branch: string;
    let commit: string;
    try {
      installation = await host.access(body.owner, body.repo);
      const repo: RepositoryRef = { owner: body.owner, name: body.repo, access: installation };
      branch = body.branch ?? (await host.repository(repo)).defaultBranch;
      // A different repository starts from an empty mirror.
      if (project.repo_provider !== provider || project.repo_owner !== body.owner || project.repo_name !== body.repo) await removeProjectRepository(this.config.reposDir, project.id);
      const clone = await host.clone(repo);
      const result = await syncRepository({
        reposDir: this.config.reposDir,
        projectId: project.id,
        cloneUrl: clone.url,
        branch,
        ...(clone.token !== undefined ? { token: clone.token } : {}),
        ...(clone.username !== undefined ? { username: clone.username } : {}),
      });
      await requireFolder(result.folder, path, `${body.owner}/${body.repo}`, result.commit);
      commit = result.commit;
    } catch (err) {
      throw apiErrorFrom(err);
    }

    const row = await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('projects')
        .set({
          repo_provider: provider,
          repo_owner: body.owner,
          repo_name: body.repo,
          repo_branch: branch,
          repo_path: path,
          repo_installation_id: installation,
          repo_commit: commit,
          repo_synced_at: new Date(),
          repo_sync_error: null,
          updated_at: new Date(),
        })
        .where('id', '=', project.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await writeAudit(trx, principal, {
        action: 'project.repository.link',
        targetType: 'project',
        targetId: project.id,
        details: { project: project.slug, provider, repository: `${body.owner}/${body.repo}`, branch, path, commit },
      });
      return updated;
    });
    return this.viewOf(row);
  }

  @Post('sync')
  @HttpCode(200)
  @RequireAction('runs.start')
  async sync(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<RepositoryView> {
    const project = await findProject(this.db, ref, principal);
    this.viewOf(project);
    return this.viewOf(await this.repos.sync(project));
  }

  @Delete()
  @HttpCode(204)
  @RequireAction('projects.update')
  async unlink(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string): Promise<void> {
    const project = await findProject(this.db, ref, principal);
    const view = this.viewOf(project);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('projects')
        .set({
          repo_provider: null,
          repo_owner: null,
          repo_name: null,
          repo_branch: null,
          repo_path: null,
          repo_installation_id: null,
          repo_commit: null,
          repo_synced_at: null,
          repo_sync_error: null,
          repo_checks: null,
          updated_at: new Date(),
        })
        .where('id', '=', project.id)
        .execute();
      await writeAudit(trx, principal, {
        action: 'project.repository.unlink',
        targetType: 'project',
        targetId: project.id,
        details: { project: project.slug, repository: `${view.owner}/${view.repo}` },
      });
    });
    await removeProjectRepository(this.config.reposDir, project.id).catch(() => undefined);
  }

  private viewOf(project: Project): RepositoryView {
    const view = repositoryView(project);
    if (!view) {
      throw new ApiError(404, 'no_repository', `Project "${project.slug}" is not linked to a repository; its flows come from the folder "${project.flows_path}". Link one with PUT /v1/projects/${project.slug}/repository.`);
    }
    return view;
  }
}
