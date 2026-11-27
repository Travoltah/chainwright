# 0019: Schedules as Temporal schedules that start a fresh run when they fire

- Status: Accepted
- Date: 2026-11-27

## Context

Teams want suites to run on their own: a smoke suite every weekday morning, a full regression every night.
Runs already go through Temporal ([ADR 0017](0017-orchestrated-runs.md)), which has durable schedules: they
survive restarts, can be paused, and say when they fire next.

When a schedule fires, nobody is calling the API. Someone has to turn "run the `smoke` tag against `staging`"
into a stored run with flow snapshots, using the flows as they are at that moment, not as they were when the
schedule was created. Until now only the API could do that, because only the API read the flows folder.

## Decision

1. **A row and a Temporal schedule with the same id.** `POST /v1/projects/:projectId/schedules` stores a row in
   the new `schedules` table (name, cron, time zone, environment name, selection, paused) and creates a Temporal
   schedule whose id is the row's id, in one transaction: if Temporal refuses, nothing is saved. `PATCH`,
   `DELETE` and deleting the project change or remove both. The row is what the API lists; Temporal decides
   when to fire.
2. **The schedule starts `scheduledRun`, which prepares the run when it fires.** Its only input is the schedule
   id. Its first activity, `startScheduledRun`, reads the schedule, the environment and the flows folder as they
   are now, stores the run (`trigger` `schedule`, `created_by` `schedule:<name>`, `schedule_id`) and snapshots
   the flows, exactly as the API does for `POST /runs`. The workflow then runs `suiteRun` as a child whose
   workflow id is the run id, so the run is read, followed live and cancelled like any other.
3. **Run preparation is shared.** Choosing flows from paths and tags (`prepareRun`, `projectFolder`) moved from
   the API to `packages/runs`, and the orchestrator reads the flows folder too (`CW_FLOWS_ROOT`, the same folder
   the API reads; Compose mounts it into both).
4. **A schedule that can no longer run still leaves a record.** A deleted environment, a missing folder or a
   selection that matches nothing stores the run as `error`, with a message saying what to fix. A schedule whose
   row is gone starts nothing.
5. **Retries do not make duplicate runs.** The run id is made in the workflow (deterministic `uuid4()`), so a
   repeated `startScheduledRun` finds the run it stored and replaces its snapshot; no step has run yet.
6. **Policies.** A firing while the schedule's last run is still going is skipped (overlap `SKIP`; the workflow
   waits for its run). After an outage, only firings missed in the last 10 minutes are made up. `POST
   .../schedules/:scheduleId/trigger` starts a run now, even when paused or busy (overlap `ALLOW_ALL`).
7. **Five-field cron in an IANA time zone.** The API checks each field and the time zone itself, so mistakes get
   a message naming the field, before Temporal sees them. Default time zone `UTC`.
8. **Temporal mode only.** With `CW_RUN_EXECUTOR=in-process` there is nothing to fire a schedule, so creating one
   answers `409 schedules_need_temporal`.
9. **Selection is checked when the schedule is saved**, the same way as a run request, so a typo in a path or
   environment is found at once rather than at 6 the next morning.

## Consequences

- Scheduled runs use the flows and environment as they are when they fire. Changing a flow changes what the
  next scheduled run does, but never a run in flight (snapshots, ADR 0017).
- The orchestrator now reads the flows folder. Installations that split the API and the orchestrator across
  machines must give both the same flows (until Git sync, M5, gives both the same source).
- Temporal history holds only the schedule id and run id. Selection and results stay in Postgres.
- Rows and Temporal schedules can drift apart (for example after resetting Temporal's database). A schedule
  missing in Temporal shows `nextRuns: null`; saving it again with `PATCH` creates it again. A Temporal schedule
  whose row is gone starts nothing.
- Runs list `scheduleId`, so a schedule's history can be found; deleting a schedule keeps its runs.

## Alternatives considered

- **Store the prepared flows when the schedule is created:** simpler for the worker, but every scheduled run
  would use months-old flows.
- **The API prepares the run, called back by Temporal** (an activity served by the API, or an HTTP call with a
  token): keeps flows in one process, but puts a Temporal worker (and its native core) in the API, or a
  long-lived token in Temporal.
- **A cron library in the API process:** no Temporal needed, but firings are lost while the API is down and
  several API instances would each fire.
- **Temporal cron workflows (`cronSchedule` on a workflow):** older and less capable than schedules (no pause,
  no "next runs", no trigger now).
