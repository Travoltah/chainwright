import { gitHostConnector, type Connector } from '@chainwright/connector-sdk';
import { GitHubError, type GitHubApp } from './app.js';
import { gitHubHost } from './host.js';

export type { CommitStatusPayload } from '@chainwright/connector-sdk';

/**
 * The GitHub connector (ADR 0029, ADR 0030, ADR 0032): a source (the commit a linked branch points at), and the
 * pull request trigger and commit status sink every Git host shares (`gitHostConnector`, ADR 0072), through
 * {@link gitHubHost}.
 */
export function githubConnector(app: GitHubApp): Connector {
  return gitHostConnector(gitHubHost(app), {
    auth: { kind: 'app', secrets: ['CW_GITHUB_APP_PRIVATE_KEY_FILE', 'CW_GITHUB_WEBHOOK_SECRET'] },
    sources: {
      /** The head commit of `branch` in `owner/repo`: query `{ owner, repo, branch, installationId }`. */
      branch: async (query) => {
        const { owner, repo, branch, installationId } = query as Record<string, string>;
        if (!owner || !repo || !branch || !installationId) throw new Error('The branch source needs owner, repo, branch and installationId.');
        const sha = await app.branchHead(owner, repo, branch, installationId);
        return [{ id: sha, title: `${owner}/${repo}@${branch}`, url: `${app.settings.gitUrl.replace(/\/+$/, '')}/${owner}/${repo}/tree/${sha}`, content: { commit: sha } }];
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
