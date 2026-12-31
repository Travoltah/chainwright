import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConnectorContext } from './connector.js';
import { gitHostConnector, type PullRequestSettings } from './git-host-checks.js';
import { GIT_HOST_STATUS_REFUSED, GitHostError, type CommitStatus, type GitHost, type GitHostEvent, type RepositoryRef } from './git-host.js';
import { PermanentDeliveryError } from './outbox.js';

const SETTINGS: PullRequestSettings = { branch: 'main', checks: { environment: null, paths: ['.'], tags: [], excludeTags: [], failFast: false }, context: 'chainwright/pay' };
const ctx: ConnectorContext = { settings: SETTINGS as unknown as Record<string, unknown>, secret: async () => undefined, log: () => undefined };

/** A host that only reads events and records statuses; nothing else is called by the shared connector. */
function stubHost(events: Record<string, GitHostEvent>, set: { repo: RepositoryRef; sha: string; status: CommitStatus }[]): GitHost {
  const unused = async (): Promise<never> => {
    throw new Error('not used');
  };
  return {
    id: 'stubhost',
    name: 'Stub Host',
    webhook: { signatureHeader: 'x-sig', prefix: '', algorithm: 'sha256', encoding: 'hex' },
    readEvent: (e) => events[e.name] ?? { kind: 'other', name: e.name },
    setStatus: async (repo, sha, status) => {
      if (sha === 'gone') throw new GitHostError(GIT_HOST_STATUS_REFUSED, 'The commit is gone.');
      set.push({ repo, sha, status });
    },
    access: unused, repository: unused, clone: unused, branchHead: unused, fileAt: unused, createBranch: unused, putFile: unused, pullRequest: unused, openPullRequest: unused, addLabels: unused,
  };
}

describe('a Git host connector', () => {
  const pr = {
    number: 3, title: 'T', url: 'u', author: 'amina', action: 'opened', checked: true, open: true,
    headSha: 'abc', baseBranch: 'main', headRepository: 'acme/pay', baseRepository: 'acme/pay',
  };

  it('decides pull requests the host reads, and ignores everything else with the reason', async () => {
    const c = gitHostConnector(stubHost({
      pull_request: { kind: 'pull_request', repository: { owner: 'acme', name: 'pay' }, pullRequest: pr },
      broken: { kind: 'invalid', reason: 'No commit in it.' },
    }, []), { auth: { kind: 'none' }, health: async () => ({ state: 'ok', message: 'ok' }) });
    assert.equal(c.id, 'stubhost');
    const trigger = c.triggers!['pull_request']!;
    const run = await trigger({ name: 'pull_request', headers: {}, body: {} }, ctx);
    assert.ok(run.action === 'run');
    assert.deepEqual(run.reportTo, { owner: 'acme', repo: 'pay', sha: 'abc', context: 'chainwright/pay', pullRequest: { number: 3, title: 'T', url: 'u', author: 'amina' } });
    assert.deepEqual(await trigger({ name: 'broken', headers: {}, body: {} }, ctx), { action: 'ignore', reason: 'No commit in it.' });
    assert.match((await trigger({ name: 'push', headers: {}, body: {} }, ctx) as { reason: string }).reason, /not a pull request event Stub Host would send/);
  });

  it('sets statuses by access, reads statuses queued with an installation id, and gives up on a refused one', async () => {
    const set: { repo: RepositoryRef; sha: string; status: CommitStatus }[] = [];
    const c = gitHostConnector(stubHost({}, set), { auth: { kind: 'none' }, health: async () => ({ state: 'ok', message: 'ok' }) });
    const sink = c.sinks!['commit_status']!;
    const base = { owner: 'acme', repo: 'pay', context: 'chainwright/pay', state: 'pending', description: 'Running.' };
    await sink({ payload: { ...base, sha: 'a1', access: '9' }, idempotencyKey: 'k1', attempt: 1 }, ctx);
    await sink({ payload: { ...base, sha: 'a2', installationId: '7', targetUrl: 'http://studio/runs/1' }, idempotencyKey: 'k2', attempt: 1 }, ctx);
    assert.deepEqual(set.map((s) => [s.repo.access, s.sha, s.status.targetUrl]), [['9', 'a1', undefined], ['7', 'a2', 'http://studio/runs/1']]);
    await assert.rejects(sink({ payload: { ...base, sha: 'gone', access: '9' }, idempotencyKey: 'k3', attempt: 1 }, ctx), PermanentDeliveryError);
  });
});
