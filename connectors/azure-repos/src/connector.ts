import { gitHostConnector, type Connector } from '@chainwright/connector-sdk';
import { AzureReposError, type AzureReposClient } from './client.js';
import { azureReposHost } from './host.js';

/**
 * The Azure Repos connector (ADR 0075): the pull request trigger and status sink every Git host shares
 * (`gitHostConnector`, ADR 0072), through {@link azureReposHost}, and a health check of the token.
 */
export function azureReposConnector(client: AzureReposClient): Connector {
  return gitHostConnector(azureReposHost(client), {
    auth: { kind: 'api-token', secrets: ['CW_AZURE_DEVOPS_TOKEN_FILE', 'CW_AZURE_DEVOPS_WEBHOOK_SECRET'] },
    health: async () => {
      try {
        const me = await client.user();
        return { state: 'ok', message: `Signed in to Azure DevOps as ${me.name}.` };
      } catch (err) {
        if (err instanceof AzureReposError) return { state: 'down', message: err.message };
        throw err;
      }
    },
  });
}
