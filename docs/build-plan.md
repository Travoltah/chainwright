# Build plan

This is the ordered plan for building all of Chainwright. The [roadmap](roadmap.md) says *what* exists;
this page says *in what order* the rest gets built and *what "done" means* for each piece.

The plan is written so work can stop at any moment (a session ends, a machine restarts) and the next
session picks up exactly where the last one stopped. Read the session protocol first.

## Session protocol

Every working session, human or AI, follows these steps.

### Starting a session

1. Read this page down to **Current position**.
2. Run `git status` and `git log -5 --oneline`.
3. Find the **first unticked slice** in the milestone named in Current position. That is the slice to work on.
4. If the working tree has uncommitted changes, they are a previous session's unfinished work on that
   slice. Read `.wip/notes.md` if it exists, review the changes with `git diff`, run `npm test`, then
   finish the slice. Do not start over unless the changes are clearly broken.
5. If the working tree is clean, start the slice.

### While working

- Keep short running notes in `.wip/notes.md` (ignored by Git): what is done, what is next, any
  decision made. Update it after each meaningful step, so a session that ends suddenly loses nothing.
- Stay inside the slice. If you find something else that needs doing, add it to **Found along the way**
  at the bottom of this page instead of doing it.

### Finishing a slice

A slice is finished only when all of these are true, in one commit:

1. Its "Done when" checks pass.
2. `npm test` passes (and `npm run validate:examples` and `npm run compose:check` where relevant).
3. Matching docs are updated (CLAUDE.md rules 1 and 2), with an "Unreleased" entry in `CHANGELOG.md`.
4. The slice is ticked here, **Current position** is updated, and the roadmap is ticked when a roadmap item completes.
5. Committed with a Conventional Commit message and pushed to `origin main`.
6. `.wip/notes.md` is deleted.

### Rules for slices

- A slice fits in one session (roughly an hour of work or less). If one turns out bigger, split it
  here, commit the split, then continue with the first part.
- Each slice leaves `main` working. Nothing half-built is committed; features that are not ready yet
  stay switched off or unused.
- Before starting a milestone, check its slices against what is now in the code and adjust them.
  Milestones in Phases 2 to 4 are listed coarsely and get broken into slices at that point.

## Current position

- **Milestone:** M24 More Git hosts (Phase 3; Phase 1 was released as v0.1.0, Phase 2 as v0.2.0)
- **Next slice:** 24.3d
- **Last completed:** 24.3c Projects from Bitbucket in the studio

### Waiting on you

- [ ] **Live Author check.** Add a Claude API key (`$env:ANTHROPIC_API_KEY = "sk-ant-..."` or
  `ant auth login`), then ask a session to run `cw author` on
  `examples/flows/payments/cash-out.flow.yaml` and review the real output. This can happen at any time; it does not block other work.
- [x] **Live NVIDIA check** (done 2026-11-28: `cw author` through the gateway on Nemotron 3.5 Super). Get a free key at build.nvidia.com, set `NVIDIA_API_KEY`, then ask a session to run
  `cw author` through the gateway with the Author on `nvidia-nemotron-3.5-super` and review the output and the dashboard.

- [ ] **Live GitHub and Jira check.** Create the Chainwright GitHub App on your account ([GitHub guide](guides/github.md))
  and a Jira API token ([Jira guide](guides/jira.md)), then ask a session to link a project to both and walk the M5
  loop against the real services: a studio change opens a pull request, its check reports on GitHub, and a failure
  files one Jira issue. GitHub must reach the API's webhook address (a tunnel works for a local Compose).

## Order of milestones

```mermaid
flowchart LR
  M1["M1 Control-plane API"] --> M2["M2 Temporal orchestrator"]
  M2 --> M3["M3 LLM gateway"]
  M3 --> M4["M4 Web studio"]
  M1 --> M5["M5 Git sync + Jira"]
  M4 --> M6["M6 Phase 1 completions"]
  M5 --> M6
  M6 --> M7["M7 MVP release 0.1"]
  M7 --> M8["M8 USSD"] --> M9["M9 SMS"]
  M7 --> M10["M10 MCP server"]
  M9 --> M11["M11 Test data"]
  M10 --> M11
  M11 --> M12["M12 Self-healing + Triage"]
  M12 --> M13["M13 Templates"] --> M14["M14 Notifications"] --> M15["M15 Test management"]
  M15 --> M16["M16 Figma + visual"] --> M17["M17 Recorder"] --> M18["M18 Release 0.2"]
  M18 --> M19["M19 Mobile"] --> M20["M20 Load tests"] --> M21["M21 Trends"]
  M21 --> M22["M22 Kubernetes"] --> M23["M23 Secrets + identity"] --> M24["M24 Git hosts"]
  M24 --> M25["M25 Release 0.3"] --> P4["Phase 4"]
```

Why this order: everything that runs tests centrally (studio, schedules, Git and Jira) needs the API
and the orchestrator. The gateway comes before the studio so the studio's plain-English editor calls
Claude through the gateway from the start, not directly.

Phase 2's order: USSD and SMS come first because the flow format already has them, the reference cash-out flow uses
them, and they are what sets Chainwright apart for mobile money. The MCP server needs only the API, so it can be
built alongside them. Test data comes before self-healing, so parallel runs are reliable before agents learn from
them. The rest are independent and ordered by how often customers ask for them.

---

## Phase 1: MVP foundation

### M1 Control-plane API (`apps/api`)

Goal: a NestJS service that stores projects, environments and runs in Postgres and runs flows with the
engine library. Runs happen inside the API process for now; M2 moves them to Temporal.

- [x] **1.1 Design and ADR.** ADR 0016: NestJS, the database access approach (recommended: Kysely with
  plain SQL migrations, so queries stay close to SQL like the engine's Postgres driver), API token auth
  for now and Keycloak in M4, the REST and SSE (server-sent events) shape, and how secrets stay out of the API.
  Update the architecture overview and repo structure.
  *Done when:* the ADR is accepted and the docs list the first endpoints and tables.
- [x] **1.2 Scaffold.** `apps/api` workspace, `GET /health`, configuration from environment variables
  with separate database fields, plain error messages, a Dockerfile, and an `api` service in Compose.
  *Done when:* `npm test` starts the app in a test and gets `200` from `/health`, and `compose:check` passes.
- [x] **1.3 Database schema and migrations.** Tables `projects`, `environments`, `runs`, `run_steps`
  and `audit_log`, migrations run at startup, and tests against the CI Postgres.
  *Done when:* migrations run from an empty database twice without errors.
- [x] **1.4 API tokens.** Hashed tokens with a project scope, a `Bearer` guard on every route except
  `/health`, and a bootstrap admin token from an environment variable.
  *Done when:* requests without a token or with a wrong one get `401` with a plain message.
- [x] **1.5 Projects and environments.** Create, read, update and delete for both. Environments hold
  the same content as `--env-file` files; secrets appear only as names, never as values. Every change is written to the audit log.
  *Done when:* an environment that contains a secret value is rejected with a message saying how to reference it.
- [x] **1.6 Flow sources.** A project points to a folder of flows (Git arrives in M5).
  `GET /projects/:id/flows` lists the flows with their tags and validation issues, using flow-schema.
  *Done when:* the listing matches `cw list --json` for `examples/flows`.
- [x] **1.7 Runs.** `POST /v1/projects/:projectId/runs` (flow or suite selection, environment, tags, data rows) runs the
  engine in the API process and stores run and step results with secrets masked. `GET .../runs` and
  `GET /v1/runs/:runId` return them, along with a JUnit download.
  *Done when:* an example API flow run through the API gives the same result as `cw run`.
- [x] **1.8 Live run events.** `GET /v1/runs/:runId/events` streams SSE (step started, step finished, run finished).
  *Done when:* a test receives the events in order for a running flow.
- [x] **1.9 Secrets on the server.** A `SecretProvider` interface in the engine, plus a provider that
  reads from the mounted `deploy/compose/secrets/` folder in the process that runs flows (Vault comes in Phase 3).
  *Done when:* a flow using `${secrets.x}` runs through the API, and no secret value appears in the database or the events.
- [x] **1.10 OpenAPI and guide.** A generated OpenAPI document at `/openapi.json`, a new `docs/guides/api.md`, and a Postgres-backed API test in CI.
  *Done when:* the guide's curl examples work against the Compose stack.

### M2 Temporal orchestrator (`services/orchestrator`)

Goal: runs are durable. They survive restarts, wait for slow systems without holding a process, and
always run cleanup. This follows ADRs [0002](adr/0002-temporal-orchestration.md) and
[0010](adr/0010-engine-as-library.md).

- [x] **2.1 Engine step API.** Expose a step-level runner with a serialisable run context (values,
  status, evidence references), so each step can be a Temporal activity. `runFlow` keeps working
  unchanged on top of it.
  *Done when:* all current engine tests pass, plus new tests that run a flow one step at a time with the same results.
- [x] **2.2 Design note and ADR 0017.** Workflow and activity boundaries, task queues per channel,
  where web browser sessions live (one worker owns a run's browser), versioning rules, and a decision on
  NATS ([0008](adr/0008-nats-job-queues.md)): confirm it or replace it with Temporal task queues.
  *Done when:* the ADR is accepted and `docs/architecture/engine.md` and the overview describe the orchestrated path.
- [x] **2.3 Walking skeleton.** A worker workspace (`services/orchestrator`, Temporal TypeScript SDK) and a
  `flowRun` workflow that runs the whole flow as one activity, plus an `orchestrator` Compose service.
  *Done when:* a test against Temporal's test server runs an example flow.
- [x] **2.4 One activity per step.** `runStep` activities on per-channel queues, with the flow snapshot and
  `RunState` in Postgres (`run_flows`, `run_states`) as ADR 0017 sets out. Step retries and timeouts stay in the
  engine; activity timeouts are worked out from them, and Temporal retries only lost workers. The cleanup phase
  always runs, even after cancellation.
  *Done when:* a test that kills the worker mid-run sees the run finish after a restart.
- [x] **2.5 API uses the orchestrator.** Starting a run starts a workflow. Progress is written to Postgres
  and pushed to SSE. A feature flag keeps the in-process mode for tests.
  *Done when:* the M1 run tests pass in both modes.
- [x] **2.6 Cancel, durable waits, rows and suites.** `POST /v1/runs/:runId/cancel`, durable timers for
  waits, and data rows and suites as child workflows.
  *Done when:* cancellation still runs cleanup, and a 10-minute wait uses no worker while it waits.
- [x] **2.7 Evidence in S3 storage.** Screenshots and transcripts are uploaded to S3-compatible storage (SeaweedFS in
  Compose; MinIO's images are no longer published, [ADR 0018](adr/0018-evidence-storage.md)), and the API returns
  short-lived download links.
  *Done when:* a web flow run through the API shows its screenshots through those links.
- [x] **2.8 Schedules.** Temporal schedules managed through `POST /v1/projects/:projectId/schedules` (cron, suite and
  environment); when one fires, the orchestrator prepares a fresh run ([ADR 0019](adr/0019-schedules.md)).
  *Done when:* a schedule triggers a run in the test environment.

### M3 LLM gateway (`services/llm-gateway`)

Goal: every AI call goes through one place that redacts personal data, enforces budgets and keeps an
audit log ([ADR 0006](adr/0006-llm-gateway.md)).

- [x] **3.1 Design and provider interface.** A `packages/llm` client interface. A Claude provider
  moved out of `packages/author`, plus an OpenAI-compatible provider.
  *Done when:* the Author runs through the interface with no change in behaviour, and its tests still pass.
- [x] **3.2 Gateway service.** HTTP service with routing by task (author, heal, triage), provider
  credentials held only by the gateway, and Compose wiring.
  *Done when:* `cw author --gateway <url>` works against a test gateway with a scripted provider.
- [x] **3.3 PII redaction.** Detectors for phone numbers (MSISDN), national IDs, account numbers,
  emails and names in free text. Values are replaced with placeholders that are restored in the reply where safe.
  *Done when:* table-driven tests show no detectable PII in any outgoing request.
- [x] **3.4 Budgets and audit.** Per-project token budgets with plain "budget reached" errors, an audit log of
  requests and replies (redacted), and response caching.
  *Done when:* a project over its budget is refused with a message that says how to raise the limit.
- [x] **3.5 Model choice and usage dashboard** (added on request). Model catalogue with built-in Claude models and
  NVIDIA's free gpt-oss-120b (since replaced by Nemotron 3.5 Super, after NVIDIA retired gpt-oss-120b), routes changed from a dashboard served by the gateway, and a usage ledger showing
  tokens used, tokens remaining and cost (ADR 0024).
  *Done when:* choosing NVIDIA gpt-oss-120b on the dashboard sends the next `cw author` call to it, and the
  dashboard shows tokens used, tokens remaining and cost.

- [x] **3.6 Free and low-cost models** (added on request). 32 built-in models in six groups (Anthropic, NVIDIA,
  Google Gemini, Groq, OpenRouter, xAI), with free-tier limits and data-use notes on the dashboard (ADR 0025).
  *Done when:* the dashboard lists free and low-cost models grouped by provider with their notes, and the NVIDIA
  models answer through the gateway with the key that is set.

### M4 Web studio (`apps/studio`)

Goal: the no-code interface from the [prototype](design/README.md): Next.js, talking only to the API.

- [x] **4.1 Scaffold and login.** Next.js app, Keycloak OIDC login, API accepts Keycloak tokens mapped onto
  the security model's roles (Owner, Admin, Author, Runner, Viewer), enforced by the API.
  *Done when:* a viewer cannot change an environment (API returns 403, UI hides the action).
- [x] **4.2 Projects and environments screens.** Projects list, create, settings and delete; environments list,
  view, create, edit and delete with settings as rows, secret names and a YAML box.
  *Done when:* an Admin creates a project and an environment through forms (no JSON), the API's validation
  messages appear next to the field they are about, and a Viewer sees the same screens read-only.
- [x] **4.3 Tests list and flow view.** Flows grouped by folder and tag, YAML view with validation issues inline.
  *Done when:* the tests list groups a project's flows by folder and by tag (with a tag filter and search), and a
  broken flow's view shows each validation issue under the YAML line it is about.
- [x] **4.4 Run viewer.** Start a run, live step timeline over SSE, evidence (screenshots, transcripts, responses).
  *Done when:* a Runner starts a run from the studio, watches its steps appear live without reloading, and opens a
  step's evidence (a screenshot from evidence storage and a response); a Viewer can read runs but not start one.
- [x] **4.5 Plain-English editor.** Write steps as sentences; the API calls the Author through the gateway;
  answer its questions; accept proposals into the flow (ADR 0027).
  *Done when:* an Author creates a test in plain English, the AI Author writes its steps through the gateway,
  a question is answered in the studio, and the saved file is a valid flow; a save over a newer change is refused.
- [x] **4.6 Visual builder.** React Flow view of a flow, two-way with the YAML (edits in either show in the other)
  (ADR 0028).
  *Done when:* a step added, moved or changed in the diagram appears in the YAML with every other line unchanged,
  a change typed in the YAML appears in the diagram, and the result saves as one valid file.
- [x] **4.7 Dashboard.** Recent runs, pass rate by business process, failing flows.
  *Done when (whole milestone):* a business tester can create, run and read a cash-out test without touching YAML; an end-to-end Playwright test covers it in CI.

### M5 Git sync and Jira

Goal: flows live in the team's Git repository ([ADR 0005](adr/0005-flows-as-yaml-in-git.md)) and
failures reach Jira. Built on the connector model in [integrations](architecture/integrations.md).

- [x] **5.1 Connector SDK and ADR.** `packages/connector-sdk`: the connector interface, HMAC webhook
  verification, an outbox with retries and idempotency keys, and health checks.
- [x] **5.2 GitHub source (API).** A project links a repository through the GitHub App. The API clones and pulls it,
  each commit checked out in its own folder, and flows come from Git instead of a folder: listings, runs and
  schedules (the orchestrator reads the same checkouts). Saving a flow of a linked project is refused until 5.3.
  *Done when:* with a stand-in GitHub in the tests, linking a repository lists its flows, a new commit shows after a
  sync, a run uses the synced commit, and unlinking goes back to the folder.
- [x] **5.2b GitHub source in the studio and Compose.** Link, sync and unlink a repository from the studio; the
  tests page says where flows come from; Compose shares the checkouts between the API and the orchestrator; a guide
  to creating the GitHub App.
- [x] **5.3 Saves as pull requests (API).** Saving a flow of a linked project commits it to the person's own branch
  and opens a pull request (later saves add commits to it); steps the AI Author wrote are labelled; the editor can
  load the person's open version. *Done when:* against the stand-in GitHub, a save opens a PR, a second save adds a
  commit to the same PR, an AI-written save is labelled, and a change made meanwhile on GitHub is refused.
- [x] **5.3b Saves as pull requests (studio).** The editor and visual builder work again for linked projects and
  save as pull requests, showing a link to the PR; reopening a test loads your open version.
- [x] **5.4 GitHub trigger (API).** A signed webhook from the GitHub App: a pull request into a linked project's
  branch runs the project's chosen tests against the pull request's commit and reports a commit status (pending,
  then the result) through the outbox; a push to the branch pulls it. *Done when:* against the stand-in GitHub, an
  opened pull request runs the chosen tests from its own commit, the commit shows pending then success or failure,
  a repeated delivery starts no second run, a bad signature is refused, and pull requests from forks are ignored.
- [x] **5.4b GitHub trigger (studio and Compose).** Choose the tests and environment for pull request checks in the
  studio's project settings; runs show the pull request that started them; Compose passes the webhook secret; the
  GitHub guide sets up the webhook.
- [x] **5.5 Jira defects (API).** A project links a Jira project (site, project key, account and the name of the
  API token secret). On a failed run, each failing test creates a Jira issue, or comments on the open one already
  filed for that test, with the failing step, the plain-English cause and links to the run's evidence, through the
  outbox with no duplicates; the run lists its issues. *Done when:* against a stand-in Jira, a failed run files one
  issue per failing test, a repeated delivery or a second failure of the same test files no new issue (it comments),
  and the run links to the issues.
- [x] **5.5b Jira defects (studio and Compose).** Link Jira in the studio's project settings; the run page links to its
  issues; Compose and a guide to the Jira API token.
  *Done when (whole milestone):* changing a flow in the studio opens a PR, the PR check runs it, and a failure creates exactly one Jira issue.

### M6 Phase 1 completions

Smaller roadmap items. Each is one or two slices; order is flexible.

- [x] **6.1** Database drivers: MySQL.
- [x] **6.2** Database drivers: SQL Server.
- [x] **6.3** Database drivers: Oracle.
- [x] **6.4** Parallel data rows: flow format, engine and CLI. `parallelRows` (1 to 16) in the flow, run by
  `runFlowForRows` with a concurrency limit; `cw run --parallel-rows` overrides it; output grouped per row (ADR 0034).
- [x] **6.4b** Parallel data rows in the API and the orchestrator: the in-process run recorder places steps by row (positions in finish order),
  and the Temporal suite workflow runs a flow's row children up to `parallelRows` at once.
- [x] **6.5** Datasets generated from database queries: flow format, engine and CLI. `data: { connection, query,
  params }`, run by `loadQueryRows` when the run starts (read-only, 1 to 500 rows); `cw run` reads it; the API
  refuses such flows with a plain reason for now (ADR 0035).
- [x] **6.5b** Datasets from database queries in the API and the orchestrator: run the query when a run is
  prepared, with the environment's connections and secrets, and snapshot its rows.
- [x] **6.6** Parallel flows in a suite: engine and CLI. `runSuite` runs up to `parallelFlows` flows at once
  (1 to 16), results in suite order, events tagged with their flow; `cw run --parallel-flows` with output grouped
  per flow (ADR 0036).
- [x] **6.6b** Parallel flows in the API and the orchestrator: `parallelFlows` in run requests, schedules and pull
  request checks; the in-process executor and the Temporal `suiteRun` workflow run up to that many flows at once.
- [x] **6.6c** Parallel flows in the studio: a "Tests at the same time" field in the run and pull request check
  forms, and the setting shown on runs (the studio has no schedule forms; schedules take it through the API).
- [x] **6.7** Video and Playwright trace recording for web steps: `web.video` and `web.trace` (off, on-failure, on),
  recorded per run in the engine and written by `cw run --evidence`.
- [x] **6.7b** Videos and traces in the API and the studio: store run recordings with the run's evidence (in-process
  and Temporal), and show or download them on the run page.
- [x] **6.8** Author explorer: replay earlier steps to ground every page of a multi-page web flow (engine, Author and
  `cw author --explore`).
- [x] **6.8b** Author explorer in the studio: an "Explore the real pages" choice when the studio runs the Author,
  running earlier steps with the chosen environment (in the API process or a worker), with the page used shown per step.

### M7 MVP release 0.1

- [x] **7.1a** Demo system under test: Demo Money (cash-out API, wallets database, agent portal) in Compose under
  the `demo` profile, with a fault switch, and the demo cash-out flow (API, database, web) passing and failing with
  `cw run` (ADR 0041).
- [x] **7.1b** Demo in the stack: a demo project and environment seeded in one command; the cash-out written in the
  studio's plain-English editor, run through Temporal with evidence in S3 storage, and the failure seen on the run page.
- [x] **7.1c** Demo failure filed in Jira: the failed run files one issue (a real Jira site, or a local stand-in when
  none is set up), and the demo guide walks the whole loop.
- [x] **7.2** Getting-started guide for the full stack; `docker compose up` brings up everything with sample data.
- [x] **7.3** Security pass: dependency audit, secret scan, a review of the threat model in `docs/security/`.
- [x] **7.4** Tag `v0.1.0`, release notes from the changelog ([release notes](releases/v0.1.0.md)).

---

## Phase 2: Process power

Goal: test whole mobile-money processes the way customers run them, over USSD and SMS as well as API, database
and web, and make tests cheaper to write and keep working. Phase 2 ends with release 0.2.0.

Numbering continues from Phase 1. Slices marked **b** or **c** bring an engine or CLI feature into the API,
the orchestrator and the studio, as in Phase 1.

### M8 USSD channel

Goal: `ussd` steps run. Chainwright plays the mobile network's part: it opens a session with the system under test's
USSD application, sends each reply, and reads each screen.

- [x] **8.1 Design and ADR.** How the USSD runner talks to a USSD application (first protocol: the HTTP callback
  most aggregators use, with a session id, phone number, service code, the replies so far, and `CON`/`END`
  answers; others behind a protocol interface). Also covers the environment section (`ussd: { url, protocol,
  serviceCode, msisdn, screenTimeout }`), the step outputs (`screens`, `finalScreen`, `sessionId`), and timeouts
  and ended sessions.
  *Done when:* the ADR is accepted and the flow-format reference and engine docs describe USSD steps as designed.
- [x] **8.2 USSD runner in the engine and CLI.** The USSD adapter, the `ussd:` environment section, an optional
  `msisdn` on the step, validation (replies after the session ends, missing `ussd:` section), and masking of
  replies that come from secrets. It is tested against a small USSD application in the tests.
  *Done when:* `cw run` passes a USSD flow against that test application, and fails with a plain message when a
  screen times out or the session ends early.
- [x] **8.3 Demo Money USSD menu.** Demo Money answers USSD at `*123#`: cash-out (agent, amount, PIN), the balance,
  and a mini statement. The same `double-fee` fault applies.
  *Done when:* the cash-out flow's USSD step passes against Demo Money with `cw run`, and the fault shows in the
  balance check.
- [x] **8.4a USSD in the API and the orchestrator.** Environments stored in the control plane take the `ussd:`
  section. Runs in both executor modes pass it to the USSD runner, on the `chainwright-telco` queue in Temporal
  mode. The stack's demo environment names Demo Money's USSD callback. A step whose queue no worker serves now
  ends in `error` with a message naming the queue (from "Found along the way").
  *Done when:* the USSD demo flow, started through the API in Temporal mode, passes, and a step on a queue no
  worker serves ends with that message.
- [x] **8.4b USSD in the studio.** The environment form gets the `ussd:` section, the run page shows a USSD
  step's screens as a conversation, and the Author can write USSD steps (the prompt and its grounding).
  *Done when:* a USSD flow started from the studio runs through Temporal and its screens show on the run page.

### M9 SMS channel

Goal: "wait for an SMS containing …" works against a system that sends SMS through SMPP or an HTTP SMS provider.

- [x] **9.1 Design and ADR.** **Telco Sim** (`services/telco-sim`) is an SMS centre stand-in. The system under test
  sends SMS to it over SMPP or an HTTP send API, and Chainwright reads its inbox over HTTP. The ADR also covers
  the `sms:` environment section, the step outputs (`text`, `from`, `receivedAt`), what "after the step started"
  means for matching, and how long waits stay durable in Temporal.
  *Done when:* the ADR is accepted and the docs describe SMS steps as designed.
- [x] **9.2 Telco Sim.** An SMPP server (bind, `submit_sm`, delivery receipts), an HTTP send endpoint, an inbox API
  (`GET /messages?to=&since=`) and an inbox page, with messages kept in memory. It runs in Compose under the
  `demo` profile and with the `telco` profile.
  *Done when:* a test client sends over SMPP and over HTTP, and both messages appear in the inbox API.
- [x] **9.3 SMS waits in the engine and CLI.** The SMS adapter polls the inbox until a message to `to` matches
  `from` and `contains` (messages from before the run started don't count; ADR 0045 was amended from "the step"), or the timeout passes. Regex extraction
  works on the text.
  *Done when:* `cw run` passes an SMS step against Telco Sim, and a timeout fails it with the last messages to that
  number in the evidence.
- [x] **9.4 SMS in the orchestrator.** Long waits become short checks with workflow timers between them (from
  "Found along the way"), so a 30-minute wait holds no worker. The messages earlier SMS steps matched (kept per run in
  the adapter today) must carry over between activities, and API environments take the `sms:` section. The run page shows the received message.
  *Done when:* an SMS step started through the API survives a worker restart during its wait and passes.
- [x] **9.5 The whole cash-out demo.** Demo Money sends its receipt SMS through Telco Sim. The demo's cash-out flow
  becomes the reference flow: USSD, API, database, SMS and web, all running. The demo guide and the Compose seed
  are updated.
  *Done when:* the demo cash-out passes all its steps from the studio, and fails at the balance check with the
  fault on.

### M10 MCP server

Goal: AI assistants (Claude Code, Claude Desktop and others) list, read, validate and run tests through the API.

- [x] **10.1 Design and ADR.** The tools (list projects, list and read flows, validate a flow, start a run, read a
  run and its failed steps), the prompts, authentication with an API token (role limits apply), the transports
  (stdio for local use, Streamable HTTP in Compose), and what is never exposed (secret values, evidence links
  beyond the token's reach).
  *Done when:* the ADR is accepted and the architecture overview names the tools.
- [x] **10.2 MCP server, read tools.** `apps/mcp` on the official MCP SDK, over stdio: projects, environments,
  flows, flow source and validation, with the API's new `POST .../flows/validate` route (ADR 0046).
  *Done when:* an MCP client in the tests lists the Examples project's flows through a real API.
- [x] **10.3 Run tools.** Start a run (waiting or not), list runs, read a run, its failed steps with messages, and
  its evidence as short-lived links; runs started through MCP record `trigger: "mcp"`. The prompts and the
  flow-format resource.
  *Done when:* an MCP client starts `public-api-smoke` and reads its passed result.
- [x] **10.4 HTTP transport and guide.** Streamable HTTP in Compose (token per caller), and a guide for adding it to
  Claude Code and Claude Desktop.
  *Done when:* the Compose MCP service answers a tool call, and the guide's configuration is checked in CI.

### M11 Test data manager

Goal: reusable test data that parallel runs don't trip over.

- [x] **11.1 Design and ADR.** Generators in expressions (for example `${gen.msisdn}`, `${gen.uuid}`,
  `${gen.digits(6)}`, seeded per run so a rerun is the same), project data sets stored in the control plane, and
  account pools with reservation (a row leased by one run at a time, released at the end or when the lease
  expires).
  *Done when:* the ADR is accepted and the flow-format reference describes the design.
- [x] **11.2 Generators.** `${gen.*}` in the expression language and validation (ADR 0047), seeded per run by
  place; `cw run --seed` and the API's `seed`; the seed in the run's result, JSON report and JUnit.
  *Done when:* a flow that uses generators passes, and rerunning with its seed produces the same values.
- [x] **11.3 Data sets in flows and the CLI.** `data: { set: name }` in the flow format and validation;
  `secret:<name>` cells resolved from the secret provider and masked, in every kind of dataset; columns whose
  names look secret refused unless they hold references; `cw run --data-sets <folder>` (default `data-sets`)
  reads `<name>.csv`, `.yaml`, `.yml` or `.json`.
  *Done when:* `cw run` runs a flow once per row of a data set file, with a `secret:` cell masked in the output.
- [x] **11.3b Data sets in the control plane.** A `data_sets` table and CRUD routes per project (CSV, YAML or JSON
  in, at most 10,000 rows and 1 MB; Viewer reads, Author changes, audited). Runs that use `data: { set }` copy the
  rows when they start, in-process and through Temporal, and record the set's name and content hash; secret
  references join the run's secret names.
  *Done when:* a flow runs once per row of a stored data set through the API.
- [x] **11.4 Pools in flows and the CLI.** `data: { pool: agents, take: 1, wait: 10m }` in the flow format and
  validation (a `_key` column names each row and must be unique). The engine leases a row before each run of the
  flow and releases it after teardown, through a lease interface; `cw run` leases within its own process, so
  parallel rows and flows never get the same row, and a run waits up to `wait` for a free row, then fails with a
  plain message naming the pool. The result lists the rows each flow leased. Runs through the API refuse pools
  until 11.4b.
  *Done when:* `cw run` of two parallel flows on a one-row pool runs them one after the other, never together.
- [x] **11.4b Pool leases in the control plane.** A `pool_leases` table; in-process runs through the API lease rows
  of stored data sets in Postgres (one lease per project, pool and row key, taken atomically), 5-minute leases
  renewed every minute, released after teardown or when they expire; leases of runs interrupted by a restart are
  freed at startup. The run summary lists each run's lease.
  *Done when:* two parallel runs through the API on a one-row pool run one after the other, never together.
- [x] **11.4c Pools in Temporal.** A flow run leases its row in an activity before its first step; while no row
  is free the workflow waits on a durable timer that checks every 15 seconds, up to `wait`; the lease is renewed
  while the flow runs and released after teardown.
  *Done when:* the 11.4b test passes in Temporal mode too.
- [x] **11.5 Data in the studio.** Pages for data sets and pools: rows, leases held and by which run, and a
  manual release. The API lists a pool's leases and releases one.
  *Done when:* the studio e2e test creates a pool and sees a running test's lease.
- [x] **11.5b Run again with the same values.** A button on the run page that starts the run again with the same
  selection and seed, so generated values repeat.
  *Done when:* the studio e2e test reruns a run with generators and both runs show the same seed.

### M12 Self-healing and the Triage agent

Goal: when a page changes, a web step finds the moved element and proposes the fix for review. When a run fails,
an agent says what probably went wrong.

- [x] **12.1 Design and ADR.** Element fingerprints (role, name, text, attributes, nearby labels, position, and an
  embedding in pgvector per [ADR 0007](adr/0007-pgvector-first.md)). Matching combines rules and similarity. The
  policy: a heal is used for the rest of the run only when set to, and changes to files always go through review.
  The review queue and the Triage agent's categories (product bug, test needs updating, environment, flaky) are
  covered too.
  *Done when:* the ADR is accepted. ([ADR 0048](adr/0048-self-healing-and-triage.md))
- [x] **12.2 Fingerprints.** Passing web actions record their element's fingerprint (ADR 0048 section 1), masked.
  The API stores the latest per project, flow file, step and action in `element_fingerprints`, with the passing
  step's screenshot. CI's Postgres moves to the `pgvector/pgvector:pg16` image and the migration enables `vector`.
  *Done when:* a passing web run stores one fingerprint per targeted action.
- [x] **12.3 Healing candidates by rules.** When an action's element is missing, the engine asks an optional healer
  for the stored fingerprint, ranks the page's elements against it by rules and records the best candidate with its
  score and evidence, and a unique people-style target. `heal: off | suggest` in the environment's `web:` section
  (`suggest` is the default; the step still errors). `expect` and `waitFor` never heal.
  *Done when:* a test page with a renamed button produces the right candidate, and an unrelated page produces none.
- [x] **12.3b Embeddings in the gateway.** `POST /v1/embed` (texts in, vectors out) and an `embed:` section in the
  gateway file naming an OpenAI-compatible `/embeddings` provider (base URL, model, key variable, price), with the
  same token, project, redaction, budgets, usage and audit as `/v1/complete`. `GatewayClient.embed` in `packages/llm`.
  *Done when:* with a stand-in provider, an embed call returns its vectors with personal data redacted before it is
  sent, counts against the project's budget and is audited; without an `embed:` section the gateway answers
  `embed_not_configured`.
- [x] **12.3c Similarity in healing.** The API and the orchestrator (which gains `CW_GATEWAY_URL`) give the healer
  the gateway's embeddings: for the 20 best candidates by rules, names are also compared by cosine similarity (the
  better of spelling and meaning; the planned 0.6 × rules + 0.4 × similarity could not lift a renamed button to
  0.80, see ADR 0048), and the fingerprint's embedding is stored with its model.
  *Done when:* with a stand-in embedding provider, a candidate that rules alone miss is found, and without an
  `embed:` section the result is the same as 12.3.
- [x] **12.3d Healing within a run.** `heal: use` (in the environment's `web:` and as the run option `heal` on
  `POST /v1/projects/:project/runs`, in both executors) retries the action with the candidate, marks the step
  healed, and uses the new target for the rest of that flow run's steps on the old target. The run detail, the
  run summary counts, the JSON report and JUnit (a `healed` property and a `system-out` line) show healed steps.
  *Done when:* a run through the API on the renamed-button page passes with one healed step, and the next run
  without the option fails again.
- [x] **12.3e The heal option everywhere.** Schedules (a `heal` field), the MCP server's run tool and the studio's
  run form take the run option `heal`, and the studio's run page marks healed steps with their old and new target.
  The CLI gets no `--heal`: `cw run` keeps no fingerprints, so it has nothing to heal from.
  *Done when:* a schedule with `heal: use` runs with it, and the studio e2e test shows a healed step.
- [x] **12.4 Proposed fixes, stored and listed.** A `heal_proposals` table (ADR 0048 section 5). Runs in both
  executors store each heal candidate as a proposal, or update the open one for the same step, action and new
  target (a count and the latest run), with the "before" element picture and the "after" screenshot. The API lists
  a project's proposals and rejects one (`heal.reject`, audited); a rejected candidate is not proposed again for
  that step, and `heal: use` does not use it.
  *Done when:* two runs on the renamed-button page leave one proposal seen twice, and after rejecting it the next
  run proposes nothing and `heal: use` does not heal.
- [x] **12.4b Accepting a fix.** Accepting a proposal (`heal.accept`, needs `flows.write`) changes only that target
  in the flow file with the comment-keeping YAML edit of the studio's editor (ADR 0027), saved directly or as a
  pull request for linked projects (ADR 0031). A file that no longer has the old target at that step makes the
  proposal `stale` and writes nothing.
  *Done when:* accepting through the API makes the next run pass, a linked project gets a pull request from the
  stand-in GitHub, and a changed file gives `stale`.
- [x] **12.4c The review queue in the studio.** A page lists open proposals with before and after screenshots, the
  score and what matched; Authors accept or reject them. The run page links a proposed fix to its proposal.
  *Done when:* accepting a fix in the studio e2e test makes the next run pass.
- [x] **12.5 Triage by rules, stored with the run.** After a run with failed or errored tests finishes, both
  executors triage each failing test (ADR 0048 section 6): its first failing step, the masked message, the evidence
  as text, the heal result, the environment and the test's last 20 results there. The rules classify what needs no
  model (`environment`, `test_needs_update` when a heal candidate was found, `flaky`), with confidence 0.9 and the
  rule as the reason; anything else is "Not classified". Results are stored per run and test and returned with the
  run (`triage`). Triage never changes a status or exit code.
  *Done when:* a renamed button gives `test_needs_update`, an unreachable system `environment`, and a test that
  passed and failed in recent runs `flaky`, in both executor modes.
- [x] **12.5b Triage by model.** Failures no rule fits go to the gateway's `triage` route with a JSON Schema answer
  (category, confidence, summary, evidence, next step), redacted and budgeted like every gateway call; rule hints go
  along. Failures with the same step and message in one run share one call, at most 10 calls per run. Without a
  gateway they stay "Not classified".
  *Done when:* the demo's fault is classified as a product bug from a recorded model answer, and a run with twelve
  different failures makes ten calls.
- [x] **12.5c Triage on the run page and in Jira.** The run page shows each failing test's category, confidence,
  summary and evidence. Jira issues (ADR 0033) include the triage; the outbox item waits for triage to finish, or
  60 seconds.
  *Done when:* the studio e2e test shows "Test needs updating" on the renamed-button run, and the stand-in Jira's
  issue carries the triage.

### M13 Process template library

- [x] **13.1 Template format and `cw new`.** A template is a flow with named parameters and a description.
  `cw new --template <name>` asks for the parameters (or takes `--set`) and writes a flow.
  *Done when:* `cw new --template cash-out` writes a flow that validates.
  *As built (ADR 0049):* `<name>.template.yaml` files in `templates/`, checked and filled by flow-schema's
  `parseTemplate` and `renderTemplate`; `--templates <folder>` adds a team's own. Guide: `docs/guides/templates.md`.
- [x] **13.2 P2P and airtime in Demo Money.** Demo Money sends money to another wallet and buys airtime, over
  USSD and its API, with a receipt SMS for each and reversals; transactions record their kind and counterparty,
  and its database shows them.
  *Done when:* Demo Money's tests cover both, and the cash-out demo flow still passes against it.
- [x] **13.2b Cash-out, P2P and airtime templates.** The `p2p-transfer` and `airtime-top-up` templates, and the
  cash-out template's defaults matched to Demo Money, each with a guide entry.
  *Done when:* an integration test makes each flow with `cw new` and it passes against Demo Money.
- [x] **13.2c Loan, SIM swap and KYC templates.** The `loan-disbursement`, `sim-swap-check` and `kyc-upgrade`
  templates, each with a guide entry (Demo Money does not serve these).
  *Done when:* every template Chainwright ships writes a valid flow.
- [x] **13.3 Templates in the studio.** "New test from a template" with a form for the parameters.
  *Done when:* the studio e2e test creates a test from a template and runs it.

### M14 Notifications

- [x] **14.1 Slack.** A Slack connector (incoming webhook or app token from a secret). Project rules send a
  message on a failure, on recovery, or on every run, with a summary and a link to the run.
  *Done when:* a failed run posts once to a Slack stand-in, and a recovery posts once.
  *As built (ADR 0051):* `PUT /v1/projects/:projectId/notifications` with channels and rules; `RunNotifier` queues
  one `notify` per run and channel; `@chainwright/slack` formats the shared `RunNotice`. Guide: `docs/guides/notifications.md`.
- [x] **14.2 Microsoft Teams.** The same rules through a Teams workflow webhook (Adaptive Card).
  *Done when:* the same checks pass against a Teams stand-in.
  *As built:* channel `"type": "teams"` with `webhookSecret` (default `teams_webhook_url`); `@chainwright/teams` posts
  the shared `RunNotice` as an Adaptive Card 1.4.
- [x] **14.3 Notifications in the studio.** Project settings for channels and rules, with a test message button.
  *Done when:* the studio e2e test sets a rule and sends a test message.
  *As built:* a Notifications card in Project settings; `POST /v1/projects/:projectId/notifications/test` posts
  straight away so the answer shows next to the button.

### M15 Test management

- [x] **15.1 Excel export.** `cw export` writes a sheet business testers can read: one row per step, with its
  sentence, channel, what it does and the expected result. Steps gain an optional plain-English `expected`, so a
  sheet's expected result has a place in the flow; without one, export describes the step's checks.
  *Done when:* the example flows export to an .xlsx with one row per step, and reading the file back gives the same cells.
  *As built (ADR 0052):* `SHEET_COLUMNS` and `flowRows` in flow-schema; the .xlsx writer and reader in `apps/cli/src/xlsx.ts`. Guide: `docs/guides/excel.md`.
- [x] **15.1b Excel import.** `cw import` writes flows from such a sheet, with plain-English steps (name, intent,
  expected) for the Author to compile.
  *Done when:* a round trip of the example flows keeps every step's name and intent.
- [x] **15.2 TestRail.** Map flows to test cases (`requirement:` or a mapping) and push run results to a test run.
  *Done when:* results reach a TestRail stand-in, with a link back to Chainwright.
  *As built (ADR 0053):* `@chainwright/testrail` with a `results` sink and a stand-in; `PUT /v1/projects/:projectId/testrail`
  and `TestRailReporter` in the API; a run's `testRail` in `GET /v1/runs/:runId`. No studio form yet: link with the API.
- [x] **15.3 Zephyr Scale.** The same for Zephyr Scale (Cloud API v2): tests map to test cases (`PAY-T12`), and each
  finished run adds a test cycle with an execution per mapped case, linking back to the run.
  *Done when:* results reach a Zephyr Scale stand-in, with a link back to Chainwright.
  *As built (ADR 0054):* `@chainwright/zephyr` with a `results` sink and a stand-in; `PUT /v1/projects/:projectId/zephyr`
  and `ZephyrReporter`; a run's `zephyr` in `GET /v1/runs/:runId`. The mapping of results is shared with TestRail.
- [x] **15.3b Xray.** The same for Xray (Cloud API v2): tests map to Xray tests (`PAY-12`), and each finished run
  imports a test execution with a result per mapped test, linking back to the run.
  *Done when:* results reach an Xray stand-in, with a link back to Chainwright.
  *As built (ADR 0055):* `@chainwright/xray` with a `results` sink and a stand-in; `PUT /v1/projects/:projectId/xray`
  and `XrayReporter`; a run's `xray` in `GET /v1/runs/:runId`. A requirement maps only as `Xray:PAY-12`.

### M16 Figma and visual checks

- [x] **16.1 Visual checks.** `expect: { screenshot: name }` in a web step compares the page (or one element) with a
  baseline PNG kept next to the flow, with a tolerance and masked areas. A difference fails the step with the
  baseline, the new screenshot and a difference image. `cw run --update-screenshots` writes new baselines, which are
  reviewed in Git like any other change.
  *Done when:* a changed page fails with a difference image, and the same page passes.
  *As built (ADR 0056):* PNG reading, writing and comparison in `packages/engine/src/visual.ts` (no new dependency);
  a `Baselines` store in `RunOptions`, files for `cw run`. Runs through the API end such checks in error until 16.1b.
- [x] **16.1b Screenshot reviews in the API.** Runs through the API and the orchestrator compare with the project's
  approved baselines. A changed or missing screenshot opens a review with the screenshot, the baseline and the
  difference; approving it (a review action, in the audit log) makes it the project's baseline for later runs.
  *Done when:* approving a changed screenshot makes the next run of the flow pass.
  *As built (ADR 0057):* `screenshot_baselines` and `screenshot_reviews`; `StoredBaselines` and `saveScreenshotReview`
  in `packages/runs`; the step result's `visual` says which check failed. The server does not read committed files.
- [x] **16.1c Screenshot reviews in the studio.** A Screenshots page per project shows open reviews with the three
  pictures side by side, with Approve and Dismiss.
  *Done when:* a reviewer approves a changed screenshot in the studio, and the run view links to its review.
- [x] **16.2 Tests from Figma prototypes.** Read a prototype's frames and links through the Figma API (token from a
  secret), and use them to ground the Author before the page exists.
  *Done when:* the Author writes a valid web flow from a recorded Figma file in the tests.
- [x] **16.3 Compare with the design.** A visual check against a Figma frame instead of a stored baseline.
  *Done when:* a page that matches its frame passes, and a changed colour fails with a difference image.

### M17 Web recorder

- [x] **17.1 `cw record`.** Opens a browser, records clicks, typing and navigation as web steps with people-style
  targets (role and name, not CSS), and turns typed values that look like secrets into `${secrets.…}`.
  *Done when:* recording the TodoMVC demo produces a flow that passes when run.
- [x] **17.2 Recording sessions in the API.** The API runs a browser for a recording (Authors, with an
  environment, a few at a time): a live picture of the page as server-sent events, clicks, typing and keys sent back,
  the recorded actions as they happen, and on finishing the flow file with the recorded step, for the existing save.
  *Done when:* an integration test starts a recording, receives a frame, clicks and types through the API, and gets a
  valid flow with those actions.
- [x] **17.2b Recorder in the studio.** A Record page shows the API's browser live, sends clicks and typing to it,
  lists the recorded actions, and saves them as a step of a new or existing test.
  *Done when:* the studio e2e test records two steps and saves them.

### M18 Release 0.2

- [x] **18.1 Security pass.** Dependency audit, secret scan, and a review of the threat model in `docs/security/`
  for Phase 2's additions: USSD and SMS (telco), the MCP server, the Triage agent and self-healing, test data,
  notifications, test management, Figma, and recording in the API's browser.
  *Done when:* the audit and the scan find nothing open, and the security model covers each addition with a dated
  review log entry.
- [x] **18.2 Release 0.2.** Tag `v0.2.0` with release notes from the changelog (`docs/releases/v0.2.0.md`), as for
  0.1.0.
  *Done when:* the tag and the GitHub release exist and the changelog has a `[0.2.0]` section.

## Phase 3: Scale

Goal: test native mobile apps and load, see trends across many runs, and run Chainwright on Kubernetes with an
organisation's own secrets store, sign-in and Git host. Phase 3 ends with release 0.3.0.

The milestones follow the Phase 3 list in the roadmap. Tools that need downloading (Android emulators, Appium
drivers, k6, kind) run in CI; local work uses stand-ins, as Temporal does today.

### M19 Mobile channel

Goal: `mobile` steps run against an Android app (iOS after), with the same people-style targets as web steps.

- [x] **19.1 Design and ADR.** Appium or Maestro, decided by what the engine needs: driving one action at a time
  from TypeScript, reading the screen's element tree (for targets, healing and the Author), screenshots, and
  Android and iOS. Also covers the `mobile:` environment section (server, platform, app, device), the actions and
  targets, what CI runs on, and the sample app to test against.
  *Done when:* the ADR is accepted and the flow-format reference and engine docs describe mobile steps as designed.
  *As decided (ADR 0061):* Appium 3 over plain WebDriver HTTP (`fetch`, no client library); targets resolved by the
  engine on the page source; one Appium session per run; ApiDemos as the CI sample app.
- [x] **19.2 Mobile runner in the engine and CLI.** The mobile adapter, the `mobile:` environment section, validation,
  screenshots and transcripts as evidence, and masking of typed secrets. It is tested against a stand-in driver
  server in the tests.
  *Done when:* `cw run` passes a mobile flow against the stand-in, and fails with a plain message when an element is
  missing.
- [x] **19.3 A real device in CI.** A CI job starts an Android emulator and Appium with the UiAutomator2 driver
  (pinned versions), installs the sample app (ApiDemos, pinned and checked by SHA-256) and runs a mobile flow.
  *Done when:* that job passes on every push, and a flow expecting text the app does not show fails with a plain
  message naming the element.
- [x] **19.4 Mobile in the API and the orchestrator.** Environments stored in the control plane take `mobile:`
  (checked like the CLI's), both executors pass it to the mobile runner, and orchestrated runs keep the Appium
  session in the run's memory, so any worker on the `mobile` queue carries on with it; finishing the flow ends it.
  *Done when:* in CI, a mobile flow started through the API runs on the orchestrator against the stand-in Appium
  server, its steps on two activities sharing one Appium session, with screenshots stored as evidence.
- [x] **19.4b Mobile in the studio.** The environment form takes the `mobile:` section, and the run page shows a
  mobile step's screenshots and transcript.
  *Done when:* the studio e2e test runs a mobile flow against the stand-in Appium server and sees its screenshot on
  the run page.
- [x] **19.5a Healing for mobile.** Passing mobile steps keep fingerprints of their elements, and a missing element
  is matched against the screen with the same rules and modes as web (`heal: suggest`, `use`), with a mobile target
  that finds only the candidate.
  *Done when:* in the tests, a mobile step whose button was renamed heals with `heal: use`, and `suggest` names it.
- [x] **19.5b The Author writes mobile steps.** The AI Author writes mobile steps grounded by the screen's element
  tree: when exploring, it opens the app and reads the first screen's elements as untrusted data.
  *Done when:* the Author writes a valid mobile step from a recorded screen in the tests.
- [x] **19.6a Mobile recorder.** `cw record --mobile` turns taps and typing on a device into mobile steps. Appium
  cannot see a person's own touches, so the recorder lists the screen's elements and does what the person picks
  (tap, type, back, scroll), recording each with a people-style target; typed secrets are never written (ADR 0062).
  *Done when:* in the tests, recording against the stand-in Appium server writes a flow that passes when run.
- [x] **19.6b Recording the sample app in CI.** The `mobile-device` job records ApiDemos with a scripted recording
  and runs the result.
  *Done when:* recording the sample app on the emulator produces a flow that passes when run.

### M20 Load tests

Goal: a flow's API steps run as a load test with k6, with thresholds that pass or fail it.

- [x] **20.1 Design and ADR.** How a `perf` step becomes a k6 script (profile: users, duration, ramp-up,
  thresholds; the request from the flow's API steps), where k6 runs, and what results are kept.
  *Done when:* the ADR is accepted and the flow-format reference describes `perf` steps as designed.
- [x] **20.2 `perf` steps in the engine and CLI.** The script is generated, k6 runs it, and its summary becomes the
  step's result (thresholds failed means the step failed).
  *Done when:* a `perf` step passes against a stand-in server in CI and fails when a threshold is missed.
- [x] **20.3a Load tests through the API and the orchestrator.** Environments take a `perf:` section, the
  orchestrator runs `perf` steps on the `chainwright-perf` queue with a worker image that has k6, and the summary and
  time series are stored with the run.
  *Done when:* a load test run through the API passes, in process and in the orchestrator's integration test, and
  its stored evidence has the summary and the time series.
- [x] **20.3b Load test results in the studio.** A run page section with latency percentiles, throughput and errors,
  and charts over time; environments' `perf:` section in the studio's form.
  *Done when:* a load test started in the studio shows its results on the run page in the e2e test.

### M21 Trends and flakiness

Goal: see how tests behave across many runs.

- [x] **21.1 Design and ADR, and ClickHouse.** Which results go to ClickHouse (steps, durations, outcomes, load
  test samples), how they are written (after each run, retried), and ClickHouse in Compose and CI.
  *Done when:* the ADR is accepted and finished runs appear in ClickHouse in an integration test.
- [x] **21.2 Trends and flakiness in the API.** Pass rate and duration over time per test, step and environment, and
  a flakiness score (tests that both pass and fail on the same commit).
  *Done when:* an integration test with recorded runs gets the expected trends and marks the flaky test.
- [x] **21.3 Trends in the studio.** Dashboard charts and a flaky tests list, linked to runs.
  *Done when:* the studio e2e test shows the flaky test and its runs.

### M22 Kubernetes

Goal: run Chainwright on Kubernetes, with workers that scale with the work waiting.

- [x] **22.1a Helm chart.** API, studio, orchestrator workers, gateway and MCP server, with Postgres, Temporal,
  storage, Keycloak and ClickHouse as settings for services that already exist, and secrets from Kubernetes Secrets.
  *Done when:* CI lints the chart, renders it with the least settings it needs and with a full set of values, and
  every rendered object passes Kubernetes schema validation.
- [x] **22.1b Trying it on kind.** Optional in-chart Postgres, Temporal, storage and Keycloak for trying the chart,
  and a CI job that installs it on kind with images built from the branch.
  *Done when:* CI installs the chart on kind and a flow run through the API passes.
- [x] **22.2 Autoscaling workers.** KEDA scales each worker queue (web, telco, mobile, perf) on Temporal's backlog,
  down to zero where allowed.
  *Done when:* in CI on kind, queued runs scale a worker up and it scales down afterwards.

### M23 Secrets and identity

Goal: use an organisation's own secrets store and sign-in, with roles per project.

- [x] **23.1a Secret providers and Vault.** A setting that picks where flow secrets come from (the mounted folder
  today), and HashiCorp Vault's key/value store, in the API, the workers, Docker Compose and the Helm chart. Secrets
  are still read only in the process that runs the step.
  *Done when:* a flow run reads its secret from Vault in an integration test.
- [x] **23.1b AWS Secrets Manager.** The same for AWS Secrets Manager, with the AWS SDK's usual credentials.
  *Done when:* a flow run reads its secret from a stand-in Secrets Manager in a test, with the request signed.
- [x] **23.2a Roles per project in the API.** A project can give a signed-in person a role of its own, replacing their
  Keycloak role inside that project; project admins manage these roles through the API, without granting above their
  own, and the API enforces the role for the project each request is about.
  *Done when:* an integration test shows a person who is an Author in one project and a Viewer in another.
- [x] **23.2b Roles per project in the studio.** The studio shows and hides actions by the person's role in the project
  being viewed, and a project's settings list its people and let admins give, change and remove their roles.
  *Done when:* an end-to-end test shows the studio offering a flow edit in one project and not in another, and an admin
  giving a person a role in the settings.
- [x] **23.3a SCIM people.** The API serves SCIM 2.0 Users, so an organisation's directory (Entra ID, Okta and the
  like) creates, changes, turns off and removes people; a person turned off or removed is refused even with a valid
  sign-in.
  *Done when:* an integration test creates and removes a person through SCIM and their access follows.
- [x] **23.3b SCIM groups.** Groups and their members kept in step through SCIM, and a project can give a group a
  role, so access follows group membership.
  *Done when:* an integration test adds a person to a group through SCIM, they gain the group's role in a project,
  and lose it when removed from the group.
- [x] **23.3c Sign-in through the organisation's identity provider.** Keycloak brokers an organisation's OIDC or
  SAML provider, added with a script, and the studio's sign-in offers it.
  *Done when:* in CI, a person signs in to the studio through a stand-in OIDC provider brokered by Keycloak.
- [x] **23.4 Audit hardening.** The audit log is tamper-evident (each entry chained to the one before) and can be
  exported.
  *Done when:* changing a stored entry is detected by the check, in a test.

### M24 More Git hosts

Goal: tests from GitLab, Bitbucket and Azure DevOps, as from GitHub today.

- [x] **24.1a A Git host interface: reading and saving.** A `GitHost` interface in the connector SDK for what
  Chainwright asks of a Git host when it links a repository, pulls it and saves flows as pull requests (repository,
  branch head, files, branches, pull requests, labels, clone address and token), with GitHub implementing it and the
  API's repository and save code using only the interface.
  *Done when:* every repository and save-as-pull-request test passes on the interface.
- [x] **24.1b A Git host interface: checks and webhooks.** Commit statuses and webhooks (checking the signature,
  reading pull request and push events) on the same interface, with a webhook route per host, and the GitHub
  connector's checks moved onto it.
  *Done when:* every pull request check test and the GitHub end-to-end test pass on the interface.
- [x] **24.2a GitLab as a Git host.** A `connectors/gitlab` package: a GitLab REST client signed in with an access
  token (gitlab.com or self-managed), GitLab as a `GitHost` (merge requests, labels, commit statuses), GitLab's webhook
  token check in the SDK's webhook schemes, and a stand-in GitLab for tests.
  *Done when:* `gitHostContract` passes against the stand-in GitLab.
- [x] **24.2b Projects from GitLab in the API.** API settings for GitLab, linking a project to a GitLab repository
  (nested groups too), saves as merge requests, and merge request checks at `POST /v1/webhooks/gitlab` with pipeline
  statuses.
  *Done when:* an API integration test runs the loop (link, pull, run, check, save) against a stand-in GitLab.
- [x] **24.2c Projects from GitLab in the studio.** The studio's choice of host when linking, GitLab settings in
  Compose and Helm, and the GitLab guide.
  *Done when:* the GitHub e2e loop (link, pull, run, check, save) passes against a stand-in GitLab.
- [x] **24.3a Bitbucket Cloud as a Git host.** A `connectors/bitbucket` package: a Bitbucket Cloud REST client signed
  in with an access token (workspace or repository), Bitbucket as a `GitHost` (pull requests, commit build statuses;
  Bitbucket has no pull request labels, so labels go in the description), Bitbucket's webhook signature in the SDK's
  webhook schemes, and a stand-in Bitbucket for tests.
  *Done when:* `gitHostContract` passes against the stand-in Bitbucket.
- [x] **24.3b Projects from Bitbucket in the API.** API settings for Bitbucket, linking a project to a Bitbucket
  repository, saves as pull requests, and pull request checks at `POST /v1/webhooks/bitbucket` with build statuses.
  *Done when:* an API integration test runs the loop (link, pull, run, check, save) against a stand-in Bitbucket.
- [x] **24.3c Projects from Bitbucket in the studio.** Bitbucket in the studio's choice of host, its settings in
  Compose and Helm, and the Bitbucket guide.
  *Done when:* the studio e2e loop passes against a stand-in Bitbucket.
- [ ] **24.3d Azure Repos as a Git host.** A `connectors/azure-repos` package: an Azure DevOps REST client signed in
  with a personal access token (dev.azure.com or Azure DevOps Server), Azure Repos as a `GitHost` (pull requests,
  labels, pull request statuses), the service hook's shared secret in the SDK's webhook schemes, and a stand-in Azure
  DevOps for tests.
  *Done when:* `gitHostContract` passes against the stand-in Azure DevOps.
- [ ] **24.3e Projects from Azure Repos in the API.** API settings for Azure DevOps, linking a project to a repository
  (organisation, project and repository), saves as pull requests, and pull request checks at
  `POST /v1/webhooks/azure-repos`.
  *Done when:* an API integration test runs the loop against a stand-in Azure DevOps.
- [ ] **24.3f Projects from Azure Repos in the studio.** Azure Repos in the studio's choice of host, its settings in
  Compose and Helm, and the Azure Repos guide.
  *Done when:* the studio e2e loop passes against a stand-in Azure DevOps.

### M25 Release 0.3

- [ ] **25.1 Security pass.** Dependency audit, secret scan, and a review of the threat model for Phase 3's additions.
  *Done when:* the audit and the scan find nothing open, and the security model covers each addition.
- [ ] **25.2 Release 0.3.** Tag `v0.3.0` with release notes from the changelog.
  *Done when:* the tag and the GitHub release exist and the changelog has a `[0.3.0]` section.

## Phase 4: Enterprise

1. On-premises and air-gapped Helm install.
2. Self-hosted LLM support through the gateway.
3. Explorer agent.
4. Selenium, Postman and JMeter importers.
5. Connector marketplace.
6. SOC 2 Type II audit preparation.

---

## Found along the way

Work noticed during a slice that belongs somewhere else. Move each item into a milestone when it is planned.

- **The studio's healed-step e2e test is flaky** (found in 18.1): "runs a test whose button was renamed with \"Use
  the likely element\"" (12.3e) once read the run summary as "1 passed" without "(1 healed)" and passed on a rerun
  of the same commit. The summary may be read before the healed count is stored; wait for it in the test.
- **Figma designs in the studio and the API** (found in 16.2): `cw author --figma` grounds web steps in a Figma
  prototype; the studio's Author and `POST .../author` drafts have no field for the link. Add one, with the token as
  a project secret (`figma_token`), read only in the API process.
- **GitHub integration tests reset connections in full local runs** (found in 8.3 and 8.4a): in `npm test` with
  Postgres on Windows, a few tests in `checks.integration` and `repository.integration` fail with `ECONNRESET`
  from their stand-in GitHub server; they pass when run alone and in CI. Likely keep-alive sockets reused after the
  stand-in closes them; give the stand-in `keepAliveTimeout` or send `connection: close`.
- **Author compiler test fails on this Windows machine** (found in 9.2): `explains refusals, truncation, malformed
  answers and API errors` fails locally (passes in CI). The workspace links in `node_modules/@chainwright` point at
  `/c/Users/...`, so `@chainwright/llm` loads from a lower-case `c:` path and gets its own copy of the Anthropic SDK,
  and `instanceof Anthropic.APIConnectionError` is false. Recreating the links (`npm install` from a `C:` path) or
  checking errors by `name` instead of `instanceof` would fix it.
- **Catch Author mistakes that pass validation** (found in 4.5): live runs with the free NVIDIA model wrote steps
  that were valid but failed when run: a matcher with a space after its colon (`"eq: KES"` compares against
  `" KES"`), and an assert path written as a reference (`${body.balance}`). Either reject these in validation (so
  the Author corrects them in its second attempt) or accept `eq: KES` as `eq:KES`; both change the flow format.
- **Jira Data Center and more issue fields** (found in 5.5): the Jira connector speaks Jira Cloud (REST v3, email
  and API token). Data Center needs personal access tokens and REST v2; priority, components and assignee are not set.
- **Roles per project for signed-in people** (found in 4.1): Keycloak roles cover every project; map project
  membership (for example Keycloak groups per project) onto the principal's project scope, as API tokens have.
- **Studio script Content-Security-Policy** (found in 7.3): the studio sends frame and sniffing headers, but no
  `script-src`; Next.js inlines scripts, so it needs a per-request nonce set in middleware.
- **Container images: digests, scanning, SBOMs** (found in 7.3): third-party images in Compose are pinned to tags, not
  digests, and no image is scanned; add an image scan to CI and pin by digest for releases.
- **Keycloak production mode** (found in 4.1): Compose runs Keycloak (26.8 since 7.3) in development mode, which keeps
  its data inside the container; production needs `start`, a database and TLS.
- **Slim the orchestrator image** (735 MB): Temporal's native package ships binaries for every platform; keep only
  linux-x64 and linux-arm64 in the image (found in 2.3).
- **Postgres host port in Compose:** `127.0.0.1:5432` clashes with a locally installed Postgres. Consider making the host
  port configurable (`CW_PG_PORT`, default 5432) (found in 2.3).
- **Live `step:start` in Temporal mode:** events for runs in workers come from stored rows, so `step:start` arrives with
  `step:end`. Have `runStep` notify (without storing) when a step begins, if the studio needs it (found in 2.5).
- **Show retry attempts while a step waits:** a step waiting between attempts has no stored row or event until it
  ends. Add a `step:retry` event (attempt, next try) for the studio (found in 2.6).
- (The two items found in 2.1, `RunState` in Temporal history and one browser owner per run, are decided in ADR 0017.)
- **Web steps in Docker Compose need a browser:** neither the API nor the orchestrator image includes Chromium, so web
  steps run through the Compose stack end in error ("The chromium browser is not installed"). Add a web worker image
  with Chromium that serves `CW_WORKER_QUEUES=web` (found in 2.7).
- **Evidence retention:** deleting a project deletes its runs but not their files in evidence storage. Delete a run's
  `runs/<run id>/` objects with it, and add a retention period (found in 2.7).
- **The orchestrator's first start on a fresh stack:** the worker can connect before Temporal has created its
  `default` namespace, and then exits with a raw `TransportError` ("Namespace default is not found"); Docker
  restarts it and it works. `connectToTemporal` should wait for the namespace too, and say so plainly (found in 2.8).
