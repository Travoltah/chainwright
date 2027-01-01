# Tests from GitLab

A project can take its tests from a branch of a GitLab project, on gitlab.com or your own GitLab server, the same way
it can from [GitHub](github.md). Your team keeps flow files where it reviews code; Chainwright pulls the branch every
few minutes and runs the tests at the commit it pulled. Saving a test in the studio opens a merge request, and a merge
request into the branch can run your chosen tests and show the result on the merge request. How it works is in
[ADR 0072](../adr/0072-git-host-interface.md) and [ADR 0073](../adr/0073-gitlab-connector.md).

You need:

1. a GitLab **access token** that can reach the projects with tests (once);
2. the token and your GitLab's address on the API;
3. each project linked to its GitLab project;
4. optionally, a webhook and the tests to run on merge requests ([merge request checks](#4-merge-request-checks)).

## 1. Create an access token

Chainwright signs in to GitLab with one access token, with the **api** scope (it reads files, commits saves to their
own branches, opens merge requests and sets commit statuses). Use a token of an account that is a **Developer** (or
above) on the projects with tests:

- **Group access token** (recommended, on paid tiers and self-managed GitLab): on the group, open **Settings → Access
  tokens**, choose the **Developer** role and the **api** scope. It reaches every project in the group and its
  subgroups, and GitLab shows its saves as a bot user.
- **Project access token**: the same, on one project (**Settings → Access tokens**).
- **Personal access token** of a service account: **Edit profile → Access tokens**, scope **api**.

Set an expiry date you will notice, and treat the token like a password: anyone with it can change those projects.

Chainwright never writes to the project's branch: changes go to branches named `chainwright/<person>/…` and reach the
branch only when someone merges the merge request, so protected branches and approval rules work as usual.

## 2. Give the API the token and address

The API reads the token from a file, never from a variable or the database.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md)):

```bash
printf '%s' '<the access token>' > deploy/compose/gitlab/token
echo "CW_GITLAB_URL=https://gitlab.com" >> deploy/compose/.env
echo "CW_GITLAB_WEBHOOK_SECRET=<a long random value>" >> deploy/compose/.env
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d api
```

Git ignores everything in `deploy/compose/gitlab/` except its placeholder. Compose sets the token's path for the API
only when `CW_GITLAB_URL` is set, and mounts the folder read-only. For your own GitLab, set `CW_GITLAB_URL` to its
address, for example `https://gitlab.acme.example`.

**On Kubernetes** ([Kubernetes guide](../operations/kubernetes.md)): set `gitlab.url` in your values and add the keys
`gitlab-token` and, for merge request checks, `gitlab-webhook-secret` to the release's Secret.

**Running the API yourself:**

| Variable | Value |
|---|---|
| `CW_GITLAB_TOKEN_FILE` | Path to a file holding the access token. GitLab is off without it |
| `CW_GITLAB_URL` | Your GitLab's address (default `https://gitlab.com`); projects are cloned from there |
| `CW_GITLAB_API_URL` | Only when the REST API is not at the address plus `/api/v4` |
| `CW_GITLAB_WEBHOOK_SECRET` | The webhook's secret token, for merge request checks and pulls on push (at least 16 characters) |
| `CW_STUDIO_URL` | The studio's address; the status on a merge request links to the run there |
| `CW_REPOS_DIR`, `CW_GIT_SYNC_SECONDS` | As for GitHub ([GitHub guide](github.md#2-give-the-api-the-apps-id-and-key)) |

GitHub and GitLab can be set up on the same API; each project links to one of them. When a setting is wrong, the API
stops at start-up and says which one to fix.

## 3. Link a project

In the studio, open the project's **Project settings**. Under **Tests from a Git repository** (Admins and Owners):

- **Git host**: **GitLab**;
- **Repository**: the project's path with its group and subgroups, for example `acme/qa/payments-tests`, or paste its
  GitLab address (a link to a page inside the project works too);
- **Branch**: leave empty for the project's default branch;
- **Tests folder in the repository**: for example `flows`; leave empty to read the whole project.

Select **Link repository**. Chainwright pulls the branch and checks the folder is there before it saves the link, so a
mistake shows straight away next to its field: a project the token cannot reach, a branch or folder that does not
exist, or an API that is not connected to GitLab. The section is then called **Tests from GitLab**, and the project's
**Tests** page says *The flows in acme/qa/payments-tests/flows on GitLab, branch main, commit 660a266*.

Chainwright keeps the GitLab project's numeric id, so the link keeps working when the project is renamed or moved to
another group. With the API: `PUT /v1/projects/<slug>/repository` with
`{"provider": "gitlab", "owner": "acme/qa", "repo": "payments-tests", "path": "flows"}`
([control plane](../architecture/control-plane.md#flows-from-gitlab-built-in-slice-242b)).

Saving a test then works as on GitHub ([changes as pull requests](github.md#changes-as-pull-requests)), in GitLab's
words: the first save opens **merge request !1** labelled `chainwright` (and `ai-authored` when the AI Author wrote
steps), later saves add commits to it, and the editor links to it.

## 4. Merge request checks

**Add the webhook.** On the GitLab project (or its group, on paid tiers), open **Settings → Webhooks → Add new
webhook**:

| Field | Value |
|---|---|
| URL | `https://<your API's address>/v1/webhooks/gitlab`; GitLab must be able to reach it |
| Secret token | The same value as `CW_GITLAB_WEBHOOK_SECRET` |
| Trigger | **Push events** and **Merge request events** |
| SSL verification | On |

A self-managed GitLab refuses webhooks to local addresses unless an administrator allows them (**Admin → Settings →
Network → Outbound requests**).

**Choose the tests.** In the studio, open **Project settings → Merge request checks** (Admins and Owners) and select
**Choose the tests to run on merge requests**. The choices are the same as for
[pull request checks](github.md#5-pull-request-checks): folders or files, tags, the environment, tests at the same time
and stopping at the first failure.

When a merge request into the project's branch is opened, reopened or gets new commits, the tests run from its own
commit, and the merge request shows a pipeline status named `chainwright/<project>`: *Running 3 tests with staging.*,
then *All 3 tests passed.* or *1 of 3 tests failed.* (GitLab shows a run that could not finish as failed too). The
status links to the run in the studio, whose page names *Merge request !12 by amina*. To require it before merging, turn
on **Settings → Merge requests → Pipelines must succeed**.

- **Merge requests from forks are not run**: the tests would run with your environment and its secrets using code
  from outside the project.
- A merge request updated without new commits (a new title or label) runs nothing.
- A push to the project's branch pulls it straight away.
- **Settings → Webhooks → Edit → Recent events** lists each delivery and what Chainwright answered; an ignored merge
  request says why there.

## Day to day and problems

**Pull now**, unlinking and scheduled runs work as on GitHub ([day to day](github.md#day-to-day)).

| What you see | What to do |
|---|---|
| *This API is not connected to GitLab* next to **Git host** | Set `CW_GITLAB_URL` and the token file (step 2), then restart the API |
| *GitLab has no project acme/qa/payments-tests* | Check the path, and that the token's account is a member of the project |
| *GitLab refused the access token* | The token expired or lost the **api** scope; make a new one and replace the file |
| The merge request shows no status | Check the webhook's recent events; `401` means the secret token differs from `CW_GITLAB_WEBHOOK_SECRET` |
