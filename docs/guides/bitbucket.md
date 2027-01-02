# Tests from Bitbucket

A project can take its tests from a branch of a Bitbucket Cloud repository, the same way it can from
[GitHub](github.md) or [GitLab](gitlab.md). Your team keeps flow files where it reviews code; Chainwright pulls the
branch every few minutes and runs the tests at the commit it pulled. Saving a test in the studio opens a pull request,
and a pull request into the branch can run your chosen tests and show the result as a build status. How it works is in
[ADR 0072](../adr/0072-git-host-interface.md) and [ADR 0074](../adr/0074-bitbucket-connector.md).

You need:

1. a Bitbucket **access token** for the repositories with tests (once);
2. the token on the API;
3. each project linked to its repository;
4. optionally, a webhook and the tests to run on pull requests ([pull request checks](#4-pull-request-checks)).

Bitbucket Data Center (the self-hosted Bitbucket) is not supported yet.

## 1. Create an access token

Chainwright signs in to Bitbucket with one **access token**, which belongs to the repositories rather than to a person:

- a **workspace access token** (Bitbucket Premium) reaches every repository in the workspace: **Workspace settings →
  Security → Access tokens**;
- a **project access token** reaches the repositories of one project: **Project settings → Access tokens**;
- a **repository access token** reaches one repository: **Repository settings → Security → Access tokens**.

Give it the scopes **Repositories: Write** and **Pull requests: Write** (Chainwright reads files, commits saves to their
own branches, opens pull requests and sets build statuses). Copy the token when Bitbucket shows it; it is shown once.
Treat it like a password: anyone with it can change those repositories.

Chainwright never writes to the project's branch: changes go to branches named `chainwright/<person>/…` and reach the
branch only when someone merges the pull request, so branch restrictions and merge checks work as usual.

## 2. Give the API the token

The API reads the token from a file, never from a variable or the database.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md)):

```bash
printf '%s' '<the access token>' > deploy/compose/bitbucket/token
echo "CW_BITBUCKET=on" >> deploy/compose/.env
echo "CW_BITBUCKET_WEBHOOK_SECRET=<a long random value>" >> deploy/compose/.env
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d api
```

Git ignores everything in `deploy/compose/bitbucket/` except its placeholder. Compose sets the token's path for the API
only when `CW_BITBUCKET` is set, and mounts the folder read-only.

**On Kubernetes** ([Kubernetes guide](../operations/kubernetes.md)): set `bitbucket.enabled: true` in your values and add
the keys `bitbucket-token` and, for pull request checks, `bitbucket-webhook-secret` to the release's Secret.

**Running the API yourself:**

| Variable | Value |
|---|---|
| `CW_BITBUCKET_TOKEN_FILE` | Path to a file holding the access token. Bitbucket is off without it |
| `CW_BITBUCKET_WEBHOOK_SECRET` | The webhook's secret, for pull request checks and pulls on push (at least 16 characters) |
| `CW_BITBUCKET_URL`, `CW_BITBUCKET_API_URL` | Only behind a proxy: where repositories are cloned from (default `https://bitbucket.org`) and the REST API (default `https://api.bitbucket.org/2.0`) |
| `CW_STUDIO_URL` | The studio's address; the build status on a pull request links to the run there |
| `CW_REPOS_DIR`, `CW_GIT_SYNC_SECONDS` | As for GitHub ([GitHub guide](github.md#2-give-the-api-the-apps-id-and-key)) |

GitHub, GitLab and Bitbucket can be set up on the same API; each project links to one of them. When a setting is
wrong, the API stops at start-up and says which one to fix.

## 3. Link a project

In the studio, open the project's **Project settings**. Under **Tests from a Git repository** (Admins and Owners):

- **Git host**: **Bitbucket**;
- **Repository**: `workspace/name`, for example `acme/payments-tests`, or paste its Bitbucket address (a link to a page
  inside the repository, or its clone address, works too);
- **Branch**: leave empty for the repository's main branch;
- **Tests folder in the repository**: for example `flows`; leave empty to read the whole repository.

Select **Link repository**. Chainwright pulls the branch and checks the folder is there before it saves the link, so a
mistake shows straight away next to its field: a repository the token cannot reach, a branch or folder that does not
exist, or an API that is not connected to Bitbucket. The section is then called **Tests from Bitbucket**, and the
project's **Tests** page says *The flows in acme/payments-tests/flows on Bitbucket, branch main, commit 660a266*.

Chainwright keeps the repository's UUID, so the link keeps working when the repository is renamed. With the API:
`PUT /v1/projects/<slug>/repository` with `{"provider": "bitbucket", "owner": "acme", "repo": "payments-tests", "path": "flows"}`
([control plane](../architecture/control-plane.md#flows-from-bitbucket-built-in-slice-243b)).

Saving a test then works as on GitHub ([changes as pull requests](github.md#changes-as-pull-requests)): the first save
opens **pull request #1**, later saves add commits to it, and the editor links to it. Bitbucket pull requests have no
labels, so Chainwright writes them on the last line of the description: `Labels: chainwright` (and `ai-authored` when
the AI Author wrote steps). If someone removes the line, the next save adds it again.

## 4. Pull request checks

**Add the webhook.** On the repository, open **Repository settings → Workflow → Webhooks → Add webhook**:

| Field | Value |
|---|---|
| Title | For example `Chainwright` |
| URL | `https://<your API's address>/v1/webhooks/bitbucket`; Bitbucket must be able to reach it |
| Secret | The same value as `CW_BITBUCKET_WEBHOOK_SECRET` |
| Triggers | **Repository → Push**, and **Pull request → Created** and **Updated** |

**Choose the tests.** In the studio, open **Project settings → Pull request checks** (Admins and Owners) and select
**Choose the tests to run on pull requests**. The choices are the same as for
[GitHub's pull request checks](github.md#5-pull-request-checks).

When a pull request into the project's branch is created or updated, the tests run from its commit, and the pull request
shows a build status named `chainwright/<project>`: *Running 3 tests with staging.*, then *All 3 tests passed.* or
*1 of 3 tests failed.* (a run that could not finish shows as failed too). The status links to the run in the studio,
whose page names *Pull request #12 by amina*. To require it before merging, add a merge check for passing builds
(**Repository settings → Branch restrictions**, on Premium).

- **Pull requests from forks are not run**: the tests would run with your environment and its secrets using code from
  outside the repository.
- Bitbucket sends *Updated* for a new title or description too; a pull request's commit runs only once, so that starts
  nothing.
- A push to the project's branch pulls it straight away.
- **Repository settings → Webhooks → View requests** lists each delivery and what Chainwright answered; an ignored pull
  request says why there.

## Day to day and problems

**Pull now**, unlinking and scheduled runs work as on GitHub ([day to day](github.md#day-to-day)).

| What you see | What to do |
|---|---|
| *This API is not connected to Bitbucket* next to **Git host** | Set the token file (step 2), then restart the API |
| *Bitbucket has no repository acme/payments-tests that the token can read* | Check the workspace and name, and that the token was made for that repository, its project or its workspace |
| *Bitbucket refused the access token* | The token was revoked or has expired; make a new one and replace the file |
| *Bitbucket refused access to …* | The token needs the **Repositories: Write** and **Pull requests: Write** scopes |
| The pull request shows no build status | Check the webhook's requests; `401` means its secret differs from `CW_BITBUCKET_WEBHOOK_SECRET` |
