import type { GitHostEvent, WebhookEvent, WebhookRepository } from '@chainwright/connector-sdk';

/**
 * Reading Bitbucket Cloud's webhooks (build plan 24.3a, ADR 0074) into the events every Git host shares. Bitbucket
 * names the event in `X-Event-Key`: the `pullrequest:*` events and `repo:push` are the ones Chainwright reads.
 */

/**
 * The pull request events that run the checks. Bitbucket sends `pullrequest:updated` both for new commits and for a
 * new title or description, and does not say which; the API runs a pull request's commit only once, so an update
 * without new commits starts nothing.
 */
export const CHECKED_PULL_REQUEST_EVENTS = ['pullrequest:created', 'pullrequest:updated'] as const;

interface RepositoryBody {
  full_name?: string;
}

interface PullRequestBody {
  actor?: { nickname?: string; username?: string; display_name?: string } | null;
  repository?: RepositoryBody;
  pullrequest?: {
    id?: number;
    title?: string;
    state?: string;
    links?: { html?: { href?: string } };
    author?: { nickname?: string; username?: string; display_name?: string } | null;
    source?: { branch?: { name?: string }; commit?: { hash?: string } | null; repository?: RepositoryBody | null };
    destination?: { branch?: { name?: string }; repository?: RepositoryBody | null };
  };
}

interface PushBody {
  repository?: RepositoryBody;
  push?: { changes?: { new?: { type?: string; name?: string } | null }[] };
}

/** `workspace/slug` as owner and name; undefined when it is not one. */
export function repositoryPath(full: unknown): WebhookRepository | undefined {
  if (typeof full !== 'string') return undefined;
  const [owner, name, ...rest] = full.split('/');
  if (!owner || !name || rest.length > 0) return undefined;
  return { owner, name };
}

/** What a verified Bitbucket webhook means. */
export function readBitbucketEvent(event: WebhookEvent): GitHostEvent {
  if (event.name === 'repo:push') {
    const body = (event.body ?? {}) as PushBody;
    const where = repositoryPath(body.repository?.full_name);
    if (!where) return { kind: 'invalid', reason: 'The webhook names no repository.' };
    // One push can move several branches; the first branch that still exists is the one Chainwright pulls for.
    const change = body.push?.changes?.find((c) => c.new?.type === 'branch' && c.new.name);
    return { kind: 'push', repository: where, ...(change?.new?.name ? { branch: change.new.name } : {}) };
  }
  if (!event.name.startsWith('pullrequest:')) return { kind: 'other', name: event.name };
  const body = (event.body ?? {}) as PullRequestBody;
  const where = repositoryPath(body.repository?.full_name);
  const pr = body.pullrequest;
  if (!pr || !where || typeof pr.id !== 'number' || !pr.source?.commit?.hash || !pr.destination?.branch?.name) {
    return {
      kind: 'invalid',
      reason: 'The webhook is not a pull request event Bitbucket would send (no pull request, repository or commit in it).',
      ...(where ? { repository: where } : {}),
    };
  }
  const action = event.name.slice('pullrequest:'.length);
  const who = pr.author ?? body.actor;
  return {
    kind: 'pull_request',
    repository: where,
    pullRequest: {
      number: pr.id,
      title: pr.title ?? '',
      url: pr.links?.html?.href ?? '',
      author: who?.nickname ?? who?.username ?? who?.display_name ?? null,
      action,
      checked: (CHECKED_PULL_REQUEST_EVENTS as readonly string[]).includes(event.name),
      open: pr.state === 'OPEN',
      headSha: pr.source.commit.hash,
      baseBranch: pr.destination.branch.name,
      headRepository: pr.source.repository?.full_name ?? null,
      baseRepository: pr.destination.repository?.full_name ?? body.repository?.full_name ?? `${where.owner}/${where.name}`,
    },
  };
}
