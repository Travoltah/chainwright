# 0075: Azure Repos as a Git host, signed in with a personal access token

- Status: Accepted
- Date: 2027-01-01

## Context

ADR 0072 put linking, pulling, saving and pull request checks behind one `GitHost` interface; ADRs 0073 and 0074
added GitLab and Bitbucket Cloud. Azure Repos is the last Git host of milestone 24 (build plan 24.3d). Azure DevOps
differs from the others in ways the interface has to hide:

- A repository lives in a **project** inside an **organization** (Azure DevOps Services) or a **collection** (Azure
  DevOps Server).
- Commits are made by **pushing** a list of changes.
- Pull requests have **tags** rather than labels.
- **Statuses** can be set on a commit or on a pull request, and branch policies read the pull request's.
- **Service hooks** sign nothing. A Web Hooks subscription can send HTTP Basic authentication, which Azure DevOps
  stores masked, and it names the event in the body rather than in a header.

## Decision

- **A `connectors/azure-repos` package** (`@chainwright/azure-repos`) contains:
  - `AzureReposClient` for the REST API (version 7.0);
  - `azureReposHost(client)` as the `GitHost` (host id `azure-repos`);
  - `readAzureReposEvent` for service hooks;
  - `azureReposConnector(client)`: the shared `gitHostConnector` plus a health check of the token;
  - a stand-in Azure DevOps at `@chainwright/azure-repos/testing`.
- **One personal access token** with the Code (read and write) and Code (status) scopes.
  - It is sent as the password of Basic authentication and kept in memory only.
  - Git sends it the same way, with the user name `chainwright`; Azure DevOps takes any user name.
  - The setting is the organization's or collection's address: `https://dev.azure.com/<organization>`, or
    `https://<server>/<collection>` for Azure DevOps Server 2022 or later. Every REST call goes under it.
- **A repository's owner is its project, and its access is the repository's id.**
  - Linking finds the id from `project/name`; names match whatever their case, as in Azure DevOps.
  - Every later call uses `/_apis/git/repositories/<id>` without the project, so renaming the repository or the project
    does not break the link.
  - Clone addresses and pull request pages use the names: `<organization>/<project>/_git/<name>`.
- **Files and branches.**
  - Files are read through `/items` at a branch or a commit. A file's version is its blob id, as on GitHub. A folder
    answers as a tree, which does not count as a file.
  - A branch head comes from `/refs?filter=heads/<branch>`. The filter matches the start of a name, so only the exact
    name counts.
  - Branches are created through `/refs` from the all-zero id.
- **Saves are pushes** of one change (`add` or `edit`), with the branch's head as `oldObjectId`.
  - Chainwright checks the file's version first, so a stale save fails with `file_changed`.
  - Azure DevOps refuses a push when the branch moved in between (409, `TF401028`), which also reads as `file_changed`.
- **Pull request states and labels.**
  - `active` is open, `completed` is closed and merged, and `abandoned` is closed.
  - Descriptions are cut to the 4000 characters Azure DevOps keeps.
  - Labels are the pull request's tags (the `/labels` API). Only missing ones are added, compared without regard to
    case, and Azure DevOps creates a tag the first time it is used.
- **Statuses go on the commit and on its open pull requests.**
  - Chainwright sets the status on the commit, then the same status on each active pull request whose source is at
    that commit. A branch policy can require the pull request status.
  - The context `chainwright/<project>` becomes genre `chainwright` and name `<project>`.
  - The states map to `pending`, `succeeded`, `failed` and `error`.
  - A commit Azure DevOps does not have fails with `status_refused`. Setting the same context again shows the newest
    status, so a repeated delivery does no harm.
- **Service hooks carry the secret as a Basic authentication password** (`AZURE_REPOS_WEBHOOK` in the SDK).
  - The SDK's webhook schemes gain the `basic` algorithm: any user name, the password compared in constant time.
  - Schemes also gain `eventField` and `deliveryField`, because the event is the body's `eventType` and its id is the
    body's `id`.
  - `git.pullrequest.created` and `git.pullrequest.updated` run checks. Azure DevOps sends `updated` for new commits and
    for other changes alike, so checks rely on the API running a pull request's commit only once.
  - A completed or abandoned pull request is not open, so it runs nothing. Forks are told apart by `forkSource`.
  - `git.push` names the first branch a push moved that still exists.

## Consequences

- The Azure Repos connector passes `gitHostContract` against its stand-in with no change to the contract. Its service
  hooks carry full commit ids, so it does not need `GitHost.commit`.
- The `basic` scheme and the body fields are general: any later service that authenticates its webhooks that way can
  reuse them.
- Setting a status takes one more call to list open pull requests. Only the first 100 are looked at, which is enough
  for one commit.
- Slice 24.3e adds the API settings (`CW_AZURE_DEVOPS_TOKEN_FILE`, `CW_AZURE_DEVOPS_URL`, `CW_AZURE_DEVOPS_GIT_URL`,
  `CW_AZURE_DEVOPS_WEBHOOK_SECRET`), linking with `"provider": "azure-repos"` (project and repository names may have
  spaces) and the `POST /v1/webhooks/azure-repos` route; `projects.repo_provider` accepts `azure-repos` (migration
  0030). The organization is the API's setting, so one API links repositories in one organization or collection. The
  studio, the Compose and Helm settings and the guide follow in slice 24.3f.
