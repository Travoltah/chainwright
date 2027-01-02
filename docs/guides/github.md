# Tests from GitHub

A project can take its tests from a branch of a GitHub repository instead of a folder on the API's machine. Your
team keeps flow files where it reviews code; Chainwright pulls the branch every few minutes and runs the tests at
the commit it pulled, and a pull request into that branch can run your chosen tests and show the result on the pull
request. How it works is in [ADR 0030](../adr/0030-flows-from-github.md) and
[ADR 0032](../adr/0032-pull-request-checks.md).

You need:

1. a **Chainwright GitHub App** for your organisation (once);
2. the app's id and private key on the API;
3. the app installed on the repositories that hold tests;
4. each project linked to its repository;
5. optionally, the tests to run on pull requests ([pull request checks](#5-pull-request-checks)).

## 1. Create the GitHub App

On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App** (for an organisation:
**Organisation settings → Developer settings → GitHub Apps**). Fill in:

| Field | Value |
|---|---|
| GitHub App name | Anything unique, for example `Chainwright (Acme)` |
| Homepage URL | Your studio's address, for example `https://chainwright.acme.example` |
| Webhook → **Active** | Ticked, for pull request checks; untick it if you do not want them |
| Webhook URL | `https://<your API's address>/v1/webhooks/github`; GitHub must be able to reach it |
| Webhook secret | A long random value, for example from `openssl rand -hex 32`. The API needs the same value (step 2) |
| Repository permissions → **Contents** | Read and write (saves from the studio are committed to their own branches) |
| Repository permissions → **Pull requests** | Read and write (each save opens or adds to a pull request) |
| Repository permissions → **Commit statuses** | Read and write (pull request checks show their result) |
| Subscribe to events | **Pull request** and **Push** |
| Repository permissions → **Metadata** | Read-only (GitHub sets this itself) |
| Where can this GitHub App be installed? | **Only on this account** |

Select **Create GitHub App**. On the app's page:

- note the **App ID** (a number);
- under **Private keys**, select **Generate a private key**. Your browser downloads a `.pem` file. Treat it like a
  password: anyone with it can read the repositories the app is installed on.

Chainwright never writes to the project's branch: changes go to branches named `chainwright/<person>/…` and
reach the branch only when someone merges the pull request, so branch protection works as usual. An app created
before pull request checks can be changed on its settings page: add **Commit statuses**, the webhook and the two
events. GitHub then asks each installation to accept the new permission.

## Changes as pull requests

Saving a test of a linked project commits it to your own branch and opens a pull request into the project's
branch, labelled `chainwright` ([ADR 0031](../adr/0031-studio-saves-as-pull-requests.md)). While it is open, your
later saves of the same test add commits to it; once it is merged or closed, the next save opens a new one. When
the AI Author wrote steps, the pull request is also labelled `ai-authored` and says which steps and model. The
project runs its branch, so a change counts once it is merged and pulled. The studio's plain-English editor and
visual builder both save this way and link to the pull request; reopening a test continues from your open pull
request ([studio guide](studio.md#tests)). With the API: `PUT /v1/projects/<slug>/flows/source`
([control plane](../architecture/control-plane.md#saves-as-pull-requests-built-in-slice-53)).

## 2. Give the API the app's id and key

The API reads the key from a file, never from a variable or the database.

**With Docker Compose** ([Compose guide](../operations/docker-compose.md)):

```bash
cp ~/Downloads/chainwright-acme.2026-12-02.private-key.pem deploy/compose/github/app.pem
echo "CW_GITHUB_APP_ID=123456" >> deploy/compose/.env
echo "CW_GITHUB_WEBHOOK_SECRET=<the webhook secret>" >> deploy/compose/.env
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d api
```

Git ignores everything in `deploy/compose/github/` except its placeholder. Compose sets the key's path for the API
only when `CW_GITHUB_APP_ID` is set, mounts the folder read-only, and shares the checkouts with the orchestrator in
the `repos` volume.

**Running the API yourself:**

| Variable | Value |
|---|---|
| `CW_GITHUB_APP_ID` | The App ID |
| `CW_GITHUB_APP_PRIVATE_KEY_FILE` | Path to the `.pem` file |
| `CW_GITHUB_WEBHOOK_SECRET` | The webhook secret, for pull request checks and pulls on push (at least 16 characters) |
| `CW_STUDIO_URL` | The studio's address; the result on a pull request links to the run there |
| `CW_REPOS_DIR` | Folder for mirrors and checkouts (default `.chainwright/repos`). Give the orchestrator the same folder |
| `CW_GIT_SYNC_SECONDS` | Seconds between pulls, default 300; `0` turns pulling off (people can still pull from the studio) |
| `CW_GITHUB_API_URL`, `CW_GITHUB_URL` | Only for GitHub Enterprise Server, for example `https://github.acme.example/api/v3` and `https://github.acme.example` |

The API needs Git (`git` on its path; the API image includes it). When the settings are wrong, the API stops at
start-up and says which one to fix.

## 3. Install the app on your repositories

On the app's page, select **Install App**, choose the organisation, then **Only select repositories** and pick the
repositories that hold tests. You can add more later in the organisation's **Settings → GitHub Apps**.

## 4. Link a project

In the studio, open the project's **Project settings**. Under **Tests from a Git repository** (Admins and Owners):

- **Git host**: **GitHub** (the default; see [Tests from GitLab](gitlab.md) and [Tests from Bitbucket](bitbucket.md) for those);
- **Repository**: `owner/name`, for example `acme/payments-tests`, or paste its GitHub address;
- **Branch**: leave empty for the repository's default branch;
- **Tests folder in the repository**: for example `flows`; leave empty to read the whole repository.

Select **Link repository**. Chainwright pulls the branch and checks the folder is there before it saves the link,
so a mistake shows straight away next to its field. The project's **Tests** page then says where its tests come
from, such as *The flows in acme/payments-tests/flows on GitHub, branch main, commit 660a266*.

With the API: `PUT /v1/projects/<slug>/repository` with `{"owner": "acme", "repo": "payments-tests", "path": "flows"}`
([control plane](../architecture/control-plane.md#flows-from-github-built-in-slice-52)).

## 5. Pull request checks

Choose the tests that run when a pull request into the project's branch is opened, reopened or gets new commits.
In the studio, open **Project settings → Pull request checks** (Admins and Owners) and select **Choose the tests to
run on pull requests**:

- **Folders or files to run**: one per line inside the tests folder, for example `smoke`; leave empty for every test;
- **Only tests tagged** and **Leave out tests tagged**: tags separated by commas;
- **Environment**: the environment the tests run with, and whose secrets they get;
- **Tests at the same time**: 1 runs them one after another; up to 16 run together, for tests that do not share
  test data;
- **Stop at the first failing test**.

Chainwright checks the choice against the branch now and puts a problem, such as a folder with no tests or an
environment that no longer exists, next to its field. **Turn pull request checks off** stops them. With the API:

```bash
curl -X PUT https://<api>/v1/projects/payments/repository/checks \
  -H "Authorization: Bearer $CW_TOKEN" -H "content-type: application/json" \
  -d '{"paths": ["smoke"], "environment": "staging"}'
```

`DELETE` on the same address turns checks off.

On each pull request, the tests run from the pull request's own commit with the chosen environment, and the pull
request shows a status named `chainwright/<project>`: *Running 3 tests with staging.*, then *All 3 tests passed.*,
*1 of 3 tests failed.*, or why the tests could not run. **Details** opens the run in the studio when
`CW_STUDIO_URL` is set; the run page names the pull request and its commit, and the Runs page shows
*Pull request #12 by amina* as who started it. To require it before merging, add it to the branch's protection rules on GitHub
(**Require status checks to pass**).

- **Pull requests from forks are not run**: the tests would run with your environment and its secrets using code
  from outside the repository. Push the change to a branch of the repository to have it checked.
- GitHub sometimes sends a webhook twice; the same commit of a pull request is only run once.
- A push to the project's branch pulls it straight away.
- GitHub lists each webhook it sent and what Chainwright answered under the app's **Advanced → Recent Deliveries**;
  an ignored pull request says why there.

## Day to day

- **New commits** appear within `CW_GIT_SYNC_SECONDS`. Runners and above can select **Pull now** on the Tests page
  or in Project settings to pull straight away.
- **Runs and schedules** use the commit shown on the Tests page. A run copies its flows when it starts, so a pull
  during a run does not change it.
- **Changing tests** in the studio opens a pull request for review ([above](#changes-as-pull-requests)); changes
  pushed to the repository directly arrive with the next pull as before.
- **Unlinking** (Project settings → **Unlink the repository**) sends the project back to its tests folder. Nothing
  changes in the repository.

## Problems

| What you see | What to do |
|---|---|
| *This API is not connected to GitHub* | Set `CW_GITHUB_APP_ID` and the key file (step 2), then restart the API |
| *The Chainwright GitHub App is not installed on …* | Install the app on that repository (step 3) |
| *… has no folder "…"* | Check the folder name in the repository, or leave it empty |
| *Branch … not found* | Check the branch name, or leave it empty for the default branch |
| *The last pull failed* on the Tests page | The tests still come from the last good commit; the message says why. Fix it, then **Pull now** |
| GitHub refuses the app's sign-in | The key file does not belong to that App ID, or the key was deleted on GitHub: generate a new key (step 1) |
| Recent Deliveries show *401 … signature does not match* | The webhook secret in the app and `CW_GITHUB_WEBHOOK_SECRET` differ: set the same value in both |
| Recent Deliveries show *503 … no webhook secret* | Set `CW_GITHUB_WEBHOOK_SECRET` on the API and restart it |
| No status appears on a pull request | Check Recent Deliveries for the reason: checks off, a fork, or a pull request into another branch. Check the app has **Commit statuses: read and write** and the installation accepted it |
| *The tests could not start: …* on a pull request | The chosen tests are missing at that commit, or the environment was deleted; the message says which |
