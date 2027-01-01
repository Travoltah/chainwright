import { gitHostConnector, type Connector } from '@chainwright/connector-sdk';
import { GitLabError, type GitLabClient } from './client.js';
import { gitLabHost } from './host.js';

/**
 * The GitLab connector (ADR 0073): the merge request trigger and pipeline status sink every Git host shares
 * (`gitHostConnector`, ADR 0072), through {@link gitLabHost}, and a health check of the token.
 */
export function gitlabConnector(client: GitLabClient): Connector {
  return gitHostConnector(gitLabHost(client), {
    auth: { kind: 'api-token', secrets: ['CW_GITLAB_TOKEN_FILE', 'CW_GITLAB_WEBHOOK_SECRET'] },
    health: async () => {
      try {
        const me = await client.user();
        return { state: 'ok', message: `Signed in to GitLab as ${me.username}.` };
      } catch (err) {
        if (err instanceof GitLabError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
