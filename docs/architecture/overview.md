# Architecture overview

Chainwright has six layers. The control plane owns state, the flow engine owns execution order,
runners own the drivers, and agents own judgment. Every layer runs as a container, with Docker Compose
([ADR 0004](../adr/0004-docker-compose-first.md)) or on Kubernetes with the Helm chart
([ADR 0065](../adr/0065-helm-chart.md)).

Status markers: **built** means it exists in this repository today; everything else is planned
(see the [roadmap](../roadmap.md)).

```mermaid
flowchart TB
  subgraph EXP["Experience"]
    Studio["Web studio: builder, plain-English editor, recorder, dashboards"]
    CLI["cw CLI (built)"]
    MCPS["MCP server (built)"]
  end
  subgraph CP["Control plane"]
    API["API service: REST, SSE, webhooks"]
    PG[("Postgres + pgvector")]
    GIT[("Git-backed test repository")]
    KC["Keycloak SSO / RBAC"]
    HUB["Integration hub"]
  end
  subgraph AIL["Agent layer"]
    AG["Planner, Author, Explorer, Healer, Triage, Data, Reporter"]
    GW["LLM gateway: routing, PII redaction, budgets"]
  end
  subgraph ORCH["Orchestration"]
    TMP["Temporal workflows: suite, flow, row"]
    ENG["Run engine library (built)"]
    Q[["Temporal task queues, one per channel"]]
  end
  subgraph GRID["Execution grid"]
    RW["Web: Playwright (built)"]
    RA["API + DB (built)"]
    RT["Telco: USSD + SMS"]
    RM["Mobile: Appium / Maestro"]
    RP["Performance: k6"]
  end
  subgraph EV["Evidence and analytics"]
    S3[("S3 evidence storage")]
    CH[("ClickHouse results")]
  end
  Studio --> API
  CLI --> ENG
  MCPS --> API
  API --> PG
  API --> GIT
  API --> KC
  API --> TMP
  API <--> HUB
  TMP --> Q
  Q --> RW
  Q --> RA
  Q --> RT
  Q --> RM
  Q --> RP
  RW --> ENG
  RA --> ENG
  RT --> ENG
  RM --> ENG
  RP --> ENG
  TMP <--> AG
  AG --> GW
  RW --> S3
  RA --> S3
  RT --> S3
  RP --> CH
```

## Layers

| Layer | Responsibility | Technology | Status |
|---|---|---|---|
| Experience | Studio, CLI, MCP server for AI assistants | Next.js, React Flow, TypeScript CLI, MCP TypeScript SDK | CLI built; studio built (sign-in, dashboard, projects, environments, tests, runs, plain-English editor, visual builder); MCP server built over stdio and Streamable HTTP: read and run tools, prompts ([below](#mcp-server-for-ai-assistants)) |
| Control plane | Projects, users, RBAC, environments, test data, schedules, Git sync, audit log, integrations | NestJS, Postgres, Keycloak | API, schedules and Keycloak sign-in built ([control plane](control-plane.md)); connector SDK built ([integrations](integrations.md)); flows from GitHub built in the API (studio next) |
| Agent layer | Authoring, exploration, healing, triage, reporting through allow-listed tools | TypeScript agents, MCP, pgvector | Planned |
| Orchestration | Durable execution: one activity per step, long waits for SMS and callbacks, cleanup after cancellation ([ADR 0017](../adr/0017-orchestrated-runs.md)) | Temporal (task queues per channel) | Engine library and step API built; orchestrator being built |
| Execution grid | Stateless runners that drive one channel and return evidence | Playwright, Appium/Maestro, k6, SMPP, DB drivers | API, Database (Postgres) and Web (Playwright) adapters built; each worker runs the engine |
| Evidence & analytics | Screenshots and transcripts in S3-compatible storage with signed links (built, [ADR 0018](../adr/0018-evidence-storage.md)); traces; finished runs copied to ClickHouse for trends and flakiness (built, [ADR 0064](../adr/0064-run-results-in-clickhouse.md)) | S3 (SeaweedFS in Compose), ClickHouse | Partly built |

## MCP server for AI assistants

Designed in [ADR 0046](../adr/0046-mcp-server.md) and built in M10 as `apps/mcp` ([MCP server guide](../guides/mcp.md)): the tools, prompts and resource are built (10.2, 10.3), over stdio and over Streamable HTTP as the `mcp` Compose service (10.4). AI assistants (Claude Code,
Claude Desktop and other MCP clients) list, read, validate and run tests through it. It is a thin client of the
control-plane API and acts with the caller's own API token, so the token's role and project limit apply, and it
never sees secret values. It runs over stdio on a person's machine, and over Streamable HTTP as the `mcp` Compose
service.

| Tool | What it does | Lowest role |
|---|---|---|
| `list_projects` | Projects the token can see | Viewer |
| `list_environments` | A project's environments: sections, database names and secret names, no values | Viewer |
| `list_flows` | A project's flows with tags, channels and issues | Viewer |
| `read_flow` | One flow's YAML, outline and issues | Viewer |
| `validate_flow` | Checks flow YAML without saving it | Viewer |
| `start_run` | Starts a run and waits up to a few minutes for it | Runner |
| `list_runs` | A project's latest runs | Viewer |
| `get_run` | A run's result, with each failed step's message and evidence links | Viewer |

Prompts: `run_tests`, `explain_failure` and `draft_flow`. Resource: the flow-format reference
(`chainwright://reference/flow-format`), copied into the package from `docs/reference/flow-format.md` by
`npm run sync:mcp-reference`. Runs started through it record `trigger: "mcp"`: the server sends
`X-Chainwright-Client: mcp` and the API stores it.

## Packages in this repository

| Package | Role |
|---|---|
| `packages/flow-schema` | Flow format: schema, parser, semantic validator, `${...}` expression language. No runtime dependencies beyond `zod` and `yaml`, so the studio, CLI and agents can all share it. |
| `packages/engine` | Runs a flow: interpolation, adapters, extraction, assertions, retries, timeouts, masking, reports. See [engine.md](engine.md). |
| `packages/store` | The control-plane Postgres schema, migrations and connection helpers, shared by the API and the orchestrator. |
| `packages/llm` | One provider-neutral interface for AI calls (`LlmClient`), with Claude and OpenAI-compatible providers. See [ADR 0020](../adr/0020-llm-interface.md). |
| `packages/author` | The AI Author: compiles plain-English intents into validated steps through `packages/llm`. See [AI Author](../guides/ai-author.md). |
| `connectors/github` | The GitHub connector: signs in as the Chainwright GitHub App and pulls linked repositories into one checkout per commit. See [ADR 0030](../adr/0030-flows-from-github.md). |
| `packages/connector-sdk` | What every connector is built on: the connector interface, HMAC webhook verification, the outbox with retries and idempotency keys, and health checks. See [integrations](integrations.md) and [ADR 0029](../adr/0029-connector-sdk.md). |
| `apps/cli` | The `cw` command. See the [CLI guide](../guides/cli.md). |
| `apps/api` | The control-plane API. See [control plane](control-plane.md). |
| `apps/mcp` | The MCP server (`cw-mcp`): AI assistants list, read, check and run tests through the API with their own token. See the [MCP server guide](../guides/mcp.md) and [ADR 0046](../adr/0046-mcp-server.md). |
| `packages/runs` | Run records shared by the API and the orchestrator: flow snapshots, step rows, summaries, JUnit from stored steps, workflow names. |
| `services/llm-gateway` | The LLM gateway: `POST /v1/complete` routes each AI call by task to a provider, holds the provider keys, redacts personal data, enforces project token budgets and keeps an audit log. See [LLM gateway](../operations/llm-gateway.md). |
| `services/demo-money` | Demo Money, the end-to-end demo's system under test (not part of Chainwright): a cash-out API, a wallets database and an agent portal. See [the demo](../guides/demo.md) and [ADR 0041](../adr/0041-demo-system-under-test.md). |
| `services/telco-sim` | Telco Sim, a stand-in SMS centre: systems under test send SMS to it over SMPP 3.4 or HTTP, and SMS steps read its inbox. See [Telco Sim](../guides/telco-sim.md) and [ADR 0045](../adr/0045-sms-via-telco-sim.md). |
| `services/orchestrator` | Temporal workflows and the worker: suites and rows as child workflows, one activity per step, cleanup after cancellation, one browser owner per run. The API starts runs here when `CW_RUN_EXECUTOR=temporal`. See [Orchestrated runs](engine.md#orchestrated-runs). |

Dependencies point one way: `cli → author, engine → flow-schema`, `api → runs, engine, store` and `orchestrator → runs, engine, store`.

## How a cross-channel run works

```mermaid
sequenceDiagram
  autonumber
  participant CI as Jenkins / GitHub Actions
  participant E as Run engine
  participant U as Telco runner
  participant A as API + DB runner
  participant W as Web runner
  participant H as Healer agent
  CI->>E: run cash-out flow (env staging)
  E->>U: dial *123#, send inputs
  U-->>E: txnRef TX9F2K + transcript
  E->>A: GET /transactions/TX9F2K
  A-->>E: 200, state COMPLETED
  E->>A: query wallet balance
  A-->>E: balance = before - 500 - fee
  E->>U: wait for SMS containing TX9F2K
  U-->>E: SMS arrived after 8.4 s
  E->>W: confirm TX9F2K in agent portal
  W-->>E: element not found
  E->>H: heal(step, DOM, screenshot)
  H-->>E: new locator, confidence 0.93
  E->>W: retry with healed locator
  W-->>E: pass, repair queued for review
  E-->>CI: JUnit XML, exit code 0
```

Today the engine runs the API, database and web steps in this sequence. The USSD and SMS steps and the
healer arrive with their runners and agents.

## How an orchestrated run works

From milestone M2, a run started through the API runs as Temporal workflows, one activity per step
([ADR 0017](../adr/0017-orchestrated-runs.md)). Each activity runs the engine's `runNextStep`, so the platform
behaves exactly like `cw run`. Run state, flows and results live in Postgres; Temporal history holds only ids and
statuses. Details: [Orchestrated runs](engine.md#orchestrated-runs).

```mermaid
sequenceDiagram
  autonumber
  participant API as API
  participant PG as Postgres
  participant T as Temporal
  participant W as Worker (channel queue)
  API->>PG: run, flow snapshot, initial state
  API->>T: start suiteRun (workflow id = run id)
  T->>T: flowRun child workflow per flow and row
  loop each step
    T->>W: runStep(run, flow, row) on the step's channel queue
    W->>PG: load flow and RunState
    W->>W: runNextStep with secrets from the secrets folder
    W->>PG: step result (masked) + new state, NOTIFY
    W-->>T: status, done?
    PG-->>API: LISTEN: push the event to SSE clients
  end
  T->>W: endRun (closes the browser)
```

## Key decisions

See the [ADR index](../adr/README.md). The most important:

- [0001](../adr/0001-ai-authors-deterministic-runs.md): AI writes and repairs tests; a deterministic engine runs them.
- [0002](../adr/0002-temporal-orchestration.md): Temporal for durable orchestration.
- [0005](../adr/0005-flows-as-yaml-in-git.md): Flows are YAML stored in Git.
- [0010](../adr/0010-engine-as-library.md): The run engine is a library shared by the CLI and the orchestrator.
- [0016](../adr/0016-control-plane-api.md): The control-plane API stores secret names, never secret values.
- [0017](../adr/0017-orchestrated-runs.md): Orchestrated runs: one activity per step, run state in Postgres, Temporal task queues.
- [0046](../adr/0046-mcp-server.md): The MCP server is a thin client of the API that acts with the caller's own token.
- [0047](../adr/0047-test-data-manager.md): Test data comes from seeded generators, data sets stored per project, and leased account pools.
- [0048](../adr/0048-self-healing-and-triage.md): Web steps heal from stored element fingerprints, changes go through review, and a Triage agent classifies failures.
