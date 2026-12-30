# 0057: Server runs compare screenshots with approved baselines, and failed checks open reviews

- Status: Accepted
- Date: 2026-12-29

## Context

ADR 0056 added visual checks with baselines as files next to the flow, written by `cw run --update-screenshots` and
approved in pull requests. Runs through the API and the orchestrator had no baselines, so their visual checks ended in
error. Build plan 16.1b asks that a changed or missing screenshot in such a run be offered for review, and that
approving it, a review action in the audit log, make it the project's baseline.

## Decision

- **Approved baselines live in the database** (`screenshot_baselines`, one per project, flow file, flow id, screenshot
  name and browser; the PNG as base64). `StoredBaselines` (`packages/runs`) is the engine's `Baselines` for runs
  through the API and the orchestrator. It never writes: only approving does.
- **A failed check opens a review** (`screenshot_reviews`, one per the same key) with the new screenshot, the baseline
  it was compared with and the difference image, whether it was `missing` or `changed`, and the share of pixels that
  differ. The engine says which check failed on the step result (`visual`), so the control plane does not parse
  messages. A later run that fails the same way updates the review with its pictures and counts it (`seen`); an
  approved or dismissed review opens again, because the page still does not match.
- **Approving** (`POST .../screenshot-reviews/:id/approve`, `flows.write`, audited as `screenshot.approve`) copies the
  screenshot into the baselines. **Dismissing** closes the review and keeps the baseline.
- **The message says how**: a store can give the words for approving, so a server run points to the reviews and
  `cw run` to `--update-screenshots`.
- **Files are not read by the server.** Approval happens in one place per kind of run; reading committed baseline
  files too would mean two sources that can disagree, and repositories are checked out per commit.

## Consequences

- Visual checks work in scheduled and pull-request runs, and a person decides each new look.
- A team that uses both `cw run` and the server approves a look in both places. A later slice could import committed
  files as approved baselines, or open a pull request with an approved one.
- Pictures are stored inline (base64) in Postgres: about 50 to 300 KB per screenshot. Reviews are one per screenshot,
  not per run, which bounds the size.
- The studio's **Screenshots** page (slice 16.1c) shows the reviews with the three pictures side by side, with
  Approve and Dismiss, and a run's failed step links to its review.

## Alternatives considered

- **Writing approved baselines into the flow folder or a pull request** (as accepted heal fixes are): it keeps one
  source, but binary files in pull requests need a different GitHub path than text, and folder projects would change
  files under people's feet. It can follow.
- **One review per run:** it repeats the same picture for every scheduled run; one per screenshot with a count is
  what a reviewer needs.
