# 0054: Each finished run sends its mapped tests' results to a new Zephyr Scale test cycle, as for TestRail

- Status: Accepted
- Date: 2026-12-29

## Context

Teams that manage tests inside Jira mostly use Zephyr Scale or Xray (build plan 15.3 and 15.3b). ADR 0053 settled
how Chainwright sends results to TestRail: tests map to cases, each run adds one test run, delivery goes through
the outbox. Zephyr Scale Cloud's REST API v2 has the same pieces: test cases (`PAY-T12`), test cycles (`PAY-R3`) and
test executions, with a bearer API access token, at a regional API address.

## Decision

- **The same shape as TestRail** (ADR 0053): a test maps to a test case by the link's `cases` (flow file or flow id
  to `PAY-T12`) or the flow's `requirement: Zephyr:PAY-T12` (or `PAY-T12`), the link winning. Each run that finished
  `passed`, `failed` or `incomplete` adds one test cycle with an execution per mapped test case: `Pass`, `Fail` or
  `Not Executed` (Zephyr Scale's default statuses), with the time taken and a comment linking back to the run. The
  mapping of results is shared with TestRail (`apps/api/src/projects/mapped-results.ts`).
- **Delivery through the outbox**, keyed `zephyr:<run id>`, with `runs.zephyr_at` so each run is queued once. A
  marker with the key in the cycle's description lets a repeated delivery find its cycle among the project's 50
  newest and add only the executions that are not there yet.
- **Rich text is HTML**, as Zephyr Scale stores it: text is escaped and the link is an `<a>`.
- **The link** (`projects.zephyr`) holds the API address (US region by default; EU by choice), the Jira project key,
  an optional Jira site for links to the cycle, the mapping and the name of the secret with the token. Linking checks
  the token against the project first.

## Consequences

- Zephyr Scale shows each automated run as its own test cycle, with links back to the evidence. Adding to an
  existing cycle or a test plan is not possible yet.
- Without `jiraSite`, the run view has the cycle's key but no link, because Zephyr Scale's API does not say which
  Jira site it serves.
- Xray (15.3b) can follow the same mapping and outbox pattern, with its own import format (done: ADR 0055).

## Alternatives considered

- **One connector for all test management tools:** the mapping and statuses look alike, but the APIs, sign-in and
  idempotency differ enough that one connector would be a switch over three APIs. The shared part is the mapping.
- **Finding the cycle by name instead of a marker:** names can repeat (two runs in the same minute) and people
  rename cycles; the marker in the description is specific to the outbox entry.
