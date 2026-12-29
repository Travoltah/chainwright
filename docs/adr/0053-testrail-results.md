# 0053: Each finished run sends its mapped tests' results to a new TestRail test run, through the outbox

- Status: Accepted
- Date: 2026-12-29

## Context

Many test teams keep their cases and their release sign-off in TestRail (build plan 15.2). They want Chainwright's
automated results next to the manual ones, without copying them by hand, and a way back from TestRail to the
evidence. TestRail's API v2 adds test runs (`add_run`, optionally with only some cases) and results for cases
(`add_results_for_cases`), and signs in with an account's email and API key.

## Decision

- **Mapping.** A test maps to a case by the project's link (`cases`: flow file or flow id to `C12`), or by the flow's
  `requirement: TestRail:C12` (or `C12`). The link wins, so a flow can keep `requirement:` for a Jira story. The run
  summary keeps each flow's `requirement`, so the mapping is the one of the tests that ran.
- **One TestRail test run per Chainwright run**, with only the mapped cases (`include_all: false`), named after the
  project, environment and time. Its description and every result's comment link to the run in the studio. Runs
  that finished `passed`, `failed` or `incomplete` are sent; cancelled runs and runs that could not start are not.
- **Statuses.** Passed is TestRail's *Passed*, failed is *Failed* (with the failing step and cause), and incomplete
  (plain-English steps not compiled) is *Retest*. A test with a dataset is one result that counts its rows.
- **Delivery through the outbox** (ADR 0029): `TestRailReporter` queues one `testrail` `results` entry per run, keyed
  `testrail:<run id>`, and marks the run with `testrail_at`. The connector puts a marker with the key in the test
  run's description: a repeated delivery finds its test run among the project's recent runs and adds only the
  results that are not there yet, so a lost answer adds nothing twice.
- **The link** (`projects.testrail`) holds the site, account email, project and suite ids, the mapping and the name
  of the secret with the API key, never the key. Linking checks the account, the project and the suite first, and
  refuses a project with several suites without `suiteId`.

## Consequences

- TestRail shows each automated run as its own test run, with links back to the evidence. Teams that want results
  in an existing test run or test plan cannot choose one yet.
- Tests not mapped to a case are not sent; a run with none sends nothing.
- Linking is through the API for now; a studio form can follow.
- Zephyr Scale and Xray (build plan 15.3) can follow the same shape: a mapping, one execution per run, the outbox.

## Alternatives considered

- **Adding results to one long-lived test run per project:** fewer runs in TestRail, but results of different
  environments and branches mix, and closing that run would stop delivery.
- **Creating cases for unmapped tests:** keeps everything in TestRail, but writes into a team's case library without
  review. Mapping stays a person's choice.
- **Only `requirement:`:** simple, but a flow has one requirement, often a Jira story; the link's mapping avoids the
  clash.
