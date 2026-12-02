# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Flows from GitHub (build plan 5.2, ADR 0030): a project can be linked to a GitHub repository with `PUT /v1/projects/:projectId/repository` (branch and flows folder optional), and its flows then come from the repository instead of `flowsPath`: listings, the flow view, runs and schedules. The API signs in as the Chainwright GitHub App, checks each pulled commit out whole into its own folder before using it, pulls every `CW_GIT_SYNC_SECONDS` (default 300) or on `POST .../repository/sync`, and keeps the last good commit when a pull fails. `DELETE .../repository` unlinks. Saving a flow of a linked project answers `409 flows_from_git` until studio saves become pull requests. New settings `CW_REPOS_DIR`, `CW_GITHUB_APP_ID`, `CW_GITHUB_APP_PRIVATE_KEY_FILE`, `CW_GITHUB_API_URL`, `CW_GITHUB_URL` and `CW_GIT_SYNC_SECONDS` (the orchestrator reads `CW_REPOS_DIR` too); projects now show `repository`. New package `connectors/github`; the API image includes Git.

- Connector SDK (build plan 5.1, ADR 0029): `packages/connector-sdk`, what every connector (GitHub, Jira and later ones) is built on. It has the connector interface with plain checks when a connector loads, HMAC webhook verification (GitHub's scheme included; signed timestamps refuse replays), an outbox that delivers outside writes with doubling retries and idempotency keys so a retry never writes twice, and health checks that warn before a token runs out. New table `connector_outbox` (migration `0006`).

- Studio dashboard (build plan 4.7): a project now opens on its dashboard, with the runs of the last 7, 30 or 90 days in numbers, the tests failing now with the first step that failed and what it said, the pass rate of each business process (test) by folder with a strip of its latest results, and the recent runs. The environments list moved to **Environments** (`/projects/<slug>/environments`).
- API: `GET /v1/projects/:projectId/dashboard?days=` gives recent runs, the pass rate by flow and the failing flows with their first failed step, worked out from the runs of the last 1 to 90 days.
- Studio end-to-end test in CI (`npm run test:e2e`, the M4 done-when): with Keycloak, the API and the studio, a business tester creates, runs and reads a cash-out test in plain English without touching YAML, and finds it on the dashboard.

- Studio visual builder (build plan 4.6, [ADR 0028](docs/adr/0028-visual-builder-yaml-source-of-truth.md)): a test as a React Flow diagram next to its YAML, with edits in either shown in the other straight away. Drag steps to reorder them or move them between sections; add, change, move and remove steps from the diagram; problems show on their step and line while typing (checked in the browser with the flow-schema package); the cursor in the YAML selects its step. Diagram changes leave every other line of the file exactly as it was. Viewers see the diagram read only. A broken test can be fixed in its YAML pane.

- Studio plain-English editor (build plan 4.5, [ADR 0027](docs/adr/0027-studio-edits-flow-files.md)): Authors and above create or change a test as sentences with a channel each; the AI Author writes each step through the LLM gateway, one step at a time, with its confidence, notes and questions; answers are added to the sentence and the Author asks again; saving checks the test is valid and never overwrites someone else's newer change. The YAML's comments and untouched steps are kept exactly.
- `PUT /v1/projects/:projectId/flows/source` saves a flow file (Author role, valid flows only, inside the project folder, audit log, `hash` against lost updates); `GET .../flows/source` now returns `hash`. `POST /v1/projects/:projectId/flows/author` runs the AI Author on a draft through the gateway without saving (`CW_GATEWAY_URL`, `CW_GATEWAY_TOKEN`). New actions `flows.write` and `flows.author`.

- Studio runs (build plan 4.4): Runners and above start a run from the tests list (the tests shown) or a test's page, choosing the environment. The run page updates live (the API's event stream, passed through the studio so the browser never holds the token): steps grouped by test and data row, the chosen step's message, checks with expected and actual values, saved values and evidence (requests, responses as readable JSON, transcripts, logs and screenshots from evidence storage), and a summary with Cancel run and Download JUnit report. A Runs page lists a project's runs. Viewers can read runs but not start or cancel them.

- Studio tests list and flow view (build plan 4.3): a project's tests grouped by folder or by tag, with a tag filter, search, channels, steps, data rows and a Ready, warnings or Broken status; a page per test with its details, its problems linked to their lines, the flow file with line numbers and each error or warning under its line, and its steps in order linked to where they start. Projects now open on their tests.
- `GET /v1/projects/:projectId/flows/source?file=...` returns one flow file: its text, its listing and issues with line numbers, and an outline of its steps with the line each starts on. Only `*.flow.yaml` files inside the project folder are served.

- Studio projects and environments screens (build plan 4.2): a sidebar layout in the prototype's design; projects list, new project (slug and tests folder suggested from the name), project settings and deletion (Owners, confirmed by typing the slug); environments list, and one page per environment to view it or, for Admins and Owners, edit it as setting rows, secret names and a YAML box for test data, databases and web settings. Problems from the API appear next to the row or field they are about, and what was typed is kept. Viewers see the same pages read-only.

- Web studio (`apps/studio`, Next.js) with Keycloak sign-in ([ADR 0026](docs/adr/0026-studio-sign-in-with-keycloak.md), [guide](docs/guides/studio.md)): projects, their environments, and editing an environment for Admins and Owners. Sign-in uses the authorization code flow with PKCE; tokens stay in an encrypted httpOnly cookie on the studio's side. Docker Compose adds a `studio` service on port 3001 (`CW_STUDIO_SESSION_SECRET`) and imports a `chainwright` realm into Keycloak; `npm run keycloak:dev-users` creates local test users with random passwords.
- The API accepts Keycloak access tokens when `CW_OIDC_ISSUER` is set (`CW_OIDC_JWKS_URL`, `CW_OIDC_AUDIENCE`); the role is the highest `chainwright-api` client role. `GET /v1/me` says who is calling and which actions their role allows; routes declare their action from one table (`auth/permissions.ts`), so the studio hides exactly what the API refuses.

- 29 more built-in gateway models, free and low cost ([ADR 0025](docs/adr/0025-free-and-low-cost-models.md)): NVIDIA (Nemotron 3 Ultra, Nemotron 3.5 Lightning, Mistral Large 4, Kimi K3.1 Pro; free), Google Gemini 3.8 Flash and Flash-Lite (free tier), Groq gpt-oss-120b and 20b (free tier), OpenRouter (four free models plus DeepSeek, Qwen, GLM, GPT-5 nano, GPT-5.6 Luna, Mistral, Gemini, Grok and Llama at low cost) and xAI Grok 4.3 and 4.7. New key variables `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` and `XAI_API_KEY`, passed only to the gateway. Models have a `group` and a `note` (also in the gateway file); the dashboard groups them by provider, tags free ones, shows rate limits and data-use notes, and can hide models without a key. The startup log says how many models are ready.

### Fixed

- Studio plain-English editor: saving no longer rewraps long lines, re-flows `>` text, changes the spacing inside inline `{ }` and `[ ]` or before trailing comments, or drops the blank line above a moved step; untouched lines keep their exact text. Rows of fields sit side by side as intended, and the save bar no longer covers the page on phones.

- Docker Compose: the orchestrator no longer gets the API's sign-in settings (added to it by mistake in 4.1).

- Docker Compose: Keycloak 25 now gets an admin user (`KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD`; the Keycloak 26 names were ignored).
- Docker Compose: Grafana (profile `observability`) moved to port 3002, because the studio uses 3001.

- The built-in free NVIDIA model is now `nvidia-nemotron-3.5-super` (`nvidia/nemotron-3.5-super-vl-120b-a12b`), and the example Compose gateway file routes to it. NVIDIA retired `openai/gpt-oss-120b` on 2026-09-03, so `nvidia-gpt-oss-120b` failed every call with HTTP 410. A saved dashboard choice of the old model is skipped with a warning at startup.
- OpenAI-compatible servers: a retired model (HTTP 410) now says "... no longer offers model ... Choose another model", and errors include the `detail` of problem+json bodies such as NVIDIA's.

### Changed

- Docker Compose mounts the flows folder writable for the API (the studio saves tests there); the orchestrator keeps it read-only.

- The AI Author calls its model through the new `packages/llm` interface ([ADR 0020](docs/adr/0020-llm-interface.md)). Requests to Claude are unchanged. `ClaudeCompiler` is replaced by `LlmCompiler` (any `LlmClient`) and `createCompiler`; `describeApiError` moved to `describeClaudeError` in `@chainwright/llm`.
- The orchestrator reads the flows folder (`CW_FLOWS_ROOT`) to prepare scheduled runs; Docker Compose mounts the same `/flows` into it as into the API. Choosing flows for a run (`prepareRun`, `projectFolder`) moved from the API to `packages/runs`.
- Docker Compose: the `minio` service is replaced by `evidence` (SeaweedFS), because MinIO no longer publishes container images. `.env` now uses `EVIDENCE_ACCESS_KEY` and `EVIDENCE_SECRET_KEY` instead of `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`.
- The JUnit suite for flows that did not run is now named "Not run (stopped by --fail-fast or a cancellation)".
- The control-plane schema, migrations and connection helpers moved from `apps/api/src/db` to a new shared package, `packages/store` (`@chainwright/store`). The orchestrator now needs the `CW_DB_*` settings and serves the queues in `CW_WORKER_QUEUES`.
- NATS left the Docker Compose stack: Temporal task queues route steps to workers ([ADR 0017](docs/adr/0017-orchestrated-runs.md), which supersedes ADR 0008).
- A missing secret now says how to provide it, for example `Secret "pin" is not set. Set the CW_SECRET_PIN environment variable.` (was `"secrets.pin" has no value`).
- `cw list --json` entries now include `issues` (every validation error and warning with its line), and file paths use `/` on every system. Flow finding and loading moved from the CLI into the engine (`flow-source.ts`) so the CLI and the API share it.
- A project's `flowsPath` must be relative (no leading `/` or drive letter).

### Added

- LLM gateway dashboard and model catalogue ([ADR 0024](docs/adr/0024-model-catalogue-and-usage-dashboard.md)): `GET /dashboard` chooses the model for each route (saved across restarts) and shows tokens used, tokens remaining, cost and calls by project, model and day. Built-in models: Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 (with prices) and NVIDIA's free hosted `gpt-oss-120b` (`NVIDIA_API_KEY`); add models or prices under `models:`. The example Compose gateway file routes to the free NVIDIA model.
- OpenAI-compatible models: `apiKeyEnv` and `cw author --api-key-env` name the variable holding the key; strict JSON Schema requests fall back to JSON mode when a server rejects them (`jsonMode: object` to skip the first try).
- LLM gateway budgets, audit log and cache ([ADR 0023](docs/adr/0023-gateway-budgets-audit-cache.md)): token budgets per project per UTC day or month (`budget:` in the gateway file), refused with HTTP 429 `budget_reached` and a message that says how to raise the limit; callers name their project with `X-Chainwright-Project` (`cw author --gateway <url> --project <slug>`) or use a project token (`projectTokens:`); an audit log of every call with redacted prompts and replies in `CW_GATEWAY_DATA_DIR/audit/`; an opt-in response cache (`cache:`). Docker Compose keeps usage and the audit log in the `llm-gateway-data` volume.
- PII redaction in the LLM gateway ([ADR 0022](docs/adr/0022-pii-redaction.md)): emails, phone numbers (MSISDN), national IDs, IBANs and account numbers, payment cards and labelled names are replaced with keyed placeholders before any provider call, and put back into the answer the caller reads. `redaction:` in the gateway file disables kinds, allows exact values or turns it off; the call log counts replaced values per kind.
- LLM gateway service, `services/llm-gateway` ([ADR 0021](docs/adr/0021-llm-gateway-service.md), [guide](docs/operations/llm-gateway.md)): `POST /v1/complete` routes each AI call by task (`author`, `heal`, `triage`, `default`) to the provider and model in a YAML routes file (`CW_GATEWAY_CONFIG`), holds the provider keys, checks a shared bearer token (`CW_GATEWAY_TOKEN`) and logs each call without its content. Docker Compose runs it as `llm-gateway` on port 8090 with routes in `deploy/compose/llm-gateway.yaml`; `.env` needs `CW_GATEWAY_TOKEN`.
- `cw author --gateway <url>` sends the Author's requests through the LLM gateway with only `CW_GATEWAY_TOKEN`; `GatewayClient` in `@chainwright/llm`.
- `packages/llm` (`@chainwright/llm`): one provider-neutral interface for AI calls (`LlmClient.complete`, plain-JSON requests and responses, `LlmError` codes), with a Claude provider and an OpenAI-compatible provider for OpenAI and self-hosted servers such as vLLM, Ollama and LM Studio.
- `cw author --provider openai-compatible --base-url <url> --model <id>` compiles steps with any OpenAI-compatible server; the key is read from `OPENAI_API_KEY` when set.
- Schedules ([ADR 0019](docs/adr/0019-schedules.md)): `POST /v1/projects/:projectId/schedules` creates a Temporal schedule from a five-field cron expression, a time zone, an environment and a selection; `GET`, `PATCH` (change, pause, resume), `DELETE` and `POST .../trigger` (run now). When it fires, the orchestrator's `scheduledRun` workflow stores a fresh run from the flows and environment as they are then and runs it; runs show `trigger: "schedule"` and `scheduleId`. Needs `CW_RUN_EXECUTOR=temporal`. New table `schedules` and column `runs.schedule_id` (migration `0005_schedules`).
- Evidence files ([ADR 0018](docs/adr/0018-evidence-storage.md)): screenshots and transcripts are uploaded to S3-compatible storage (`CW_ARTIFACTS_*` settings on the API and the orchestrator), and `GET /v1/runs/:runId` gives each file a short-lived signed download link (`download.url`, 15 minutes by default). Docker Compose gains an `evidence` service (SeaweedFS, S3 API on port 8333).
- `POST /v1/runs/:runId/cancel` cancels a run in both executor modes: the running step stops, the rest is skipped, cleanup steps still run, later flows are listed as not run, and the run ends `cancelled` (audit `run.cancel`). The engine's `runFlow`, `runFlowForRows` and `runSuite` take a `signal`; teardown steps are never interrupted, and a wait between retries ends at once.
- Durable waits: in Temporal mode each retry attempt is its own `runStep` activity and the retry delay is a workflow timer, so a step that polls every few minutes holds no worker while it waits (engine option `durableRetries`). Workers send heartbeats every second so a cancellation stops a running step within seconds.
- The API can run flows in Temporal: `CW_RUN_EXECUTOR=temporal` (the default in Docker Compose) stores a snapshot of the selected flows and data rows and starts a `suiteRun` workflow with one `flowRun` child per flow and row; `finishRun` stores the run's status, summary and JUnit report. Live events follow runs in other processes through Postgres `NOTIFY` with a 2-second fallback. The M1 run, event and secrets tests run in both modes, and the CI guide job now runs through Temporal. New shared package `packages/runs`.
- One activity per step in the orchestrator (ADR 0017): `planFlow`, `runStep`, `endRun` and `finishFlow` activities on queues per channel; flow snapshots and run state in Postgres (`run_flows`, migration `0004_orchestration`); `runStep` is idempotent, heartbeats, and notes in the evidence when a step ran again after a lost worker; cancellation skips the remaining main steps and still runs cleanup; web steps go back to the worker that holds the run's browser. The engine gains `signal`, `cancelled` and `stepTimeBudget()`. Tested by killing a worker process mid-step and seeing a new worker finish the run.
- Orchestrator walking skeleton (`services/orchestrator`, Temporal TypeScript SDK 1.26): a `flowRun` workflow that runs a whole flow as one activity, a worker that connects with retries and reads secrets from `CW_SECRETS_DIR`, `startFlowRun()` for clients, and an `orchestrator` service in Docker Compose. CI runs the workflow tests against Temporal's local development server.
- ADR 0017 and the orchestrated-run design: a `suiteRun` workflow with `flowRun` children, one `runStep` activity per step calling the engine, flows and run state in Postgres (never in Temporal history), task queues per channel, one worker owning a run's browser, cleanup after cancellation, versioning rules.
- Engine step API: `startRun`, `runNextStep`, `finishRun` and `endRun` run a flow one step at a time with a plain-JSON `RunState` (no secret values), so each step can run as a separate activity. `runFlow` now runs on top of it with unchanged behaviour.
- `GET /openapi.json`: an OpenAPI 3.1 document for the control-plane API, built from the zod schemas that validate requests plus response schemas checked against real responses in tests. New [API guide](docs/guides/api.md) (`docs/guides/api.md`) from an empty stack to a finished run with `curl`; a new CI job (`api-guide`) starts Postgres and the API with Docker Compose and runs every example (`npm run check:api-guide`).
- Secrets on the server: a `SecretProvider` interface in the engine with folder and `CW_SECRET_` providers. The API reads secrets from `CW_SECRETS_DIR` (Compose mounts `deploy/compose/secrets/`), only the names a run needs (environment secrets plus `${secrets.x}` in the selected flows), and never stores or streams the values.
- Live run events: `GET /v1/runs/:runId/events` streams `run:queued`, `run:started`, `step:start`, `step:end` and `run:finished` as server-sent events, masked, and ends when the run finishes. Finished runs are replayed from the database with the same event ids, and `Last-Event-ID` resumes a stream.
- Runs in the control-plane API: `POST /v1/projects/:projectId/runs` (paths, tags, exclude tags, environment, row, fail-fast, optional `wait`), `GET /v1/projects/:projectId/runs` (newest first, paged), `GET /v1/runs/:runId` (summary and every step) and `GET /v1/runs/:runId/junit`. Runs execute in the API process behind a `RunExecutor` interface; each step is stored as it finishes, masked, and runs left unfinished by a restart are marked `error` with a plain message. Migration `0003_run_results`.
- `GET /v1/projects/:projectId/flows` lists a project's flows with tags, channels, data rows and validation issues: the same entries as `cw list --json`, with `tags` and `excludeTags` filters. Flows are read from `flowsPath` inside the new `CW_FLOWS_ROOT` setting (`/flows` in the image; Compose mounts `CW_FLOWS_DIR`, default `examples`). Paths and datasets outside the root are refused.
- Projects and environments in the control-plane API: `/v1/projects` (create, list, read, update, owner-only delete) and `/v1/projects/:projectId/environments/:name` (list, read, create or replace with `PUT`, delete). Environments hold the `env`, `data`, `databases` and `web` sections of an `--env-file`, checked the same way, plus secret names. Secret values are refused with `400 secret_value` and a message saying how to store and reference the secret. Every change is written to the audit log. The API image now includes the engine.
- API tokens (`apps/api`): every route except `/health` needs `Authorization: Bearer <token>`. `POST`, `GET` and `DELETE /v1/tokens` create (shown once), list and revoke tokens. Tokens are stored only as SHA-256 hashes, carry a role (viewer, runner, author, admin, owner) and a project or all-projects scope, can expire, and cannot grant a role above their creator's. `CW_BOOTSTRAP_TOKEN` creates the first token. Plain 401, 403 and 400 messages; request bodies validated with zod, listing every problem; token changes written to the audit log. Migration `0002_api_tokens`.
- Control-plane database (`apps/api`): Kysely 0.29 with migration `0001_initial` creating `projects`, `environments`, `runs`, `run_steps` and `audit_log` with check constraints for names and statuses. On start the API waits for Postgres, applies pending migrations in one transaction and exits with a plain message if it cannot connect or a migration fails. `GET /health` now checks the database and answers 503 with a plain message when it is unreachable.
- Control-plane API scaffold (`apps/api`, `@chainwright/api`, NestJS 12): `GET /health`, `/v1` prefix, one error shape with plain messages (unknown paths, invalid JSON, bodies over 1 MB, bad path encoding), `CW_*` configuration with every problem reported at once, a Dockerfile (non-root, healthcheck) and an `api` service in Docker Compose on `127.0.0.1:3000`. ADR 0016 amended to NestJS 12.
- Control-plane design: ADR 0016 (NestJS 11, Kysely with its migrator, zod validation, `/v1` REST, hashed API tokens with the security model's roles, server-sent events, secret names only, `RunExecutor` for in-process now and Temporal later) and a new `docs/architecture/control-plane.md` listing the M1 endpoints, tables and configuration.
- Build plan (`docs/build-plan.md`): the ordered plan for every remaining milestone, split into one-commit slices with "done when" checks, and a session protocol so work resumes cleanly after a session ends unexpectedly. Linked from CLAUDE.md, the roadmap and the docs index; MCP server added to the Phase 2 roadmap.
- AI Author (`@chainwright/author`, `cw author`): compiles plain-English step intents into runnable channel details with Claude (`claude-opus-5-5` by default). One structured request per step; proposals are validated like hand-written steps, corrected once on errors, and never written when invalid. Ambiguous intents return questions. Proposals are shown by default; `--write` saves them with a review comment. See `docs/guides/ai-author.md` and ADR 0015.
- Grounding for the Author: `--page` captures the page's accessibility snapshot (new `WebAdapter.snapshot`), `--spec` sends an API definition, `--env-file` lists env names and data columns. Secret values are never sent.
- Claude requests use structured JSON output, a cached system prompt and server-side refusal fallback; API errors are explained in plain words, including missing credentials.
- Web channel on Playwright: single-key actions (`goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `waitFor`, `expect`, `read`, `screenshot`), targets by role and name, label, text, placeholder, test id, title, alt text or CSS (with `nth`, `within`, `exact`), output `url`, `title` and `values`. See `docs/guides/web.md` and ADR 0014.
- One browser session per flow run (and data row), closed after teardown; screenshots after each web step and at failures; a transcript of every action with timings.
- Plain messages that say whether an element was missing, found but not ready, or its page did not load; ambiguous targets stop the step; failed page checks mark the step `failed` with a screenshot.
- `web:` section in environment files (browser, installed Chrome/Edge via `channel`, headless, base URL, viewport, action timeout, slowMo, HTTPS errors, locale, screenshots).
- `cw run --evidence <folder>` saves screenshots and text evidence as files; `cw run --headed` shows the browser.
- Validation of web actions with line numbers, and a warning for literal values typed into password or PIN fields.
- Engine: `StepError` for errors with evidence, `runId` and the `endRun` adapter hook; screenshots are excluded from masking.
- Example `examples/flows/web-smoke.flow.yaml` against Playwright's public TodoMVC demo; CI installs Chromium and runs the browser tests.
- Suites: `cw run` accepts several files and folders and runs every selected flow with one summary, one JUnit report and one exit code. `--tags` (comma = OR, repeated = AND), `--exclude-tags` and `--fail-fast`. Invalid flow files in the selection are reported and fail the suite without stopping other flows. See `docs/guides/suites-and-tags.md` and ADR 0013.
- `cw list` shows the flows a path and tag filter select (tags, channels, steps, data rows), with `--json`.
- `cw validate` reports duplicate flow ids across files.
- Engine: `runSuite`; `toJUnitXml` accepts suite results. Flow schema: tag filters (`parseTagFilter`, `matchesTags`, `describeTagFilter`).

### Changed

- The CLI source is split into modules: `shared.ts`, `flows.ts`, `validate.ts`, `list.ts`, `run.ts` and `main.ts`.
- CI guide examples run tag-based suites.

- Data rows: a flow's `data:` can name a CSV, YAML or JSON dataset next to the flow (with `#name` for named sets) or list rows inline; the flow runs once per row, rows are isolated and every row runs. See `docs/guides/test-data.md` and ADR 0012.
- `cw run --data <file>` swaps the dataset and `cw run --row <n>` runs a single row; output is grouped per row and the summary suggests `--row` for a single failing row.
- `cw validate` loads dataset files and reports missing or unreadable files (errors) and rows lacking a column the steps read (warnings); inline datasets get the same warnings from `parseFlow`.
- Engine: `runFlowForRows` and `combineStatus`; `toJUnitXml` writes one test suite per row for dataset runs; `parseFlow` results expose `lineOf`.
- Examples: `public-api-users.flow.yaml` with `datasets/users.csv`, and a subscriber dataset for the cash-out flow.
- Database channel with a Postgres driver: named connections in the environment file's `databases:` section, passwords only through `passwordSecret`, read-only transactions by default, `:name` parameters sent as real query parameters, the step timeout applied as `statement_timeout`, TLS options, and query/result evidence. See `docs/guides/databases.md` and ADR 0011.
- Validation error when a database query uses a `:name` that has no value in `params`.
- A plain-English hint when YAML fails because of unquoted brackets inside an inline `{ }` map.
- `cw run` rejects environment files with unknown sections or a database `password:` key.
- Adapters receive the attempt's `timeoutMs` and may implement `close()`; `AdapterRegistry.close()` closes them.
- Example `examples/flows/postgres-smoke.flow.yaml` and `examples/env/local.yaml` for the Compose Postgres.
- Postgres integration tests, run in CI against a Postgres service container.

### Changed

- CI uses `actions/checkout@v7` and `actions/setup-node@v7`, which run on a supported Node.js version (the v4 actions ran on deprecated Node.js 20). The CI guide examples match.

## [0.1.0] - 2026-11-22

### Added

- Monorepo foundation: npm workspaces, strict TypeScript project references, editor and Git settings.
- `@chainwright/flow-schema`: the flow file format (`*.flow.yaml`) with seven channels (web, api, db, ussd, sms, mobile, perf), setup/steps/teardown phases, extraction, assertions, retries and timeouts.
- Flow validation with line numbers: unknown keys, duplicate step ids, steps with neither an intent nor channel details, references to unknown or later steps, values that are referenced but not extracted, and secrets written in plain text.
- The `${...}` expression language: paths, numbers, text, parentheses and `+ - * /`, without `eval`.
- `@chainwright/engine`: deterministic run engine with value chaining between steps, regex and path extraction, assertion matchers, retries, per-step timeouts, secret masking, cleanup steps that always run, and JUnit XML reports.
- API channel adapter (HTTP/JSON) with request and response evidence and redacted auth headers.
- `cw` CLI: `cw validate` and `cw run` with `--env-file`, `--junit` and `--json`, secrets from `CW_SECRET_*` variables, and CI-friendly exit codes.
- Example flows: the reference cross-channel cash-out flow and a runnable public API smoke test.
- Docker Compose stack for local infrastructure: Postgres with pgvector, Redis, NATS, Temporal, MinIO and Keycloak, plus optional profiles.
- GitHub Actions CI: build, tests, example validation and Compose validation.
- Documentation: architecture, engine behaviour, flow format reference, guides, security model, roadmap and ten architecture decision records.

[Unreleased]: https://github.com/Travoltah/chainwright/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Travoltah/chainwright/releases/tag/v0.1.0
