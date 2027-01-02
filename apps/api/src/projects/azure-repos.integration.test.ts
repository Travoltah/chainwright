/**
 * Projects from Azure Repos (build plan 24.3e, ADR 0075), against a stand-in Azure DevOps and a real Postgres: the
 * whole loop of linking a repository in a project whose name has a space, pulling, running, pull request checks with
 * statuses on the commit and the pull request (from service hooks that carry the secret as a basic authentication
 * password), pushes, and saves as tagged pull requests. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeAzureDevOps, type FakeAzureDevOps, type FakeAzureStatus } from '@chainwright/azure-repos/testing';
import { AZURE_REPOS_WEBHOOK, signWebhook } from '@chainwright/connector-sdk';
import type { ErrorBody } from '../errors.js';
import type { RunView } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { WebhookAnswer } from './checks.js';
import type { FlowSource } from './flow-file.js';
import type { PullRequestSave } from './flow-pull-requests.js';
import type { RepositoryView } from './repository.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SECRET = 'azure-service-hook-secret-for-tests';
const PROJECT = 'Payments Team';
const FULL = `${PROJECT}/payments-tests`;

const flow = (id: string, url: string, status = 200) =>
  `flow: ${id}\nid: az.${id}\nsteps:\n  - id: ping\n    name: The system answers\n    channel: api\n    request: { url: "${url}/ping" }\n    assert: { status: ${status} }\n`;

describe('projects from Azure Repos (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let az: FakeAzureDevOps;
  let target: Server;
  let url = '';
  let reposDir = '';

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;

  /** Sends a service hook the way Azure DevOps does: the secret as the basic authentication password, the event in the body. */
  const send = async (body: unknown, secret = SECRET) => {
    const raw = JSON.stringify(body);
    const res = await fetch(`${api.base}/v1/webhooks/azure-repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: signWebhook(AZURE_REPOS_WEBHOOK, secret, raw) },
      body: raw,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as unknown };
  };

  /** Waits until the commit has `count` statuses, the last not pending. */
  const statusesOf = async (sha: string, count: number): Promise<FakeAzureStatus[]> => {
    const until = Date.now() + 30_000;
    for (;;) {
      const list = az.statuses(FULL, sha);
      if (list.length >= count && list.at(-1)?.state !== 'pending') return list;
      if (Date.now() > until) assert.fail(`Commit ${sha.slice(0, 8)} has statuses ${JSON.stringify(list)}; expected ${count}. Calls: ${az.calls.slice(-10).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const view = async () => (await call('GET', '/v1/projects/payments/repository')).body as RepositoryView;

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/ping' ? 200 : 404, { 'content-type': 'application/json' }).end('{"ok":true}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    az = await startFakeAzureDevOps();
    az.addRepository(FULL, { 'flows/smoke/status.flow.yaml': flow('status', url), 'README.md': '# tests\n' });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-repos-azure-'));
    api = await startTestApi({
      bootstrapToken: OWNER,
      reposDir,
      azureDevOps: { url: az.url, gitUrl: az.gitUrl, token: az.token },
      azureDevOpsWebhookSecret: SECRET,
      studioUrl: 'https://studio.example',
    });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'unused' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await az?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (reposDir) await rm(reposDir, { recursive: true, force: true });
  });

  it('refuses GitHub without its app, a missing repository, and names Azure DevOps does not allow', async () => {
    const github = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests' });
    assert.equal(github.status, 409);
    assert.equal(error(github).code, 'github_not_configured');
    const spaced = await call('PUT', '/v1/projects/payments/repository', { owner: PROJECT, repo: 'payments-tests' });
    assert.equal(spaced.status, 400, 'a space is only for Azure DevOps');
    const missing = await call('PUT', '/v1/projects/payments/repository', { provider: 'azure-repos', owner: PROJECT, repo: 'nope' });
    assert.equal(missing.status, 409);
    assert.equal(error(missing).code, 'repository_not_found');
    assert.match(error(missing).message, /Azure DevOps has no repository Payments Team\/nope/);
    const nested = await call('PUT', '/v1/projects/payments/repository', { provider: 'azure-repos', owner: 'Payments/qa', repo: 'payments-tests' });
    assert.equal(nested.status, 400);
    assert.match(JSON.stringify(nested.body), /owner is the Azure DevOps project/);
  });

  it('links a repository in a project with a space, keeps it by its id, pulls it and runs its flows', async () => {
    const res = await call('PUT', '/v1/projects/payments/repository', { provider: 'azure-repos', owner: PROJECT, repo: 'payments-tests', path: 'flows' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const linked = res.body as RepositoryView;
    assert.deepEqual({ provider: linked.provider, owner: linked.owner, repo: linked.repo, branch: linked.branch, commit: linked.commit }, {
      provider: 'azure-repos', owner: PROJECT, repo: 'payments-tests', branch: 'main', commit: az.head(FULL, 'main'),
    });
    const run = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true });
    assert.equal((run.body as RunView).status, 'passed', JSON.stringify(run.body));

    const moved = az.commit(FULL, { 'flows/smoke/new.flow.yaml': flow('new', url) });
    assert.equal((await call('POST', '/v1/projects/payments/repository/sync')).status, 200);
    assert.equal((await view()).commit, moved);
  });

  it('refuses service hooks with a wrong password, and ignores other events', async () => {
    const wrong = await send(az.pushEvent(FULL, 'main'), 'not-the-service-hook-secret');
    assert.equal(wrong.status, 401);
    assert.equal(error(wrong).code, 'webhook_refused');
    const other = (await send({ id: 'w-1', eventType: 'workitem.created', resource: {} })).body as WebhookAnswer;
    assert.match(other.message ?? '', /does not act on "workitem.created" events/);
    assert.equal(other.deliveryId, 'w-1', 'the event id is the delivery');
    const push = az.pushEvent(FULL, 'main') as { resource: { repository: Record<string, unknown> } };
    const elsewhere = (await send({ ...push, resource: { ...push.resource, repository: { ...push.resource.repository, name: 'other' } } })).body as WebhookAnswer;
    assert.match(elsewhere.message ?? '', /No project is linked to Payments Team\/other/);
  });

  it('runs the chosen tests on a pull request, reports statuses on the commit and the pull request, then pulls on a push', async () => {
    assert.equal((await call('PUT', '/v1/projects/payments/repository/checks', { paths: ['smoke'] })).status, 200);
    az.commit(FULL, { 'flows/smoke/status.flow.yaml': flow('status', url, 500) }, { branch: 'feature/break' });
    az.openPullRequest(FULL, { source: 'feature/break', title: 'Break the status check', author: 'Amina Diallo' });
    const sha = az.head(FULL, 'feature/break');

    const res = await send(az.pullRequestEvent(FULL, 1, 'git.pullrequest.created'));
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual((res.body as WebhookAnswer).results, [{ project: 'payments', action: 'run' }]);
    const statuses = await statusesOf(sha, 2);
    assert.deepEqual(statuses.map((s) => [s.state, s.context]), [['pending', 'chainwright/payments'], ['failed', 'chainwright/payments']]);
    assert.match(statuses[1]?.description ?? '', /failed/);
    assert.match(statuses[1]?.targetUrl ?? '', /^https:\/\/studio\.example\/projects\/payments\/runs\//);
    // The pull request's copy is set just after the commit's.
    for (const until = Date.now() + 10_000; az.pullRequestStatuses(FULL, 1).length < 2 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(az.pullRequestStatuses(FULL, 1).map((s) => s.state), ['pending', 'failed'], 'a branch policy can require the pull request status');
    const runs = async () => ((await call('GET', '/v1/projects/payments/runs')).body as { runs: RunView[] }).runs.filter((r) => r.trigger === 'pull_request');
    const [first] = await runs();
    assert.equal(first?.createdBy, 'azure-repos:Amina Diallo');
    assert.deepEqual({ provider: first?.pullRequest?.provider, commit: first?.pullRequest?.commit, url: first?.pullRequest?.url }, {
      provider: 'azure-repos', commit: sha, url: `${az.url}/Payments%20Team/_git/payments-tests/pullrequest/1`,
    });

    // Azure DevOps sends "updated" for reviewers or a new title too; the same commit runs once.
    const retitled = await send(az.pullRequestEvent(FULL, 1, 'git.pullrequest.updated'));
    assert.equal(retitled.status, 202);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal((await runs()).length, 1);
    const merged = (await send(az.pullRequestEvent(FULL, 1, 'git.pullrequest.merged'))).body as WebhookAnswer;
    assert.equal(merged.results[0]?.action, 'ignore');
    const fork = (await send(az.pullRequestEvent(FULL, 1, 'git.pullrequest.created', { fork: 'Mallory/payments-tests' }))).body as WebhookAnswer;
    assert.match(fork.results[0]?.reason ?? '', /fork Mallory\/payments-tests/);

    const moved = az.commit(FULL, { 'flows/smoke/later.flow.yaml': flow('later', url) });
    const push = (await send(az.pushEvent(FULL, 'main'))).body as WebhookAnswer;
    assert.deepEqual(push.results, [{ project: 'payments', action: 'pull' }]);
    const until = Date.now() + 15_000;
    while ((await view()).commit !== moved) {
      if (Date.now() > until) assert.fail('the push did not pull the branch');
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  it('saves a change as a tagged pull request, and refuses one based on an older version', async () => {
    const file = 'smoke/status.flow.yaml';
    const loaded = (await call('GET', `/v1/projects/payments/flows/source?file=${file}`)).body as FlowSource;
    const res = await call('PUT', '/v1/projects/payments/flows/source', { file, content: flow('status', url, 201), hash: loaded.hash, ai: { model: 'claude-opus-5-5', steps: ['ping'] } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = res.body as PullRequestSave;
    assert.equal(saved.pullRequest.url, `${az.url}/Payments%20Team/_git/payments-tests/pullrequest/2`);
    assert.deepEqual(saved.pullRequest.labels, ['chainwright', 'ai-authored']);
    assert.equal(az.fileAt(FULL, saved.pullRequest.branch, `flows/${file}`), flow('status', url, 201));
    assert.equal(az.fileAt(FULL, 'main', `flows/${file}`), flow('status', url), 'the project branch is untouched until the pull request is completed');
    const pr = az.pullRequests(FULL).find((p) => p.id === 2);
    assert.deepEqual({ source: pr?.source, target: pr?.target, labels: az.labels(FULL, 2) }, { source: saved.pullRequest.branch, target: 'main', labels: ['chainwright', 'ai-authored'] });

    az.commit(FULL, { [`flows/${file}`]: flow('status', url, 204) }, { branch: saved.pullRequest.branch, message: 'Changed in Azure DevOps' });
    const mine = (await call('GET', `/v1/projects/payments/flows/source?file=${file}&version=mine`)).body as FlowSource;
    const stale = await call('PUT', '/v1/projects/payments/flows/source', { file, content: flow('status', url, 202), hash: loaded.hash });
    assert.equal(stale.status, 409);
    assert.equal(error(stale).code, 'flow_changed');
    const again = await call('PUT', '/v1/projects/payments/flows/source', { file, content: flow('status', url, 202), hash: mine.hash });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal((again.body as PullRequestSave).pullRequest.number, 2);
    assert.equal(az.fileAt(FULL, saved.pullRequest.branch, `flows/${file}`), flow('status', url, 202));
  });

  it('unlinks, turning checks off', async () => {
    assert.equal((await call('DELETE', '/v1/projects/payments/repository')).status, 204);
    const res = await send(az.pushEvent(FULL, 'main'));
    assert.match((res.body as WebhookAnswer).message ?? '', /No project is linked to Payments Team\/payments-tests/);
  });
});
