# 0017: Orchestrated runs: one activity per step, run state in Postgres, Temporal task queues instead of NATS

> Amended 2026-11-26 (slice 2.4): the run state is a `state` column on `run_flows`, not a separate
> `run_states` table (one row per flow run either way). Saved step values are masked before they are stored, so
> a secret echoed by the system under test never reaches the database; a later step that reads it from an
> earlier response gets `••••`.

- Status: Accepted
- Date: 2026-11-26

## Context

[ADR 0002](0002-temporal-orchestration.md) chose Temporal for durable runs and
[ADR 0010](0010-engine-as-library.md) made the engine a library that Temporal activities call. Slice 2.1 added a
step-level API (`startRun`, `runNextStep`, `finishRun`, `endRun`) with a plain-JSON `RunState`. Before building
the orchestrator (`services/orchestrator`), these questions need answers:

- Where do workflows end and activities begin, and how big can a run's history grow?
- Where does run state live? `RunState.stepValues` holds what the system under test returned, which can include
  personal data or an echoed secret, and Temporal keeps every activity input and output in its history.
- How do steps reach the right workers (API, web, telco, mobile, performance), and who owns a run's browser?
- How do step retries and timeouts relate to Temporal's own retries and timeouts?
- How do we change workflow code without breaking runs in flight?
- Do we still need NATS ([ADR 0008](0008-nats-job-queues.md), proposed) next to Temporal?

## Decision

1. **Workflows.** A run is a `suiteRun` workflow (workflow id = the API's run id). It starts one `flowRun`
   child workflow per flow, and per data row for flows with a dataset, one after another as today (ADR 0034 later let a flow's rows run up to `parallelRows` at once)
   ([ADR 0012](0012-datasets-beside-flows.md), [ADR 0013](0013-suites-from-tags.md)). Child workflows keep each
   history small and let a later slice run rows or flows in parallel.

2. **One activity per step.** `flowRun` loops: call the `runStep` activity, which calls `runNextStep`, until it
   reports the flow is done; then call `endRun`. Skips, `runAlways`, cleanup and statuses stay in the engine, so
   the orchestrated path behaves exactly like `cw run`. Workflow code holds no execution logic; it only loops,
   waits and handles cancellation.

3. **Run state and flows live in Postgres, not in Temporal history.** When a run starts, the API stores a
   snapshot of the selected flows and rows (`run_flows`), so editing a flow does not change a run in flight.
   The `runStep` activity loads the flow and the current `RunState` (`run_states`, one per flow and row), runs
   the step, and in one transaction writes the masked step result, the new state, and the run's progress.
   Activity inputs and outputs carry only ids, positions and statuses. So Temporal history never holds secret
   values, personal data or evidence, and needs no payload encryption for now. The state for position *n + 1* is
   written only after step *n* finishes, so a retried activity starts again from the state before its step.

4. **Secrets are resolved inside the activity**, from the worker's `SecretProvider` (the secrets folder, later
   Vault), for every step. They never appear in workflow inputs, activity payloads or the database.

5. **Step retries and timeouts stay in the engine.** A step's `retry` and `timeout` run inside the activity, as
   in the CLI, so a failed check is a result, not an exception. Temporal's retry policy covers infrastructure
   failures only: a lost worker, a missed heartbeat, a database error. The activity's start-to-close timeout is
   worked out from the step (timeout × attempts + retry delays + a margin), and the activity heartbeats while the
   step runs. If a worker dies mid-step, Temporal runs the step again on another worker, so a step can reach the
   system under test twice; the step's evidence says so.

6. **Task queues per channel.** Workflows run on `chainwright-flows`. The `runStep` activity is sent to the
   queue for the step's channel: `chainwright-api` (API and database), `chainwright-web`, `chainwright-telco`
   (USSD and SMS), `chainwright-mobile`, `chainwright-perf`. A worker process serves the queues listed in
   `CW_WORKER_QUEUES`; Compose runs one orchestrator that serves them all. Each queue scales on its backlog.

7. **One worker owns a run's browser.** Web sessions live in the adapters ([ADR 0014](0014-web-channel-playwright.md)).
   The first web step of a flow run goes to `chainwright-web`; the worker that takes it answers with its own
   queue name (`chainwright-web/<worker id>`), and every later web step and `endRun` of that flow run go there.
   If that worker is lost, the remaining web steps end in `error` with a plain message ("The browser for this
   run was lost when its worker stopped"); cleanup still runs. Workers close browser sessions that see no step
   for 30 minutes.

8. **Cancellation always runs cleanup.** Cancelling a run cancels the current activity (through its heartbeat
   and the engine's abort signal); the rest of the main steps are skipped as cancelled, and teardown runs in a
   non-cancellable scope.

9. **Long waits use no worker.** A step that waits for something slow (an SMS, a callback) is split into short
   checking activities with durable timers between them in the workflow, so a 10-minute wait holds no worker.
   Built in slice 2.6: a wait is written as a step that retries with a delay; each attempt is one `runStep`
   activity and each delay is a workflow timer (`durableRetries` in the engine).

10. **Versioning.** Workflow code stays small and deterministic; behaviour changes go into activities and the
    engine, which can change freely. A change to workflow code uses `patched()` markers, or a new workflow type
    for large changes, and CI replays recorded histories against the new code. Activity inputs, outputs and the
    `RunState` shape change only by adding optional fields; `RunState` gets a `version` field when it first
    changes. Deployments use Temporal worker versioning so runs in flight finish on the code that started them.

11. **NATS is not needed.** Temporal task queues already give durable queues, routing to the right workers,
    retries, heartbeats and backlog metrics. Live run events reach API instances through Postgres
    (`LISTEN`/`NOTIFY` after each step is stored), and the stored rows remain the source of truth for replay.
    ADR 0008 is superseded and NATS leaves the Compose stack.

12. **The in-process executor stays** for tests and single-machine installs, behind the same `RunExecutor`
    interface; `CW_RUN_EXECUTOR` (`in-process` or `temporal`) picks one.

## Consequences

- The orchestrated path and the CLI run the same engine code step by step, and tests compare them.
- Temporal history holds ids and statuses only. Personal data stays in Postgres, where the API already stores
  results, under the same access rules.
- Every step costs a few Postgres writes and three history events. A flow of 1,000 steps stays far below
  Temporal's history limits.
- Steps can run twice after a worker crash. Flows that move money should check before they act, or accept
  that a lost worker shows up as a duplicate the evidence explains.
- One fewer service to operate (no NATS). Queue-depth scaling uses Temporal's task-queue backlog instead.
- Web runs are tied to one worker; losing it ends that flow run's web steps. Recording and replaying a
  browser session to move it is out of scope.

## Alternatives considered

- **Whole flow as one activity:** simplest, and the walking skeleton (2.3) starts there, but a crash loses the
  whole flow's progress and long waits hold a worker.
- **`RunState` in Temporal history with an encrypting payload codec:** fewer database writes, but every worker
  needs the encryption key, history grows with response bodies, and personal data sits in a second store.
- **Step retries as Temporal activity retries:** uses Temporal's features directly, but a failed check would have
  to be thrown as an error to retry and returned as a result on the last attempt, and the CLI and the platform
  would retry differently.
- **Keep NATS for runner jobs:** NATS would be a second queue with its own retries and visibility next to
  Temporal's, for no capability we need. It can return if a non-Temporal consumer needs a stream.
- **Move a browser session between workers:** Playwright cannot move a live page between processes;
  replaying steps on a new browser would repeat side effects.
