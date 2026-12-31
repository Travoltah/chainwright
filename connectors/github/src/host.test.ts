import { after, before, describe } from 'node:test';
import { GITHUB_WEBHOOK, signWebhook, type RawRequest } from '@chainwright/connector-sdk';
import { gitHostContract } from '@chainwright/connector-sdk/testing';
import { GitHubApp } from './app.js';
import { gitHubHost } from './host.js';
import { startFakeGitHub, type FakeGitHub } from './testing.js';

const SECRET = 'contract-webhook-secret';
const ACTIONS = { opened: 'opened', updated: 'synchronize', other: 'labeled' } as const;

describe('GitHub as a Git host (contract)', () => {
  let gh: FakeGitHub;
  let n = 0;

  before(async () => {
    gh = await startFakeGitHub();
  });

  after(async () => {
    await gh?.close();
  });

  gitHostContract(async () => {
    const name = `contract-${++n}`;
    gh.addRepo(`acme/${name}`, { installationId: String(40 + n), defaultBranch: 'trunk' }, { 'flows/a.flow.yaml': 'id: a\n' });
    const full = `acme/${name}`;
    const signed = (event: string, body: unknown): RawRequest => {
      const raw = Buffer.from(JSON.stringify(body));
      return { headers: { 'x-github-event': event, 'x-github-delivery': `d-${n}`, 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, SECRET, raw) }, body: raw };
    };
    const host = gitHubHost(new GitHubApp({ appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl }));
    return {
      host,
      owner: 'acme',
      name,
      defaultBranch: 'trunk',
      file: { path: 'flows/a.flow.yaml', content: 'id: a\n' },
      labels: (number) => gh.pulls(`acme/${name}`).find((p) => p.number === number)?.labels ?? [],
      merge: (number) => gh.closePull(full, number, { merged: true }),
      statuses: (sha) => gh.statuses(full, sha).map(({ target_url, ...s }) => ({ ...s, ...(target_url ? { targetUrl: target_url } : {}) })),
      webhooks: {
        secret: SECRET,
        pullRequest: (number, what) => signed('pull_request', gh.pullRequestEvent(full, number, ACTIONS[what])),
        push: (branch) => signed('push', gh.pushEvent(full, branch)),
      },
    };
  });
});
