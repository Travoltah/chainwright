import { after, before, describe } from 'node:test';
import { AZURE_REPOS_WEBHOOK, signWebhook, type RawRequest } from '@chainwright/connector-sdk';
import { gitHostContract } from '@chainwright/connector-sdk/testing';
import { AzureReposClient } from './client.js';
import { azureReposHost } from './host.js';
import { startFakeAzureDevOps, type FakeAzureDevOps } from './testing.js';

const SECRET = 'contract-webhook-secret';
/** Azure DevOps' words for the contract's states and events. */
const STATES: Record<string, string> = { succeeded: 'success', failed: 'failure' };
const EVENTS = { opened: 'git.pullrequest.created', updated: 'git.pullrequest.updated', other: 'git.pullrequest.merged' } as const;

describe('Azure Repos as a Git host (contract)', () => {
  let az: FakeAzureDevOps;
  let n = 0;

  before(async () => {
    az = await startFakeAzureDevOps();
  });

  after(async () => {
    await az?.close();
  });

  gitHostContract(async () => {
    const name = `contract-${++n}`;
    const full = `Payments/${name}`;
    az.addRepository(full, { 'flows/a.flow.yaml': 'id: a\n' }, { defaultBranch: 'trunk' });
    const signed = (body: unknown): RawRequest => {
      const raw = Buffer.from(JSON.stringify(body));
      return { headers: { authorization: signWebhook(AZURE_REPOS_WEBHOOK, SECRET, raw) }, body: raw };
    };
    const host = azureReposHost(new AzureReposClient({ url: az.url, gitUrl: az.gitUrl, token: az.token }));
    return {
      host,
      owner: 'Payments',
      name,
      defaultBranch: 'trunk',
      file: { path: 'flows/a.flow.yaml', content: 'id: a\n' },
      labels: (id) => az.labels(full, id),
      merge: (id) => az.closePullRequest(full, id, { merged: true }),
      statuses: (sha) => az.statuses(full, sha).map((s) => ({ ...s, state: STATES[s.state] ?? s.state })),
      webhooks: {
        secret: SECRET,
        pullRequest: (id, what) => signed(az.pullRequestEvent(full, id, EVENTS[what])),
        push: (branch) => signed(az.pushEvent(full, branch)),
      },
    };
  });
});
