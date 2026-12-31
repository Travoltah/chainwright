import { GITHUB_WEBHOOK, type GitHost, type RepositoryRef } from '@chainwright/connector-sdk';
import type { GitHubApp } from './app.js';
import { readGitHubEvent } from './triggers.js';

/**
 * GitHub as a {@link GitHost} (build plan 24.1, ADR 0072), through the Chainwright GitHub App. A repository's access
 * is the id of the app installation that covers it.
 */
export function gitHubHost(app: GitHubApp): GitHost {
  return {
    id: 'github',
    name: 'GitHub',
    access: (owner, name) => app.installationFor(owner, name),
    repository: (repo: RepositoryRef) => app.repository(repo.owner, repo.name, repo.access),
    clone: async (repo) => ({ url: app.cloneUrl(repo.owner, repo.name), token: await app.installationToken(repo.access) }),
    branchHead: (repo, branch) => app.branchHead(repo.owner, repo.name, branch, repo.access),
    fileAt: (repo, path, ref) => app.fileAt(repo.owner, repo.name, path, ref, repo.access),
    createBranch: (repo, branch, from) => app.createBranch(repo.owner, repo.name, branch, from, repo.access),
    putFile: (repo, change) => app.putFile(repo.owner, repo.name, change, repo.access),
    pullRequest: (repo, number) => app.pullRequest(repo.owner, repo.name, number, repo.access),
    openPullRequest: (repo, pr) => app.openPullRequest(repo.owner, repo.name, pr, repo.access),
    addLabels: (repo, number, labels) => app.addLabels(repo.owner, repo.name, number, labels, repo.access),
    setStatus: (repo, sha, status) => app.setStatus(repo.owner, repo.name, sha, status, repo.access),
    webhook: GITHUB_WEBHOOK,
    readEvent: readGitHubEvent,
  };
}
