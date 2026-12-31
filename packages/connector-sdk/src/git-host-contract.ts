/**
 * What every Git host must do (build plan 24.1, ADR 0072), as node:test cases: run `gitHostContract` in a host's own
 * tests against its stand-in. Exported as `@chainwright/connector-sdk/testing`.
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { RawRequest } from './connector.js';
import { GIT_HOST_FILE_CHANGED, GIT_HOST_STATUS_REFUSED, GitHostError, type GitHost, type RepositoryRef } from './git-host.js';
import { receiveWebhook } from './webhooks.js';

export interface GitHostFixture {
  host: GitHost;
  /** A repository whose default branch `defaultBranch` holds `file`. */
  owner: string;
  name: string;
  defaultBranch: string;
  file: { path: string; content: string };
  /** The labels a pull request has now, read from the stand-in. */
  labels(number: number): string[];
  /** Merges a pull request on the stand-in, as someone would on the host. */
  merge(number: number): void;
  /** The commit statuses set on a commit, oldest first, read from the stand-in. */
  statuses(sha: string): { state: string; context: string; description: string; targetUrl?: string }[];
  /** Webhooks as the host sends them for this repository, signed with `secret`. */
  webhooks: {
    secret: string;
    /** A pull request event: `opened`, `updated` (new commits) or `other` (an action that does not run checks). */
    pullRequest(number: number, what: 'opened' | 'updated' | 'other'): RawRequest;
    push(branch: string): RawRequest;
  };
}

/** Registers the contract's test cases; `setup` gives a fresh fixture for each. */
export function gitHostContract(setup: () => Promise<GitHostFixture>): void {
  const linked = async (): Promise<{ f: GitHostFixture; repo: RepositoryRef }> => {
    const f = await setup();
    return { f, repo: { owner: f.owner, name: f.name, access: await f.host.access(f.owner, f.name) } };
  };

  it('finds the repository, its default branch and where to clone it from', async () => {
    const { f, repo } = await linked();
    assert.ok(repo.access, 'access is not empty');
    const info = await f.host.repository(repo);
    assert.equal(info.defaultBranch, f.defaultBranch);
    assert.match(info.fullName, new RegExp(`${f.name}$`));
    const clone = await f.host.clone(repo);
    assert.ok(clone.url.length > 0);
    assert.match(await f.host.branchHead(repo, f.defaultBranch), /^[0-9a-f]{7,64}$/);
  });

  it('reads a file at a branch or commit, and nothing where there is none', async () => {
    const { f, repo } = await linked();
    const head = await f.host.branchHead(repo, f.defaultBranch);
    for (const ref of [f.defaultBranch, head]) assert.equal((await f.host.fileAt(repo, f.file.path, ref))?.content, f.file.content);
    assert.equal(await f.host.fileAt(repo, 'no/such.flow.yaml', head), undefined);
  });

  it('commits to a new branch, and refuses a change based on an old version', async () => {
    const { f, repo } = await linked();
    const head = await f.host.branchHead(repo, f.defaultBranch);
    await f.host.createBranch(repo, 'chainwright/contract', head);
    const before = await f.host.fileAt(repo, f.file.path, 'chainwright/contract');
    assert.ok(before);
    const first = await f.host.putFile(repo, { path: f.file.path, branch: 'chainwright/contract', content: `${f.file.content}# one\n`, message: 'One', sha: before.sha });
    assert.equal(await f.host.branchHead(repo, 'chainwright/contract'), first);
    assert.equal((await f.host.fileAt(repo, f.file.path, 'chainwright/contract'))?.content, `${f.file.content}# one\n`);
    await f.host.putFile(repo, { path: 'flows/new.flow.yaml', branch: 'chainwright/contract', content: 'id: new\n', message: 'New' });
    assert.equal((await f.host.fileAt(repo, 'flows/new.flow.yaml', 'chainwright/contract'))?.content, 'id: new\n');
    await assert.rejects(
      f.host.putFile(repo, { path: f.file.path, branch: 'chainwright/contract', content: 'stale', message: 'Stale', sha: before.sha }),
      (err: unknown) => err instanceof GitHostError && err.code === GIT_HOST_FILE_CHANGED && err.status === 409,
    );
    assert.equal((await f.host.fileAt(repo, f.file.path, f.defaultBranch))?.content, f.file.content, 'the default branch is untouched');
  });

  it('opens a pull request, labels it, and sees it merged', async () => {
    const { f, repo } = await linked();
    const head = await f.host.branchHead(repo, f.defaultBranch);
    await f.host.createBranch(repo, 'chainwright/pr', head);
    await f.host.putFile(repo, { path: 'flows/pr.flow.yaml', branch: 'chainwright/pr', content: 'id: pr\n', message: 'PR' });
    const pull = await f.host.openPullRequest(repo, { title: 'Add test', head: 'chainwright/pr', base: f.defaultBranch, body: 'From the contract' });
    assert.deepEqual({ state: pull.state, merged: pull.merged }, { state: 'open', merged: false });
    assert.ok(pull.url.length > 0);
    await f.host.addLabels(repo, pull.number, ['chainwright', 'ai-authored']);
    assert.deepEqual([...f.labels(pull.number)].sort(), ['ai-authored', 'chainwright']);
    assert.equal((await f.host.pullRequest(repo, pull.number))?.state, 'open');
    f.merge(pull.number);
    assert.deepEqual(await f.host.pullRequest(repo, pull.number), { ...pull, state: 'closed', merged: true });
    assert.equal(await f.host.pullRequest(repo, pull.number + 1000), undefined);
  });

  it('sets commit statuses, and refuses one on a commit the host does not have', async () => {
    const { f, repo } = await linked();
    const head = await f.host.branchHead(repo, f.defaultBranch);
    await f.host.setStatus(repo, head, { state: 'pending', context: 'chainwright/contract', description: 'Running 2 tests.' });
    await f.host.setStatus(repo, head, { state: 'failure', context: 'chainwright/contract', description: '1 of 2 tests failed.', targetUrl: 'http://studio.example/runs/1' });
    const set = f.statuses(head);
    assert.deepEqual(set.map((s) => [s.state, s.context, s.description]), [
      ['pending', 'chainwright/contract', 'Running 2 tests.'],
      ['failure', 'chainwright/contract', '1 of 2 tests failed.'],
    ]);
    assert.equal(set[1]?.targetUrl, 'http://studio.example/runs/1');
    await assert.rejects(
      f.host.setStatus(repo, 'f'.repeat(40), { state: 'success', context: 'chainwright/contract', description: 'ok' }),
      (err: unknown) => err instanceof GitHostError && err.code === GIT_HOST_STATUS_REFUSED,
    );
  });

  it('reads signed pull request and push webhooks, and refuses a wrong signature', async () => {
    const { f, repo } = await linked();
    const head = await f.host.branchHead(repo, f.defaultBranch);
    await f.host.createBranch(repo, 'chainwright/hook', head);
    const commit = await f.host.putFile(repo, { path: 'flows/hook.flow.yaml', branch: 'chainwright/hook', content: 'id: hook\n', message: 'Hook' });
    const pull = await f.host.openPullRequest(repo, { title: 'Hook test', head: 'chainwright/hook', base: f.defaultBranch, body: '' });
    const read = (raw: RawRequest) => {
      const receipt = receiveWebhook(f.host.webhook, raw, f.webhooks.secret);
      assert.ok(receipt.ok, receipt.ok ? '' : receipt.message);
      return f.host.readEvent(receipt.event);
    };
    for (const what of ['opened', 'updated'] as const) {
      const event = read(f.webhooks.pullRequest(pull.number, what));
      assert.ok(event.kind === 'pull_request', `a ${what} pull request event reads as one`);
      assert.deepEqual(event.repository, { owner: f.owner, name: f.name });
      const pr = event.pullRequest;
      assert.deepEqual({ number: pr.number, checked: pr.checked, open: pr.open, headSha: pr.headSha, baseBranch: pr.baseBranch }, { number: pull.number, checked: true, open: true, headSha: commit, baseBranch: f.defaultBranch });
      assert.equal(pr.title, 'Hook test');
      assert.ok(pr.headRepository && pr.headRepository.toLowerCase() === pr.baseRepository.toLowerCase(), 'not from a fork');
    }
    const other = read(f.webhooks.pullRequest(pull.number, 'other'));
    assert.ok(other.kind === 'pull_request' && !other.pullRequest.checked);
    assert.deepEqual(read(f.webhooks.push(f.defaultBranch)), { kind: 'push', repository: { owner: f.owner, name: f.name }, branch: f.defaultBranch });
    const refused = receiveWebhook(f.host.webhook, f.webhooks.push(f.defaultBranch), `${f.webhooks.secret}-wrong`);
    assert.ok(!refused.ok && refused.status === 401);
  });
}
