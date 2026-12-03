import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { lstat, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { checkHealth } from '@chainwright/connector-sdk';
import { appJwt, GitHubApp, GitHubError } from './app.js';
import { githubConnector } from './connector.js';
import { GitError, isBranchName, removeProjectRepository, syncRepository } from './mirror.js';
import { startFakeGitHub, type FakeGitHub } from './testing.js';

const FLOW = (name: string) => `id: ${name.toLowerCase().replace(/\W+/g, '-')}\nname: ${name}\nsteps:\n  - id: ping\n    request: { url: "http://localhost/ping" }\n    assert: { status: 200 }\n`;
const PROJECT = '7d1f3c2a-0000-4000-8000-000000000001';

describe('GitHub app sign-in', () => {
  it('signs a JWT GitHub accepts: RS256, issued a minute back, valid for nine minutes', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const now = new Date('2026-12-02T10:00:00Z');
    const jwt = appJwt('123', privateKey, now);
    const [head, body, sig] = jwt.split('.') as [string, string, string];
    assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as { iat: number; exp: number; iss: string };
    assert.equal(claims.iss, '123');
    assert.equal(claims.iat, now.getTime() / 1000 - 60);
    assert.equal(claims.exp - claims.iat, 540);
    assert.ok(verify('sha256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(sig, 'base64url')));
  });

  it('refuses a key that is not a private key, in plain words', () => {
    assert.throws(() => new GitHubApp({ appId: '1', privateKey: 'not a key', apiUrl: 'http://x', gitUrl: 'http://x' }), /private key could not be read/);
  });

  it('explains when GitHub cannot be reached', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const app = new GitHubApp({ appId: '1', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), apiUrl: 'http://127.0.0.1:9', gitUrl: 'http://x' }, async () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(app.app(), (e: unknown) => e instanceof GitHubError && e.code === 'github_unreachable' && e.status === 502 && /could not be reached/.test(e.message));
  });
});

describe('GitHub connector against a stand-in GitHub', () => {
  let gh: FakeGitHub;
  let app: GitHubApp;
  let reposDir: string;
  let first: string;

  before(async () => {
    gh = await startFakeGitHub();
    first = gh.addRepo('acme/payments-tests', { installationId: '77' }, { 'flows/cash-out.flow.yaml': FLOW('Cash out'), 'README.md': '# tests\n' });
    app = new GitHubApp({ appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl });
    reposDir = await mkdtemp(join(tmpdir(), 'cw-repos-'));
  });

  after(async () => {
    await gh?.close();
    await rm(reposDir, { recursive: true, force: true });
  });

  it('finds the installation, the default branch and its head, reusing one installation token', async () => {
    const installation = await app.installationFor('acme', 'payments-tests');
    assert.equal(installation, '77');
    const info = await app.repository('acme', 'payments-tests', installation);
    assert.deepEqual(info, { fullName: 'acme/payments-tests', defaultBranch: 'main', private: true });
    assert.equal(await app.branchHead('acme', 'payments-tests', 'main', installation), first);
    assert.equal(gh.tokens.get('77')?.length, 1, 'the token is reused until it nearly expires');
  });

  it('says what to do when the app is not installed, the branch is missing or the app id is wrong', async () => {
    await assert.rejects(app.installationFor('acme', 'other'), (e: unknown) => e instanceof GitHubError && e.code === 'app_not_installed' && e.status === 409);
    await assert.rejects(app.branchHead('acme', 'payments-tests', 'nope', '77'), (e: unknown) => e instanceof GitHubError && e.code === 'branch_not_found' && /no branch "nope"/.test(e.message));
    const wrong = new GitHubApp({ appId: '1', privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl });
    await assert.rejects(wrong.app(), (e: unknown) => e instanceof GitHubError && e.code === 'app_auth' && /CW_GITHUB_APP_ID/.test(e.message));
  });

  it('reports its health and the head of a branch as a source', async () => {
    const connector = githubConnector(app);
    const ctx = { settings: {}, secret: async () => undefined, log: () => undefined };
    const health = await checkHealth(connector, ctx);
    assert.equal(health.state, 'ok');
    assert.equal(health.message, 'Signed in to GitHub as the app "Chainwright (test)".');
    const items = await connector.sources?.['branch']?.({ owner: 'acme', repo: 'payments-tests', branch: 'main', installationId: '77' }, ctx);
    assert.equal(items?.[0]?.id, first);
  });

  it('checks each commit out into its own folder, keeps the old one, and pulls a new commit', async () => {
    const token = await app.installationToken('77');
    const cloneUrl = app.cloneUrl('acme', 'payments-tests');
    const one = await syncRepository({ reposDir, projectId: PROJECT, cloneUrl, branch: 'main', token });
    assert.equal(one.commit, first);
    assert.equal(one.checkedOut, true);
    assert.equal(await readFile(join(one.folder, 'flows', 'cash-out.flow.yaml'), 'utf8'), FLOW('Cash out'));

    const again = await syncRepository({ reposDir, projectId: PROJECT, cloneUrl, branch: 'main', token });
    assert.deepEqual(again, { ...one, checkedOut: false }, 'nothing new to check out');

    const second = gh.commit('acme/payments-tests', { 'flows/balance.flow.yaml': FLOW('Balance'), 'flows/cash-out.flow.yaml': null });
    const two = await syncRepository({ reposDir, projectId: PROJECT, cloneUrl, branch: 'main', token });
    assert.equal(two.commit, second);
    assert.deepEqual((await readdir(join(two.folder, 'flows'))).sort(), ['balance.flow.yaml']);
    assert.ok(await stat(join(one.folder, 'flows', 'cash-out.flow.yaml')), 'the earlier commit is still readable');
    const mirrorConfig = await readFile(join(reposDir, PROJECT, 'mirror.git', 'config'), 'utf8');
    assert.doesNotMatch(mirrorConfig, /ghs_|extraHeader|Authorization/i, 'the token is never written into the mirror');
  });

  it('keeps the newest three checkouts and removes older ones', async () => {
    const cloneUrl = app.cloneUrl('acme', 'payments-tests');
    for (let i = 0; i < 3; i++) {
      gh.commit('acme/payments-tests', { [`flows/n${i}.flow.yaml`]: FLOW(`N${i}`) });
      await new Promise((r) => setTimeout(r, 20));
      await syncRepository({ reposDir, projectId: PROJECT, cloneUrl, branch: 'main', token: await app.installationToken('77') });
    }
    const left = (await readdir(join(reposDir, PROJECT, 'commits'))).filter((n) => !n.startsWith('.'));
    assert.equal(left.length, 3);
    assert.ok(!left.includes(first), 'the oldest checkout was removed');
  });

  it('syncs another branch, and explains a missing branch', async () => {
    const feature = gh.commit('acme/payments-tests', { 'flows/new.flow.yaml': FLOW('New') }, { branch: 'feature/new-flow' });
    const cloneUrl = app.cloneUrl('acme', 'payments-tests');
    const r = await syncRepository({ reposDir, projectId: 'other-project', cloneUrl, branch: 'feature/new-flow', token: await app.installationToken('77') });
    assert.equal(r.commit, feature);
    await assert.rejects(syncRepository({ reposDir, projectId: 'other-project', cloneUrl, branch: 'gone', token: 'x' }), (e: unknown) => e instanceof GitError && e.code === 'branch_not_found');
    await removeProjectRepository(reposDir, 'other-project');
    assert.equal(await stat(join(reposDir, 'other-project')).catch(() => undefined), undefined);
  });

  it('accepts ordinary branch names only', () => {
    for (const ok of ['main', 'release/2026.12', 'feature/cash_out-v2']) assert.ok(isBranchName(ok), ok);
    for (const bad of ['', '-x', 'a..b', 'a//b', 'ends/', 'a b', 'x;rm', 'refs/../x']) assert.ok(!isBranchName(bad), bad);
  });

  it('writes a symbolic link in the repository as a plain file, so it cannot point outside the checkout', async () => {
    const sha = gh.commitSymlink('acme/payments-tests', 'flows/link.flow.yaml', '../../../../../etc/passwd');
    const r = await syncRepository({ reposDir, projectId: PROJECT, cloneUrl: app.cloneUrl('acme', 'payments-tests'), branch: 'main', token: await app.installationToken('77') });
    assert.equal(r.commit, sha);
    const file = join(r.folder, 'flows', 'link.flow.yaml');
    assert.ok((await lstat(file)).isFile());
    assert.equal(await readFile(file, 'utf8'), '../../../../../etc/passwd');
  });
});

describe('GitHub writes against a stand-in GitHub (branches, files, pull requests)', () => {
  let gh: FakeGitHub;
  let app: GitHubApp;
  let head: string;

  before(async () => {
    gh = await startFakeGitHub();
    head = gh.addRepo('acme/tests', { installationId: '5' }, { 'flows/a.flow.yaml': FLOW('A') });
    app = new GitHubApp({ appId: gh.appId, privateKey: gh.privateKey, apiUrl: gh.apiUrl, gitUrl: gh.gitUrl });
  });

  after(async () => {
    await gh?.close();
  });

  it('reads a file on a branch or commit, and says when it is not there', async () => {
    const file = await app.fileAt('acme', 'tests', 'flows/a.flow.yaml', 'main', '5');
    assert.equal(file?.content, FLOW('A'));
    assert.match(file?.sha ?? '', /^[0-9a-f]{40}$/);
    assert.deepEqual(await app.fileAt('acme', 'tests', 'flows/a.flow.yaml', head, '5'), file);
    assert.equal(await app.fileAt('acme', 'tests', 'flows/none.flow.yaml', 'main', '5'), undefined);
  });

  it('commits to a new branch, opens a labelled pull request, and refuses a change based on an old version', async () => {
    await app.createBranch('acme', 'tests', 'chainwright/alice/a-0001', head, '5');
    const old = await app.fileAt('acme', 'tests', 'flows/a.flow.yaml', 'chainwright/alice/a-0001', '5');
    const commit = await app.putFile('acme', 'tests', { path: 'flows/a.flow.yaml', branch: 'chainwright/alice/a-0001', content: FLOW('A2'), message: 'Update a', sha: old?.sha ?? '' }, '5');
    assert.match(commit, /^[0-9a-f]{40}$/);
    assert.equal(gh.fileAt('acme/tests', 'chainwright/alice/a-0001', 'flows/a.flow.yaml'), FLOW('A2'));
    assert.equal(gh.fileAt('acme/tests', 'main', 'flows/a.flow.yaml'), FLOW('A'), 'the base branch is untouched');

    await assert.rejects(
      app.putFile('acme', 'tests', { path: 'flows/a.flow.yaml', branch: 'chainwright/alice/a-0001', content: FLOW('A3'), message: 'Again', sha: old?.sha ?? '' }, '5'),
      (e: unknown) => e instanceof GitHubError && e.code === 'file_changed' && /changed on GitHub/.test(e.message),
    );
    await assert.rejects(app.createBranch('acme', 'tests', 'chainwright/alice/a-0001', head, '5'), /could not create the branch/);

    const pr = await app.openPullRequest('acme', 'tests', { title: 'Update test: A', head: 'chainwright/alice/a-0001', base: 'main', body: 'From the studio' }, '5');
    assert.deepEqual(pr, { number: 1, url: 'https://github.example/acme/tests/pull/1', state: 'open', merged: false });
    await app.addLabels('acme', 'tests', 1, ['chainwright', 'ai-authored'], '5');
    assert.deepEqual(gh.pulls('acme/tests')[0]?.labels, ['chainwright', 'ai-authored']);

    gh.closePull('acme/tests', 1, { merged: true });
    assert.deepEqual(await app.pullRequest('acme', 'tests', 1, '5'), { ...pr, state: 'closed', merged: true });
    assert.equal(await app.pullRequest('acme', 'tests', 99, '5'), undefined);
  });
});
