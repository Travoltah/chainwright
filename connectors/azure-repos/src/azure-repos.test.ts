import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AzureReposClient, AzureReposError, statusContext } from './client.js';
import { azureReposConnector } from './connector.js';
import { readAzureReposEvent } from './events.js';
import { azureReposHost } from './host.js';
import { startFakeAzureDevOps, type FakeAzureDevOps } from './testing.js';

describe('Azure Repos connector', () => {
  let az: FakeAzureDevOps;
  const FULL = 'Payments/payments-tests';

  before(async () => {
    az = await startFakeAzureDevOps();
    az.addRepository(FULL, { 'flows/smoke/ping.flow.yaml': 'id: ping\n', 'README.md': '# tests\n' });
  });

  after(async () => {
    await az?.close();
  });

  const client = (token = az.token) => new AzureReposClient({ url: az.url, gitUrl: az.gitUrl, token });
  const linked = () => ({ owner: 'Payments', name: 'payments-tests', access: az.id(FULL) });

  it('keeps a repository by its id, and clones with the personal access token as the password', async () => {
    const host = azureReposHost(client());
    const access = await host.access('payments', 'Payments-Tests');
    assert.equal(access, az.id(FULL), 'names are found whatever their case');
    assert.match(access, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await host.repository(linked()), { fullName: FULL, defaultBranch: 'main', private: true });
    assert.deepEqual(await host.clone(linked()), { url: `${az.gitUrl}/Payments/_git/payments-tests`, token: az.token, username: 'chainwright' });
    assert.equal(await host.fileAt(linked(), 'flows/smoke', 'main'), undefined, 'a folder is not a file');
    assert.ok(az.calls.some((c) => c.startsWith(`GET /acme/_apis/git/repositories/${access}/`)), 'reached by id, so a rename keeps working');
  });

  it('says in plain words what is wrong: the token, a missing repository or branch', async () => {
    await assert.rejects(client('wrong').repository('Payments', 'payments-tests'), (e: unknown) => e instanceof AzureReposError && e.code === 'token_auth' && e.status === 409 && /refused the personal access token/.test(e.message));
    await assert.rejects(client().repository('Payments', 'nope'), (e: unknown) => e instanceof AzureReposError && e.code === 'repository_not_found' && /no repository Payments\/nope/.test(e.message));
    await assert.rejects(client().branchHead(az.id(FULL), 'nope', FULL), (e: unknown) => e instanceof AzureReposError && e.code === 'branch_not_found');
    await assert.rejects(client().fileAt(az.id(FULL), 'flows/smoke/ping.flow.yaml', 'nope', FULL), (e: unknown) => e instanceof AzureReposError && e.code === 'branch_not_found');
    await assert.rejects(new AzureReposClient({ url: 'http://127.0.0.1:9/acme', token: 't' }).repository('P', 'x'), (e: unknown) => e instanceof AzureReposError && e.code === 'azure_devops_unreachable' && e.status === 502);
    assert.throws(() => new AzureReposClient({ url: az.url, token: ' ' }), /personal access token is empty/);
  });

  it('finds the exact branch, not one whose name starts the same', async () => {
    const host = azureReposHost(client());
    const other = az.commit(FULL, { 'flows/x.flow.yaml': 'id: x\n' }, { branch: 'main-old' });
    assert.notEqual(await host.branchHead(linked(), 'main'), other);
    assert.equal(await host.branchHead(linked(), 'main-old'), other);
  });

  it('tags pull requests, and sets statuses on the commit and on its open pull requests', async () => {
    assert.deepEqual(statusContext('chainwright/payments'), { genre: 'chainwright', name: 'payments' });
    assert.deepEqual(statusContext('chainwright'), { name: 'chainwright' });
    const host = azureReposHost(client());
    const repo = linked();
    await host.createBranch(repo, 'chainwright/labels', az.head(FULL, 'main'));
    const sha = await host.putFile(repo, { path: 'flows/l.flow.yaml', branch: 'chainwright/labels', content: 'id: l\n', message: 'L' });
    const pr = await host.openPullRequest(repo, { title: 'Labels', head: 'chainwright/labels', base: 'main', body: 'x'.repeat(5000) });
    assert.equal(pr.url, `${az.url}/Payments/_git/payments-tests/pullrequest/${pr.number}`);
    assert.equal(az.pullRequests(FULL)[0]?.description.length, 4000, 'a long description is cut to what Azure DevOps keeps');
    await host.addLabels(repo, pr.number, ['chainwright']);
    await host.addLabels(repo, pr.number, ['Chainwright', 'ai-authored']);
    assert.deepEqual(az.labels(FULL, pr.number), ['chainwright', 'ai-authored']);
    await host.setStatus(repo, sha, { state: 'error', context: 'chainwright/payments', description: 'The run could not finish.', targetUrl: 'http://studio.example/runs/1' });
    const expected = [{ state: 'error', context: 'chainwright/payments', description: 'The run could not finish.', targetUrl: 'http://studio.example/runs/1' }];
    assert.deepEqual(az.statuses(FULL, sha), expected);
    assert.deepEqual(az.pullRequestStatuses(FULL, pr.number), expected, 'a branch policy can require it');
    await host.setStatus(repo, az.head(FULL, 'main'), { state: 'success', context: 'chainwright/payments', description: 'ok' });
    assert.equal(az.pullRequestStatuses(FULL, pr.number).length, 1, 'only pull requests at that commit');
  });

  it('reads pull request events, forks, pushes and events it does not act on', () => {
    az.commit(FULL, { 'flows/w.flow.yaml': 'id: w\n' }, { branch: 'feature/web' });
    const opened = az.openPullRequest(FULL, { source: 'feature/web', title: 'From the web', author: 'Amina Diallo' });
    const read = (body: Record<string, unknown>) => readAzureReposEvent({ name: String(body['eventType']), headers: {}, body });
    const created = read(az.pullRequestEvent(FULL, opened.id));
    assert.ok(created.kind === 'pull_request');
    assert.deepEqual(created.pullRequest, {
      number: opened.id, title: 'From the web', url: `${az.url}/Payments/_git/payments-tests/pullrequest/${opened.id}`, author: 'Amina Diallo', action: 'created', checked: true, open: true,
      headSha: az.head(FULL, 'feature/web'), baseBranch: 'main', headRepository: FULL, baseRepository: FULL,
    });
    const fork = read(az.pullRequestEvent(FULL, opened.id, 'git.pullrequest.updated', { fork: 'Someone/payments-tests' }));
    assert.ok(fork.kind === 'pull_request' && fork.pullRequest.checked && fork.pullRequest.headRepository === 'Someone/payments-tests');
    const gone = read(az.pullRequestEvent(FULL, opened.id, 'git.pullrequest.updated', { fork: null }));
    assert.ok(gone.kind === 'pull_request' && gone.pullRequest.headRepository === null, 'a deleted fork');
    az.closePullRequest(FULL, opened.id, { merged: true });
    const merged = read(az.pullRequestEvent(FULL, opened.id, 'git.pullrequest.updated'));
    assert.ok(merged.kind === 'pull_request' && merged.pullRequest.checked && !merged.pullRequest.open, 'a completed pull request is not open, so it runs nothing');
    assert.deepEqual(read(az.pushEvent(FULL, 'feature/web')), { kind: 'push', repository: { owner: 'Payments', name: 'payments-tests' }, branch: 'feature/web' });
    assert.deepEqual(read(az.pushEvent(FULL, 'main', { deleted: true })), { kind: 'push', repository: { owner: 'Payments', name: 'payments-tests' } });
    assert.deepEqual(read({ eventType: 'workitem.created', resource: {} }), { kind: 'other', name: 'workitem.created' });
    assert.deepEqual(read({ eventType: 'git.pullrequest.created', resource: { repository: { name: 'payments-tests', project: { name: 'Payments' } } } }), {
      kind: 'invalid', reason: 'The service hook is not a pull request event Azure DevOps would send (no pull request, repository or commit in it).', repository: { owner: 'Payments', name: 'payments-tests' },
    });
  });

  it('checks its health by the token', async () => {
    const ctx = { settings: {}, secret: async () => undefined, log: () => undefined };
    assert.deepEqual(await azureReposConnector(client()).health(ctx), { state: 'ok', message: 'Signed in to Azure DevOps as Chainwright (test).' });
    const down = await azureReposConnector(client('wrong')).health(ctx);
    assert.equal(down?.state, 'down');
    assert.match(down?.message ?? '', /refused the personal access token/);
  });
});
