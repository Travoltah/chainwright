# 0072: One Git host interface, with GitHub as its first host

- Status: Accepted
- Date: 2026-12-31

## Context

Projects take their flows from GitHub, the studio saves changes as GitHub pull requests, and pull requests run checks
(ADR 0030 to 0032). M24 adds GitLab, Bitbucket and Azure Repos. The API's repository and save code called the GitHub
App client directly, with GitHub's installation ids in every call. Build plan 24.1a puts reading and saving behind one
interface; 24.1b does the same for commit statuses and webhooks.

## Decision

- **`GitHost` lives in `@chainwright/connector-sdk`,** next to the connector interface, because every service already
  depends on it. It has what linking, pulling and saving need: `access`, `repository`, `clone`, `branchHead`,
  `fileAt`, `createBranch`, `putFile`, `pullRequest`, `openPullRequest` and `addLabels`.
- **A repository is `{ owner, name, access }`.** `access` is how Chainwright reaches the repository on that host,
  found when the project is linked and stored with it: GitHub's app installation id today (the
  `projects.repo_installation_id` column). It is never itself a secret; tokens are made from it when needed and kept
  in memory.
- **Hosts share the words.** Pull request (GitLab's merge request), commit status, label. Errors are `GitHostError`
  with the code the API answers with, so GitHub's codes (`app_not_installed` and others) are unchanged; `file_changed`
  and `status_refused` are shared codes the API reacts to.
- **GitHub implements it with `gitHubHost(app)`,** a thin adapter over the existing GitHub App client, whose own
  methods stay for the connector's checks until 24.1b.
- **The API picks the host by `projects.repo_provider`.** `RepositorySync.host(provider)` returns it, or a plain 409
  when the API is not connected to that host.
- **A contract test.** `gitHostContract` (exported as `@chainwright/connector-sdk/testing`) is the behaviour every
  host must have, written once as test cases: finding the repository and its default branch, reading files at a
  branch or commit, committing to a new branch, refusing a change based on an old version, and opening, labelling and
  seeing a pull request merged. Each host runs it against its stand-in.

## Consequences

- GitLab, Bitbucket and Azure Repos are each one `GitHost` and a stand-in that passes the contract, plus their
  webhooks (24.1b), with no change to the API's repository and save code.
- `projects.repo_provider` accepts only `github` until the next host arrives; the column type widens then.
- The repository and save tests run unchanged, now through the interface.
