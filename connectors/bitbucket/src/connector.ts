import { gitHostConnector, type Connector } from '@chainwright/connector-sdk';
import { BitbucketError, type BitbucketClient } from './client.js';
import { bitbucketHost } from './host.js';

/**
 * The Bitbucket connector (ADR 0074): the pull request trigger and build status sink every Git host shares
 * (`gitHostConnector`, ADR 0072), through {@link bitbucketHost}, and a health check of the token.
 */
export function bitbucketConnector(client: BitbucketClient): Connector {
  return gitHostConnector(bitbucketHost(client), {
    auth: { kind: 'api-token', secrets: ['CW_BITBUCKET_TOKEN_FILE', 'CW_BITBUCKET_WEBHOOK_SECRET'] },
    health: async () => {
      try {
        const me = await client.user();
        return { state: 'ok', message: me ? `Signed in to Bitbucket as ${me.name}.` : 'Bitbucket took the access token.' };
      } catch (err) {
        if (err instanceof BitbucketError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
