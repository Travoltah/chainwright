import { defineConnector, GITHUB_WEBHOOK, PermanentDeliveryError, type Connector } from '@chainwright/connector-sdk';
import { GitHubError, type CommitState, type GitHubApp } from './app.js';
import { decidePullRequest, type PullRequestSettings } from './triggers.js';

/** What the `commit_status` sink delivers: one commit status on one commit. */
export interface CommitStatusPayload {
  owner: string;
  repo: string;
  sha: string;
  installationId: string;
  state: CommitState;
  context: string;
  description: string;
  targetUrl?: string;
}

/**
 * The GitHub connector (ADR 0029, ADR 0030, ADR 0032): a source (the commit a linked branch points at), a trigger
 * (pull requests into that branch run the project's checks) and a sink (the commit status that reports them).
 */
export function githubConnector(app: GitHubApp): Connector {
  return defineConnector({
    id: 'github',
    name: 'GitHub',
    auth: { kind: 'app', secrets: ['CW_GITHUB_APP_PRIVATE_KEY_FILE', 'CW_GITHUB_WEBHOOK_SECRET'] },
    webhook: GITHUB_WEBHOOK,
    triggers: {
      /** A pull request event for one project; `ctx.settings` is the project's PullRequestSettings. */
      pull_request: async (event, ctx) => decidePullRequest(event, ctx.settings as unknown as PullRequestSettings),
    },
    sources: {
      /** The head commit of `branch` in `owner/repo`: query `{ owner, repo, branch, installationId }`. */
      branch: async (query) => {
        const { owner, repo, branch, installationId } = query as Record<string, string>;
        if (!owner || !repo || !branch || !installationId) throw new Error('The branch source needs owner, repo, branch and installationId.');
        const sha = await app.branchHead(owner, repo, branch, installationId);
        return [{ id: sha, title: `${owner}/${repo}@${branch}`, url: `${app.settings.gitUrl.replace(/\/+$/, '')}/${owner}/${repo}/tree/${sha}`, content: { commit: sha } }];
      },
    },
    sinks: {
      /** Sets a commit status. Setting the same status twice is harmless, so a repeated delivery needs no check. */
      commit_status: async ({ payload }) => {
        const p = payload as unknown as CommitStatusPayload;
        try {
          await app.setStatus(p.owner, p.repo, p.sha, { state: p.state, context: p.context, description: p.description, ...(p.targetUrl ? { targetUrl: p.targetUrl } : {}) }, p.installationId);
        } catch (err) {
          if (err instanceof GitHubError && err.code === 'status_refused') throw new PermanentDeliveryError(err.message);
          throw err;
        }
        return { state: p.state };
      },
    },
    health: async () => {
      try {
        const me = await app.app();
        return { state: 'ok', message: `Signed in to GitHub as the app "${me.name}".` };
      } catch (err) {
        if (err instanceof GitHubError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
