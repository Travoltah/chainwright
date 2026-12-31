/**
 * Pull request checks on any Git host (build plan 24.1b, ADR 0072, first built for GitHub in slice 5.4, ADR 0032):
 * deciding what a pull request means for one project, and a connector whose trigger and commit status sink work
 * through a {@link GitHost}. Pure apart from the host calls, so they are easy to test.
 */
import { defineConnector, type Connector, type ConnectorAuth, type ConnectorContext, type SourceHandler, type TriggerDecision, type WebhookEvent } from './connector.js';
import { GIT_HOST_STATUS_REFUSED, GitHostError, type CommitState, type GitHost, type PullRequestEvent, type WebhookRepository } from './git-host.js';
import type { HealthReport } from './health.js';
import { PermanentDeliveryError } from './outbox.js';

/** The project settings a pull request decision needs, passed as the connector context's `settings`. */
export interface PullRequestSettings {
  /** The branch the project's flows come from; only pull requests into it are checked. */
  branch: string;
  /** What to run; null when pull request checks are off. */
  checks: { environment: string | null; paths: string[]; tags: string[]; excludeTags: string[]; failFast: boolean } | null;
  /** The commit status's name, for example `chainwright/payments`. */
  context: string;
}

/** Where a pull request check's result goes: a commit status on the pull request's head commit. */
export interface PullRequestReport {
  owner: string;
  repo: string;
  sha: string;
  context: string;
  pullRequest: { number: number; title: string; url: string; author: string | null };
}

/** What the `commit_status` sink delivers: one commit status on one commit. */
export interface CommitStatusPayload {
  owner: string;
  repo: string;
  sha: string;
  /** The repository's access on the host ({@link RepositoryRef.access}). */
  access?: string;
  /** What GitHub statuses queued before 24.1b carry instead of `access`. */
  installationId?: string;
  state: CommitState;
  context: string;
  description: string;
  targetUrl?: string;
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a) && Boolean(b) && a!.toLowerCase() === b!.toLowerCase();

/** What a pull request means for one project: run its checks on the head commit, or ignore it and say why. */
export function decidePullRequest(repository: WebhookRepository, pr: PullRequestEvent, settings: PullRequestSettings): TriggerDecision {
  const name = `Pull request #${pr.number}`;
  if (!pr.checked) {
    return { action: 'ignore', reason: `${name} was ${pr.action.replace(/_/g, ' ') || 'changed'}; checks run when a pull request is opened, reopened or gets new commits.` };
  }
  if (!pr.open) return { action: 'ignore', reason: `${name} is closed.` };
  if (pr.baseBranch !== settings.branch) {
    return { action: 'ignore', reason: `${name} is into ${pr.baseBranch}, but the project takes its tests from ${settings.branch}; only pull requests into ${settings.branch} are checked.` };
  }
  if (!same(pr.headRepository, pr.baseRepository)) {
    return {
      action: 'ignore',
      reason: `${name} comes from ${pr.headRepository ? `the fork ${pr.headRepository}` : 'a fork that was deleted'}. Chainwright does not run tests from forks, because they would run with the project's environment and its secrets.`,
    };
  }
  if (!settings.checks) {
    return { action: 'ignore', reason: `Pull request checks are off for this project. Choose the tests to run on pull requests in the project's settings.` };
  }
  const report: PullRequestReport = {
    owner: repository.owner,
    repo: repository.name,
    sha: pr.headSha,
    context: settings.context,
    pullRequest: { number: pr.number, title: pr.title, url: pr.url, author: pr.author },
  };
  const { environment, ...selection } = settings.checks;
  return {
    action: 'run',
    selection,
    ...(environment !== null ? { environment } : {}),
    reportTo: report as unknown as Record<string, unknown>,
  };
}

/** What a host's connector adds to the shared trigger and sink. */
export interface GitHostConnectorOptions {
  auth: ConnectorAuth;
  health(ctx: ConnectorContext): Promise<HealthReport>;
  sources?: Record<string, SourceHandler>;
}

/**
 * A Git host's connector: the `pull_request` trigger (`ctx.settings` is the project's {@link PullRequestSettings})
 * and the `commit_status` sink, both through the host. Its id is the host's.
 */
export function gitHostConnector(host: GitHost, options: GitHostConnectorOptions): Connector {
  return defineConnector({
    id: host.id,
    name: host.name,
    auth: options.auth,
    webhook: host.webhook,
    triggers: {
      pull_request: async (event: WebhookEvent, ctx) => {
        const read = host.readEvent(event);
        if (read.kind === 'invalid') return { action: 'ignore', reason: read.reason };
        if (read.kind !== 'pull_request') return { action: 'ignore', reason: `The webhook is not a pull request event ${host.name} would send.` };
        return decidePullRequest(read.repository, read.pullRequest, ctx.settings as unknown as PullRequestSettings);
      },
    },
    ...(options.sources ? { sources: options.sources } : {}),
    sinks: {
      /** Sets a commit status. Setting the same status twice is harmless, so a repeated delivery needs no check. */
      commit_status: async ({ payload }) => {
        const p = payload as unknown as CommitStatusPayload;
        const repo = { owner: p.owner, name: p.repo, access: p.access ?? p.installationId ?? '' };
        try {
          await host.setStatus(repo, p.sha, { state: p.state, context: p.context, description: p.description, ...(p.targetUrl ? { targetUrl: p.targetUrl } : {}) });
        } catch (err) {
          if (err instanceof GitHostError && err.code === GIT_HOST_STATUS_REFUSED) throw new PermanentDeliveryError(err.message);
          throw err;
        }
        return { state: p.state };
      },
    },
    health: options.health,
  });
}
