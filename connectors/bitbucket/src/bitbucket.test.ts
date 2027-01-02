import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { BitbucketClient, BitbucketError, labelsIn, statusKey } from './client.js';
import { bitbucketConnector } from './connector.js';
import { readBitbucketEvent } from './events.js';
import { bitbucketHost } from './host.js';
import { startFakeBitbucket, type FakeBitbucket } from './testing.js';

describe('Bitbucket connector', () => {
  let bb: FakeBitbucket;
  const FULL = 'acme/payments-tests';

  before(async () => {
    bb = await startFakeBitbucket();
    bb.addRepository(FULL, { 'flows/smoke/ping.flow.yaml': 'id: ping\n', 'README.md': '# tests\n' });
  });

  after(async () => {
    await bb?.close();
  });

  const client = (token = bb.token) => new BitbucketClient({ apiUrl: bb.apiUrl, gitUrl: bb.gitUrl, token });

  it('keeps a renamed repository by its UUID, and clones with the access token as x-token-auth', async () => {
    const host = bitbucketHost(client());
    const access = await host.access('acme', 'payments-tests');
    assert.equal(access, bb.uuid(FULL));
    assert.match(access, /^\{[0-9a-f-]{36}\}$/);
    const repo = { owner: 'acme', name: 'payments-tests', access };
    assert.deepEqual(await host.repository(repo), { fullName: FULL, defaultBranch: 'main', private: true });
    assert.deepEqual(await host.clone(repo), { url: `${bb.gitUrl}/${FULL}.git`, token: bb.token, username: 'x-token-auth' });
    assert.equal(await host.fileAt(repo, 'flows/smoke', 'main'), undefined, 'a folder is not a file');
  });

  it('says in plain words what is wrong: the token, a missing repository or branch', async () => {
    await assert.rejects(client('wrong').repository('acme', 'payments-tests'), (e: unknown) => e instanceof BitbucketError && e.code === 'token_auth' && e.status === 409);
    await assert.rejects(client().repository('acme', 'nope'), (e: unknown) => e instanceof BitbucketError && e.code === 'repository_not_found' && /no repository acme\/nope/.test(e.message));
    await assert.rejects(client().branchHead('acme', 'payments-tests', 'nope', FULL), (e: unknown) => e instanceof BitbucketError && e.code === 'branch_not_found');
    await assert.rejects(new BitbucketClient({ apiUrl: 'http://127.0.0.1:9/2.0', gitUrl: bb.gitUrl, token: 't' }).repository('acme', 'x'), (e: unknown) => e instanceof BitbucketError && e.code === 'bitbucket_unreachable' && e.status === 502);
    assert.throws(() => new BitbucketClient({ apiUrl: bb.apiUrl, gitUrl: bb.gitUrl, token: ' ' }), /access token is empty/);
  });

  it('keeps labels on one description line, and build status keys within 40 characters', async () => {
    assert.deepEqual(labelsIn('Adds a test.\n\nLabels: chainwright, ai-authored'), ['chainwright', 'ai-authored']);
    assert.deepEqual(labelsIn('No labels here'), []);
    assert.equal(statusKey('chainwright/payments'), 'chainwright/payments');
    const long = statusKey(`chainwright/${'a'.repeat(60)}`);
    assert.equal(long.length, 40);
    assert.notEqual(long, statusKey(`chainwright/${'a'.repeat(59)}b`), 'different contexts keep different keys');

    const host = bitbucketHost(client());
    const repo = { owner: 'acme', name: 'payments-tests', access: bb.uuid(FULL) };
    await host.createBranch(repo, 'chainwright/labels', bb.head(FULL, 'main'));
    await host.putFile(repo, { path: 'flows/l.flow.yaml', branch: 'chainwright/labels', content: 'id: l\n', message: 'L' });
    const pr = await host.openPullRequest(repo, { title: 'Labels', head: 'chainwright/labels', base: 'main', body: 'Adds a test.' });
    await host.addLabels(repo, pr.number, ['chainwright']);
    await host.addLabels(repo, pr.number, ['chainwright', 'ai-authored']);
    assert.equal(bb.pullRequests(FULL)[0]?.description, 'Adds a test.\n\nLabels: chainwright, ai-authored');
    await host.setStatus(repo, bb.head(FULL, 'main'), { state: 'error', context: 'chainwright/payments', description: 'x'.repeat(300) });
    const [status] = bb.statuses(FULL, bb.head(FULL, 'main'));
    assert.deepEqual({ state: status?.state, length: status?.description.length, url: status?.url }, { state: 'FAILED', length: 255, url: `${bb.gitUrl}/${FULL}/commits/${bb.head(FULL, 'main')}` });
  });

  it('reads pull request events, forks, short hashes, pushes and events it does not act on', () => {
    bb.openPullRequest(FULL, { source: 'chainwright/labels', title: 'From the web', author: 'amina' });
    const read = (name: string, body: unknown) => readBitbucketEvent({ name, headers: {}, body });
    const created = read('pullrequest:created', bb.pullRequestEvent(FULL, 2));
    assert.ok(created.kind === 'pull_request');
    assert.deepEqual({ ...created.pullRequest, headSha: created.pullRequest.headSha.length }, {
      number: 2, title: 'From the web', url: `https://bitbucket.example/${FULL}/pull-requests/2`, author: 'amina', action: 'created', checked: true, open: true,
      headSha: 40, baseBranch: 'main', headRepository: FULL, baseRepository: FULL,
    });
    const short = read('pullrequest:updated', bb.pullRequestEvent(FULL, 2, 'pullrequest:updated', { shortHash: true }));
    assert.ok(short.kind === 'pull_request' && short.pullRequest.checked && short.pullRequest.headSha.length === 12, 'Bitbucket sends the short hash; the API finds the commit');
    const fork = read('pullrequest:created', bb.pullRequestEvent(FULL, 2, 'pullrequest:created', { fork: 'someone/payments-tests' }));
    assert.ok(fork.kind === 'pull_request' && fork.pullRequest.headRepository === 'someone/payments-tests');
    bb.closePullRequest(FULL, 2, { merged: true });
    const merged = read('pullrequest:fulfilled', bb.pullRequestEvent(FULL, 2, 'pullrequest:fulfilled'));
    assert.ok(merged.kind === 'pull_request' && !merged.pullRequest.checked && !merged.pullRequest.open);
    assert.deepEqual(read('repo:push', bb.pushEvent(FULL, 'main')), { kind: 'push', repository: { owner: 'acme', name: 'payments-tests' }, branch: 'main' });
    assert.deepEqual(read('repo:push', bb.pushEvent(FULL, 'main', { deleted: true })), { kind: 'push', repository: { owner: 'acme', name: 'payments-tests' } });
    assert.deepEqual(read('repo:fork', {}), { kind: 'other', name: 'repo:fork' });
    assert.deepEqual(read('pullrequest:created', { repository: { full_name: FULL } }), {
      kind: 'invalid', reason: 'The webhook is not a pull request event Bitbucket would send (no pull request, repository or commit in it).', repository: { owner: 'acme', name: 'payments-tests' },
    });
  });

  it('finds the full commit from the short hash a webhook names', async () => {
    const host = bitbucketHost(client());
    const repo = { owner: 'acme', name: 'payments-tests', access: bb.uuid(FULL) };
    const head = bb.head(FULL, 'main');
    assert.equal(await host.commit?.(repo, head.slice(0, 12)), head);
    await assert.rejects(host.commit!(repo, 'f'.repeat(12)), (e: unknown) => e instanceof BitbucketError && e.code === 'commit_not_found' && /push the pull request again/.test(e.message));
  });

  it('checks its health by the token', async () => {
    const ctx = { settings: {}, secret: async () => undefined, log: () => undefined };
    assert.deepEqual(await bitbucketConnector(client()).health(ctx), { state: 'ok', message: 'Signed in to Bitbucket as Chainwright (test).' });
    const down = await bitbucketConnector(client('wrong')).health(ctx);
    assert.equal(down?.state, 'down');
    assert.match(down?.message ?? '', /refused the access token/);
  });
});
