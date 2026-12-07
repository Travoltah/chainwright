# 0030: Projects take their flows from GitHub through the Chainwright GitHub App, one checkout per commit

- Status: Accepted
- Date: 2026-12-02

## Context

ADR 0005 keeps flows as YAML in the team's Git repository. Until M5 a project read a folder on the API's machine
(`flowsPath` inside `CW_FLOWS_ROOT`), which someone had to keep up to date by hand. Build plan slice 5.2 makes a
project take its flows from a GitHub repository. Requirements:

- Private repositories, without a person's credentials: access must survive people leaving and be limited to the
  repositories a team chooses.
- Listings, runs started by people and runs started by schedules (in the orchestrator, another process) must read
  the same files, and a pull must never leave a half-updated folder under a run that is reading it.
- A repository is untrusted input: it must not be able to make the API read files outside it.
- Later slices write back (5.3: studio saves as pull requests; 5.4: pull request checks), so the access must be able
  to grow to that.

## Decision

1. **A GitHub App.** The organisation installs the Chainwright GitHub App on the repositories it chooses. The API
   holds the app's id (`CW_GITHUB_APP_ID`) and private key (read from the file `CW_GITHUB_APP_PRIVATE_KEY_FILE`, never
   from a variable or the database). It signs a 9-minute JWT, finds the installation that covers a repository, and
   asks for an installation token (an hour, kept in memory only). This slice needs read access to contents and
   metadata; 5.3 and 5.4 add pull requests and commit statuses to the same app. GitHub Enterprise Server works by
   setting `CW_GITHUB_API_URL` and `CW_GITHUB_URL`. The code is in `connectors/github`, built on the connector SDK
   (ADR 0029), whose health check reports whether the app can sign in.
2. **Linking.** `PUT /v1/projects/:projectId/repository` (Admin) takes `owner`, `repo`, optionally `branch` (default:
   the repository's default branch) and `path` (the flows folder inside it). The API pulls the branch and checks that
   the folder exists **before** it saves the link, so a project never points at something it cannot read. The link is
   stored in `repo_*` columns on `projects` (migration `0007`); `flowsPath` is kept and used again after
   `DELETE .../repository`.
3. **One checkout per commit.** Each project has a bare mirror in `CW_REPOS_DIR/<project id>/mirror.git`. A pull
   fetches the branch (shallow, depth 1) and checks its commit out **in full into a new folder named by the commit**,
   `CW_REPOS_DIR/<project id>/commits/<sha>`, written under a temporary name and renamed into place. Only then does
   `projects.repo_commit` move to the new commit. Readers find the folder from `repo_commit`, so they see either the
   old commit or the new one, never a mix. The newest three checkouts are kept; runs copy their flows into the
   database when they start (ADR 0017), so removing an older checkout never affects a run.
4. **Where flows are, in one place.** `projectFlows()` in `packages/runs` returns a project's flows folder and the
   root no file may leave: the folder project's `CW_FLOWS_ROOT`, or the commit's checkout. The API (listings, flow
   view, runs, schedules) and the orchestrator (scheduled runs) both call it, so the orchestrator needs the same
   `CW_REPOS_DIR` (Compose shares it as the `repos` volume).
5. **Pulling.** The API pulls every linked repository every `CW_GIT_SYNC_SECONDS` (default 300; 0 turns it off) and
   when someone asks (`POST .../repository/sync`, Runner). A failed pull keeps the last good commit and records why
   in `repo_sync_error`, shown with the repository. Since 5.4 a push to the branch pulls it at
   once ([ADR 0032](0032-pull-request-checks.md)).
6. **Untrusted repositories.** The installation token goes to Git as an HTTP header through environment-provided
   config, so it is in no command line and no file. Checkouts are written with `core.symlinks=false`, so a symbolic
   link in the repository becomes a small text file and cannot point outside the checkout; the existing checks that
   keep flows and datasets inside the root still apply, with the checkout as the root. Branch names, owners, repository
   names and paths are checked before they reach Git.
7. **Read-only until 5.3** (superseded by [ADR 0031](0031-studio-saves-as-pull-requests.md), which turns saves into pull requests). Saving a flow of a linked project answered `409 flows_from_git`: a file written into a
   checkout would be lost at the next pull. Slice 5.3 turns studio saves into commits on a branch and a pull request.

## Consequences

- Teams keep flows where they review code; Chainwright follows the branch without anyone copying files.
- The API needs Git (the image includes it) and disk space for mirrors and three checkouts per project.
- Several API instances each pull into their own `CW_REPOS_DIR` unless it is shared; with a shared folder, two pulls
  of the same commit produce the same folder, and a race on the rename is harmless. The orchestrator must see the
  checkouts the API made, so it shares the API's folder.
- A shallow mirror is enough to read flows; 5.3 will fetch the base commit it branches from when it needs more.
- `flowsPath` stays required for projects, also linked ones, so unlinking always has somewhere to go back to.

## Alternatives considered

- **A personal access token or deploy key per project.** Tied to a person or to one repository, and a deploy key
  cannot open pull requests or report statuses, which 5.3 and 5.4 need.
- **Read files through the GitHub contents API instead of Git.** Many calls per listing and rate limits, and runs
  would need GitHub to be up; a local checkout is read like any folder.
- **Pull into one working folder (`git pull`).** Files change under readers while Git updates them, and a failed
  pull can leave the folder half-updated; one folder per commit avoids both.
- **Store flow files in Postgres.** Duplicates Git, and the CLI, the engine and the studio already read folders.
