import type { GitHostEvent, WebhookEvent } from '@chainwright/connector-sdk';

/**
 * Reading GitHub's webhooks (build plan slices 5.4 and 24.1b, ADR 0032, ADR 0072) into the events every Git host
 * shares. What a pull request means for a project is decided by `decidePullRequest` in `@chainwright/connector-sdk`.
 */
export type { PullRequestReport, PullRequestSettings } from '@chainwright/connector-sdk';

/** The pull request actions that run the checks: a new pull request, one opened again, and new commits on it. */
export const CHECKED_ACTIONS = ['opened', 'reopened', 'synchronize'] as const;

interface PullRequestBody {
  action?: string;
  number?: number;
  repository?: { full_name?: string };
  pull_request?: {
    number?: number;
    title?: string;
    html_url?: string;
    state?: string;
    user?: { login?: string } | null;
    head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
    base?: { ref?: string; repo?: { full_name?: string } | null };
  };
}

/** The repository a webhook is about, as `owner/repo`, or undefined when it names none. */
export function webhookRepository(body: unknown): { owner: string; repo: string } | undefined {
  const full = (body as { repository?: { full_name?: unknown } } | null)?.repository?.full_name;
  if (typeof full !== 'string') return undefined;
  const [owner, repo, ...rest] = full.split('/');
  return owner && repo && rest.length === 0 ? { owner, repo } : undefined;
}

/** The branch a `push` event moved, or undefined for a tag or a deleted branch. */
export function pushedBranch(body: unknown): string | undefined {
  const b = (body ?? {}) as { ref?: unknown; deleted?: unknown };
  if (typeof b.ref !== 'string' || !b.ref.startsWith('refs/heads/') || b.deleted === true) return undefined;
  return b.ref.slice('refs/heads/'.length);
}

/** What a verified GitHub webhook means, by its `x-github-event` name. */
export function readGitHubEvent(event: WebhookEvent): GitHostEvent {
  if (event.name === 'ping') return { kind: 'ping' };
  if (event.name !== 'pull_request' && event.name !== 'push') return { kind: 'other', name: event.name };
  const where = webhookRepository(event.body);
  if (event.name === 'push') {
    if (!where) return { kind: 'invalid', reason: 'The webhook names no repository.' };
    const branch = pushedBranch(event.body);
    return { kind: 'push', repository: { owner: where.owner, name: where.repo }, ...(branch ? { branch } : {}) };
  }
  const body = (event.body ?? {}) as PullRequestBody;
  const pr = body.pull_request;
  if (!pr || !where || typeof pr.number !== 'number' || !pr.head?.sha || !pr.base?.ref) {
    return {
      kind: 'invalid',
      reason: 'The webhook is not a pull request event GitHub would send (no pull request, repository or commit in it).',
      ...(where ? { repository: { owner: where.owner, name: where.repo } } : {}),
    };
  }
  const action = body.action ?? '';
  return {
    kind: 'pull_request',
    repository: { owner: where.owner, name: where.repo },
    pullRequest: {
      number: pr.number,
      title: pr.title ?? '',
      url: pr.html_url ?? '',
      author: pr.user?.login ?? null,
      action: action || 'changed',
      checked: (CHECKED_ACTIONS as readonly string[]).includes(action),
      open: pr.state !== 'closed',
      headSha: pr.head.sha,
      baseBranch: pr.base.ref,
      headRepository: pr.head.repo?.full_name ?? null,
      baseRepository: pr.base.repo?.full_name ?? body.repository?.full_name ?? `${where.owner}/${where.repo}`,
    },
  };
}
