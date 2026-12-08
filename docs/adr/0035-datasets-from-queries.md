# 0035: Datasets can come from a read-only database query, run once when the run starts

- Status: Accepted
- Date: 2026-12-08

## Context

Datasets live beside flows as files or inline rows (ADR 0012). Some test data is not known when the flow is
written: the wallets that are active in the test database today, the agents with float left, the orders created
by last night's batch. Teams copy such rows into CSV files by hand, and the files go stale. Build plan slice 6.5
asks for datasets generated from database queries.

Constraints:

- Rows must be known before any row runs: output numbers rows, `--row n` picks one, the orchestrator snapshots
  every row (ADR 0017), and `parallelRows` schedules them (ADR 0034).
- A query must not change the test database just by being run to find test data.
- Each row is a full run; a query that returns a whole table would start thousands.

## Decision

1. **A third form of `data:`**: `{ connection, query, params }`. The query runs once, when the run starts, on a
   connection from the environment's `databases:` (default `default`), and each result row is a data row, its
   columns becoming `${data.<column>}`.
2. **The Database channel runs it**, so connections, password secrets, drivers and read-only mode work exactly as
   for database steps. The query must start with `SELECT` or `WITH`, checked by validation and again before it
   runs, so it is read-only even on a writable connection.
3. **Values come from env, secrets and context only.** No row or step exists yet; validation says so.
4. **At most 500 rows**, and at least one. Either limit stops the flow with a message saying how to narrow the
   query. A failing query stops only its flow; in a suite it is reported like an invalid file and the others run.
5. **The query runs where the run is prepared, with the run's environment.** `cw run` reads it before running
   (slice 6.5). For runs started through the API, `prepareRun` leaves such flows without rows and
   `resolveQueryRows` (in `packages/runs`) fills them in with the environment's env values, databases and
   secrets: the in-process executor just before it runs, the Temporal executor just before it snapshots the
   rows, and a scheduled run's worker before its snapshot (slice 6.5b). The workers then run fixed rows, so a
   retried or resumed run never queries again. When one row was asked for, only that row of the result is kept.

## Consequences

- Flows can follow the test database without hand-copied files.
- A run's rows depend on the database at the moment it starts; the run's results record each row's values, so a
  failure can still be reproduced with `--data` or inline rows.
- Validation cannot know a query's columns, so missing-column warnings appear when `cw run` has the rows.
- The studio's flow listing shows no row count for such flows.

## Alternatives considered

- **Running the query in a setup step and looping over its result.** Flows have no loops, and one run with many
  rows would lose per-row results, `--row` and parallel rows.
- **Generating a dataset file with a command (`cw data refresh`).** Files go stale between refreshes, and
  committing real customer rows to Git is a privacy risk.
- **No row limit.** A missing `WHERE` would start a run per table row.
