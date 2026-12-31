import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decidePullRequest, GITHUB_WEBHOOK, MemoryOutboxStore, Outbox, ConnectorRegistry, receiveWebhook, signWebhook, type PullRequestSettings, type TriggerDecision, type WebhookEvent } from '@chainwright/connector-sdk';
import { GitHubApp } from './app.js';
import { githubConnector } from './connector.js';
import { checkoutCommit, GitError, syncRepository } from './mirror.js';
import { startFakeGitHub, type FakeGitHub } from './testing.js';
import { pushedBranch, readGitHubEvent, webhookRepository } from './triggers.js';

const PROJECT = '7d1f3c2a-0000-4000-8000-000000000002';
const FLOW = (name: string) => `flow: ${name}\nsteps:\n  - id: ping\n    request: { url: "http://localhost/ping" }\n`;
const SETTINGS: PullRequestSettings = {
  branch: 'main',
  checks: { environment: 'staging', paths: ['smoke'], tags: [], excludeTags: [], failFast: false },
  context: 'chainwright/payments',
};

const event = (body: Record<string, unknown>, name = 'pull_request'): WebhookEvent => ({ name, headers: {}, body });

/** Reads a GitHub pull request event and decides it, as the connector's trigger does. */
function decide(e: WebhookEvent, settings: PullRequestSettings): TriggerDecision {
  const read = readGitHubEvent(e);
  if (read.kind === 'invalid') return { action: 'ignore', reason: read.reason };
  assert.equal(read.kind, 'pull_request');
  return read.kind === 'pull_request' ? decidePullRequest(read.repository, read.pullRequest, settings) : { action: 'ignore', reason: '' };
}

describe('pull request decisions', () => {
  let gh: FakeGitHub;
  before(async () => {
    gh = await startFakeGitHub();
    gh.addRepo('acme/payments-tests', { installationId: '77' }, { 'flows/a.flow.yaml': FLOW('A') });
    gh.commit('acme/payments-tests', { 'flows/b.flow.yaml': FLOW('B') }, { branch: 'feature/b' });
    gh.openPull('acme/payments-tests', { head: 'feature/b', title: 'Add B', author: 'amina' });
    gh.commit('acme/payments-tests', { 'flows/c.flow.yaml': FLOW('C') }, { branch: 'release' });
    gh.openPull('acme/payments-tests', { head: 'feature/b', base: 'release' });
  });
  after(async () => gh?.close());

  it('runs the chosen tests on the head commit of a pull request into the branch, reporting back to it', () => {
    const body = gh.pullRequestEvent('acme/payments-tests', 1, 'opened');
    const decision = decide(event(body), SETTINGS);
    assert.deepEqual(decision, {
      action: 'run',
      selection: { paths: ['smoke'], tags: [], excludeTags: [], failFast: false },
      environment: 'staging',
      reportTo: {
        owner: 'acme',
        repo: 'payments-tests',
        sha: gh.head('acme/payments-tests', 'feature/b'),
        context: 'chainwright/payments',
        pullRequest: { number: 1, title: 'Add B', url: 'https://github.example/acme/payments-tests/pull/1', author: 'amina' },
      },
    });
    for (const action of ['reopened', 'synchronize']) assert.equal(decide(event(gh.pullRequestEvent('acme/payments-tests', 1, action)), SETTINGS).action, 'run');
    const noEnv = decide(event(body), { ...SETTINGS, checks: { ...SETTINGS.checks!, environment: null } });
    assert.ok(noEnv.action === 'run' && !('environment' in noEnv));
  });

  it('ignores other actions, other branches, forks, closed pull requests and projects without checks, saying why', () => {
    const reason = (body: Record<string, unknown>, settings = SETTINGS): string => {
      const d = decide(event(body), settings);
      assert.equal(d.action, 'ignore');
      return d.action === 'ignore' ? d.reason : '';
    };
    assert.match(reason(gh.pullRequestEvent('acme/payments-tests', 1, 'labeled')), /was labeled; checks run when a pull request is opened, reopened or gets new commits/);
    assert.match(reason(gh.pullRequestEvent('acme/payments-tests', 2)), /is into release, but the project takes its tests from main/);
    assert.match(reason(gh.pullRequestEvent('acme/payments-tests', 1, 'opened', { fork: 'mallory/payments-tests' })), /comes from the fork mallory\/payments-tests\. Chainwright does not run tests from forks/);
    assert.match(reason(gh.pullRequestEvent('acme/payments-tests', 1), { ...SETTINGS, checks: null }), /Pull request checks are off for this project/);
    const closed = gh.pullRequestEvent('acme/payments-tests', 1, 'synchronize');
    (closed['pull_request'] as Record<string, unknown>)['state'] = 'closed';
    assert.match(reason(closed), /is closed/);
    assert.match(reason({ action: 'opened' }), /not a pull request event/);
  });

  it('reads pings, pushes and other events into the events every Git host shares', () => {
    assert.deepEqual(readGitHubEvent(event({ zen: 'hi' }, 'ping')), { kind: 'ping' });
    assert.deepEqual(readGitHubEvent(event(gh.pushEvent('acme/payments-tests', 'main'), 'push')), { kind: 'push', repository: { owner: 'acme', name: 'payments-tests' }, branch: 'main' });
    assert.deepEqual(readGitHubEvent(event({ ref: 'refs/tags/v1', repository: { full_name: 'acme/payments-tests' } }, 'push')), { kind: 'push', repository: { owner: 'acme', name: 'payments-tests' } });
    assert.equal(readGitHubEvent(event({}, 'push')).kind, 'invalid');
    assert.deepEqual(readGitHubEvent(event({}, 'issues')), { kind: 'other', name: 'issues' });
    const pr = readGitHubEvent(event(gh.pullRequestEvent('acme/payments-tests', 1, 'labeled')));
    assert.ok(pr.kind === 'pull_request');
    assert.deepEqual({ ...pr.pullRequest, headSha: '' }, {
      number: 1, title: 'Add B', url: 'https://github.example/acme/payments-tests/pull/1', author: 'amina', action: 'labeled', checked: false, open: true,
      headSha: '', baseBranch: 'main', headRepository: 'acme/payments-tests', baseRepository: 'acme/payments-tests',
    });
  });

  it('reads the repository of any webhook and the branch of a push', () => {
    assert.deepEqual(webhookRepository(gh.pushEvent('acme/payments-tests', 'main')), { owner: 'acme', repo: 'payments-tests' });
    assert.equal(webhookRepository({ repository: { full_name: 'no-slash' } }), undefined);
    assert.equal(webhookRepository(null), undefined);
    assert.equal(pushedBranch(gh.pushEvent('acme/payments-tests', 'release')), 'release');
    assert.equal(pushedBranch({ ref: 'refs/tags/v1' }), undefined);
    assert.equal(pushedBranch({ ref: 'refs/heads/gone', deleted: true }), undefined);
  });

  it('verifies a signed webhook from the stand-in and hands the trigger its event', async () => {
    const app = new GitHubApp({ appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl });
    const connector = githubConnector(app);
    const raw = Buffer.from(JSON.stringify(gh.pullRequestEvent('acme/payments-tests', 1)));
    const headers = { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1', 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, 's3cret', raw) };
    const receipt = receiveWebhook(connector.webhook!, { headers, body: raw }, 's3cret');
    assert.ok(receipt.ok);
    assert.equal(receipt.event.deliveryId, 'd-1');
    const decision = await connector.triggers!['pull_request']!(receipt.event, { settings: SETTINGS as unknown as Record<string, unknown>, secret: async () => undefined, log: () => undefined });
    assert.equal(decision.action, 'run');
    assert.equal(receiveWebhook(connector.webhook!, { headers, body: raw }, 'other').ok, false);
  });
});

describe('commit statuses and pull request commits against a stand-in GitHub', () => {
  let gh: FakeGitHub;
  let app: GitHubApp;
  let reposDir: string;
  before(async () => {
    gh = await startFakeGitHub();
    gh.addRepo('acme/payments-tests', { installationId: '77' }, { 'flows/a.flow.yaml': FLOW('A') });
    app = new GitHubApp({ appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-repos-'));
  });
  after(async () => {
    await gh?.close();
    await rm(reposDir, { recursive: true, force: true });
  });

  it('sets commit statuses through the outbox, and gives up at once on a commit GitHub does not have', async () => {
    const connector = githubConnector(app);
    const outbox = new Outbox({ store: new MemoryOutboxStore(), connectors: new ConnectorRegistry([connector]), context: () => ({ settings: {}, secret: async () => undefined, log: () => undefined }) });
    const sha = gh.head('acme/payments-tests', 'main');
    const base = { owner: 'acme', repo: 'payments-tests', sha, installationId: '77', context: 'chainwright/payments' };
    await outbox.enqueue({ connector: 'github', operation: 'commit_status', idempotencyKey: 'run-1:pending', payload: { ...base, state: 'pending', description: 'Running 2 tests' } });
    await outbox.enqueue({ connector: 'github', operation: 'commit_status', idempotencyKey: 'run-1:final', payload: { ...base, state: 'failure', description: 'x'.repeat(200), targetUrl: 'http://studio/runs/1' } });
    await outbox.enqueue({ connector: 'github', operation: 'commit_status', idempotencyKey: 'gone', payload: { ...base, sha: 'f'.repeat(40), state: 'success', description: 'ok' } });
    const reports = await outbox.deliverDue();
    assert.deepEqual(reports.map((r) => r.outcome), ['delivered', 'delivered', 'dead']);
    assert.match(reports[2]?.error ?? '', /GitHub refused the status for commit fffffff/);
    const set = gh.statuses('acme/payments-tests', sha);
    assert.deepEqual(set.map((s) => [s.state, s.context]), [['pending', 'chainwright/payments'], ['failure', 'chainwright/payments']]);
    assert.equal(set[1]?.description.length, 140, 'descriptions are cut to what GitHub keeps');
    assert.equal(set[1]?.target_url, 'http://studio/runs/1');
  });

  it('checks a pull request commit out by its id, keeping the project commit when making room', async () => {
    const token = await app.installationToken('77');
    const cloneUrl = app.cloneUrl('acme', 'payments-tests');
    const main = await syncRepository({ reposDir, projectId: PROJECT, cloneUrl, branch: 'main', token });
    const heads: string[] = [];
    for (let i = 0; i < 4; i++) heads.push(gh.commit('acme/payments-tests', { [`flows/p${i}.flow.yaml`]: FLOW(`P${i}`) }, { branch: `feature/p${i}` }));
    for (const sha of heads) {
      const got = await checkoutCommit({ reposDir, projectId: PROJECT, cloneUrl, commit: sha, token, protect: [main.commit] });
      assert.equal(got.commit, sha);
      assert.equal(got.checkedOut, true);
    }
    const last = heads.at(-1)!;
    assert.equal(await readFile(join(reposDir, PROJECT, 'commits', last, 'flows', 'p3.flow.yaml'), 'utf8'), FLOW('P3'));
    const kept = (await readdir(join(reposDir, PROJECT, 'commits'))).sort();
    assert.deepEqual(kept, [main.commit, heads[2]!, last].sort(), 'the project commit stays; older pull request commits go');
    const again = await checkoutCommit({ reposDir, projectId: PROJECT, cloneUrl, commit: last, token, protect: [main.commit] });
    assert.equal(again.checkedOut, false);
    await assert.rejects(checkoutCommit({ reposDir, projectId: PROJECT, cloneUrl, commit: 'a'.repeat(40), token }), (e: unknown) => e instanceof GitError && e.code === 'fetch_failed' && /could not be pulled/.test(e.message));
    await assert.rejects(checkoutCommit({ reposDir, projectId: PROJECT, cloneUrl, commit: 'main', token }), /not a full commit id/);
  });
});
