import { after, before, describe } from 'node:test';
import { GITLAB_WEBHOOK, signWebhook, type RawRequest } from '@chainwright/connector-sdk';
import { gitHostContract } from '@chainwright/connector-sdk/testing';
import { GitLabClient } from './client.js';
import { gitLabHost } from './host.js';
import { startFakeGitLab, type FakeGitLab } from './testing.js';

const SECRET = 'contract-webhook-secret';
/** GitLab's words for the contract's states and actions. */
const STATES: Record<string, string> = { failed: 'failure' };
const EVENTS = { opened: ['open', false], updated: ['update', true], other: ['update', false] } as const;

describe('GitLab as a Git host (contract)', () => {
  let gl: FakeGitLab;
  let n = 0;

  before(async () => {
    gl = await startFakeGitLab();
  });

  after(async () => {
    await gl?.close();
  });

  gitHostContract(async () => {
    const name = `contract-${++n}`;
    // A nested group, as GitLab allows.
    const full = `acme/qa/${name}`;
    gl.addProject(full, { 'flows/a.flow.yaml': 'id: a\n' }, { defaultBranch: 'trunk' });
    const signed = (event: string, body: unknown): RawRequest => {
      const raw = Buffer.from(JSON.stringify(body));
      return { headers: { 'x-gitlab-event': event, 'x-gitlab-event-uuid': `u-${n}`, 'x-gitlab-token': signWebhook(GITLAB_WEBHOOK, SECRET, raw) }, body: raw };
    };
    const host = gitLabHost(new GitLabClient({ apiUrl: gl.apiUrl, gitUrl: gl.gitUrl, token: gl.token }));
    return {
      host,
      owner: 'acme/qa',
      name,
      defaultBranch: 'trunk',
      file: { path: 'flows/a.flow.yaml', content: 'id: a\n' },
      labels: (iid) => gl.mergeRequests(full).find((m) => m.iid === iid)?.labels ?? [],
      merge: (iid) => gl.closeMergeRequest(full, iid, { merged: true }),
      statuses: (sha) =>
        gl.statuses(full, sha).map((s) => ({ state: STATES[s.status] ?? s.status, context: s.name, description: s.description, ...(s.target_url ? { targetUrl: s.target_url } : {}) })),
      webhooks: {
        secret: SECRET,
        pullRequest: (iid, what) => signed('Merge Request Hook', gl.mergeRequestEvent(full, iid, EVENTS[what][0], { newCommits: EVENTS[what][1] })),
        push: (branch) => signed('Push Hook', gl.pushEvent(full, branch)),
      },
    };
  });
});
