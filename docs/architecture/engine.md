# Run engine

The engine (`packages/engine`) runs one flow and returns a result with every step's status,
evidence and checks. It is deterministic: given the same flow, environment and system responses,
it does the same thing every time and makes no AI calls. This page must match `src/runner.ts`.

## Where it fits

The engine is a library. The `cw` CLI and the control-plane API call `runFlow` directly. The Temporal
orchestrator (milestone M2) calls the same library one step at a time inside workflow activities
([Orchestrated runs](#orchestrated-runs)), so the behaviour described here is the behaviour everywhere
([ADR 0010](../adr/0010-engine-as-library.md)).

```mermaid
flowchart LR
  CLI["cw run"] --> E["runFlow()"]
  ORCH["Temporal activities (M2)"] --> S["runNextStep()"]
  E --> R["Adapter registry"]
  R --> API["API adapter"]
  R --> DB["DB adapter (Postgres)"]
  R --> WEB["Web adapter (Playwright)"]
  R --> USSD["USSD adapter"]
  R --> SMS["SMS adapter (Telco Sim inbox)"]
  E --> REP["JUnit / JSON result"]
```

## Run order

1. **setup** steps, in order.
2. **steps**, in order.
3. **teardown** steps, in order. These always run.

When a setup or main step does not pass (status `failed`, `error` or `not_compiled`), later setup and
main steps are **skipped**, except steps marked `runAlways: true`.

A teardown step, or a `runAlways` step, is skipped with a clear message when it reads values from a
step that never produced any (for example, a reversal that needs `${dial.txnRef}` when `dial` was
skipped). Problems in teardown never block other teardown steps.

## One step at a time

`runFlow` is a loop over a step-level API (build plan slice 2.1), so an orchestrator can run each step
separately, for example as one Temporal activity per step:

```ts
let state = startRun(flow);                        // RunState: plain JSON
const results: StepResult[] = [];
for (let next; (next = await runNextStep(flow, state, { env, secrets, adapters })) !== null; ) {
  state = next.state;                              // store or pass on the new state
  results.push(next.result);                       // masked, like runFlow's step results
}
const result = finishRun(flow, state, results);
const evidence = await endRun(state, adapters, { passed: result.status === 'passed' }); // ends per-run state, such as the browser; returns its video and trace
```

- `RunState` holds `runId`, `flowId`, `startedAt`, `next` (position in setup, steps, teardown), `blocked`
  (an earlier setup or main step did not pass) and `stepValues` (what each finished step saved). It survives a
  JSON round trip, and `runNextStep` never changes the state it is given.
- **Generated values** (`${gen.*}`, [ADR 0047](../adr/0047-test-data-manager.md)). `RunState` also holds the run's
  `seed` and data `row`; `startRun(flow, { seed, row })` makes a new 16-character seed when none is given. Each
  value is HMAC-SHA256 of the seed over the flow id, the row and its place: `step:<id>` (or `step:<id>.assert`)
  or `context.<name>`, plus the template's and the generator's position in the field. So a retried step, or a
  step run again from a stored state by another worker, gets the same value, and `ValueGenerator` needs no memory
  of earlier steps. `runFlowForRows` and `runSuite` use one seed for every row and flow and return it as `seed`;
  the JUnit report holds it as the property `chainwright.seed`.
- **Element fingerprints** ([ADR 0048](../adr/0048-self-healing-and-triage.md), slice 12.2). With
  `fingerprints: true` in the options (the API and the orchestrator set it; `cw run` does not), the web adapter
  reads the element of each `click`, `fill`, `select`, `check`, `uncheck`, `press` (with a target) and `read` before
  the action, in the page: Playwright's role and accessible name, tag, visible text, an allow-list of attributes
  (never a field's value), field labels and the nearest heading, up to three named containers, its box as fractions
  of the viewport, its index among elements of its kind, the page's path and title, and a PNG of the element
  (`packages/engine/src/adapters/fingerprint.ts`). A missing or ambiguous element fails there with the action's
  usual message. Only a step that passes keeps them, as `StepResult.fingerprints`; they are masked like the rest of
  the result, except the picture. The control plane stores them with `saveFingerprints` (`packages/runs`), one row
  per project, flow file, step and action in `element_fingerprints`, replaced by later passing runs.
- **Healing candidates** (ADR 0048, slice 12.3). With a `healer` (it finds a stored fingerprint by flow file, step
  and action) and the flow's `file` in the options (`runSuite` sets `file` from each entry), the web adapter gets
  `ctx.fingerprintFor(action)`. When a healable action's element is missing ("Could not find ..."), and `web.heal` is
  not `off`, it lists the page's visible, enabled elements in one in-page script (up to 500, with an approximate role
  and accessible name; for `read`, elements with their own text too). `rankElements` (`packages/engine/src/heal.ts`)
  scores the elements of the same family against the fingerprint by weighted rules: test id, `id` and `name`
  attributes, name, text, labels, containers, other attributes, place on the page and index. The winner needs at
  least 0.80 and a lead of 0.10. `targetsFor` lists readable targets for it (role and name, label, test id,
  placeholder, text, title, alt; the old `within` kept when it still applies), and the first that finds only that
  element becomes the candidate. The step still ends in `error`. The `StepError` carries a `HealResult` (`action`,
  `from`, `candidate` with `target`, `description`, `score` and `evidence`, the `best` three, or a `reason`), kept as
  `StepResult.heal`, with a screenshot "Likely fix outlined". It is best effort, at most 10 seconds, and a healer
  that fails gives nothing. The control plane's healer is `StoredFingerprints` (`packages/runs`), and the result is
  stored in `run_steps.outputs.heal`.
- **Healing within a run** (slice 12.3d). `RunOptions.heal` (`off`, `suggest` or `use`; `HealMode`) reaches the
  adapter as `ctx.heal` and wins over `web.heal`. In `use` mode, when a heal finds a candidate, the web adapter runs
  the action again on its target. If that works the action counts as done, the old target's JSON and the candidate
  go into the web adapter's run memory (`healedTargets`, kept in the run state across steps, retries and
  activities), and the step's output carries the first heal with `used: true`. Later actions on the same old target
  use the new one at once (`used` and `carried`). Healed and carried actions record no fingerprint. The runner copies
  `output.heal` onto the step result, so a passed step with `heal.used` is healed; JUnit (`healedLine`) adds a
  `healed` property and a `system-out` line to its test case. If the retry fails, the step errors with the reason.
- **Rejected fixes** (slice 12.4). A healer may also have `rejected(place)`, the `targetKey` of each fix a person
  rejected for that action; the web adapter gets it as `ctx.rejectedFor`. When the candidate's target is one of them,
  the heal has no candidate and its reason says a person rejected it, so it is neither proposed nor used.
  `StoredFingerprints` reads them from `heal_proposals`; `saveHealProposal` (`packages/runs`) stores each candidate.
- **Healing by meaning** (slice 12.3c). A healer may also have `similarity(place, fingerprint, names)`, which says
  how alike in meaning, from 0 to 1, the fingerprint's name is to each name; the web adapter gets it as
  `ctx.similarityFor`. After ranking by rules, `meaningPool` picks the 20 best elements that have a name, and
  `rankElements` ranks again with those numbers: an element's name feature is the better of its spelling score and
  its meaning. A healer that returns nothing or fails leaves the rules result. `StoredFingerprints` does it with a
  `TextEmbedder` (the LLM gateway's `POST /v1/embed`): it embeds the page's names, plus the fingerprint's name the
  first time, stores that vector and its model on the fingerprint's row, and stops asking for the rest of the run
  when the gateway has no embedding model.
- **Visual checks** ([ADR 0056](../adr/0056-visual-checks.md), slice 16.1). `RunOptions.baselines` (`Baselines`:
  `get(key)` and, when the run writes new ones, `put(key, png)`; `BaselineKey` is file, flow id, name and browser)
  reaches the adapter as `ctx.baselines` for the flow's `file`. `fileBaselines(root, { update })`
  (`packages/engine/src/baselines.ts`) keeps them at `<flow folder>/screenshots/<flow id>/<name>-<browser>.png`;
  `cw run` uses it, with `update` from `--update-screenshots`. For `expect: { screenshot }`, the web adapter takes a
  PNG (page, full page or element; animations stopped, caret hidden, `mask` targets painted `#FF00FF`) and compares
  it with `compareImages` (`packages/engine/src/visual.ts`): a pixel differs when a channel is more than 24 apart,
  and the check passes when the sizes match and at most `tolerance` of the pixels differ. It tries again every 150 ms
  until it matches, two screenshots in a row are the same, or `actionTimeout` is up. A difference fails the step with
  the screenshot, the baseline and a difference image (`encodePng`); no baseline fails it with the screenshot; with
  `put`, either writes the screenshot and passes. Without `ctx.baselines` the step ends in error. PNGs are read and
  written by the engine itself (8-bit, not interlaced) with `node:zlib`. A failed check also sets
  `StepResult.visual` (`VisualFailure`: name, browser, `missing` or `changed`, and the share of pixels that differ),
  and a store can say how to approve (`howToApprove`, `howToUpdate`), which the message uses. The control plane's store
  is `StoredBaselines` (`packages/runs`, the project's approved baselines, ADR 0057), and `saveScreenshotReview`
  opens a review from a step's `visual` and pictures. With `figma: { frame, token }` (slice 16.3, ADR 0059) the
  expected picture is the frame instead: `fetchFigmaFrame` (`packages/engine/src/figma.ts`) asks Figma's images API
  for a 1x PNG (`web.figmaApiUrl`, default `https://api.figma.com`) and downloads it; the same comparison runs,
  `ctx.baselines` is not needed or written, and a failure has the screenshot, the design and the difference but no
  `visual`, so no review opens.
- **Recorder** ([ADR 0060](../adr/0060-web-recorder.md), slice 17.1, `packages/engine/src/recorder.ts`).
  `Recorder.attach(context)` exposes a binding and adds `RECORDER_SCRIPT` to every page of a Playwright context. In
  the page, capture-phase listeners for trusted clicks, input, changes and Enter or Escape work out a target at that
  moment, using the same matching as `locate` (case-insensitive substrings for names): label, then placeholder for
  fields, then role and name, `exact`, `data-testid`, role with `nth`, text, and a CSS path last. `toRecording`
  merges typing into one `fill`, turns values that `looksSecret` into `${secrets.<name>}` (the value is dropped), and
  starts with `goto`, relative to `web.baseUrl` when under it; `actionsYaml` writes one action per line.
  `recordInBrowser` opens a headed browser with the `web:` settings and returns the recording when the window closes.
  `RecordingSession` (slice 17.2) is the same in a headless browser used from elsewhere: `onFrame` gives JPEG pictures
  (Chromium's screencast, else a screenshot twice a second when the page changed), `click`, `type`, `press` and
  `scroll` act on the page, a link that opens a new window is followed in the same one, and `recording()` gives the
  actions so far. The YAML writing (`actionsYaml`, `recordedFlowText`) is in `packages/flow-schema/src/recorded.ts`.
- **Mobile recorder** ([ADR 0062](../adr/0062-mobile-recorder.md), slice 19.6a, `packages/engine/src/recorder-mobile.ts`).
  `MobileRecorder` does each action the person picks as a one-action mobile step through its own `MobileAdapter`
  (screenshots and healing off), and records it only when it passes. `start()` records `launch`; `screen()` reads
  the screen through `MobileAdapter.screen()` and numbers its elements (`outlineLine`), each with the first target
  from `mobileTargetsFor` that finds only it (fields: hint first), else with `nth`, else its `xpath`; `tap`, `type`,
  `press`, `swipe` and `hideKeyboard` pick from that list, by number or through `numberOf(name)` (exact name, text,
  label, hint or test id, else the one that contains it); `screen()` waits up to 5 s for two equal page sources
  after an action. Typed values that `looksSecret` (password fields, fields
  named like a PIN) become `${secrets.<name>}`. `finish()` ends the Appium session and returns the `Recording`.
- **No secret values in the state.** Pass `secrets` to every `runNextStep` call. `stepValues` holds what the
  system under test returned, which can include personal data (and a secret, if the system echoes one), so
  store the state as carefully as results.
- `runNextStep` returns `null` after the last step and refuses a state that belongs to another flow. It emits
  `step:start` and `step:end` through `onEvent`, as `runFlow` does.
- **`signal`** (an `AbortSignal`) stops the running setup or main step at once, including a wait between
  retries: it ends in `error` with "The run was cancelled during this step" (`CANCELLED_MESSAGE`), without
  further retries, and later main steps are skipped. **Teardown steps are never interrupted**; they have their
  own timeouts.
- **`cancelled: true`** skips setup and main steps, `runAlways` ones included, with "Skipped because the run was
  cancelled"; teardown steps still run.
- **`durableRetries: true`** (slice 2.6) returns between retry attempts instead of waiting in the process. When an
  attempt fails and the step has attempts left and a `delay`, the result has `retryInMs`, and the state keeps
  `next` and records the attempts so far in `attempt` (`{ number, startedAt, status }`). Call `runNextStep` again
  after the delay to run the next attempt. The final result counts every attempt, and its duration runs from
  the first attempt; `step:start` and `step:end` are emitted once. A step waiting to retry when the run is
  cancelled ends in `error` with `CANCELLED_MESSAGE` and the attempts it made.
  It also lets adapters hand back a long wait (`AdapterContext.durable`): an adapter throws `WaitAgain(waitUntil,
  resumeInMs)`, the result has `retryInMs` = `resumeInMs`, and `attempt` gets `waitUntil` (ISO) with `number` still
  counting only finished attempts. The next call continues the same attempt, giving the adapter
  `AdapterContext.waitUntil`. The SMS adapter does this for waits with more than 30 seconds left: it checks for
  5 seconds, then hands back for 10.
- **`memory`** in the state holds each adapter's memory for the run, by channel (`AdapterContext.memory`, a plain
  JSON object the adapter changes in place). It carries across steps, calls and workers; the SMS adapter keeps the
  ids of messages its steps matched there (`memory.sms.taken`).
- **`stepTimeBudget(step)`** is the longest a step can take: every attempt's timeout plus the delays between
  attempts. With `{ durableRetries: true }`, a step whose retries have a delay counts one attempt (each call runs
  one), and an SMS step without its own `timeout` counts at most 30 seconds of wait plus 5 (longer waits are handed
  back). Orchestrators set their own timeouts from it.
- **`runFlow`, `runFlowForRows` and `runSuite` take `signal` too** (cancelling a whole run): the running step
  stops, the rest of the flow is skipped, its teardown runs, and no further rows or flows start (they are listed
  as not run).
- Skips, `runAlways`, cleanup and the final status follow the rules above exactly: tests run flows both ways,
  passing the state through JSON with new adapters for every step, and compare the results.
- API and database steps can run with new adapters for each step. **Web steps keep a browser session per run
  inside the adapters**, so every step of a run with web steps must use the same adapter registry (one worker
  owns the run's browser).

## Orchestrated runs

Runs started through the API will run as Temporal workflows ([ADR 0017](../adr/0017-orchestrated-runs.md)),
built in milestone M2. The engine's part is the step API above; everything else belongs to the orchestrator.

| Piece | Where | Holds |
|---|---|---|
| `scheduledRun` workflow | Temporal, `chainwright-flows` queue; started by a Temporal schedule | Stores a fresh run from the schedule (`startScheduledRun`), then runs it as a `suiteRun` child |
| `suiteRun` workflow (id = run id) | Temporal, `chainwright-flows` queue | The list of flows and rows; starts one `flowRun` child per flow and per row, one after another (up to `parallelRows` rows of a flow at once) |
| `flowRun` workflow | Temporal, `chainwright-flows` | Loops: `runStep` until done, then `endRun`. No execution logic; handles cancellation and durable waits |
| `runStep` activity | Worker on the step's channel queue | Loads the flow snapshot and `RunState` from Postgres, resolves secrets, calls `runNextStep`, writes the masked result and new state in one transaction, returns only the status |
| `endRun` activity | The worker that owns the run's browser, or any | Calls `endRun` to close per-run adapter state |

- **Same behaviour as the CLI.** Skips, `runAlways`, cleanup, step retries and step timeouts all run inside
  `runNextStep`. Temporal retries an activity only when the infrastructure fails (a lost worker, a database
  error), which can make a step reach the system under test twice; its evidence says so.
- **Nothing sensitive in Temporal history.** Activity inputs and outputs are ids, positions and statuses.
  Flows, `RunState` and results stay in Postgres; secrets stay in the worker's secrets folder.
- **Queues per channel:** `chainwright-api` (API and database), `chainwright-web`, `chainwright-telco`,
  `chainwright-mobile`, `chainwright-perf`. A step goes to the queue of its channel (USSD steps to
  `chainwright-telco`; load tests to `chainwright-perf`, whose workers need k6: the orchestrator image has it, `CW_K6`
  names another program, and the environment's `perf.k6` is never used). A step that no worker takes from its queue within 10 minutes (`queueWaitMs` on the
  workflow input) ends in `error` with a message naming the queue and the `CW_WORKER_QUEUES` value that serves
  it; the run goes on to its cleanup. The error is recorded by a worker on `chainwright-flows`.
- **One worker owns a run's browser.** After the first web step, every later web step and `endRun` of that flow
  run go to that worker's own queue. If the worker is lost, the remaining web steps end in `error`; cleanup
  still runs.
- **Cancellation** skips the remaining main steps and still runs teardown. **Long waits** become durable
  timers between short checking activities, so they hold no worker. In flows, a wait is written as a step that
  retries with a delay (check every 30 seconds, up to 10 times).
- The in-process executor (`RunExecutor`) stays for tests and single-machine installs.

**Built (slice 2.4).** `services/orchestrator` runs a flow one activity per step:

1. The caller stores a snapshot of the flow (and data row) in `run_flows` with its starting `RunState`
   (`snapshotFlows()`), then starts the `flowRun` workflow with the flow run's id.
2. `planFlow` (on `chainwright-flows`) returns each step's channel and time budget (`stepTimeBudget`).
3. For each step, `runStep` runs on the queue of the step's channel. It loads the snapshot and state, resolves
   secrets, calls `runNextStep`, and in one transaction stores the masked step result in `run_steps`, the new
   state in `run_flows.state`, and marks the run `running`. It heartbeats while the step runs.
4. `finishFlow` stores the flow run's status (`passed`, `failed`, `incomplete` or `cancelled`).

- **Activity timeouts** are the step's time budget (`stepTimeBudget` with durable retries) plus one minute.
  Temporal retries an activity only when a worker is lost or a heartbeat is missed (30 seconds by default), up
  to 5 times. A repeated step gets a log entry in its evidence: "This step ran again (attempt 2) because the
  worker running it before stopped or lost contact".
- **`runStep` is idempotent:** asked again for a step whose result is stored, it returns the stored outcome
  without calling the system under test again; asked for a step out of order, it fails without retrying.
- **Saved values are stored masked.** A secret that the system under test echoed back is stored as `••••` in
  `run_flows.state`, so a later step that reads it from an earlier response gets `••••`. Read secrets with
  `${secrets.name}` instead. This is the one difference from `cw run`.
- **Cancellation:** the running step is stopped through the engine's `signal` (it ends in `error` with "The run
  was cancelled during this step"), the remaining setup and main steps are skipped as cancelled (`cancelled`
  option), teardown runs, and the workflow ends cancelled.
- **Web steps:** the worker that runs a flow run's first web step keeps its browser in an adapter pool and
  reports its own queue (`chainwright-web/<worker id>`); later web steps and `endRun` go there. If no worker
  takes them within a minute, the browser counts as lost and those web steps end in `error`. Workers close
  browsers idle for 30 minutes. Other channels create adapters per step.
- **Runs (slice 2.5).** The API stores one `run_flows` row per flow, or per data row for flows with a dataset
  (`snapshotSuite()` in `packages/runs`), and starts `suiteRun` with the run id as its workflow id. `suiteRun`
  runs one `flowRun` child per flow and row, one after another (`<run id>/flow-1-row-2`); for a flow with
  `parallelRows` the input's `parallelRows[g]` lets up to that many row children run at once (ADR 0034), and once
  one ends in an error or cancellation no new row starts. With `parallelFlows` in the input (left out when it is 1,
  so older runs replay unchanged) up to that many flows run at once, each taking the next flow in order (ADR 0036).
  No flow starts after the first failed flow with `failFast` (running ones finish), and then it calls `finishRun`, which rebuilds the suite result from the stored steps
  and stores the run's status, summary and JUnit report. A cancellation reaches the running child, which still
  runs its cleanup; the run ends `cancelled`.
- **Pools (slice 11.4c, ADR 0047).** A pool flow is stored as `take` flow runs with no row yet; each `run_flows` row
  keeps the pool (`pool`: name, wait, every row, which run of how many). `planFlow` reports the pool, and `flowRun`
  calls `leaseRow` before the first step: it leases a free row (`leaseFlowRunRow` in `packages/runs`) and stores the
  lease id, row number, label and data on the flow run in one transaction, so a repeated call returns the same
  lease. While every row is held the workflow waits in a durable timer and asks again every 15 seconds, up to the
  flow's `wait`; then `failPoolWait` stores the flow run as failed with row 0 and the message naming the holders,
  and no step runs. While the flow runs, a workflow timer renews the lease every minute (also during cleanup after
  a cancellation); after teardown and `endRun` the lease is released. `finishRun` frees any lease a flow run of the
  run still holds. A cancellation while waiting ends the flow run without a row.
- **Durable waits (slice 2.6).** `runStep` calls the engine with `durableRetries`. When an attempt fails and the
  step retries after a delay, the activity stores only the new state (the attempts so far; no `run_steps` row
  yet) and reports `retryInMs`. The workflow waits in a durable timer (`sleep`) and calls `runStep` again with
  the number of attempts made. No worker is held while it waits, so `retry: { attempts: 20, delay: 1m }` costs
  nothing between checks, and the wait survives worker restarts. A repeated call for an attempt that was
  already stored reports the stored wait without calling the system under test again. Long SMS waits use the same
  path: each call checks the inbox for up to 5 seconds, the workflow waits 10 seconds in a timer, and the wait's
  deadline stays in the state, so a 30-minute wait holds no worker and a worker restart during it changes nothing.
- **Scheduled runs (slice 2.8, [ADR 0019](../adr/0019-schedules.md)).** A Temporal schedule starts
  `scheduledRun` with the schedule id. It makes the run id (`uuid4()`, deterministic), and `startScheduledRun`
  reads the schedule, its environment and the flows folder (`CW_FLOWS_ROOT`) as they are now, stores the run and
  snapshots its flows with the same code the API uses (`prepareRun()` and `snapshotSuite()` in
  `packages/runs`). Then `suiteRun` runs as a child with the run id as its workflow id. A selection that cannot
  run stores the run as `error` (`failRun`); a repeated `startScheduledRun` reuses the run it stored.
- **Cancelling (slice 2.6).** `POST /v1/runs/:runId/cancel` cancels the `suiteRun` workflow. The cancellation
  reaches the running child: a running step stops within a few seconds (workers send heartbeats every second,
  and the cancellation arrives with one), a timer wait ends at once, remaining steps are skipped, teardown runs
  in a non-cancellable scope, and flows not started yet are listed as not run. The run ends `cancelled`.

| Variable | Meaning |
|---|---|
| `CW_TEMPORAL_ADDRESS` | Temporal frontend, `host:port` (default `localhost:7233`; `temporal:7233` in Compose). The worker retries for about a minute while Temporal starts, then exits with a plain message |
| `CW_TEMPORAL_NAMESPACE` | Temporal namespace (default `default`) |
| `CW_ARTIFACTS_*` | Evidence storage, as for the API ([control plane](control-plane.md)): workers upload screenshots and transcripts before storing each step ([ADR 0018](../adr/0018-evidence-storage.md)) |
| `CW_WORKER_QUEUES` | Queues to serve, comma-separated: `flows`, `api`, `web`, `telco`, `mobile`, `perf` (default all). A step whose queue no worker serves ends in `error` after 10 minutes, naming the queue |
| `CW_DB_HOST`, `CW_DB_PORT`, `CW_DB_NAME`, `CW_DB_USER`, `CW_DB_PASSWORD` | The control-plane Postgres, as for the API. The worker applies pending migrations at start, like the API |
| `CW_SECRETS_DIR` | Secrets folder, one file per secret (Compose mounts `deploy/compose/secrets/`). Without it or another provider, steps that use `${secrets.name}` fail with a message saying so |
| `CW_SECRETS_PROVIDER`, `CW_VAULT_*`, `CW_AWS_*` | Optional. `vault` reads flow secrets from HashiCorp Vault instead, with `CW_VAULT_ADDR`, `CW_VAULT_TOKEN` or `CW_VAULT_TOKEN_FILE`, and optionally `CW_VAULT_MOUNT`, `CW_VAULT_PATH`, `CW_VAULT_NAMESPACE`; `aws` reads them from AWS Secrets Manager, with `CW_AWS_REGION` (or `AWS_REGION`), optionally `CW_AWS_SECRET_ID` and `CW_AWS_SECRETS_ENDPOINT`, and the AWS SDK's usual credentials. Read for each step ([Secrets for flows](../operations/secrets.md)) |
| `CW_FLOWS_ROOT` | The flows folder the API reads (`/flows` in Compose). Workers serving `flows` read it when a schedule fires; without it, scheduled runs end in `error` with a message saying to set it |
| `CW_GATEWAY_URL`, `CW_GATEWAY_TOKEN` | Optional. The LLM gateway (`http://llm-gateway:8090` in Compose) and its token. Healing compares names by meaning through its embedding model, when it has an `embed:` section; without them, rules alone. A URL without a token stops the worker with a message saying to set it |

## One step, in detail

```mermaid
flowchart TD
  A[Step] --> B{Has channel details?}
  B -- no --> NC[not_compiled]
  B -- yes --> C{Runner for channel?}
  C -- no --> ER1[error]
  C -- yes --> D["Fill in ${...} (except extract and assert)"]
  D -- missing value --> ER2[error]
  D --> E["Adapter executes, with timeout"]
  E -- throws or times out --> ER3[error]
  E --> F[Extract values]
  F -- no match --> FA1[failed]
  F --> G["Fill in ${...} in assert, then check"]
  G -- any check fails --> FA2[failed]
  G --> P[passed]
```

- **Filling in values.** Every text value except `extract` rules is interpolated just before the
  attempt. A value that is exactly one `${...}` keeps its type. A missing value is an `error`
  with a message such as `"env.coreApi" has no value`, and the channel is not called. A missing secret says
  how to provide it: `Secret "pin" is not set.` followed by `RunOptions.missingSecretHint(name)` (default:
  `Set the CW_SECRET_PIN environment variable.`). A `perf` step with `request: { from: <step id> }` first gets that
  API step's request as written, so its values are filled in like the step's own (ADR 0063).
- **Timeouts.** Each attempt gets the step's `timeout`, else 30 seconds. SMS steps without a `timeout` get
  their wait (`waitFor.timeout`, default 30 seconds) plus 5 seconds; `perf` steps get `rampUp` plus `duration` plus a
  minute. On timeout the adapter's abort signal fires and
  the step is an `error` with `Timed out after N ms`.
- **Why a step could not run.** An adapter's error becomes the step's message. A network failure keeps its cause
  (`fetch failed: connect ECONNREFUSED 127.0.0.1:8081`, `fetch failed: getaddrinfo ENOTFOUND core.example`), so the
  message says why the system was not reached, and triage can tell an environment problem (slice 12.5).
- **Saving values.** After the adapter returns, the step's output data plus its extracted values are
  saved under the step id. They are saved even if a check then fails, so cleanup can still use them.
- **Checks.** `assert` values are interpolated, then compared with the output (see the
  [flow format](../reference/flow-format.md#assertions)). Channel shorthands such as USSD
  `expect.finalScreen` become checks too.
- **Retries.** With `retry: { attempts, delay }` the whole attempt (fill in, execute, extract, check)
  repeats until it passes or attempts run out. The result records how many attempts were used.

## Statuses

| Step status | Meaning |
|---|---|
| `passed` | Ran and every check passed |
| `failed` | Ran, but a check failed or an extraction found nothing |
| `error` | Could not run: missing value, no runner for the channel, timeout, connection problem |
| `skipped` | Not run because an earlier step did not pass, or it needed values from steps that did not run |
| `not_compiled` | Plain-English only; needs the AI author (planned) or hand-written channel details |

| Run status | When |
|---|---|
| `passed` | No step failed or errored and every step was compiled |
| `failed` | At least one step `failed` or `error` |
| `incomplete` | Nothing failed, but at least one step was `not_compiled` |

## Secrets

`secrets.ts` defines where secret values come from. A `SecretProvider` has `resolve(names)`, which returns the
values it has (missing names are left out), and `missingHint(name)`, the plain-words fix used in the message of a
step that needs a missing secret.

- `EnvSecretProvider(env)` reads `CW_SECRET_<NAME>` variables, as the CLI does.
- `FolderSecretProvider(dir)` reads one file per secret, named after it (for example `login_pin`), as with
  Docker and Kubernetes secrets. One trailing line break is dropped; empty files count as missing. Only names
  made of lowercase letters, digits and underscores are read, so a name cannot reach outside the folder.
- `secretNamesIn(flow)` lists the `${secrets.name}` references in a flow, so a caller resolves only what the
  flows it runs need.

The control-plane API resolves secrets in the process that runs the flow, passes them to `runSuite` with
`missingSecretHint`, and stores only masked results. See [control plane](control-plane.md#secrets-built-in-slice-19).

## Secret masking

Every secret value of 3 or more characters is replaced with `••••` in step messages, evidence,
assertion details and reports before anything leaves the engine. The API adapter also redacts
`Authorization`, `Cookie`, `X-Api-Key` and `Proxy-Authorization` headers in evidence.
Numbers are not masked, so keep secrets as text. Screenshot, video and trace evidence is not masked, because it
is binary data; browsers hide password fields, but other on-screen data is visible, and a trace holds every value
typed, secrets included.

## Datasets from a query

`loadQueryRows(flow, { adapters, env, secrets, missingSecretHint?, timeoutMs?, signal? })` runs the flow's
`data: { connection, query, params }` and returns its rows ([ADR 0035](../adr/0035-datasets-from-queries.md)).

- Callers run it once, before the rows: `cw run` does, for one flow and for each flow of a suite; for runs through
  the API and schedules, `resolveQueryRows` in `packages/runs` does (below).
- It goes through the Database channel adapter, so the connection, its password secret, its driver and its
  read-only mode are the same as for database steps. The query must start with `SELECT` or `WITH` (checked by
  validation and again here).
- `params` are filled from `env`, `secrets` and the flow's context; there is no row or step yet.
- Timeout 30 s by default. Errors become `EngineError`s starting "The data query failed:", with secret values
  masked. No rows, or more than `MAX_QUERY_ROWS` (500), is an error too.
- Validation (`validateFlow`) checks the query without running it: `SELECT` only, a value for every `:name`, and
  `${...}` in it only from env, secrets or context.
- Runs started through the API or a schedule: `prepareRun` (in `packages/runs`) leaves such flows without rows,
  and `resolveQueryRows(prepared, environment, secretNames, secretProvider)` runs their queries with the run's
  environment, in the in-process executor before running and in the Temporal executor (or the scheduled run's
  worker) before the snapshot. A query that fails turns its flow into a problem, so the run fails and the other
  flows still run. A `row` selection is kept as `rowNumbers: [n]` until the rows are known.

## Data rows

`runFlowForRows(flow, rows, options)` runs the flow once per row and returns a `DatasetRunResult`
with one `RowRun { row, label, result }` per row.

- Rows run one after another, in order, unless `options.concurrency` (the flow's `parallelRows`) lets up to that
  many run at the same time ([ADR 0034](../adr/0034-parallel-data-rows.md)). Each free slot takes the next row
  that has not started. Every row runs, even after one fails. After a cancellation no new row starts; rows that
  never started are left out of the result. If a row throws, no new row starts, the running rows finish, then
  the error is passed on.
- `rows` in the result are in dataset order, whatever order rows finished in.
- Each row is a separate `runFlow` call, so saved step values never leak between rows.
- Adapters are shared across rows (one database pool per connection). If no adapters are passed,
  they are created once and closed after the last row.
- A row's data is `{ ...options.data, ...row }`: environment defaults, overridden by the row.
- A cell `secret:<name>` is a secret reference ([ADR 0047](../adr/0047-test-data-manager.md)): when a step reads
  that column, `RunContext` gives the value of `secrets[name]`, which the masker hides like any secret. An unset
  secret fails the step with the same hint as `${secrets.name}`. Only the column being read is resolved.
- `label` is the row's `_label` value, else `row N`. `options.rowNumbers` keeps original numbers when running a subset.
- Combined status: `failed` if any row failed, else `incomplete` if any row was incomplete, else `passed`.
- `onRow` receives `row:start` and `row:end` events; `onEvent(event, row)` still receives every step event, with
  the `{ row, label }` it belongs to, since rows that run together interleave their events.
- `toJUnitXml` accepts a `DatasetRunResult` and writes one `<testsuite>` per row.

See [ADR 0012](../adr/0012-datasets-beside-flows.md).

## Pools

`pool.ts` leases pool rows ([ADR 0047](../adr/0047-test-data-manager.md)); `poolUseOf(flow)` reads
`data: { pool, take, wait }` into `PoolUse { name, take, waitMs }`.

- `runFlowForRows(flow, rows, { pool, leaser?, holder? })` treats `rows` as every row of the pool and runs the flow
  `take` times (with `concurrency` as for data rows). Each run calls `leaser.lease({ pool, rows, waitMs, holder,
  signal })` before `runFlow`, runs on the leased row (`row` is its position in the pool, `label` its `_label`), and
  calls `release()` in a `finally`, after teardown, whatever the outcome. The `RowRun` records
  `lease: { pool, key }`.
- A `PoolLeaser` gives a `PoolLease { pool, key, row, label, data, release }` or throws `PoolWaitError` when no row
  came free within `waitMs`. The run then fails without a step: its `RunResult` has no steps and `error` set to
  the message (naming the pool and the holders, from `poolWaitMessage`), its `RowRun.row` is 0, and the other runs
  go on. `toJUnitXml` writes that as one `<error>` case named "Start the run". A cancellation while waiting throws
  `LeaseCancelled`, and that run is left out like a row that never started.
- `LocalPoolLeaser` holds leases in memory, per pool and row key (`poolRowKey`: the `_key` column, else the
  position). A released row goes straight to the run that has waited longest. `runSuite` creates one (or takes
  `options.leaser`) and gives it to every entry with `pool`, holder = the entry's file, so parallel flows never
  hold the same row. `cw run` uses it; separate processes do not coordinate.
- The control plane passes `PostgresPoolLeaser` (`packages/runs`), which leases in the `pool_leases` table; see
  [Data sets](control-plane.md#data-sets-built-in-slice-113b-adr-0047). Runs in Temporal lease in the same table,
  from the `flowRun` workflow (see Pools under Orchestrated runs above).

## Suites

`runSuite(entries, options)` runs several flows and returns a `SuiteRunResult` with one
`SuiteFlowResult { file, flowId, flowName, requirement?, status, durationMs, result }` per flow.

- Entries run one after another, or up to `parallelFlows` at the same time (1 to `MAX_PARALLEL_FLOWS` = 16; ADR
  0036): each free slot takes the next entry in suite order. `flows` stays in suite order whatever order flows end
  in. An entry with `rows` runs through `runFlowForRows` (with its `rowConcurrency`, default 1); others through
  `runFlow`. An entry with `pool` leases its rows (see [Pools](#pools)).
- Adapters are shared by every flow; when none are passed they are created once and closed at the end.
- `failFast: true` stops after the first `failed` flow; remaining files are listed in `notRun`. A cancellation
  (`signal`) starts no more flows either. Flows already running when either happens finish first.
- `problems` (files that could not be prepared, such as invalid flows) are carried into the result and make it `failed`.
- Combined status: `failed` if there are problems or any flow failed, else `incomplete` if any flow was incomplete, else `passed`.
- `onFlow` receives `flow:start` and `flow:end`. `onRow(event, flow)` and `onEvent(event, row, flow)` receive row
  and step events with the flow they belong to (`FlowRef { index, file, flowId }`), since flows that run together
  interleave their events.
- `toJUnitXml(suite)` writes one `<testsuite>` per flow (or per row), plus suites for problems and flows not run.

Choosing which flows form a suite (paths and tags) is the caller's job; see [ADR 0013](../adr/0013-suites-from-tags.md).

## Flow sources

`flow-source.ts` finds and loads flow files for every caller, so the CLI and the control-plane API see the same
flows the same way:

- `findFlowFiles(paths, cwd)` expands files and folders into `*.flow.yaml` / `*.flow.yml` files, sorted, skipping
  `node_modules`, `.git` and `dist`. A missing path throws `FlowSourceError`.
- `loadFlowFile(file, cwd, { root?, dataSets?, dataSetsLabel? })` parses and validates the flow and loads its
  `data:` file. A missing dataset is an error; secret values in rows (`findDataSecretProblems`) are errors; rows
  that lack columns the steps read are warnings. With `root`, datasets outside that folder (after following
  symbolic links) are refused; the API and the orchestrator pass `CW_FLOWS_ROOT`, the CLI passes nothing.
- With `dataSets` (a folder; the CLI's `--data-sets`), `data: { set: name }` loads `loadDataSetFile(name,
  folder)`: `name.csv`, `.yaml`, `.yml` or `.json`, undefined when there is none (a warning), an error when there
  are two. Without it, such flows load with no rows and the caller supplies them. `data: { pool: name }` loads the
  same file as the pool's rows; a `_key` used by two rows is an error, and `take` larger than the rows a warning.
  `listingOf` gives `rows: take` for a pool flow (the number of runs).
- `listingOf(loaded)` is the entry printed by `cw list --json` and returned by `GET /v1/projects/:projectId/flows`:
  `file` (relative, with `/`), `id`, `name`, `tags`, `channels`, `steps`, `rows` and `issues`; or, for a file
  that cannot run, `file`, `invalid` (the first error) and `issues`.
- `isInside(root, path)` and `loadDataset(ref, baseDir, { root? })` are exported for the run paths.

## Events

`runFlow(flow, { onEvent })` emits `step:start`, `step:end` and `run:end`. The CLI uses these to
print progress; the web studio will stream them to the live run view.

## Adapters

An adapter drives one channel and implements:

```ts
interface ChannelAdapter {
  readonly channel: Channel;
  execute(step: Step, ctx: AdapterContext): Promise<StepOutput>;
  endRun?(runId: string, ending?: { passed: boolean }): Promise<Evidence[] | void>; // release per-run state (e.g. a browser session) after teardown; may return run evidence
  close?(): Promise<void>;         // release connections when the adapter is no longer needed
}

interface AdapterContext {
  signal: AbortSignal;             // fires when the attempt times out
  timeoutMs: number;               // the attempt's time budget, for remote enforcement (e.g. statement_timeout)
  runId: string;                   // unique per runFlow call (so per data row); key per-run state by it
  runStartedAt?: number;           // when the run (this data row's run) began (ms); the same for every step and retry
  memory?: Record<string, unknown>;// this adapter's memory for the run, kept in the run state (plain JSON)
  durable?: boolean;               // orchestrated run: a long wait may throw WaitAgain to continue later
  waitUntil?: number;              // continuing a wait handed back with WaitAgain: its deadline (ms)
  fingerprints?: boolean;          // record ElementFingerprints of the elements web and mobile actions use (ADR 0048)
  fingerprintFor?: (action: number) => Promise<ElementFingerprint | undefined>; // this step's stored fingerprint, to heal
  similarityFor?: (action: number, fingerprint: ElementFingerprint, names: readonly string[]) => Promise<number[] | undefined>; // names compared by meaning (12.3c)
  heal?: HealMode;                 // the run option heal: off, suggest or use (12.3d); wins over the adapter's own setting
  rejectedFor?: (action: number) => Promise<string[]>; // fixes people rejected for this action, as targetKey gives them (12.4)
  baselines?: StepBaselines;       // the flow's baseline screenshots for visual checks: get(name, browser), put? (16.1)
  env: Record<string, unknown>;
  log(message: string): void;
}

interface StepOutput {
  data: Record<string, unknown>;   // what extract and assert paths read
  text?: string;                   // what regex extraction reads
  evidence?: Evidence[];           // request/response, transcript, query, message, screenshot, log
  fingerprints?: ElementFingerprint[]; // web only, when ctx.fingerprints asks; kept by the engine only if the step passes
}
// Run evidence (RunResult.evidence) adds the kinds video and trace.
```

Adapters receive the step with values already filled in. They throw only for problems that stop the
step (connection refused, invalid URL) and must stop work when `signal` fires. They never decide
pass or fail; the engine does that from `assert`. Register adapters with `AdapterRegistry`;
`createDefaultAdapters({ databases, secrets, web, ussd, sms, mobile, perf })` returns the adapters available in this build (API, Database, Web, USSD, SMS, Mobile and Performance). `PerfAdapter` (ADR 0063, `adapters/perf.ts`) checks the request's host against `perf.hosts` and the profile against `maxUsers` and `maxDuration`, writes a k6 script that reads the request from `CW_REQUEST`, runs k6 with `--out json`, and judges the thresholds from that output itself (`measure`, `judge`); a missed threshold is a `failed` step. `fakeK6` in `@chainwright/engine/testing` stands in for k6 in tests.

**Errors with evidence.** An adapter that stops part-way can throw `StepError(message, { evidence, failed })`.
Its evidence (for example a screenshot of the page) is kept on the step. With `failed: true` the step is
`failed` (a check inside the channel did not match); otherwise it is `error`.

**Per-run state.** Each `runFlow` call has a `runId`. After teardown, `runFlow` calls `registry.endRun(runId)`,
which calls every adapter's `endRun`. The Web adapter uses this to close the run's browser session, so data
rows and suite flows never share cookies or pages.

**Run evidence.** `endRun` receives whether the run passed and may return evidence for the whole run.
`runFlow` puts it in `RunResult.evidence`, after the steps. The Web adapter returns the session's video (`video`,
WebM) and Playwright trace (`trace`, zip) when `web.video` or `web.trace` keeps them (`on`, or `on-failure` for a
run that did not pass); a session closed early by a timed-out step adds its own. Without an outcome, `endRun`
returns what was recorded ([ADR 0037](../adr/0037-browser-video-and-trace.md)).

**Page snapshots.** `WebAdapter.snapshot(url)` opens a page in a fresh session and returns its title and
accessibility snapshot (roles and accessible names). The AI Author uses it to ground web steps (`cw author --page`).
`WebAdapter.currentPage(runId)` reads the page a run's session is on now, or returns undefined before the run has
opened one.

**The Author explorer** (`explorer.ts`, [ADR 0039](../adr/0039-author-explorer.md)). `FlowExplorer.pageBefore(flow,
stepId)` runs, with `runNextStep` and one `RunState`, every step before `stepId` that it has not run yet, then
returns the session's current page with secret values masked (plain and URL-encoded). It takes the flow on each
call, so steps the Author fills in between calls run in their new form. It stops for good at a step without
channel details or one that does not pass, and returns why (`stopped`). When no earlier step opened a page (the
first web step), it returns the page at `web.baseUrl`, opened in a separate session, with `start: true`; without a
base URL, no page. It never records videos or traces;
`close()` ends the run and closes its adapters without running cleanup steps. `cw author --explore` passes it to
`authorFlow` as its `PageExplorer`. `mobileScreenBefore(flow, stepId)` does the same for mobile steps (build plan
19.5b): after the earlier steps, it reads the screen of the run's Appium session (`MobileAdapter.screenOutline`,
which starts the session, opening the app, when no earlier step did) and returns the app and an outline of the
screen's elements (`outlineScreen`: one line each, with role and name, text, label, hint, test id and whether it is
disabled), secrets masked.

**USSD** (`adapters/ussd.ts`). The USSD adapter plays the mobile network and gateway for a `ussd` step
([ADR 0044](../adr/0044-ussd-runner.md)). It opens a session with the USSD application at the environment's
`ussd.url`, using the `callback` protocol: one form `POST` per screen with `sessionId`, `serviceCode`,
`phoneNumber`, `networkCode` and `text` (every reply so far, joined by `*`), answered by `CON <screen>` or
`END <screen>`. It sends each reply in turn within `ussd.screenTimeout`, and returns `screens`, `finalScreen`,
`ended`, `sessionId` and `durationMs`, with a transcript as evidence. A session that ends before every reply is
sent is a failed step. Each attempt is a new session. In Temporal mode it runs on `chainwright-telco`. Other
protocols plug in behind the `UssdProtocol` interface, chosen by `ussd.protocol`; `parseUssdConfig` checks the
`ussd:` section. Without one, a USSD step stops with a message saying what to add.

**SMS** (`adapters/sms.ts`). The SMS adapter waits for a message in the inbox of [Telco Sim](../guides/telco-sim.md), a stand-in SMS
centre that the system under test sends to over SMPP 3.4 or HTTP ([ADR 0045](../adr/0045-sms-via-telco-sim.md)). It
polls `GET /api/messages?to=&since=&now=` (bearer token from the secret named by `sms.tokenSecret`) every
`sms.pollInterval` until a message to `waitFor.to` matches `from` and `contains`, or the wait (`waitFor.timeout`,
default 30 seconds, counted from the attempt's start) passes. Numbers and sender ids are compared without spaces,
dashes or a leading `+`; `contains` is case-sensitive. Only messages that arrived from `runStartedAt` on count, so a
message the system under test sent during an earlier step matches; Telco Sim corrects for clock differences using
the `now` the adapter sends. Messages an earlier SMS step of the same run matched are skipped (their ids are in the run
state's `memory.sms.taken`). Of several matches, the earliest wins. It returns `id`, `text`,
`from`, `to`, `receivedAt` and `waitedMs` (how long the attempt waited), with the message as evidence; regex
extraction reads `text`.
No match in time is a `failed` step, `No SMS to <to> [from <from>] [containing "<text>"] arrived within <wait>.`,
with the latest five messages to that number as evidence. An inbox that cannot be reached, refuses the token or
does not answer like Telco Sim stops the step with `error`. `parseSmsConfig` checks the `sms:` section; without
one, an SMS step stops with a message saying what to add. In Temporal mode it runs on `chainwright-telco`; a wait
with more than 30 seconds left checks for 5 seconds and then hands back (`WaitAgain`) for a 10-second durable timer.

**Mobile** (`adapters/mobile.ts`, `adapters/mobile-screen.ts`, `adapters/mobile-heal.ts`, [ADR 0061](../adr/0061-mobile-steps-with-appium.md)).
The mobile adapter sends W3C WebDriver requests with `fetch` (`WebDriverClient`) to the Appium server in the
environment's `mobile:` section (`parseMobileConfig`; Android with UiAutomator2), with one Appium session per run
(keyed by `runId`, started at the run's first mobile step, ended in `endRun` or when a step times out). Before each
action it reads the page source, parses it (`parseScreen`) and finds the target in the engine (`findAll`, `findOne`:
roles from classes, names from the accessibility label or text, one match required as for web), then asks Appium
for that node by its absolute XPath and acts on it. It polls the screen every 250 ms until `mobile.actionTimeout`.
Output is `values`, `screen` (the screen's texts) and `app`; regex extraction reads the texts. Evidence is the
action transcript, a screenshot per step (per `mobile.screenshots`), and the page source with a screenshot when an
action fails. A failed `expect` fails the step; a missing element or an unreachable server is an `error`. In
Temporal mode mobile steps run on `chainwright-mobile`, each in its own activity: with `durableRetries` set, the
adapter keeps the session id in the run's memory (`RunState.memory.mobile.session`), so a step on any worker
carries on with it, `close()` leaves it open, and the orchestrator's `finishFlow` ends it with
`endRememberedMobileSession`. Self-healing works as for web (ADR 0048): with `fingerprints`, `tap`, `fill` and `read`
return fingerprints of their elements (`mobileFingerprint`, in web's terms so `heal.ts` scores them alike), and a
missing element is ranked on the screen at the failure (`describeScreen`, `rankElements`); a clear winner gets the
first mobile target that finds only it (`mobileTargetsFor`). `mobile.heal` or the run's `heal` chooses `suggest`,
`use` or `off`, and healed targets are kept in the run's memory. Tests drive it against the stand-in Appium server in
`@chainwright/engine/testing`.

**Closing.** Adapters that hold connections (the Database adapter keeps one pool per connection name)
implement `close()`. When `runFlow` creates the default adapters itself, it closes them after the run.
When you pass `adapters`, you own them: call `registry.close()` when you are done, so database pools do
not keep the process alive.

## Reports

- `toJUnitXml(result)`: one `<testsuite>` per run (or per data row) and one `<testcase>` per step; `failed` becomes `<failure>`, `error` becomes `<error>`,
  `skipped` and `not_compiled` become `<skipped>`. Jenkins, GitHub Actions, GitLab and Azure DevOps read it.
- The full `RunResult` is plain JSON (`cw run --json`).
