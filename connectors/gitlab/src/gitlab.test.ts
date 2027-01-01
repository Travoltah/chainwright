import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConnectorRegistry, decidePullRequest, MemoryOutboxStore, Outbox, type PullRequestSettings, type WebhookEvent } from '@chainwright/connector-sdk';
import { GitLabClient, GitLabError } from './client.js';
import { gitlabConnector } from './connector.js';
import { projectPath, readGitLabEvent } from './events.js';
import { gitLabHost } from './host.js';
import { startFakeGitLab, type FakeGitLab } from './testing.js';

const FULL = 'acme/qa/payments-tests';
const SETTINGS: PullRequestSettings = { branch: 'main', checks: { environment: null, paths: ['.'], tags: [], excludeTags: [], failFast: false }, context: 'chainwright/payments' };
const hook = (name: string, body: unknown): WebhookEvent => ({ name, headers: {}, body });

describe('GitLab', () => {
  let gl: FakeGitLab;
  let client: GitLabClient;
  before(async () => {
    gl = await startFakeGitLab();
    gl.addProject(FULL, { 'flows/a.flow.yaml': 'id: a\n' });
    gl.commit(FULL, { 'flows/b.flow.yaml': 'id: b\n' }, { branch: 'feature/b' });
    gl.openMergeRequest(FULL, { source: 'feature/b', title: 'Add B', author: 'amina' });
    client = new GitLabClient({ apiUrl: gl.apiUrl, gitUrl: gl.gitUrl, token: gl.token });
  });
  after(async () => gl?.close());

  it('reads merge request events: new and reopened ones and new commits run checks, other updates do not', () => {
    const read = (action: string, options?: { newCommits?: boolean; fork?: string }) => {
      const e = readGitLabEvent(hook('Merge Request Hook', gl.mergeRequestEvent(FULL, 1, action, options)));
      assert.ok(e.kind === 'pull_request');
      return e;
    };
    const opened = read('open');
    assert.deepEqual(opened.repository, { owner: 'acme/qa', name: 'payments-tests' });
    assert.deepEqual(opened.pullRequest, {
      number: 1, title: 'Add B', url: `https://gitlab.example/${FULL}/-/merge_requests/1`, author: 'amina', action: 'open', checked: true, open: true,
      headSha: gl.head(FULL, 'feature/b'), baseBranch: 'main', headRepository: FULL, baseRepository: FULL,
    });
    assert.equal(read('reopen').pullRequest.checked, true);
    assert.equal(read('update', { newCommits: true }).pullRequest.checked, true);
    const relabelled = read('update');
    assert.equal(relabelled.pullRequest.checked, false);
    const reason = decidePullRequest(relabelled.repository, relabelled.pullRequest, SETTINGS);
    assert.ok(reason.action === 'ignore' && /was updated without new commits; checks run when/.test(reason.reason));
    const fork = read('open', { fork: 'mallory/payments-tests' });
    const forkReason = decidePullRequest(fork.repository, fork.pullRequest, SETTINGS);
    assert.ok(forkReason.action === 'ignore' && /comes from the fork mallory\/payments-tests/.test(forkReason.reason));
    const run = decidePullRequest(opened.repository, opened.pullRequest, SETTINGS);
    assert.ok(run.action === 'run');
    assert.deepEqual(run.reportTo?.['owner'], 'acme/qa');
  });

  it('reads pushes, deleted branches, tags, other events and broken ones', () => {
    assert.deepEqual(readGitLabEvent(hook('Push Hook', gl.pushEvent(FULL, 'main'))), { kind: 'push', repository: { owner: 'acme/qa', name: 'payments-tests' }, branch: 'main' });
    const gone = { ...gl.pushEvent(FULL, 'feature/b'), after: '0'.repeat(40) };
    assert.deepEqual(readGitLabEvent(hook('Push Hook', gone)), { kind: 'push', repository: { owner: 'acme/qa', name: 'payments-tests' } });
    assert.deepEqual(readGitLabEvent(hook('Push Hook', { ...gl.pushEvent(FULL, 'main'), ref: 'refs/tags/v1' })), { kind: 'push', repository: { owner: 'acme/qa', name: 'payments-tests' } });
    assert.deepEqual(readGitLabEvent(hook('Issue Hook', {})), { kind: 'other', name: 'Issue Hook' });
    const broken = readGitLabEvent(hook('Merge Request Hook', { project: { path_with_namespace: FULL } }));
    assert.ok(broken.kind === 'invalid' && /not a merge request event GitLab would send/.test(broken.reason));
    assert.deepEqual(broken.repository, { owner: 'acme/qa', name: 'payments-tests' });
    assert.equal(readGitLabEvent(hook('Push Hook', {})).kind, 'invalid');
    assert.equal(projectPath('no-group'), undefined);
    assert.equal(projectPath('trailing/'), undefined);
  });

  it('sets pipeline statuses through the outbox, treats a repeated one as done, and gives up on a missing commit', async () => {
    const connector = gitlabConnector(client);
    const outbox = new Outbox({ store: new MemoryOutboxStore(), connectors: new ConnectorRegistry([connector]), context: () => ({ settings: {}, secret: async () => undefined, log: () => undefined }) });
    const sha = gl.head(FULL, 'feature/b');
    const base = { owner: 'acme/qa', repo: 'payments-tests', sha, access: gl.projectId(FULL), context: 'chainwright/payments' };
    await outbox.enqueue({ connector: 'gitlab', operation: 'commit_status', idempotencyKey: 'p1', payload: { ...base, state: 'pending', description: 'Running 2 tests.' } });
    await outbox.enqueue({ connector: 'gitlab', operation: 'commit_status', idempotencyKey: 'p2', payload: { ...base, state: 'pending', description: 'Running 2 tests.' } });
    await outbox.enqueue({ connector: 'gitlab', operation: 'commit_status', idempotencyKey: 'f', payload: { ...base, state: 'error', description: 'x'.repeat(300) } });
    await outbox.enqueue({ connector: 'gitlab', operation: 'commit_status', idempotencyKey: 'gone', payload: { ...base, sha: 'f'.repeat(40), state: 'success', description: 'ok' } });
    const reports = await outbox.deliverDue();
    assert.deepEqual(reports.map((r) => r.outcome), ['delivered', 'delivered', 'delivered', 'dead']);
    assert.match(reports[3]?.error ?? '', /GitLab refused the status for commit ffffffff/);
    const set = gl.statuses(FULL, sha);
    assert.deepEqual(set.map((s) => [s.status, s.name]), [['pending', 'chainwright/payments'], ['failed', 'chainwright/payments']], 'an error shows as failed; the repeat set nothing');
    assert.equal(set[1]?.description.length, 255, 'descriptions are cut to what GitLab keeps');
  });

  it('says plainly when the token is refused, a project is missing, or a merge request is already open', async () => {
    const bad = new GitLabClient({ apiUrl: gl.apiUrl, gitUrl: gl.gitUrl, token: 'glpat-wrong' });
    await assert.rejects(bad.user(), (e: unknown) => e instanceof GitLabError && e.code === 'token_auth' && e.status === 409 && /CW_GITLAB_TOKEN_FILE/.test(e.message));
    const down = await gitlabConnector(bad).health({ settings: {}, secret: async () => undefined, log: () => undefined });
    assert.ok(down.state === 'down' && /GitLab refused the access token/.test(down.message));
    assert.deepEqual(await gitlabConnector(client).health({ settings: {}, secret: async () => undefined, log: () => undefined }), { state: 'ok', message: 'Signed in to GitLab as chainwright-bot.' });
    const host = gitLabHost(client);
    await assert.rejects(host.access('acme', 'nope'), (e: unknown) => e instanceof GitLabError && e.code === 'repository_not_found' && /GitLab has no project acme\/nope/.test(e.message));
    const repo = { owner: 'acme/qa', name: 'payments-tests', access: await host.access('acme/qa', 'payments-tests') };
    assert.equal(repo.access, gl.projectId(FULL));
    await assert.rejects(host.branchHead(repo, 'nope'), (e: unknown) => e instanceof GitLabError && e.code === 'branch_not_found');
    await assert.rejects(host.openPullRequest(repo, { title: 'Again', head: 'feature/b', base: 'main', body: '' }), /already open on GitLab/);
    assert.throws(() => new GitLabClient({ apiUrl: gl.apiUrl, gitUrl: gl.gitUrl, token: ' ' }), /token is empty/);
    assert.equal((await host.clone(repo)).url, `${gl.gitUrl}/acme/qa/payments-tests.git`);
  });
});
