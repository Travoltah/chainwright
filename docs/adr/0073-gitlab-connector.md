# 0073: GitLab as a Git host, signed in with an access token

- Status: Accepted
- Date: 2027-01-01

## Context

ADR 0072 put linking, pulling, saving and pull request checks behind one `GitHost` interface, with GitHub as its first
host. GitLab (gitlab.com and self-managed) is next (build plan 24.2). GitLab has no equivalent of a GitHub App that
every instance offers, its webhooks carry a shared secret instead of a signature, and its merge requests, pipeline
statuses and file API differ from GitHub's in ways the interface has to hide.

## Decision

- **A `connectors/gitlab` package** (`@chainwright/gitlab`): `GitLabClient` for the REST API (v4), `gitLabHost(client)`
  as the `GitHost`, `readGitLabEvent` for webhooks, `gitlabConnector(client)` (the shared `gitHostConnector` plus a
  token health check) and a stand-in GitLab at `@chainwright/gitlab/testing`.
- **One access token.** A project, group or personal access token with the `api` scope, sent as `PRIVATE-TOKEN` and
  kept in memory only. Its user or bot needs the Developer role on the projects. The same token clones over HTTPS, as
  a header, never in a file or command line. An app-style sign-in (GitLab OAuth applications) is left for later: a
  token works the same on gitlab.com and every self-managed GitLab.
- **The repository's access is the project's numeric id,** found from its full path when the project is linked, so a
  project that is renamed or moved keeps working. Owners may be nested groups (`acme/qa`); a project's name is the
  last part of its path.
- **Saves use the commits API,** which returns the new commit in one call. A file's version is the last commit that
  changed it (`last_commit_id`), which GitLab checks on an update, so a stale save fails with `file_changed`, as on
  GitHub.
- **Pull requests are merge requests,** numbered by their `iid`; `opened` and `locked` are open, `merged` is closed and
  merged. Labels are added with `add_labels`, which creates missing ones.
- **Commit statuses are pipeline statuses** named after the check (`chainwright/<project>`). GitLab has no `error`, so
  an error shows as `failed`; descriptions are cut to 255 characters. GitLab refuses to set a state a commit already
  has (400 "Cannot transition status"), which counts as done, so a repeated delivery is harmless.
- **Webhooks carry the secret itself** in `X-Gitlab-Token`. The SDK's `WebhookScheme` gains `algorithm: 'token'` and
  `GITLAB_WEBHOOK`; the token is compared in constant time after hashing both sides, so its length is not revealed
  either. `Merge Request Hook` and `Push Hook` are read; a merge request runs checks when it is opened, reopened, or
  updated with new commits (`oldrev` set), never for other updates or from forks. A push that deletes a branch has an
  all-zero `after` commit and names no branch.

## Consequences

- The GitLab connector passes `gitHostContract` against its stand-in, nested groups included, with no change to the
  contract.
- Slice 24.2b adds the API settings (`CW_GITLAB_URL`, `CW_GITLAB_TOKEN_FILE`, `CW_GITLAB_WEBHOOK_SECRET`), linking with
  `"provider": "gitlab"`, and the `POST /v1/webhooks/gitlab` route; `projects.repo_provider` accepts `gitlab`
  (migration 0028). Git sends the token with the user name `oauth2`, GitLab's convention, so `GitHost.clone` names the
  user a host wants. Slice 24.2c adds the studio's choice of host, the Compose and Helm settings and the guide; the
  studio says "merge request !7" for GitLab projects, and a run's `pullRequest` names its `provider` so it can.
- One token acts for every linked GitLab project, so it should belong to a bot user or be a group access token limited
  to the groups with test repositories.
