import type { GitHostEvent, WebhookEvent, WebhookRepository } from '@chainwright/connector-sdk';

/**
 * Reading GitLab's webhooks (build plan 24.2a, ADR 0073) into the events every Git host shares. GitLab names the event
 * in `X-Gitlab-Event`: `Merge Request Hook` and `Push Hook` are the ones Chainwright acts on. GitLab sends no ping; its
 * "Test" button sends an example event.
 */

/** The merge request actions that run the checks: opened, reopened, and an update that brought new commits. */
export const CHECKED_MERGE_REQUEST_ACTIONS = ['open', 'reopen'] as const;

/** A deleted branch's `after` commit in a push event. */
const NO_COMMIT = /^0+$/;

interface MergeRequestBody {
  object_kind?: string;
  user?: { username?: string } | null;
  project?: { path_with_namespace?: string };
  object_attributes?: {
    iid?: number;
    title?: string;
    url?: string;
    state?: string;
    action?: string;
    /** Set on an `update` that pushed new commits: the head before them. */
    oldrev?: string;
    source_branch?: string;
    target_branch?: string;
    last_commit?: { id?: string };
    source?: { path_with_namespace?: string } | null;
    target?: { path_with_namespace?: string } | null;
  };
}

/** `group/sub/name` as owner (`group/sub`) and name; undefined when it is not a path with a group. */
export function projectPath(full: unknown): WebhookRepository | undefined {
  if (typeof full !== 'string') return undefined;
  const at = full.lastIndexOf('/');
  if (at <= 0 || at === full.length - 1) return undefined;
  return { owner: full.slice(0, at), name: full.slice(at + 1) };
}

/** What a verified GitLab webhook means. */
export function readGitLabEvent(event: WebhookEvent): GitHostEvent {
  const body = (event.body ?? {}) as MergeRequestBody & { ref?: unknown; after?: unknown };
  if (event.name !== 'Merge Request Hook' && event.name !== 'Push Hook') return { kind: 'other', name: event.name };
  const where = projectPath(body.project?.path_with_namespace);
  if (event.name === 'Push Hook') {
    if (!where) return { kind: 'invalid', reason: 'The webhook names no project.' };
    const ref = typeof body.ref === 'string' ? body.ref : '';
    const deleted = typeof body.after === 'string' && NO_COMMIT.test(body.after);
    const branch = ref.startsWith('refs/heads/') && !deleted ? ref.slice('refs/heads/'.length) : undefined;
    return { kind: 'push', repository: where, ...(branch ? { branch } : {}) };
  }
  const mr = body.object_attributes;
  if (!mr || !where || typeof mr.iid !== 'number' || !mr.last_commit?.id || !mr.target_branch) {
    return {
      kind: 'invalid',
      reason: 'The webhook is not a merge request event GitLab would send (no merge request, project or commit in it).',
      ...(where ? { repository: where } : {}),
    };
  }
  const action = mr.action ?? '';
  const checked = (CHECKED_MERGE_REQUEST_ACTIONS as readonly string[]).includes(action) || (action === 'update' && Boolean(mr.oldrev));
  const base = mr.target?.path_with_namespace ?? body.project?.path_with_namespace ?? `${where.owner}/${where.name}`;
  return {
    kind: 'pull_request',
    repository: where,
    pullRequest: {
      number: mr.iid,
      title: mr.title ?? '',
      url: mr.url ?? '',
      author: body.user?.username ?? null,
      action: action === 'update' && !mr.oldrev ? 'updated without new commits' : action || 'changed',
      checked,
      open: mr.state === 'opened' || mr.state === 'locked',
      headSha: mr.last_commit.id,
      baseBranch: mr.target_branch,
      headRepository: mr.source?.path_with_namespace ?? null,
      baseRepository: base,
    },
  };
}
