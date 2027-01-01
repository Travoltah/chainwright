import { GITLAB_WEBHOOK, type GitHost } from '@chainwright/connector-sdk';
import type { GitLabClient } from './client.js';
import { readGitLabEvent } from './events.js';

/**
 * GitLab as a {@link GitHost} (build plan 24.2a, ADR 0073). A repository's access is the GitLab project's numeric id;
 * pull requests are merge requests, numbered by their `iid`; commit statuses are pipeline statuses.
 */
export function gitLabHost(client: GitLabClient): GitHost {
  const label = (repo: { owner: string; name: string }) => `${repo.owner}/${repo.name}`;
  return {
    id: 'gitlab',
    name: 'GitLab',
    access: async (owner, name) => (await client.project({ path: `${owner}/${name}` })).id,
    repository: async (repo) => (await client.project({ id: repo.access })).info,
    clone: async (repo) => ({ url: client.cloneUrl(repo.owner, repo.name), token: client.settings.token, username: 'oauth2' }),
    branchHead: (repo, branch) => client.branchHead(repo.access, branch, label(repo)),
    fileAt: (repo, path, ref) => client.fileAt(repo.access, path, ref),
    createBranch: (repo, branch, from) => client.createBranch(repo.access, branch, from, label(repo)),
    putFile: (repo, change) => client.putFile(repo.access, change),
    pullRequest: (repo, number) => client.mergeRequest(repo.access, number),
    openPullRequest: (repo, pr) => client.openMergeRequest(repo.access, pr),
    addLabels: (repo, number, labels) => client.addLabels(repo.access, number, labels),
    setStatus: (repo, sha, status) => client.setStatus(repo.access, sha, status, label(repo)),
    webhook: GITLAB_WEBHOOK,
    readEvent: readGitLabEvent,
  };
}
