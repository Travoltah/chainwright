# 0031: Studio saves of projects linked to GitHub become pull requests, one per person and flow file

- Status: Accepted
- Date: 2026-12-03

## Context

Since ADR 0030 a project can take its flows from a GitHub branch, and until now saving such a flow was refused:
the API reads a checkout that the next pull replaces, so a file written into it would be lost. ADR 0005 keeps flows
in the team's repository so that changes are reviewed like code. Build plan slice 5.3 makes studio saves of linked
projects reach GitHub. Requirements:

- Nothing lands on the project's branch without the team's review; the branch may be protected.
- Business testers save many times while they work; each save must not open a new pull request.
- Two people changing the same test must not overwrite each other, and a change made on GitHub meanwhile must not
  be lost, as with the hash check for folder projects (ADR 0027).
- Reviewers must see which steps the AI Author wrote (ADR 0010's human-in-the-loop rule).

## Decision

1. **A branch and a pull request per person and flow file.** The first save of a file by a person creates a branch
   `chainwright/<person>/<file>-<4 hex>` from the project branch's current head on GitHub, commits the file to it and
   opens a pull request into the project branch, labelled `chainwright`. The person is their display name, or
   `token-<id start>` for an API token. The table `flow_drafts` (migration `0008`) remembers the branch and pull
   request for (project, person, file). Later saves add a commit to the same branch while its pull request is open;
   once it is merged or closed, the next save starts a new branch from the head, and the row points at it.
2. **Through the GitHub REST API, not Git.** Saves use the contents API (one commit per save, with the file's blob
   id), `git/refs` to create the branch and the pulls API, with the same installation token as pulls. The API's
   checkouts stay read-only mirrors of the project branch; a merged change arrives with the next pull. The app now
   needs **Contents: read and write** and **Pull requests: read and write**.
3. **Lost updates are refused.** The editor sends the hash of the version it loaded. When the person has an open
   pull request for the file, that version is the file on their branch (`GET .../flows/source?version=mine` returns
   it, with the pull request); otherwise it is the file at the project branch's head **on GitHub**, not the checkout,
   so a change pushed since the last pull is caught. GitHub's own check of the blob id refuses a change that slips
   in between. Both answer `409 flow_changed` with what to do.
4. **AI-written steps are labelled.** The save body may name the steps the AI Author wrote and its model (`ai`). The
   pull request then gets the label `ai-authored`, and the commit message and pull request description name the
   model and steps. The studio fills it in (slice 5.3b); the label is a review aid, not a security boundary.
5. **Answers.** A save that opens a pull request answers `201`, one that adds to an open one `200`, both with
   `commit` and `pullRequest` (`number`, `url`, `branch`, `base`, `opened`, `labels`). The audit log records
   `flow.pull_request` with the branch, pull request, commit and any AI steps.

## Consequences

- Linked projects can be edited in the studio again, and every change is reviewed on GitHub before runs and
  schedules use it. Runs keep using the project branch's commit; a pull request's version is not run until merged
  (pull request checks come in slice 5.4).
- A person sees their own open version in the editor; others see the project branch until it is merged. Two people
  changing the same test get two pull requests, and GitHub shows the conflict when the second is merged.
- Branches the studio creates are left for GitHub's "delete branch on merge" setting or the team to remove.
- Each save is one commit; a busy session makes a pull request with many small commits, which squash merging tidies.

## Alternatives considered

- **Commit straight to the project branch.** No review, and impossible on a protected branch.
- **One branch per save.** A pull request per click buries reviewers and loses the thread of one change.
- **Push with Git from the API's mirror.** Needs a working tree per draft and write access through Git as well; the
  contents API does one file per call, which is what the studio changes, and checks the blob id for us.
- **Find the open pull request by branch name on GitHub instead of a table.** The branch name has a random end so a
  merged branch is never reused; the table is the only place that knows which branch is the person's current one.
