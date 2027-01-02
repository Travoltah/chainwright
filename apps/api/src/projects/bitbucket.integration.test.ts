/**
 * Projects from Bitbucket Cloud (build plan 24.3b, ADR 0074), against a stand-in Bitbucket and a real Postgres: the
 * whole loop of linking a repository, pulling, running, pull request checks with build statuses (from webhooks that
 * name the commit by its short hash, as Bitbucket's do), pushes, and saves as pull requests. Skipped unless
 * CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeBitbucket, type FakeBitbucket, type FakeBitbucketStatus } from '@chainwright/bitbucket/testing';
import { BITBUCKET_WEBHOOK, signWebhook } from '@chainwright/connector-sdk';
import type { ErrorBody } from '../errors.js';
import type { RunView } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { WebhookAnswer } from './checks.js';
import type { FlowSource } from './flow-file.js';
import type { PullRequestSave } from './flow-pull-requests.js';
import type { RepositoryView } from './repository.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SECRET = 'bitbucket-webhook-secret-for-tests';
const FULL = 'acme/payments-tests';

const flow = (id: string, url: string, status = 200) =>
  `flow: ${id}\nid: bb.${id}\nsteps:\n  - id: ping\n    name: The system answers\n    channel: api\n    request: { url: "${url}/ping" }\n    assert: { status: ${status} }\n`;

describe('projects from Bitbucket (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let bb: FakeBitbucket;
  let target: Server;
  let url = '';
  let reposDir = '';
  let delivery = 0;

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;

  /** Sends a webhook the way Bitbucket does: signed with the secret, the event in X-Event-Key. */
  const send = async (event: string, body: unknown, secret = SECRET) => {
    const raw = JSON.stringify(body);
    const res = await fetch(`${api.base}/v1/webhooks/bitbucket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-event-key': event, 'x-request-uuid': `uuid-${++delivery}`, 'x-hub-signature': signWebhook(BITBUCKET_WEBHOOK, secret, raw) },
      body: raw,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as unknown };
  };

  /** Waits until the commit has `count` statuses, the last not pending. */
  const statusesOf = async (sha: string, count: number): Promise<FakeBitbucketStatus[]> => {
    const until = Date.now() + 30_000;
    for (;;) {
      const list = bb.statuses(FULL, sha);
      if (list.length >= count && list.at(-1)?.state !== 'INPROGRESS') return list;
      if (Date.now() > until) assert.fail(`Commit ${sha.slice(0, 8)} has statuses ${JSON.stringify(list)}; expected ${count}. Calls: ${bb.calls.slice(-10).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const view = async () => (await call('GET', '/v1/projects/payments/repository')).body as RepositoryView;

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/ping' ? 200 : 404, { 'content-type': 'application/json' }).end('{"ok":true}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    bb = await startFakeBitbucket();
    bb.addRepository(FULL, { 'flows/smoke/status.flow.yaml': flow('status', url), 'README.md': '# tests\n' });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-repos-bitbucket-'));
    api = await startTestApi({
      bootstrapToken: OWNER,
      reposDir,
      bitbucket: { apiUrl: bb.apiUrl, gitUrl: bb.gitUrl, token: bb.token },
      bitbucketWebhookSecret: SECRET,
      studioUrl: 'https://studio.example',
    });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'unused' })).status, 201);
  });

  after(async () => {
    await api?.close();
    await bb?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (reposDir) await rm(reposDir, { recursive: true, force: true });
  });

  it('refuses GitHub without its app, a missing Bitbucket repository, and subgroups on Bitbucket', async () => {
    const github = await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests' });
    assert.equal(github.status, 409);
    assert.equal(error(github).code, 'github_not_configured');
    const missing = await call('PUT', '/v1/projects/payments/repository', { provider: 'bitbucket', owner: 'acme', repo: 'nope' });
    assert.equal(missing.status, 409);
    assert.equal(error(missing).code, 'repository_not_found');
    assert.match(error(missing).message, /Bitbucket has no repository acme\/nope/);
    const nested = await call('PUT', '/v1/projects/payments/repository', { provider: 'bitbucket', owner: 'acme/qa', repo: 'payments-tests' });
    assert.equal(nested.status, 400);
    assert.match(JSON.stringify(nested.body), /only GitLab groups have subgroups/);
  });

  it('links a repository, keeps it by its UUID, pulls it and runs its flows', async () => {
    const res = await call('PUT', '/v1/projects/payments/repository', { provider: 'bitbucket', owner: 'acme', repo: 'payments-tests', path: 'flows' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const linked = res.body as RepositoryView;
    assert.deepEqual({ provider: linked.provider, owner: linked.owner, repo: linked.repo, branch: linked.branch, commit: linked.commit }, {
      provider: 'bitbucket', owner: 'acme', repo: 'payments-tests', branch: 'main', commit: bb.head(FULL, 'main'),
    });
    const run = await call('POST', '/v1/projects/payments/runs', { paths: ['smoke'], wait: true });
    assert.equal((run.body as RunView).status, 'passed', JSON.stringify(run.body));

    const moved = bb.commit(FULL, { 'flows/smoke/new.flow.yaml': flow('new', url) });
    assert.equal((await call('POST', '/v1/projects/payments/repository/sync')).status, 200);
    assert.equal((await view()).commit, moved);
  });

  it('refuses webhooks with a wrong signature, and ignores other events', async () => {
    const wrong = await send('repo:push', bb.pushEvent(FULL, 'main'), 'not-the-webhook-secret');
    assert.equal(wrong.status, 401);
    assert.equal(error(wrong).code, 'webhook_refused');
    const other = (await send('issue:created', { repository: { full_name: FULL } })).body as WebhookAnswer;
    assert.match(other.message ?? '', /does not act on "issue:created" events/);
    const elsewhere = (await send('repo:push', { ...bb.pushEvent(FULL, 'main'), repository: { full_name: 'acme/other' } })).body as WebhookAnswer;
    assert.match(elsewhere.message ?? '', /No project is linked to acme\/other/);
  });

  it('runs the chosen tests on a pull request named by a short hash, reports build statuses, then pulls on a push', async () => {
    assert.equal((await call('PUT', '/v1/projects/payments/repository/checks', { paths: ['smoke'] })).status, 200);
    bb.commit(FULL, { 'flows/smoke/status.flow.yaml': flow('status', url, 500) }, { branch: 'feature/break' });
    bb.openPullRequest(FULL, { source: 'feature/break', title: 'Break the status check', author: 'amina' });
    const sha = bb.head(FULL, 'feature/break');

    const res = await send('pullrequest:created', bb.pullRequestEvent(FULL, 1, 'pullrequest:created', { shortHash: true }));
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual((res.body as WebhookAnswer).results, [{ project: 'payments', action: 'run' }]);
    const statuses = await statusesOf(sha, 2);
    assert.deepEqual(statuses.map((s) => [s.state, s.key, s.name]), [['INPROGRESS', 'chainwright/payments', 'chainwright/payments'], ['FAILED', 'chainwright/payments', 'chainwright/payments']]);
    assert.match(statuses[1]?.description ?? '', /failed/);
    assert.match(statuses[1]?.url ?? '', /^https:\/\/studio\.example\/projects\/payments\/runs\//);
    const runs = async () => ((await call('GET', '/v1/projects/payments/runs')).body as { runs: RunView[] }).runs.filter((r) => r.trigger === 'pull_request');
    const [first] = await runs();
    assert.equal(first?.createdBy, 'bitbucket:amina');
    assert.deepEqual({ provider: first?.pullRequest?.provider, commit: first?.pullRequest?.commit }, { provider: 'bitbucket', commit: sha }, 'the run has the full commit, found from the short hash');

    // Bitbucket sends "updated" for a new title too; the same commit runs once.
    const retitled = await send('pullrequest:updated', bb.pullRequestEvent(FULL, 1, 'pullrequest:updated', { shortHash: true }));
    assert.equal(retitled.status, 202);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal((await runs()).length, 1);
    const approved = (await send('pullrequest:approved', bb.pullRequestEvent(FULL, 1, 'pullrequest:approved'))).body as WebhookAnswer;
    assert.equal(approved.results[0]?.action, 'ignore');
    const fork = (await send('pullrequest:created', bb.pullRequestEvent(FULL, 1, 'pullrequest:created', { fork: 'mallory/payments-tests' }))).body as WebhookAnswer;
    assert.match(fork.results[0]?.reason ?? '', /fork mallory\/payments-tests/);

    const moved = bb.commit(FULL, { 'flows/smoke/later.flow.yaml': flow('later', url) });
    const push = (await send('repo:push', bb.pushEvent(FULL, 'main'))).body as WebhookAnswer;
    assert.deepEqual(push.results, [{ project: 'payments', action: 'pull' }]);
    const until = Date.now() + 15_000;
    while ((await view()).commit !== moved) {
      if (Date.now() > until) assert.fail('the push did not pull the branch');
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  it('saves a change as a labelled pull request, and refuses one based on an older version', async () => {
    const file = 'smoke/status.flow.yaml';
    const loaded = (await call('GET', `/v1/projects/payments/flows/source?file=${file}`)).body as FlowSource;
    const res = await call('PUT', '/v1/projects/payments/flows/source', { file, content: flow('status', url, 201), hash: loaded.hash, ai: { model: 'claude-opus-5-5', steps: ['ping'] } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = res.body as PullRequestSave;
    assert.equal(saved.pullRequest.url, `https://bitbucket.example/${FULL}/pull-requests/2`);
    assert.deepEqual(saved.pullRequest.labels, ['chainwright', 'ai-authored']);
    assert.equal(bb.fileAt(FULL, saved.pullRequest.branch, `flows/${file}`), flow('status', url, 201));
    assert.equal(bb.fileAt(FULL, 'main', `flows/${file}`), flow('status', url), 'the project branch is untouched until the pull request is merged');
    const pr = bb.pullRequests(FULL).find((p) => p.id === 2);
    assert.deepEqual({ source: pr?.source, target: pr?.target, labels: bb.labels(FULL, 2) }, { source: saved.pullRequest.branch, target: 'main', labels: ['chainwright', 'ai-authored'] });
    assert.match(pr?.description ?? '', /\n\nLabels: chainwright, ai-authored$/, 'Bitbucket has no labels, so they are a line of the description');

    bb.commit(FULL, { [`flows/${file}`]: flow('status', url, 204) }, { branch: saved.pullRequest.branch, message: 'Changed on Bitbucket' });
    const mine = (await call('GET', `/v1/projects/payments/flows/source?file=${file}&version=mine`)).body as FlowSource;
    const stale = await call('PUT', '/v1/projects/payments/flows/source', { file, content: flow('status', url, 202), hash: loaded.hash });
    assert.equal(stale.status, 409);
    assert.equal(error(stale).code, 'flow_changed');
    const again = await call('PUT', '/v1/projects/payments/flows/source', { file, content: flow('status', url, 202), hash: mine.hash });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal((again.body as PullRequestSave).pullRequest.number, 2);
    assert.equal(bb.fileAt(FULL, saved.pullRequest.branch, `flows/${file}`), flow('status', url, 202));
  });

  it('unlinks, turning checks off', async () => {
    assert.equal((await call('DELETE', '/v1/projects/payments/repository')).status, 204);
    const res = await send('repo:push', bb.pushEvent(FULL, 'main'));
    assert.match((res.body as WebhookAnswer).message ?? '', /No project is linked to acme\/payments-tests/);
  });
});
