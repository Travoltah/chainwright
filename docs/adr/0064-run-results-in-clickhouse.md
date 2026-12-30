# 0064: Finished runs are copied to ClickHouse by the API, for trends and flakiness

- Status: Accepted
- Date: 2026-12-30

## Context

Postgres holds every run, its steps and their evidence, and answers "what happened in this run" well. M21 asks
different questions, across many runs: how a test's pass rate and duration change over weeks, which steps got slower,
which tests both pass and fail on the same commit (flaky), and how a load test's response times move from release to
release. Those are scans and aggregates over millions of step rows, the work a column store is built for. The
architecture has named ClickHouse for results analytics from the start, and Compose has had a placeholder
`clickhouse` service in the `analytics` profile.

Slice 21.1 settles what goes to ClickHouse, who writes it and when, and what happens when ClickHouse is down.

## Decision

### Postgres stays the record; ClickHouse holds a copy for analysis

Runs keep being written to Postgres exactly as now, by whichever executor ran them. ClickHouse holds a copy of
finished runs, shaped for queries across runs. Nothing reads ClickHouse to show a single run, and losing ClickHouse
loses no results: it can be filled again from Postgres.

ClickHouse is optional. Without `CW_CLICKHOUSE_HOST` the API writes nothing and the trends pages (21.3) say how to
turn them on.

### What is copied

Four tables, one row per:

| Table | One row per | Holds |
| --- | --- | --- |
| `runs` | finished run | project, environment, trigger, commit, status, when it was queued, started and finished, duration, test and step counts |
| `tests` | test (flow file, or flow id) and data row in a run | the run's project, environment and commit, the test, its row, status (failed when a step failed or errored) and duration |
| `steps` | step in a run | as `tests`, plus the step id, position, phase, channel, status, attempts and duration |
| `load_slices` | 5-second slice of a load test step | as `steps`, plus requests, failures, requests a second, p50, p95 and the slowest response (ADR 0063) |

- No messages, outputs or evidence are copied: they can hold customer data, and the trends do not need them. Step
  ids, flow ids and file names are copied; they are written by test authors and name tests, not people.
- Each row repeats the run's project, environment, commit and finish time, so queries need no joins.
- **The commit.** Flakiness is "passed and failed on the same commit", so a run now records the commit its tests came
  from when it starts (`runs.commit` in Postgres): the commit of the pull request for a pull request check, otherwise
  the commit a project linked to GitHub was last pulled at. Projects reading a plain folder have no commit; for them
  flakiness (21.2) falls back to runs close together in time.
- Load test raw samples are not copied: the engine does not keep them (ADR 0063). The slices are what the run page
  shows, and are enough for trends of percentiles over runs.

### Who writes, and when

The API copies runs. A sweep, like the one that triages failed runs (ADR 0048), looks for finished runs not yet copied
(`runs.trends_at` is null), oldest first, 50 at a time, and writes each run's rows to the four tables, then sets
`trends_at`. Runs from both executors end up in Postgres, so one sweep covers runs in the API's process and in the
orchestrator alike, and the orchestrator needs no ClickHouse settings.

- **Retried.** When ClickHouse cannot be reached or cannot take the rows (no connection, a timeout, a wrong password,
  any answer but the two below), the sweep stops, logs one warning, and tries again later, waiting longer each time
  (doubling from the poll interval up to five minutes) until it succeeds; nothing is lost while ClickHouse is down or
  misconfigured. Only when ClickHouse refuses the rows themselves (400 or 413), or the run's rows cannot be made, is
  that one run counted (`runs.trends_failures`) and tried again on later sweeps; after 5 it is marked copied and
  logged, so one bad run does not stop the rest.
- **Writing twice is harmless.** The tables use `ReplacingMergeTree`, ordered by keys that name the row (the run and
  the step's position, for example), so a run written again (after a crash between the insert and setting
  `trends_at`, or by two API replicas at once) replaces its rows instead of adding copies. Queries use `FINAL`, or
  group by the key, to read each row once.
- **Runs finished before ClickHouse was set up** are copied too, oldest first, 50 a sweep: turning it on fills the
  history.
- The API creates the tables when it starts, with `CREATE TABLE IF NOT EXISTS`, in the database named by
  `CW_CLICKHOUSE_DATABASE` (default `chainwright`), which must exist. Changes to the tables later are new statements
  run the same way, recorded in this ADR.

### How the API talks to ClickHouse

Over ClickHouse's HTTP interface with `fetch`: `INSERT ... FORMAT JSONEachRow` with the rows as the body, the user and
password in the `X-ClickHouse-User` and `X-ClickHouse-Key` headers. No client library: the API needs two kinds of
request, and the official client would add a dependency for them.

Settings are separate fields, as for Postgres: `CW_CLICKHOUSE_HOST`, `CW_CLICKHOUSE_PORT` (default 8123),
`CW_CLICKHOUSE_USER` (default `default`), `CW_CLICKHOUSE_PASSWORD`, `CW_CLICKHOUSE_DATABASE` and `CW_CLICKHOUSE_TLS`
(`true` for https).

### Compose and CI

- The `analytics` profile's ClickHouse is pinned (`clickhouse/clickhouse-server:26.8.66.20`, the 26.8 long-term
  release), creates the `chainwright` database and user from `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` in `.env`,
  and has a health check. The API is given its address when `CW_CLICKHOUSE_HOST=clickhouse` is set in `.env`.
- CI's build-and-test job starts the same image, and an integration test runs flows through the API and reads their
  rows back from ClickHouse.

### As built (21.2)

- Flakiness is judged per test and data row, so a row that always fails beside one that always passes is not flaky;
  the flakiest row decides for the test. Without commits, "runs close together in time" became the order of
  results: a result unlike both neighbours is a flip, and two or more flips are flaky (one could be a bad day).
- The trends endpoints read with `FINAL` and pass every value from the request as a ClickHouse query parameter.

### As built (21.3)

- The studio's **Trends** page shows the project's pass rate by day as one line chart (the same chart component as
  load test results), the flaky tests with why and their latest results linking to their runs, and every test. Each
  test's `recent` results came into the API for those links.

## Consequences

- Trends and flakiness (21.2, 21.3) query ClickHouse and never slow down the Postgres that runs use.
- Results reach ClickHouse a few seconds after a run finishes, not as it runs. Live views keep using Postgres.
- ClickHouse being down delays the copy and never fails a run.
- A second copy of results to look after: ClickHouse's data can be dropped and filled again from Postgres by
  clearing `runs.trends_at`.
- Runs record their commit, which the run view can show later.
