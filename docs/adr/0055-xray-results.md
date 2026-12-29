# 0055: Each finished run imports its mapped tests' results into Xray as a new test execution

- Status: Accepted
- Date: 2026-12-29

## Context

Xray is the other test management app teams use inside Jira (build plan 15.3b). ADR 0053 (TestRail) and ADR 0054
(Zephyr Scale) settled the shape: tests map to cases, each run adds one execution, delivery goes through the outbox.
Xray Cloud's API v2 differs in three ways. It signs in with an API key (a client id and a client secret) that buys a
short-lived token. It has one call, `POST /import/execution`, that creates a Test Execution issue with a result per
test, and imports into an existing one when given its key. And it lists issues through GraphQL with JQL, not REST.
Xray tests are Jira issues (`PAY-12`), keyed like any story.

## Decision

- **The same shape as TestRail and Zephyr Scale**: a test maps to an Xray test by the link's `cases` (flow file or
  flow id to `PAY-12`) or the flow's `requirement: Xray:PAY-12`, the link winning. Each run that finished `passed`,
  `failed` or `incomplete` imports one test execution with a result per mapped test: `PASSED`, `FAILED` or `TODO`
  (Xray's built-in statuses), with a comment that says what happened, how long it took and links back to the run.
  The mapping of results is shared (`apps/api/src/projects/mapped-results.ts`).
- **Only `Xray:PAY-12` in a requirement.** A bare `PAY-12` is not taken, unlike `PAY-T12` for Zephyr Scale: an Xray
  test's key looks like any issue's, so a bare key is as likely the story a flow covers, and Xray refuses a whole
  import that names an issue that is not a test.
- **Delivery through the outbox**, keyed `xray:<run id>`, with `runs.xray_at` so each run is queued once. A marker with
  the key in the description lets a repeated delivery find its test execution among the project's 100 newest
  (GraphQL `getTestExecutions`) and import into it again, which only updates the results. So a lost answer never adds
  a second test execution, and no result is added twice.
- **Plain text** in the description and comments, with the run's address written out: Jira links addresses whatever
  the field's renderer, and nothing needs escaping.
- **The link** (`projects.xray`) holds the API address (the global one by default), the Jira project key, an optional
  Jira site for links to the test execution, the mapping and the names of the two secrets. Linking signs in and
  checks the project first. The client id is kept as a secret too, so the API key stays in one place.

## Consequences

- Xray shows each automated run as its own Test Execution issue, with links back to the evidence. Adding to a test
  plan, setting test environments, or attaching evidence is not possible yet.
- Without `jiraSite`, the run view has the test execution's key but no link.
- With this, the test management slices (15.2, 15.3, 15.3b) are done; Azure Test Plans and qTest could follow the
  same pattern.

## Alternatives considered

- **Taking bare `PAY-12` requirements**, as Zephyr Scale takes `PAY-T12`: tempting, but one story key in one flow
  would make every import of the project fail.
- **Finding the test execution through the Jira REST API:** it needs a second set of credentials (a Jira token); the
  Xray API key can already list test executions through GraphQL.
- **Xray's JUnit import:** simpler to produce, but it carries no link back per result and maps tests by name, not key.
