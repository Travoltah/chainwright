import { BITBUCKET_WEBHOOK, type GitHost } from '@chainwright/connector-sdk';
import type { BitbucketClient } from './client.js';
import { readBitbucketEvent } from './events.js';

/**
 * Bitbucket Cloud as a {@link GitHost} (build plan 24.3a, ADR 0074). A repository's access is its UUID, so a renamed
 * repository keeps working; labels go on a `Labels:` line of the pull request's description, because Bitbucket has
 * no pull request labels; commit statuses are build statuses.
 */
export function bitbucketHost(client: BitbucketClient): GitHost {
  const label = (repo: { owner: string; name: string }) => `${repo.owner}/${repo.name}`;
  return {
    id: 'bitbucket',
    name: 'Bitbucket',
    access: async (owner, name) => (await client.repository(owner, name)).uuid,
    repository: async (repo) => (await client.repository(repo.owner, repo.access)).info,
    clone: async (repo) => ({ url: client.cloneUrl(repo.owner, repo.name), token: client.settings.token, username: 'x-token-auth' }),
    branchHead: (repo, branch) => client.branchHead(repo.owner, repo.access, branch, label(repo)),
    commit: (repo, ref) => client.commit(repo.owner, repo.access, ref, label(repo)),
    fileAt: (repo, path, ref) => client.fileAt(repo.owner, repo.access, path, ref, label(repo)),
    createBranch: (repo, branch, from) => client.createBranch(repo.owner, repo.access, branch, from, label(repo)),
    putFile: (repo, change) => client.putFile(repo.owner, repo.access, change, label(repo)),
    pullRequest: (repo, number) => client.pullRequest(repo.owner, repo.access, number),
    openPullRequest: (repo, pr) => client.openPullRequest(repo.owner, repo.access, pr),
    addLabels: (repo, number, labels) => client.addLabels(repo.owner, repo.access, number, labels),
    setStatus: (repo, sha, status) => client.setStatus(repo.owner, repo.access, sha, status, label(repo)),
    webhook: BITBUCKET_WEBHOOK,
    readEvent: readBitbucketEvent,
  };
}
