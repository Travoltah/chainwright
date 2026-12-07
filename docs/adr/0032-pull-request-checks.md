# 0032: Pull requests into a linked branch run the project's chosen tests and report a commit status

- Status: Accepted
- Date: 2026-12-06

## Context

Since ADR 0030 a project can take its flows from a GitHub branch, and since ADR 0031 studio saves of such a project
become pull requests. A reviewer then has to know whether the changed tests still pass before merging. Build plan
slice 5.4 adds the GitHub trigger from the connector model (ADR 0029): a pull request runs tests and the result
shows on the pull request. Requirements:

- The tests run from the pull request's own commit, not from the branch the project follows, and the project keeps
  running its branch for everyone else.
- Only GitHub may start runs this way: the webhook must be verified before anything in it is read.
- GitHub may deliver the same webhook more than once; that must not start two runs.
- Runs use the project's environment and its secrets, so code from people outside the repository must not run.
- The result must reach GitHub even when GitHub is briefly unavailable, and never appear older than it is.

## Decision

1. **One webhook for the app, one secret.** The Chainwright GitHub App sends `pull_request` and `push` events to
   `POST /v1/webhooks/github`. The API checks the `X-Hub-Signature-256` signature against
   `CW_GITHUB_WEBHOOK_SECRET` with the SDK's `receiveWebhook` before reading the body (`401` when it does not match,
   `503` when the API has no secret). The route needs no token; the signature is its authentication. The JSON
   parser keeps the exact bytes, because the signature covers them.
2. **Projects are found by repository.** Every project linked to the event's repository is considered, so two
   projects reading different folders of one repository each get their own check.
3. **Checks are chosen per project.** `PUT /v1/projects/:projectId/repository/checks` (Admin) stores a selection
   (paths, tags, exclude tags, fail-fast) and an optional environment in `projects.repo_checks` (migration `0009`),
   checked like a schedule's: the environment must exist and the selection must match flows now. Without it, pull
   requests are ignored. Unlinking the repository turns checks off.
4. **The decision is the connector's trigger.** `decidePullRequest` in `@chainwright/github` (the `pull_request`
   trigger) runs the checks when a pull request into the project's branch is opened, reopened or gets new commits,
   and ignores everything else with a reason, which the webhook answer lists per project. **Pull requests from
   forks are ignored**, because the run would use the project's environment and secrets with code from outside the
   repository; teams can still run such changes by pushing them to a branch of their own.
5. **The pull request's commit, checked out like a sync.** The API fetches the head commit by its id into the
   project's mirror and checks it out into its own folder (`checkoutCommit`), then starts the run from that folder
   with the same code as `POST .../runs`. The project's own commit is never removed to make room, and
   `projects.repo_commit` does not move, so listings, runs and schedules keep the branch.
6. **No second run for one commit.** A run started by a pull request has `trigger: pull_request`,
   `trigger_key: pr:<number>:<commit>` (unique per project) and the pull request in `trigger_details`, shown as the
   run's `pullRequest`. A repeated delivery, or a reopen without new commits, finds the key and starts nothing.
   The webhook answers at once (`202`); checking out and starting happen afterwards, so GitHub's ten-second limit is
   never reached.
7. **Commit statuses through the outbox.** The result is a commit status named `chainwright/<project slug>`:
   `pending` when the run starts ("Running 3 tests with staging."), then `success`, `failure` (failed or incomplete)
   or `error` (could not start, cancelled, or could not finish) with a one-line reason and a link to the run when
   `CW_STUDIO_URL` is set. Both are written by the GitHub connector's `commit_status` sink through the outbox, so
   they are retried and never duplicated. The final status is queued only after the pending one is delivered (or
   given up), so GitHub never shows them in the wrong order; `runs.report_to` and `runs.reported_at` track which
   finished runs still need it. A commit status is used rather than a check run because it needs only the
   **Commit statuses** permission and works the same on GitHub Enterprise Server.
8. **A push pulls.** A `push` to a linked branch pulls it at once, instead of waiting for `CW_GIT_SYNC_SECONDS`.

## Consequences

- A pull request shows whether the project's tests pass with its changes, which is the M5 review loop: change a test
  in the studio, and its pull request runs it.
- The app needs **Commit statuses: read and write** and the **Pull request** and **Push** webhook events, with a
  webhook URL GitHub can reach and a secret shared with the API. GitHub asks each installation to accept the new
  permission.
- The API runs an outbox worker and looks for finished pull request runs every two seconds while GitHub is set up.
- Pull requests from forks get no check; required status checks on the branch then block them until someone
  pushes the change to a branch of the repository.
- Pull request checkouts share the project's three kept checkouts with the branch, so many open pull requests
  cause more fetching; runs copy their flows when they start, so removing a checkout never affects a run.
