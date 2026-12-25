/**
 * Studio saves as pull requests (build plan slice 5.3, ADR 0031), against the stand-in GitHub and a real Postgres.
 * Skipped unless CW_TEST_PG_HOST is set.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeGitHub, type FakeGitHub } from '@chainwright/github/testing';
import type { ErrorBody } from '../errors.js';
import { pgSkip, startTestApi, type TestApi } from '../test-support.js';
import type { FlowSource } from './flow-file.js';
import type { PullRequestSave, PullRequestView } from './flow-pull-requests.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const REPO = 'acme/tests';
const flow = (name: string, extra = '') => `flow: ${name}\nid: pay.${name.toLowerCase().replace(/\W+/g, '-')}\nsteps:\n  - id: ping\n    channel: api\n    request: { url: "http://127.0.0.1:1/${extra}" }\n`;

describe('studio saves as pull requests (integration)', { skip: pgSkip }, () => {
  let api: TestApi;
  let gh: FakeGitHub;
  let reposDir = '';
  let author = '';
  let firstBranch = '';

  const call = (method: string, path: string, body?: unknown, token = OWNER) => api.call(method, path, { token, ...(body === undefined ? {} : { body }) });
  const error = (res: { body: unknown }) => (res.body as ErrorBody).error;
  const source = async (version?: 'mine', token = OWNER) =>
    (await call('GET', `/v1/projects/payments/flows/source?file=pay.flow.yaml${version ? '&version=mine' : ''}`, undefined, token)).body as FlowSource & { pullRequest?: PullRequestView | null };
  const save = (body: Record<string, unknown>, token = OWNER) => call('PUT', '/v1/projects/payments/flows/source', { file: 'pay.flow.yaml', ...body }, token);

  before(async () => {
    gh = await startFakeGitHub();
    gh.addRepo(REPO, { installationId: '9' }, { 'flows/pay.flow.yaml': flow('Pay'), 'README.md': '# tests\n' });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-pr-it-'));
    api = await startTestApi({ bootstrapToken: OWNER, reposDir, github: { appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl } });
    assert.equal((await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'payments' })).status, 201);
    assert.equal((await call('PUT', '/v1/projects/payments/repository', { owner: 'acme', repo: 'tests', path: 'flows' })).status, 200);
    author = ((await call('POST', '/v1/tokens', { name: 'Ann Author', role: 'author' })).body as { token: string }).token;
  });

  after(async () => {
    await api?.close();
    await gh?.close();
    if (reposDir) await rm(reposDir, { recursive: true, force: true });
  });

  it('commits a save to a new branch and opens a pull request labelled for the AI Author', async () => {
    const loaded = await source();
    const res = await save({ content: flow('Pay', 'v2'), hash: loaded.hash, ai: { model: 'nvidia-nemotron-3.5-super', steps: ['ping'] } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = res.body as PullRequestSave;
    assert.equal(saved.file, 'pay.flow.yaml');
    assert.match(saved.commit, /^[0-9a-f]{40}$/);
    assert.equal(saved.pullRequest.number, 1);
    assert.equal(saved.pullRequest.opened, true);
    assert.equal(saved.pullRequest.base, 'main');
    assert.equal(saved.pullRequest.url, 'https://github.example/acme/tests/pull/1');
    assert.match(saved.pullRequest.branch, /^chainwright\/bootstrap\/pay-[0-9a-f]{4}$/);
    assert.deepEqual(saved.pullRequest.labels, ['chainwright', 'ai-authored']);
    firstBranch = saved.pullRequest.branch;

    assert.equal(gh.fileAt(REPO, firstBranch, 'flows/pay.flow.yaml'), flow('Pay', 'v2'));
    assert.equal(gh.fileAt(REPO, 'main', 'flows/pay.flow.yaml'), flow('Pay'), 'the project branch is untouched until the PR is merged');
    const [pr] = gh.pulls(REPO);
    assert.equal(pr?.title, 'Update test: Pay');
    assert.match(pr?.body ?? '', /AI Author \(nvidia-nemotron-3\.5-super\) wrote these steps: ping/);
    assert.match(gh.log(REPO, firstBranch)[0] ?? '', /^Update flows\/pay\.flow\.yaml$/);
    assert.equal((await source()).content, flow('Pay'), 'the project still reads the synced commit');
  });

  it("loads the person's open version with version=mine, and others still see the project's", async () => {
    const mine = await source('mine');
    assert.equal(mine.content, flow('Pay', 'v2'));
    assert.deepEqual(mine.pullRequest, { number: 1, url: 'https://github.example/acme/tests/pull/1', branch: firstBranch, base: 'main' });
    const theirs = await source('mine', author);
    assert.equal(theirs.content, flow('Pay'));
    assert.equal(theirs.pullRequest, null);
  });

  it('adds a later save to the same pull request, and refuses one based on an older version', async () => {
    const stale = await save({ content: flow('Pay', 'v3'), hash: (await source()).hash });
    assert.equal(stale.status, 409);
    assert.equal(error(stale).code, 'flow_changed');
    assert.match(error(stale).message, /open pull request #1 has a newer version/);

    const res = await save({ content: flow('Pay', 'v3'), hash: (await source('mine')).hash });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const saved = res.body as PullRequestSave;
    assert.equal(saved.pullRequest.number, 1);
    assert.equal(saved.pullRequest.opened, false);
    assert.equal(saved.pullRequest.branch, firstBranch);
    assert.deepEqual(saved.pullRequest.labels, []);
    assert.equal(gh.pulls(REPO).length, 1);
    assert.equal(gh.log(REPO, firstBranch).length, 3, 'two commits on top of the first one');
    assert.equal(gh.fileAt(REPO, firstBranch, 'flows/pay.flow.yaml'), flow('Pay', 'v3'));
  });

  it('refuses a save when the file changed on GitHub meanwhile', async () => {
    const loaded = await source(undefined, author);
    gh.commit(REPO, { 'flows/pay.flow.yaml': flow('Pay', 'someone-else') });
    const res = await save({ content: flow('Pay', 'ann'), hash: loaded.hash }, author);
    assert.equal(res.status, 409);
    assert.equal(error(res).code, 'flow_changed');
    assert.match(error(res).message, /changed pay\.flow\.yaml on GitHub.*Pull now/);
    assert.equal(gh.pulls(REPO).length, 1, 'no pull request was opened');
  });

  it('opens a new pull request once the earlier one is merged', async () => {
    gh.closePull(REPO, 1, { merged: true });
    assert.equal((await call('POST', '/v1/projects/payments/repository/sync')).status, 200);
    const res = await save({ content: flow('Pay', 'v4'), hash: (await source('mine')).hash });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = res.body as PullRequestSave;
    assert.equal(saved.pullRequest.number, 2);
    assert.notEqual(saved.pullRequest.branch, firstBranch);
    assert.deepEqual(saved.pullRequest.labels, ['chainwright']);
    assert.equal(gh.pulls(REPO)[1]?.labels.includes('ai-authored'), false);
  });

  it('adds a new test as a pull request, and refuses a name that is taken or a flow with errors', async () => {
    const taken = await save({ content: flow('Pay'), hash: null }, author);
    assert.equal(taken.status, 409);
    assert.equal(error(taken).code, 'flow_exists');

    const res = await call('PUT', '/v1/projects/payments/flows/source', { file: 'smoke/new.flow.yaml', content: flow('New one'), hash: null }, author);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = res.body as PullRequestSave;
    assert.match(saved.pullRequest.branch, /^chainwright\/token-[0-9a-f]{8}\/smoke-new-[0-9a-f]{4}$/);
    assert.equal(gh.fileAt(REPO, saved.pullRequest.branch, 'flows/smoke/new.flow.yaml'), flow('New one'));
    assert.equal(gh.pulls(REPO).at(-1)?.title, 'Add test: New one');

    const mine = (await call('GET', '/v1/projects/payments/flows/source?file=smoke/new.flow.yaml&version=mine', undefined, author)).body as FlowSource & { pullRequest: PullRequestView };
    assert.equal(mine.content, flow('New one'), 'a new file is read from the pull request before it is merged');
    assert.equal(mine.pullRequest.branch, saved.pullRequest.branch);

    const broken = await save({ content: 'flow: Broken\nsteps: 3\n', hash: null }, author);
    assert.equal(broken.status, 400);
    assert.equal(error(broken).code, 'invalid_flow');
  });

  it('accepts a proposed fix as a pull request that changes only that target (12.4b)', async () => {
    const web = 'flow: Sign in\nid: pay.sign-in\nsteps:\n  - id: open\n    channel: web\n    actions:\n      - goto: /page # the start page\n      - click: { role: button, name: Log in }\n';
    gh.commit(REPO, { 'flows/sign-in.flow.yaml': web });
    assert.equal((await call('POST', '/v1/projects/payments/repository/sync')).status, 200);
    const project = await api.db.selectFrom('projects').select('id').where('slug', '=', 'payments').executeTakeFirstOrThrow();
    const target = { role: 'button', name: 'Sign in' };
    const { id } = await api.db
      .insertInto('heal_proposals')
      .values({
        project_id: project.id,
        flow_file: 'sign-in.flow.yaml',
        step_id: 'open',
        action_index: 1,
        from_target: JSON.stringify({ role: 'button', name: 'Log in' }),
        to_target: JSON.stringify(target),
        to_key: JSON.stringify(target),
        description: 'button "Sign in"',
        score: 0.86,
        evidence: JSON.stringify([]),
        best: JSON.stringify([]),
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const res = await call('POST', `/v1/projects/payments/heal-proposals/${id}/accept`, undefined, author);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const accepted = res.body as { proposal: { status: string }; change: { file: string; commit: string | null; pullRequest: (PullRequestView & { opened: boolean }) | null } };
    assert.equal(accepted.proposal.status, 'accepted');
    assert.equal(accepted.change.file, 'sign-in.flow.yaml');
    assert.match(accepted.change.commit ?? '', /^[0-9a-f]{40}$/);
    assert.equal(accepted.change.pullRequest?.opened, true);
    const branch = accepted.change.pullRequest?.branch ?? '';
    assert.match(branch, /^chainwright\/token-[0-9a-f]{8}\/sign-in-[0-9a-f]{4}$/);
    assert.equal(gh.fileAt(REPO, branch, 'flows/sign-in.flow.yaml'), web.replace('name: Log in', 'name: Sign in'), 'only the target changed, the comment stayed');
    assert.equal(gh.fileAt(REPO, 'main', 'flows/sign-in.flow.yaml'), web, 'the project branch is untouched until the PR is merged');
    assert.equal(gh.pulls(REPO).at(-1)?.title, 'Update test: Sign in');
    const audit = await api.db.selectFrom('audit_log').select(['action', 'details']).where('action', '=', 'heal.accept').executeTakeFirstOrThrow();
    assert.equal((audit.details as { pullRequest?: number }).pullRequest, accepted.change.pullRequest?.number);

    const again = await call('POST', `/v1/projects/payments/heal-proposals/${id}/accept`, undefined, author);
    assert.equal(again.status, 409);
    assert.equal(error(again).code, 'proposal_decided');
  });
});
