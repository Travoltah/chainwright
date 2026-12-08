# 0034: Data rows run in parallel only when the flow asks, up to 16 at a time

- Status: Accepted
- Date: 2026-12-08

## Context

A flow with a dataset runs once per row, one row after another (ADR 0012). Large datasets (fifty subscribers, every
tariff band) make runs slow, and most of the time is spent waiting on the system under test. Running rows at the
same time would help, but it is not always safe:

- Rows may touch the same records (one shared agent float, one test merchant). Run together, they see each other's
  changes and fail in ways that do not happen one at a time.
- The system under test, and its test environment, may not cope with many sessions at once.
- Output must stay readable: a row's steps belong together.

## Decision

1. **Opt-in per flow.** A flow sets `parallelRows: <n>` (a whole number from 1 to 16) to let up to `n` of its rows
   run at the same time. Without it rows run one after another, as before. The person who writes the flow knows
   whether its rows are independent, so the setting lives in the flow file and is reviewed with it.
   `cw run --parallel-rows <n>` overrides it for one run (`1` forces one at a time).
2. **A fixed upper limit of 16**, so a typo cannot open hundreds of sessions against a test environment.
3. **The engine owns the scheduling.** `runFlowForRows(flow, rows, { concurrency })` keeps up to `concurrency` rows
   running: each row is still its own `runFlow` with its own saved values and browser session; adapters and their
   database pools stay shared (a pool's `maxConnections` still caps queries at once, and extra queries wait).
   Results stay in dataset order whatever order rows finish in. After a cancellation no new row starts.
4. **Events say which row they belong to.** `onEvent(event, row)` receives the row with every step event, because
   rows that run together interleave their events. The CLI holds each row's lines and prints the row as one block
   when it ends.
5. **The API and the orchestrator follow the same setting** (slice 6.4b). Run preparation copies `parallelRows`
   into each suite entry. The in-process executor passes it to the engine. The Temporal `suiteRun` workflow takes
   an optional `parallelRows` list (one limit per flow) and starts up to that many row children at once; the field
   is left out when every limit is 1, so runs started before it replay unchanged.
6. **Step positions follow the order steps finish.** Stored positions and event ids only grow, so a live event
   stream (which skips ids it has passed) misses nothing. While rows run together, which step will finish next is
   not known when one starts, so an in-process run sends that step's `step:start` together with its `step:end`,
   as Temporal runs always do.

## Consequences

- Datasets of independent rows finish several times faster from the CLI.
- With `parallelRows`, rows print in the order they finish, not dataset order; reports (JSON, JUnit, evidence) keep
  dataset order.
- Steps in rows that run together share database pools, so a pool smaller than `parallelRows` makes queries wait;
  the step timeout includes that wait.
- While rows run together, the studio's live view shows each step when it finishes, not while it runs.
- Steps of different rows interleave in a run's step list; the studio groups them by row.

## Alternatives considered

- **A CLI option only.** Every caller would have to know which flows are safe; schedules and pull request checks
  have no command line. The flow file is the one place all callers read.
- **Parallel by default.** Faster, but rows sharing records would fail at random; such failures are the hardest to
  diagnose.
- **No upper limit.** Left to each team, a typo could flood a shared test environment.
