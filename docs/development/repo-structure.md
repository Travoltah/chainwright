# Repository structure

```
chainwright/
├─ apps/
│  ├─ cli/                    The cw command
│  │  └─ src/
│  │     ├─ bin.ts            Entry point (process I/O only)
│  │     ├─ main.ts           Help text and command dispatch
│  │     ├─ validate.ts       cw validate (incl. dataset files, duplicate flow ids)
│  │     ├─ list.ts           cw list
│  │     ├─ run.ts            cw run: one flow, datasets, suites and tag filters
│  │     ├─ author.ts         cw author: AI Author command (proposal, --write, grounding)
│  │     ├─ flows.ts          Loading flow files with their datasets
│  │     ├─ shared.ts         Io, colours, exit codes, env files, datasets, step lines
│  │     ├─ evidence.ts       --evidence: writes screenshots and text evidence to files
│  │     └─ main.test.ts
│  ├─ studio/                 Web studio (Next.js); see docs/guides/studio.md
│  │  ├─ Dockerfile           Image for Compose (build from the repo root)
│  │  ├─ tsconfig.json        For Next.js; tsconfig.lib.json compiles src/lib for the tests
│  │  ├─ e2e/                 End-to-end tests (npm run test:e2e): cash-out.e2e.mjs, github.e2e.mjs,
│  │  │                       stand-ins.mjs (gateway, core API and agent portal stand-ins)
│  │  └─ src/
│  │     ├─ app/              Pages (projects, dashboard, tests, runs, environments, settings), the /auth/* routes,
│  │     │                    /stream/runs/<id> (live events passed through) and a JUnit download route
│  │     ├─ components/       Shell.tsx (sidebar frame), forms.tsx (project and environment forms),
│  │     │                    runs.tsx (run form, live run view), FlowEditor.tsx (plain-English editor),
│  │     │                    FlowBuilder.tsx (visual builder, React Flow)
│  │     ├─ lib/              Settings, Keycloak sign-in with PKCE, the session cookie, permissions,
│  │     │                    forms.ts (form rows <-> API bodies, API issues placed by field), format.ts,
│  │     │                    flows.ts (tests grouped by folder or tag, filters, issues placed on YAML lines),
│  │     │                    runs.ts (live run events, step grouping, evidence, run words),
│  │     │                    editor.ts (a flow as sentences and back, keeping the YAML's comments),
│  │     │                    builder.ts (a flow as a diagram, edits written back into the YAML),
│  │     │                    dashboard.ts (the project dashboard as the studio shows it)
│  │     └─ server/           studio.ts (session, API calls as the signed-in person), actions.ts (form actions)
│  └─ api/                    Control-plane API (NestJS); see docs/architecture/control-plane.md
│     ├─ Dockerfile           Image for Compose (build from the repo root)
│     └─ src/
│        ├─ main.ts           Entry point: reads configuration, listens
│        ├─ app.ts            createApp(): Nest app with /v1 prefix and error filter (used by tests)
│        ├─ config.ts         CW_* environment variables, all problems reported at once
│        ├─ errors.ts         ApiError and the standard error shape
│        ├─ health.controller.ts  GET /health (with database check)
│        ├─ injection.ts      Nest injection tokens (API_CONFIG, DATABASE)
│        ├─ validation.ts     ZodPipe: request validation with every problem listed
│        ├─ audit.ts          writeAudit(), inside the change's transaction
│        ├─ test-support.ts   startTestApi(): fresh migrated Postgres database + API for tests
│        ├─ app.test.ts
│        ├─ auth/
│        │  ├─ tokens.ts      Token generation, hashing, role order, header parsing
│        │  ├─ principal.ts   Principal, @Public, @RequireRole, @CurrentPrincipal, scope rules
│        │  ├─ auth.guard.ts  Global guard: bearer token, then role
│        │  └─ tokens.controller.ts  POST/GET/DELETE /v1/tokens
│        ├─ projects/
│        │  ├─ lookup.ts      findProject() by id or slug, within the caller's scope
│        │  ├─ projects.controller.ts  /v1/projects
│        │  ├─ repository.ts  /v1/projects/:projectId/repository: link, sync, unlink; RepositorySync pulls on a timer
│        │  └─ flows.controller.ts     GET /v1/projects/:projectId/flows
│        ├─ openapi/
│        │  ├─ schemas.ts     Response schemas (zod)
│        │  ├─ document.ts    ROUTES and buildOpenApiDocument()
│        │  └─ openapi.controller.ts  GET /openapi.json
│        ├─ runs/
│        │  ├─ selection.ts   Run request body (choosing flows is in @chainwright/runs)
│        │  ├─ executor.ts    RunExecutor, InProcessRunExecutor, markInterruptedRuns()
│        │  ├─ temporal-executor.ts  TemporalRunExecutor: snapshot, start suiteRun, wait
│        │  ├─ watcher.ts     RunWatcher: LISTEN for run events, with polling
│        │  ├─ events.ts      Run events, their ids, replay from the database, RunEventHub
│        │  ├─ dashboard.ts   /v1/projects/:projectId/dashboard: recent runs, pass rate by flow, failing flows
│        │  └─ runs.controller.ts  /v1/projects/:projectId/runs, /v1/runs/:runId[/junit|/events]
│        ├─ schedules/
│        │  ├─ cron.ts        cronProblem(), timezoneProblem(): plain messages per field
│        │  └─ schedules.controller.ts  /v1/projects/:projectId/schedules, Temporal schedules
│        ├─ environments/
│        │  ├─ content.ts     Environment body, secret-value checks, --env-file validation
│        │  ├─ lookup.ts      findEnvironment(), with the names that exist when it is missing
│        │  └─ environments.controller.ts  /v1/projects/:projectId/environments
│        └─ db/
│           ├─ database.ts    Re-exports @chainwright/store
│           ├─ database.test.ts  Postgres integration tests (migrations, tables, constraints)
│           └─ types.ts       Re-exports @chainwright/store
├─ packages/
│  ├─ connector-sdk/          What every connector is built on (@chainwright/connector-sdk, ADR 0029)
│  │  └─ src/
│  │     ├─ connector.ts      Connector interface, defineConnector(), ConnectorRegistry
│  │     ├─ webhooks.ts       WebhookScheme, GITHUB_WEBHOOK, verifyWebhook(), receiveWebhook()
│  │     ├─ outbox.ts         Outbox (enqueue, deliverDue, poll), retries, MemoryOutboxStore
│  │     ├─ postgres-outbox.ts  PostgresOutboxStore on connector_outbox (skip-locked claims)
│  │     ├─ outbox-contract.ts  Tests every outbox store passes (memory and Postgres)
│  │     └─ health.ts         checkHealth(): time limit, plain messages, token expiry
│  ├─ runs/                   Run records (@chainwright/runs), shared by the API and the orchestrator
│  │  └─ src/
│  │     ├─ workflow-api.ts   Queue and workflow names, suiteRun and scheduledRun inputs; no imports (workflow-safe)
│  │     ├─ selection.ts      prepareRun(), projectFolder(): paths, tags and row to suite entries
│  │     ├─ snapshot.ts       snapshotFlows(), snapshotSuite(): run_flows rows per flow and data row
│  │     ├─ results.ts        stepRow(), summarise(), storedSuite(), finishStoredRun(), notifyRun()
│  │     └─ artifacts.ts      S3ArtifactStore, storeEvidence(), withDownloadLinks(), CW_ARTIFACTS_* settings
│  ├─ store/                  Control-plane Postgres schema (@chainwright/store), shared by the API and the orchestrator
│  │  └─ src/
│  │     ├─ database.ts       Pool, waitForDatabase, migrateToLatest, plain startup errors
│  │     ├─ types.ts          Kysely table types
│  │     └─ migrations/       0001_initial … 0007_project_repositories, listed in index.ts
│  ├─ flow-schema/            Flow file format (shared by every other package)
│  │  └─ src/
│  │     ├─ schema.ts         Zod schema for flows and steps, per channel
│  │     ├─ expression.ts     ${...} parser and evaluator
│  │     ├─ validate.ts       Semantic checks: ids, references, plain-text secrets
│  │     ├─ parse.ts          YAML to Flow, with line numbers for issues
│  │     ├─ sql.ts            :name SQL parameters to $1, $2 (shared by validator and engine)
│  │     ├─ dataset.ts        CSV/YAML/JSON datasets, row labels, data-column checks
│  │     ├─ tags.ts           Tag filters for suites
│  │     ├─ web.ts            Web actions and element targets (parsing, descriptions)
│  │     └─ duration.ts       "30s" to milliseconds
│  ├─ llm/                    One interface for AI calls (@chainwright/llm), ADR 0020
│  │  └─ src/
│  │     ├─ types.ts          LlmClient, LlmRequest, LlmResponse, LlmError
│  │     ├─ claude.ts         ClaudeProvider (Messages API) and plain Claude error messages
│  │     ├─ openai-compatible.ts  OpenAiCompatibleProvider (Chat Completions over fetch)
│     ├─ gateway.ts        GatewayClient: the same interface through the LLM gateway
│  │     └─ create.ts         createLlmClient(): a client from provider, model and base URL
│  ├─ author/                 AI Author: plain-English intents to runnable steps
│  │  └─ src/
│  │     ├─ author.ts         Choose steps, validate proposals, retry, write back into the YAML
│  │     ├─ compiler.ts       StepCompiler interface and LlmCompiler (any LlmClient)
│  │     └─ prompt.ts         System prompt, format reference, per-step prompt, output schema
│  └─ engine/                 Run engine
│     └─ src/
│        ├─ runner.ts         runFlow(): phases, steps, retries, timeouts, statuses
│        ├─ dataset-runner.ts runFlowForRows(): one isolated run per data row
│        ├─ suite-runner.ts   runSuite(): several flows, one result
│        ├─ flow-source.ts    findFlowFiles(), loadFlowFile(), listingOf(): shared by the CLI and the API
│        ├─ secrets.ts        SecretProvider, folder and CW_SECRET_ providers, secretNamesIn()
│        ├─ context.ts        Values available to ${...}; interpolation
│        ├─ extract.ts        Path and regex extraction
│        ├─ assert.ts         Assertion matchers
│        ├─ mask.ts           Secret masking
│        ├─ path.ts           "body.items[0].id" lookups
│        ├─ adapters/         Channel adapters and the registry:
│        │                      http.ts (API), db.ts (Database channel + connection settings),
│        │                      postgres.ts (Postgres driver), web.ts (Web channel, Playwright),
│        │                      registry.ts, types.ts
│        └─ report/junit.ts   JUnit XML
├─ connectors/
│  ├─ azure-repos/            The Azure Repos connector (@chainwright/azure-repos, ADR 0075)
│  │  └─ src/
│  │     ├─ client.ts         AzureReposClient: Azure DevOps REST with a personal access token, repositories, files, pushes, pull requests, statuses
│  │     ├─ events.ts         readAzureReposEvent(): pull request and push service hooks as shared Git host events
│  │     ├─ host.ts           azureReposHost(): Azure Repos as a GitHost (ADR 0072)
│  │     ├─ connector.ts      azureReposConnector(): the shared trigger and status sink, and a token health check
│  │     └─ testing.ts        startFakeAzureDevOps(): a stand-in Azure DevOps for tests (@chainwright/azure-repos/testing)
│  ├─ bitbucket/              The Bitbucket Cloud connector (@chainwright/bitbucket, ADR 0074)
│  │  └─ src/
│  │     ├─ client.ts         BitbucketClient: REST 2.0 with an access token, repositories, files, commits, pull requests, build statuses
│  │     ├─ events.ts         readBitbucketEvent(): pull request and push webhooks as shared Git host events
│  │     ├─ host.ts           bitbucketHost(): Bitbucket as a GitHost (ADR 0072)
│  │     ├─ connector.ts      bitbucketConnector(): the shared trigger and status sink, and a token health check
│  │     └─ testing.ts        startFakeBitbucket(): a stand-in Bitbucket for tests (@chainwright/bitbucket/testing)
│  ├─ gitlab/                 The GitLab connector (@chainwright/gitlab, ADR 0073)
│  │  └─ src/
│  │     ├─ client.ts         GitLabClient: REST v4 with an access token, projects, files, commits, merge requests, statuses
│  │     ├─ events.ts         readGitLabEvent(): merge request and push webhooks as shared Git host events
│  │     ├─ host.ts           gitLabHost(): GitLab as a GitHost (ADR 0072)
│  │     ├─ connector.ts      gitlabConnector(): the shared trigger and status sink, and a token health check
│  │     └─ testing.ts        startFakeGitLab(): a stand-in GitLab for tests (@chainwright/gitlab/testing)
│  └─ github/                 The GitHub connector (@chainwright/github, ADR 0030)
│     └─ src/
│        ├─ app.ts            GitHubApp: app JWT, installation tokens, repository and branch calls, plain errors
│        ├─ mirror.ts         syncRepository(): bare mirror, one checkout per commit, pruning
│        ├─ connector.ts      githubConnector(): health and the branch source (connector SDK)
│        └─ testing.ts        startFakeGitHub(): a stand-in GitHub for tests (@chainwright/github/testing)
├─ services/
│  ├─ llm-gateway/            LLM gateway HTTP service (@chainwright/llm-gateway, ADR 0021)
│  │  ├─ Dockerfile
│  │  └─ src/
│  │     ├─ config.ts         CW_GATEWAY_* settings, gateway file (routes, redaction, budget, projectTokens, audit, cache), buildRouting()
│  │     ├─ server.ts         createGateway(): GET /health, POST /v1/complete, /dashboard, /v1/admin/*, tokens and projects, redaction, cache, budgets, audit, call log
│  │     ├─ catalogue.ts      Built-in models: Anthropic, NVIDIA, Gemini, Groq, OpenRouter and xAI, with prices and notes
│  │     ├─ models.ts         Model catalogue (built-in plus the gateway file's), buildRouting(), route changes, costOf()
│  │     ├─ ledger.ts         Usage ledger: calls, tokens and cost per day, project and model
│  │     ├─ report.ts         usageReport(): tokens used, remaining, cost, by project, model and day
│  │     ├─ dashboard.ts      The dashboard page (GET /dashboard) and its Content-Security-Policy
│  │     ├─ budgets.ts        createBudgets(): tokens per project per UTC day or month, refusal messages, usage file
│  │     ├─ audit.ts          createAuditLog(): one JSON line per call (redacted), daily files, retention
│  │     ├─ cache.ts          createCache(): in-memory answers keyed on project, route and redacted request
│  │     ├─ redaction/
│  │     │  ├─ detectors.ts   findPii(): email, phone, national_id, account, card, name detectors with checks
│  │     │  └─ redactor.ts    createRedactor(): keyed placeholders in requests, values restored in answers
│  │     └─ main.ts           Gateway process
│  └─ orchestrator/           Temporal workflows and worker (@chainwright/orchestrator, ADR 0017)
│     ├─ Dockerfile           Debian slim (Temporal's native core needs glibc)
│     └─ src/
│        ├─ types.ts          Queues, workflow and activity inputs and outputs; no Node imports (workflow-safe)
│        ├─ workflows.ts      scheduledRun; suiteRun (flowRun children, parallel rows and flows, failFast, finishRun); flowRun: one activity per step
│        ├─ activities.ts     planFlow, runStep (idempotent, heartbeats), endRun, finishFlow, finishRun
│        ├─ scheduled.ts      startScheduledRun(), failRun(): runs for schedules that fire
│        ├─ pool.ts           AdapterPool: keeps a run's browser between web steps
│        ├─ worker.ts         createWorkers() (one per queue + this worker's own), connectToTemporal()
│        ├─ client.ts         startFlowRun()
│        ├─ config.ts         CW_TEMPORAL_*, CW_WORKER_QUEUES, CW_DB_*, CW_SECRETS_DIR, CW_FLOWS_ROOT, CW_GATEWAY_*
│        └─ main.ts           Worker process
├─ examples/
│  ├─ flows/                  Example flows (validated in CI)
│  └─ env/                    Example environment files
├─ deploy/compose/            Docker Compose stack, .env.example, llm-gateway.yaml (gateway settings) and the secrets/ folder
├─ deploy/helm/chainwright/   Helm chart for Kubernetes (docs/operations/kubernetes.md); ci/ holds the values it is checked and installed with, files/ a copy of the Keycloak realm
├─ scripts/check-api-guide.mjs  Runs the API guide's curl examples against a running API
├─ scripts/secret-scan.mjs      Looks for committed credentials in the tracked files or the whole history
├─ docs/                      Documentation (start at docs/README.md)
├─ .github/workflows/ci.yml   CI: build, test, validate examples, check Compose, run the API guide
├─ CLAUDE.md                  Instructions for AI assistants working in this repo
└─ tsconfig.base.json         Shared TypeScript settings
```

## Conventions

- npm workspaces (`packages/*`, `apps/*`, `services/*`, `connectors/*`); TypeScript project references build them in dependency order with `tsc -b`.
- Each package compiles `src/` to `dist/`. Tests compile with the code and run from `dist/`.
- `apps/api` alone compiles with `experimentalDecorators` and `emitDecoratorMetadata` (NestJS needs them; ADR 0016).
- Package names use the `@chainwright/` scope and are private until publishing is planned.

## Planned additions

Per the [architecture overview](../architecture/overview.md): in `apps/api`, one Nest module per resource; later
migrations in `packages/store/src/migrations/`; `apps/studio` (web UI), `services/agents`, `runners/*` (one per channel),
`packages/adapter-sdk` and `connectors/*`.
