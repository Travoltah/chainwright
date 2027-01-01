import { after, before, describe } from 'node:test';
import { BITBUCKET_WEBHOOK, signWebhook, type RawRequest } from '@chainwright/connector-sdk';
import { gitHostContract } from '@chainwright/connector-sdk/testing';
import { BitbucketClient } from './client.js';
import { bitbucketHost } from './host.js';
import { startFakeBitbucket, type FakeBitbucket } from './testing.js';

const SECRET = 'contract-webhook-secret';
/** Bitbucket's words for the contract's states and events. */
const STATES: Record<string, string> = { INPROGRESS: 'pending', SUCCESSFUL: 'success', FAILED: 'failure' };
const EVENTS = { opened: 'pullrequest:created', updated: 'pullrequest:updated', other: 'pullrequest:approved' } as const;

describe('Bitbucket as a Git host (contract)', () => {
  let bb: FakeBitbucket;
  let n = 0;

  before(async () => {
    bb = await startFakeBitbucket();
  });

  after(async () => {
    await bb?.close();
  });

  gitHostContract(async () => {
    const name = `contract-${++n}`;
    const full = `acme/${name}`;
    bb.addRepository(full, { 'flows/a.flow.yaml': 'id: a\n' }, { mainBranch: 'trunk' });
    const signed = (event: string, body: unknown): RawRequest => {
      const raw = Buffer.from(JSON.stringify(body));
      return { headers: { 'x-event-key': event, 'x-request-uuid': `r-${n}`, 'x-hub-signature': signWebhook(BITBUCKET_WEBHOOK, SECRET, raw) }, body: raw };
    };
    const host = bitbucketHost(new BitbucketClient({ apiUrl: bb.apiUrl, gitUrl: bb.gitUrl, token: bb.token }));
    return {
      host,
      owner: 'acme',
      name,
      defaultBranch: 'trunk',
      file: { path: 'flows/a.flow.yaml', content: 'id: a\n' },
      labels: (id) => bb.labels(full, id),
      merge: (id) => bb.closePullRequest(full, id, { merged: true }),
      statuses: (sha) =>
        bb.statuses(full, sha).map((s) => ({ state: STATES[s.state] ?? s.state, context: s.name, description: s.description, ...(s.url.startsWith('http://studio') ? { targetUrl: s.url } : {}) })),
      webhooks: {
        secret: SECRET,
        pullRequest: (id, what) => signed(EVENTS[what], bb.pullRequestEvent(full, id, EVENTS[what])),
        push: (branch) => signed('repo:push', bb.pushEvent(full, branch)),
      },
    };
  });
});
