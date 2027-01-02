# 0074: Bitbucket Cloud as a Git host, signed in with an access token

- Status: Accepted
- Date: 2027-01-02

## Context

ADR 0072 put linking, pulling, saving and pull request checks behind one `GitHost` interface, and ADR 0073 added
GitLab. Bitbucket Cloud is next (build plan 24.3a). Its REST API (2.0) differs from GitHub's and GitLab's in ways the
interface has to hide: pull requests have no labels, commits are made by posting a form to `/src`, a file's content
and its version come from separate calls, build statuses must have a link and a key of at most 40 characters, and a
branch name with a slash cannot be used where a path follows.

## Decision

- **A `connectors/bitbucket` package** (`@chainwright/bitbucket`): `BitbucketClient` for the REST API (2.0),
  `bitbucketHost(client)` as the `GitHost`, `readBitbucketEvent` for webhooks, `bitbucketConnector(client)` (the shared
  `gitHostConnector` plus a token health check) and a stand-in Bitbucket at `@chainwright/bitbucket/testing`.
- **One access token.** A repository, project or workspace access token, sent as a bearer token and kept in memory
  only; it needs the repository write and pull request write scopes. Git sends it with the user name `x-token-auth`,
  as a header. App passwords and Atlassian API tokens (user name and password sign-ins) are not used: access tokens
  belong to the repositories, not to a person.
- **The repository's access is its UUID,** found from `workspace/slug` when it is linked and used as
  `/repositories/<workspace>/{uuid}`, so a repository that is renamed keeps working. The workspace is still by name.
- **Files are read at a commit.** A branch is turned into its head commit first, because Bitbucket reads a slash in a
  branch name as part of the path. `?format=meta` tells a file from a folder. A file's version is the last commit that
  changed it (`/filehistory`, first entry), as on GitLab.
- **Saves post a form to `/src`** with the branch and its head commit as `parents`. Chainwright checks the file's
  version first (a stale save fails with `file_changed`); Bitbucket refuses the commit when the branch moved in
  between, which also reads as `file_changed`. The new commit comes from the answer's `Location`, or the branch head.
- **Labels go on one description line,** `Labels: chainwright, ai-authored`, because Bitbucket pull requests have no
  labels. Adding labels rewrites that line and keeps the rest of the description. `OPEN` is open; `MERGED` is closed
  and merged; `DECLINED` and `SUPERSEDED` are closed.
- **Commit statuses are build statuses.** The key is the check's context (`chainwright/<project>`), or its first 31
  characters and a hash when it is longer than 40; the name is the context. `pending` is `INPROGRESS`, `success` is
  `SUCCESSFUL`, and both `failure` and `error` are `FAILED`, so a run that could not finish blocks merging. A status
  without a link to the run links to the commit on Bitbucket; descriptions are cut to 255 characters. Posting the same
  key again replaces the status, so a repeated delivery is harmless.
- **Webhooks are signed** with the webhook's secret: `X-Hub-Signature: sha256=<hex>` over the body (`BITBUCKET_WEBHOOK`
  in the SDK), the event in `X-Event-Key`, the delivery in `X-Request-UUID`. `pullrequest:created` and
  `pullrequest:updated` run checks; Bitbucket sends `updated` for new commits and for a new title alike and does not
  say which, so checks rely on the API running a pull request's commit once (`pr:<number>:<commit>`). Other
  `pullrequest:*` events (approved, fulfilled, rejected) are read but run nothing; forks are told apart by the source
  repository. `repo:push` names the first branch a push moved that still exists.

## Consequences

- The Bitbucket connector passes `gitHostContract` against its stand-in with no change to the contract.
- Bitbucket's webhooks carry the head commit's 12-character short hash. The event passes it on as it is, and
  `GitHost` gains an optional `commit(repo, ref)` that gives the full id (Bitbucket: `GET /commit/<hash>`); the API calls
  it before it checks out and reports on a pull request whose commit is not a full id (slice 24.3b).
- Reading a file takes three calls (the branch head, the file's meta and content, and its history), and a save two
  more; Chainwright reads only the files people open or save, so this is acceptable.
- Labels in the description can be edited by people; a `Labels:` line someone removes is added again on the next save.
- Slice 24.3b adds the API settings (`CW_BITBUCKET_TOKEN_FILE`, `CW_BITBUCKET_URL`, `CW_BITBUCKET_API_URL`,
  `CW_BITBUCKET_WEBHOOK_SECRET`), linking with `"provider": "bitbucket"` and the `POST /v1/webhooks/bitbucket` route;
  `projects.repo_provider` accepts `bitbucket` (migration 0029). Slice 24.3c adds Bitbucket to the studio's choice of
  host, the Compose (`CW_BITBUCKET=on`) and Helm (`bitbucket.enabled`) settings and the guide.
