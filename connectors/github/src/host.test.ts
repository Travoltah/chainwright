import { after, before, describe } from 'node:test';
import { gitHostContract } from '@chainwright/connector-sdk/testing';
import { GitHubApp } from './app.js';
import { gitHubHost } from './host.js';
import { startFakeGitHub, type FakeGitHub } from './testing.js';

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
    const host = gitHubHost(new GitHubApp({ appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl }));
    return {
      host,
      owner: 'acme',
      name,
      defaultBranch: 'trunk',
      file: { path: 'flows/a.flow.yaml', content: 'id: a\n' },
      labels: (number) => gh.pulls(`acme/${name}`).find((p) => p.number === number)?.labels ?? [],
      merge: (number) => gh.closePull(`acme/${name}`, number, { merged: true }),
    };
  });
});
