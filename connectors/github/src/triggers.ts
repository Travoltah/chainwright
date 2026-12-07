import type { TriggerDecision, WebhookEvent } from '@chainwright/connector-sdk';

/**
 * Deciding what a GitHub webhook means for one project (build plan slice 5.4, ADR 0032). Pure functions of the
 * event and the project's settings, so they are easy to test; the API looks the project up and starts the run.
 */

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

const same = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** What a `pull_request` event means for one project: run its checks on the head commit, or ignore it and say why. */
export function decidePullRequest(event: WebhookEvent, settings: PullRequestSettings): TriggerDecision {
  const body = (event.body ?? {}) as PullRequestBody;
  const pr = body.pull_request;
  const where = webhookRepository(body);
  if (!pr || !where || typeof pr.number !== 'number' || !pr.head?.sha || !pr.base?.ref) {
    return { action: 'ignore', reason: 'The webhook is not a pull request event GitHub would send (no pull request, repository or commit in it).' };
  }
  const name = `Pull request #${pr.number}`;
  if (!(CHECKED_ACTIONS as readonly string[]).includes(body.action ?? '')) {
    return { action: 'ignore', reason: `${name} was ${(body.action ?? 'changed').replace(/_/g, ' ')}; checks run when a pull request is opened, reopened or gets new commits.` };
  }
  if (pr.state === 'closed') return { action: 'ignore', reason: `${name} is closed.` };
  if (pr.base.ref !== settings.branch) {
    return { action: 'ignore', reason: `${name} is into ${pr.base.ref}, but the project takes its tests from ${settings.branch}; only pull requests into ${settings.branch} are checked.` };
  }
  const base = pr.base.repo?.full_name ?? body.repository?.full_name;
  const head = pr.head.repo?.full_name;
  if (!same(head, base)) {
    return {
      action: 'ignore',
      reason: `${name} comes from ${head ? `the fork ${head}` : 'a fork that was deleted'}. Chainwright does not run tests from forks, because they would run with the project's environment and its secrets.`,
    };
  }
  if (!settings.checks) {
    return { action: 'ignore', reason: `Pull request checks are off for this project. Choose the tests to run on pull requests in the project's settings.` };
  }
  const report: PullRequestReport = {
    owner: where.owner,
    repo: where.repo,
    sha: pr.head.sha,
    context: settings.context,
    pullRequest: { number: pr.number, title: pr.title ?? '', url: pr.html_url ?? '', author: pr.user?.login ?? null },
  };
  const { environment, ...selection } = settings.checks;
  return {
    action: 'run',
    selection,
    ...(environment !== null ? { environment } : {}),
    reportTo: report as unknown as Record<string, unknown>,
  };
}

/** The branch a `push` event moved, or undefined for a tag or a deleted branch. */
export function pushedBranch(body: unknown): string | undefined {
  const b = (body ?? {}) as { ref?: unknown; deleted?: unknown };
  if (typeof b.ref !== 'string' || !b.ref.startsWith('refs/heads/') || b.deleted === true) return undefined;
  return b.ref.slice('refs/heads/'.length);
}
