/**
 * Pull request checks (build plan slice 5.4, ADR 0032), against a stand-in GitHub and a real Postgres: signed
 * webhooks, runs from the pull request's own commit, commit statuses through the outbox, repeated deliveries, forks
 * and pushes. Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { GITHUB_WEBHOOK, signWebhook } from '@chainwright/connector-sdk';
import { startFakeGitHub, type FakeGitHub, type FakeStatus } from '@chainwright/github/testing';
import type { ErrorBody } from '../errors.js';
import type { RunView } from '../runs/runs.controller.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { WebhookAnswer } from './checks.js';
import type { RepositoryView } from './repository.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const SECRET = 'webhook-secret-for-tests-only';
const REPO = 'acme/payments-tests';

const flow = (id: string, url: string, status = 200) =>
  `flow: ${id}\nid: pr.${id}\nsteps:\n  - id: ping\n    name: The system answers\n    channel: api\n    request: { url: "${url}/ping" }\n    assert: { status: ${status} }\n`;

describe('pull request checks (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let gh: FakeGitHub;
  let target: Server;
  let url = '';
  let reposDir = '';
  let delivery = 0;

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;

  /** Sends a webhook the way GitHub does: the exact bytes, signed. */
  const send = async (event: string, body: unknown, options: { secret?: string; id?: string; raw?: string; contentType?: string } = {}) => {
    const raw = options.raw ?? JSON.stringify(body);
    const res = await fetch(`${api.base}/v1/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': options.contentType ?? 'application/json',
        'x-github-event': event,
        'x-github-delivery': options.id ?? `delivery-${++delivery}`,
        'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, options.secret ?? SECRET, raw),
      },
      body: raw,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as unknown };
  };

  /** Waits until the commit has `count` statuses, the last not pending. */
  const statusesOf = async (sha: string, count: number): Promise<FakeStatus[]> => {
    const until = Date.now() + 30_000;
    for (;;) {
      const list = gh.statuses(REPO, sha);
      if (list.length >= count && list.at(-1)?.state !== 'pending') return list;
      if (Date.now() > until) assert.fail(`Commit ${sha.slice(0, 7)} has statuses ${JSON.stringify(list)}; expected ${count}. Calls: ${gh.calls.slice(-10).join(', ')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const prRuns = async (): Promise<RunView[]> => ((await call('GET', '/v1/projects/payments/runs')).body as { runs: RunView[] }).runs.filter((r) => r.trigger === 'pull_request');

  before(async () => {
    target = createServer((req, res) => res.writeHead(req.url === '/ping' ? 200 : 404, { 'content-type': 'application/json' }).end('{"ok":true}'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(target.address() as { port: number }).port}`;

    gh = await startFakeGitHub();
    gh.addRepo(REPO, { installationId: '9001' }, { 'flows/smoke/status.flow.yaml': flow('status', url), 'flows/slow/report.flow.yaml': flow('report', url) });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-repos-checks-'));
    api = await startTestApi({
      bootstrapToken: OWNER,
      reposDir,
      github: { appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl },
      githubWebhookSecret: SECRET,
      studioUrl: 'https://studio.example',
    });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'unused' })).status, 201);
    assert.equal((await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests', path: 'flows' })).status, 200);
    assert.equal((await call('PUT', '/v1/projects/payments/environments/staging', { env: {} })).status, 201);
  });

  after(async () => {
    await api?.close();
    await gh?.close();
    await new Promise<void>((r) => (target ? target.close(() => r()) : r()));
    if (reposDir) await rm(reposDir, { recursive: true, force: true });
  });

  it('refuses webhooks with a wrong or missing signature, and answers a ping', async () => {
    const wrong = await send('ping', { zen: 'hi' }, { secret: 'not-the-secret-at-all' });
    assert.equal(wrong.status, 401);
    assert.equal(error(wrong).code, 'webhook_refused');
    const unsigned = await fetch(`${api.base}/v1/webhooks/github`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'ping' }, body: '{}' });
    assert.equal(unsigned.status, 401);
    const form = await send('ping', undefined, { raw: 'payload=%7B%7D', contentType: 'application/x-www-form-urlencoded' });
    assert.equal(form.status, 400);
    assert.match(error(form).message, /application\/json/);

    const ping = await send('ping', { zen: 'hi', hook_id: 1 }, { id: 'ping-1' });
    assert.equal(ping.status, 202);
    assert.deepEqual(ping.body, { event: 'ping', deliveryId: 'ping-1', message: 'Chainwright received the ping; webhooks from this app are set up.', results: [] });
    const other = (await send('issues', { repository: { full_name: REPO } })).body as WebhookAnswer;
    assert.match(other.message ?? '', /does not act on "issues" events/);
  });

  it('ignores pull requests until checks are chosen; choosing them is for Admins and is checked', async () => {
    gh.commit(REPO, { 'flows/smoke/status.flow.yaml': flow('status', url, 500) }, { branch: 'feature/break' });
    gh.openPull(REPO, { head: 'feature/break', title: 'Break the status check', author: 'amina' });
    const off = (await send('pull_request', gh.pullRequestEvent(REPO, 1))).body as WebhookAnswer;
    assert.equal(off.results[0]?.action, 'ignore');
    assert.match(off.results[0]?.reason ?? '', /Pull request checks are off/);

    const runner = ((await call('POST', '/v1/tokens', { name: 'ci', role: 'runner' })).body as { token: string }).token;
    assert.equal((await call('PUT', '/v1/projects/payments/repository/checks', { paths: ['smoke'] }, runner)).status, 403);
    const env = await call('PUT', '/v1/projects/payments/repository/checks', { paths: ['smoke'], environment: 'nope' });
    assert.equal(env.status, 404);
    const none = await call('PUT', '/v1/projects/payments/repository/checks', { paths: ['missing'] });
    assert.equal(none.status, 400);

    const set = await call('PUT', '/v1/projects/payments/repository/checks', { paths: ['smoke'], environment: 'staging' });
    assert.equal(set.status, 200);
    assert.deepEqual((set.body as RepositoryView).checks, { environment: 'staging', paths: ['smoke'], tags: [], excludeTags: [], failFast: false, parallelFlows: 1 });
    assert.deepEqual(((await call('GET', '/v1/projects/payments/repository')).body as RepositoryView).checks, (set.body as RepositoryView).checks);
  });

  it('runs the chosen tests from the pull request commit and reports pending, then the failure', async () => {
    const sha = gh.head(REPO, 'feature/break');
    const res = await send('pull_request', gh.pullRequestEvent(REPO, 1, 'opened'), { id: 'pr-1-opened' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, { event: 'pull_request', deliveryId: 'pr-1-opened', results: [{ project: 'payments', action: 'run' }] });

    const statuses = await statusesOf(sha, 2);
    assert.deepEqual(statuses.map((s) => [s.state, s.context]), [['pending', 'chainwright/payments'], ['failure', 'chainwright/payments']]);
    assert.equal(statuses[0]?.description, 'Running 1 test with staging.');
    assert.equal(statuses[1]?.description, '1 of 1 test failed.');
    const [run] = await prRuns();
    assert.ok(run);
    assert.equal(statuses[1]?.target_url, `https://studio.example/projects/payments/runs/${run.id}`);
    assert.equal(run.status, 'failed', 'the run used the pull request version of the flow, which expects 500');
    assert.equal(run.environment, 'staging');
    assert.equal(run.createdBy, 'github:amina');
    assert.deepEqual(run.pullRequest, { provider: 'github', repository: REPO, number: 1, title: 'Break the status check', url: `https://github.example/${REPO}/pull/1`, commit: sha, author: 'amina' });
    assert.deepEqual(run.selection['paths'], ['smoke']);
    assert.equal(((await call('GET', '/v1/projects/payments/repository')).body as RepositoryView).commit, gh.head(REPO, 'main'), 'the project still runs main');
  });

  it('starts no second run for the same commit when GitHub delivers again', async () => {
    const sha = gh.head(REPO, 'feature/break');
    const again = await send('pull_request', gh.pullRequestEvent(REPO, 1, 'reopened'), { id: 'pr-1-again' });
    assert.equal(again.status, 202);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal((await prRuns()).length, 1);
    assert.equal(gh.statuses(REPO, sha).length, 2);
  });

  it('runs again on new commits, and reports success when the tests pass', async () => {
    const fixed = gh.commit(REPO, { 'flows/smoke/status.flow.yaml': flow('status', url, 200) }, { branch: 'feature/break', message: 'Fix the check' });
    const res = (await send('pull_request', gh.pullRequestEvent(REPO, 1, 'synchronize'))).body as WebhookAnswer;
    assert.equal(res.results[0]?.action, 'run');
    const statuses = await statusesOf(fixed, 2);
    assert.deepEqual(statuses.map((s) => [s.state, s.description]), [['pending', 'Running 1 test with staging.'], ['success', 'The test passed.']]);
    assert.equal((await prRuns()).length, 2);
  });

  it('reports an error status when the chosen tests cannot run from the pull request', async () => {
    const gone = gh.commit(REPO, { 'flows/smoke/status.flow.yaml': null }, { branch: 'feature/remove' });
    gh.openPull(REPO, { head: 'feature/remove', title: 'Remove smoke' });
    assert.equal(((await send('pull_request', gh.pullRequestEvent(REPO, 2))).body as WebhookAnswer).results[0]?.action, 'run');
    const [status] = await statusesOf(gone, 1);
    assert.equal(status?.state, 'error');
    assert.match(status?.description ?? '', /^The tests could not start: /);
    assert.equal((await prRuns()).length, 2, 'no run was stored');
  });

  it('ignores pull requests from forks and into other branches, and pulls the branch on a push', async () => {
    gh.commit(REPO, { 'flows/smoke/x.flow.yaml': flow('x', url) }, { branch: 'feature/fork' });
    gh.openPull(REPO, { head: 'feature/fork' });
    const fork = (await send('pull_request', gh.pullRequestEvent(REPO, 3, 'opened', { fork: 'mallory/payments-tests' }))).body as WebhookAnswer;
    assert.equal(fork.results[0]?.action, 'ignore');
    assert.match(fork.results[0]?.reason ?? '', /fork mallory\/payments-tests/);
    gh.commit(REPO, {}, { branch: 'release' });
    gh.openPull(REPO, { head: 'feature/fork', base: 'release' });
    assert.match(((await send('pull_request', gh.pullRequestEvent(REPO, 4))).body as WebhookAnswer).results[0]?.reason ?? '', /into release/);
    assert.match(((await send('pull_request', { action: 'opened', repository: { full_name: 'acme/other' } })).body as WebhookAnswer).message ?? '', /No project is linked to acme\/other/);
    assert.equal(gh.statuses(REPO, gh.head(REPO, 'feature/fork')).length, 0);

    const moved = gh.commit(REPO, { 'flows/smoke/new.flow.yaml': flow('new', url) });
    const push = (await send('push', gh.pushEvent(REPO, 'main'))).body as WebhookAnswer;
    assert.deepEqual(push.results, [{ project: 'payments', action: 'pull' }]);
    const until = Date.now() + 15_000;
    while (((await call('GET', '/v1/projects/payments/repository')).body as RepositoryView).commit !== moved) {
      if (Date.now() > until) assert.fail('the push did not pull the branch');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(((await send('push', gh.pushEvent(REPO, 'release'))).body as WebhookAnswer).results[0]?.action, 'ignore');
  });

  it('turns checks off, and unlinking turns them off too', async () => {
    assert.equal((await call('DELETE', '/v1/projects/payments/repository/checks')).status, 204);
    assert.equal(((await call('GET', '/v1/projects/payments/repository')).body as RepositoryView).checks, null);
    assert.equal((await call('PUT', '/v1/projects/payments/repository/checks', {})).status, 200);
    assert.equal((await call('DELETE', '/v1/projects/payments/repository')).status, 204);
    assert.equal((await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'payments-tests', path: 'flows' })).status, 200);
    assert.equal(((await call('GET', '/v1/projects/payments/repository')).body as RepositoryView).checks, null);
    assert.equal((await call('DELETE', '/v1/projects/payments/repository/checks', undefined)).status, 204);
  });
});

describe('the GitHub webhook without a secret (integration)', { skip: pgSkip }, () => {
  it('explains that the API needs CW_GITHUB_WEBHOOK_SECRET', async () => {
    const gh = await startFakeGitHub();
    const api = await startTestApi({ bootstrapToken: OWNER, github: { appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl } });
    try {
      const res = await fetch(`${api.base}/v1/webhooks/github`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'ping' }, body: '{}' });
      assert.equal(res.status, 503);
      assert.match(((await res.json()) as ErrorBody).error.message, /Set CW_GITHUB_WEBHOOK_SECRET/);
    } finally {
      await api.close();
      await gh.close();
    }
  });
});
