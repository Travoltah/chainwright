# 0036: The flows of a suite run in parallel only when the run asks, up to 16 at a time

- Status: Accepted
- Date: 2026-12-08

## Context

A suite runs its flows one after another (ADR 0013). A nightly suite of forty flows, most of them waiting on
APIs and pages, takes forty times as long as its slowest flow needs. ADR 0034 let a flow's data rows run
together; build plan slice 6.6 asks for the same between the flows of a suite, opt-in.

Constraints:

- Whether two flows can run at the same time depends on both of them (shared accounts, balances, records), so no
  single flow file can say it.
- Results, reports and evidence must not change shape or order with the setting.
- Output must stay readable: a flow's steps belong together.
- `--fail-fast` and cancellation must still stop the suite promptly.

## Decision

1. **Opt-in per run.** `cw run --parallel-flows <n>` lets up to `n` flows of the suite run at the same time.
   Without it flows run one after another, as before. The choice belongs to whoever picks the suite, so it sits
   with the other run options (paths, tags, `--fail-fast`), not in flow files. Runs started through the API take
   the same choice as `parallelFlows` in the run request, and schedules and pull request checks store it with
   their selection (slice 6.6b).
2. **The same upper limit as rows, 16** (`MAX_PARALLEL_FLOWS`). Each flow still runs its rows up to its own
   `parallelRows`, so at most `parallelFlows × parallelRows` runs are in progress at once.
3. **The engine owns the scheduling.** `runSuite(entries, { parallelFlows })` keeps up to that many flows running;
   each free slot takes the next flow in suite order. Adapters and database pools stay shared, as between rows.
   `flows` in the result stays in suite order whatever order flows finish in.
4. **Fail-fast and cancellation stop new flows, not running ones.** After a failed flow (with `failFast`) or a
   cancellation no flow starts; the flows already running finish, and the rest are listed in `notRun` in suite
   order.
5. **Events say which flow they belong to.** `onEvent(event, row, flow)` and `onRow(event, flow)` receive the
   flow's place, file and id, because flows that run together interleave their events. The CLI holds each flow's
   lines and prints the flow as one block when it ends.
6. **The API and the orchestrator follow the run's setting** (slice 6.6b): the in-process executor passes it to
   the engine and places steps in the order they finish (ADR 0034, point 6); the Temporal `suiteRun` workflow
   takes an optional `parallelFlows` and starts up to that many flow groups at once, the field left out when it
   is 1 so runs started before it replay unchanged. Run requests, schedules and pull request checks validate it
   (1 to 16) and store it in their selection; selections stored before it count as 1.
7. **The studio offers it where several tests are chosen** (slice 6.6c): a "Tests at the same time" field (1 to 16,
   default 1) in the run form for several tests and in the pull request checks form, and a line on the run page
   when a run used more than 1. Schedules have no studio form yet; they take it through the API.

## Consequences

- Suites of independent flows finish several times faster.
- With `--parallel-flows`, flows print in the order they finish; the summary, JSON, JUnit and evidence keep suite
  order.
- Flows that share test data can fail at random when run together; the setting is off unless asked for, and the
  guide says to use it only for flows that do not share records.
- With `--fail-fast`, flows that were already running when one failed still finish and appear in the results.

## Alternatives considered

- **A setting in each flow file** (as for `parallelRows`). A flow cannot know which other flows it will be run
  with; the same flow may be safe in one suite and not in another.
- **Parallel by default.** Faster, but flows sharing records would fail at random.
- **Cancelling running flows when one fails with `--fail-fast`.** Their steps would end half-done, possibly
  leaving test data changed with no teardown; letting them finish keeps cleanup intact.
