# 0033: Failed runs file one Jira issue per failing test, through the outbox

- Status: Accepted
- Date: 2026-12-07

## Context

Build plan slice 5.5 closes M5: a failure must reach the team's defect tracker without anyone copying it there. The
connector model (ADR 0029) already gives an outbox with retries and idempotency keys. Requirements:

- One failure must create exactly one issue, even when Jira is slow, down, or answers after a timeout.
- A test that keeps failing (every night, on every pull request) must not open a new issue each time.
- The issue must say what failed in plain words and lead back to the run's evidence.
- Credentials stay in the secret store; the database holds names only (ADR 0029).

## Decision

1. **A Jira link per project.** `PUT /v1/projects/:projectId/jira` (Admin) stores the site, project key, issue type
   (default Bug), the account's email, the **name** of the secret that holds its API token (default
   `jira_api_token`, read from `CW_SECRETS_DIR`) and labels, in `projects.jira` (migration `0010`). Before saving, the
   API reads the token and asks Jira for the account, the project and its issue types, so a wrong token, key or type
   is refused at once with what to fix. Credentials go only to `https://` sites (or `http://` on this machine, for
   tests). The link records `since`: runs that failed before it are not filed.
2. **Jira Cloud REST API v3**, basic authentication with the email and API token; descriptions and comments in
   Atlassian Document Format. Jira Data Center (personal access tokens, API v2) is left for later.
3. **One defect per failing test.** When a run of a linked project ends `failed`, `DefectReporter` (in the API, every
   couple of seconds) queues one outbox entry per failing test, keyed `defect:<run id>:<test file>`: the first
   failing step, its message as the cause, the failed checks (expected and actual), the data row, the environment,
   who or what started the run (a pull request, a schedule or a person) and a link to the run in the studio
   (`CW_STUDIO_URL`), where the steps, requests, responses and screenshots are. Files that cannot run are defects too.
   `runs.defects_at` marks the run as handled, so it is queued once.
4. **The open issue for a test is reused.** Each issue carries the label `chainwright-<12 hex>`, a hash of the project
   and the test. The `defect` sink searches for an open issue with that label (status category not Done): when there
   is one, the failure becomes a comment on it; when there is none (never filed, or fixed and closed), a new issue is
   created. A test failing every night is one issue with a comment per failure, and a new issue only after the old
   one is done.
5. **Exactly once.** The outbox key makes a second queueing of the same failure the same entry. Delivery is at least
   once, so every description and comment ends with the marker `chainwright:<key>`; before writing, the sink looks for
   the marker in the open issue's description and comments, so a delivery whose answer was lost does not write again.
   Jira being down, rate limits and 5xx answers are retried by the outbox (8 attempts over a few hours); a missing
   token secret is retried too, so adding it later still files the defect; a wrong project, issue type or permission
   is given up at once with the reason.
6. **The run lists its issues.** `GET /v1/runs/:runId` answers `defects`: each failing test with its state
   (`filing`, `filed`, `failed`), issue key and link, whether it was a comment on an open issue, and why it is not
   filed yet. They come from the run's outbox entries, so nothing else is stored.
7. **One outbox worker in the API** (`ConnectorOutbox`) delivers for every connector (GitHub commit statuses, Jira
   defects), reading secrets by name from the API's secret store when it delivers.

## Consequences

- A failure reaches Jira within seconds, with its cause and a link to the evidence; the pull request check of ADR
  0032 files its failures the same way, which completes the M5 loop.
- The Jira account needs permission to browse the project, create issues and add comments.
- Two API instances filing the first failure of the same test at the same moment could each find no open issue and
  create one; Jira's search can also lag just after an issue is created. Both are rare and only affect the first
  failure of a test.
- Issue fields beyond summary, description, type and labels (priority, components, assignee) are not set yet.
