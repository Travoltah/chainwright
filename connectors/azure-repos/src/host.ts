import { AZURE_REPOS_WEBHOOK, type GitHost } from '@chainwright/connector-sdk';
import type { AzureReposClient } from './client.js';
import { readAzureReposEvent } from './events.js';

/**
 * Azure Repos as a {@link GitHost} (build plan 24.3d, ADR 0075). A repository's owner is its Azure DevOps project,
 * and its access is the repository's id, so a renamed repository or project keeps working; labels are pull request
 * tags; a status is set on the commit and on the open pull requests at that commit.
 */
export function azureReposHost(client: AzureReposClient): GitHost {
  const label = (repo: { owner: string; name: string }) => `${repo.owner}/${repo.name}`;
  return {
    id: 'azure-repos',
    name: 'Azure Repos',
    access: async (owner, name) => (await client.repository(owner, name)).id,
    repository: async (repo) => (await client.repository(repo.owner, repo.access)).info,
    // Git takes a personal access token as the password with any user name.
    clone: async (repo) => ({ url: client.cloneUrl(repo.owner, repo.name), token: client.settings.token, username: 'chainwright' }),
    branchHead: (repo, branch) => client.branchHead(repo.access, branch, label(repo)),
    fileAt: (repo, path, ref) => client.fileAt(repo.access, path, ref, label(repo)),
    createBranch: (repo, branch, from) => client.createBranch(repo.access, branch, from, label(repo)),
    putFile: (repo, change) => client.putFile(repo.access, change, label(repo)),
    pullRequest: (repo, number) => client.pullRequest(repo.access, repo.owner, repo.name, number),
    openPullRequest: (repo, pr) => client.openPullRequest(repo.access, repo.owner, repo.name, pr),
    addLabels: (repo, number, labels) => client.addLabels(repo.access, number, labels),
    setStatus: (repo, sha, status) => client.setStatus(repo.access, sha, status, label(repo)),
    webhook: AZURE_REPOS_WEBHOOK,
    readEvent: readAzureReposEvent,
  };
}
