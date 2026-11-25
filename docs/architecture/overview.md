# Architecture overview

Chainwright has six layers. The control plane owns state, the flow engine owns execution order,
runners own the drivers, and agents own judgment. Every layer runs as a container
([ADR 0004](../adr/0004-docker-compose-first.md)).

Status markers: **built** means it exists in this repository today; everything else is planned
(see the [roadmap](../roadmap.md)).

```mermaid
flowchart TB
  subgraph EXP["Experience"]
    Studio["Web studio: builder, plain-English editor, recorder, dashboards"]
    CLI["cw CLI (built)"]
    MCPS["MCP server"]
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
    TMP["Temporal workflows"]
    ENG["Run engine library (built)"]
    Q[["NATS job queues"]]
  end
  subgraph GRID["Execution grid"]
    RW["Web: Playwright"]
    RA["API + DB (built)"]
    RT["Telco: USSD + SMS"]
    RM["Mobile: Appium / Maestro"]
    RP["Performance: k6"]
  end
  subgraph EV["Evidence and analytics"]
    S3[("MinIO evidence")]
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
  TMP --> ENG
  ENG --> Q
  Q --> RW
  Q --> RA
  Q --> RT
  Q --> RM
  Q --> RP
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
| Experience | Studio, CLI, MCP server for AI assistants | Next.js, React Flow, TypeScript CLI | CLI built |
| Control plane | Projects, users, RBAC, environments, test data, schedules, Git sync, audit log, integrations | NestJS, Postgres, Keycloak | Designed ([control plane](control-plane.md)); being built |
| Agent layer | Authoring, exploration, healing, triage, reporting through allow-listed tools | TypeScript agents, MCP, pgvector | Planned |
| Orchestration | Durable execution: retries, long waits for SMS and callbacks, parallel branches | Temporal, NATS JetStream | Engine library built; Temporal planned |
| Execution grid | Stateless runners that drive one channel and return evidence | Playwright, Appium/Maestro, k6, SMPP, DB drivers | API and Database (Postgres) adapters built |
| Evidence & analytics | Screenshots, traces, transcripts; trends and flakiness | MinIO, ClickHouse | Planned |

## Packages in this repository

| Package | Role |
|---|---|
| `packages/flow-schema` | Flow format: schema, parser, semantic validator, `${...}` expression language. No runtime dependencies beyond `zod` and `yaml`, so the studio, CLI and agents can all share it. |
| `packages/engine` | Runs a flow: interpolation, adapters, extraction, assertions, retries, timeouts, masking, reports. See [engine.md](engine.md). |
| `packages/author` | The AI Author: compiles plain-English intents into validated steps with Claude. See [AI Author](../guides/ai-author.md). |
| `apps/cli` | The `cw` command. See the [CLI guide](../guides/cli.md). |
| `apps/api` | The control-plane API (being built). See [control plane](control-plane.md). |

Dependencies point one way: `cli → author, engine → flow-schema`.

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

Today the engine runs the API and database steps in this sequence. The USSD, SMS and web steps and the
healer arrive with their runners and agents.

## Key decisions

See the [ADR index](../adr/README.md). The most important:

- [0001](../adr/0001-ai-authors-deterministic-runs.md): AI writes and repairs tests; a deterministic engine runs them.
- [0002](../adr/0002-temporal-orchestration.md): Temporal for durable orchestration.
- [0005](../adr/0005-flows-as-yaml-in-git.md): Flows are YAML stored in Git.
- [0010](../adr/0010-engine-as-library.md): The run engine is a library shared by the CLI and the orchestrator.
- [0016](../adr/0016-control-plane-api.md): The control-plane API stores secret names, never secret values.
