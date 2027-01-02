import type { GitHostEvent, WebhookEvent, WebhookRepository } from '@chainwright/connector-sdk';

/**
 * Reading Azure DevOps' service hooks (Web Hooks, build plan 24.3d, ADR 0075) into the events every Git host shares.
 * The event is the body's `eventType`: the `git.pullrequest.*` events and `git.push` are the ones Chainwright reads.
 */

/**
 * The pull request events that run the checks. Azure DevOps sends `git.pullrequest.updated` for new commits and also
 * for a new title, description, reviewers or status, and the API runs a pull request's commit only once, so an update
 * without new commits starts nothing. A pull request that is completed or abandoned is not open, so it runs nothing.
 */
export const CHECKED_PULL_REQUEST_EVENTS = ['git.pullrequest.created', 'git.pullrequest.updated'] as const;

interface RepositoryBody {
  name?: string;
  project?: { name?: string };
  remoteUrl?: string;
  webUrl?: string;
}

interface PullRequestResource {
  pullRequestId?: number;
  title?: string;
  status?: string;
  repository?: RepositoryBody;
  createdBy?: { displayName?: string; uniqueName?: string } | null;
  sourceRefName?: string;
  targetRefName?: string;
  lastMergeSourceCommit?: { commitId?: string } | null;
  forkSource?: { repository?: RepositoryBody | null } | null;
  _links?: { web?: { href?: string } };
}

interface PushResource {
  repository?: RepositoryBody;
  refUpdates?: { name?: string; newObjectId?: string }[];
}

const ZERO = /^0{40}$/;
const branchOf = (ref: unknown): string | undefined => (typeof ref === 'string' && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined);

/** A repository as `project` and `name`; undefined when it names neither. */
export function repositoryOf(repo: RepositoryBody | null | undefined): WebhookRepository | undefined {
  const owner = repo?.project?.name;
  const name = repo?.name;
  return owner && name ? { owner, name } : undefined;
}

/** A repository's web address without the user name Azure DevOps puts in clone addresses (https://acme@dev.azure.com/…). */
function webUrlOf(repo: RepositoryBody | undefined): string | undefined {
  const raw = repo?.webUrl ?? repo?.remoteUrl;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    return url.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/** What a verified Azure DevOps service hook means. */
export function readAzureReposEvent(event: WebhookEvent): GitHostEvent {
  const body = (event.body ?? {}) as { eventType?: string; resource?: unknown };
  const name = typeof body.eventType === 'string' ? body.eventType : event.name;
  if (name === 'git.push') {
    const resource = (body.resource ?? {}) as PushResource;
    const where = repositoryOf(resource.repository);
    if (!where) return { kind: 'invalid', reason: 'The service hook names no repository.' };
    // One push can move several branches; the first branch that still exists is the one Chainwright pulls for.
    const update = resource.refUpdates?.find((u) => branchOf(u.name) && u.newObjectId && !ZERO.test(u.newObjectId));
    const branch = branchOf(update?.name);
    return { kind: 'push', repository: where, ...(branch ? { branch } : {}) };
  }
  if (!name.startsWith('git.pullrequest.')) return { kind: 'other', name };
  const pr = (body.resource ?? {}) as PullRequestResource;
  const where = repositoryOf(pr.repository);
  const headSha = pr.lastMergeSourceCommit?.commitId;
  const baseBranch = branchOf(pr.targetRefName);
  if (!where || typeof pr.pullRequestId !== 'number' || !headSha || !baseBranch) {
    return {
      kind: 'invalid',
      reason: 'The service hook is not a pull request event Azure DevOps would send (no pull request, repository or commit in it).',
      ...(where ? { repository: where } : {}),
    };
  }
  const base = `${where.owner}/${where.name}`;
  const fork = pr.forkSource ? repositoryOf(pr.forkSource.repository) : undefined;
  const web = pr._links?.web?.href ?? (webUrlOf(pr.repository) ? `${webUrlOf(pr.repository)}/pullrequest/${pr.pullRequestId}` : '');
  return {
    kind: 'pull_request',
    repository: where,
    pullRequest: {
      number: pr.pullRequestId,
      title: pr.title ?? '',
      url: web,
      author: pr.createdBy?.displayName ?? pr.createdBy?.uniqueName ?? null,
      action: name.slice('git.pullrequest.'.length),
      checked: (CHECKED_PULL_REQUEST_EVENTS as readonly string[]).includes(name),
      open: pr.status === 'active',
      headSha,
      baseBranch,
      // A fork whose repository was deleted names none.
      headRepository: pr.forkSource ? (fork ? `${fork.owner}/${fork.name}` : null) : base,
      baseRepository: base,
    },
  };
}
