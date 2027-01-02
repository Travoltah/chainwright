# Docker Compose stack

The Compose file at `deploy/compose/docker-compose.yml` runs the infrastructure Chainwright is built on.
Application services (API, studio, orchestrator, agents, runners) are added to it as each one is built.
To run the same images on Kubernetes, see [Kubernetes](kubernetes.md) ([ADR 0004](../adr/0004-docker-compose-first.md)).

## Start it

```bash
npm run stack:env        # writes deploy/compose/.env with random values (never overwrites one)
cd deploy/compose
docker compose up -d
docker compose ps
```

`npm run stack:env` copies `.env.example` with a new random value for every `CHANGE_ME` and sets
`CW_BOOTSTRAP_TOKEN`; you can also copy it and fill the values in yourself. `deploy/compose/.env` is ignored by Git.
Never commit it. On the first start with an empty database the API adds sample data (`CW_SAMPLE_DATA`, below).
[Getting started](../guides/getting-started.md#the-full-stack) walks through signing in and running the sample tests.

## Services

All ports are bound to `127.0.0.1`, so nothing is reachable from other machines.

| Service | Image | Local port | Purpose |
|---|---|---|---|
| postgres | `pgvector/pgvector:pg16` | 5432, or `POSTGRES_PORT` | Control-plane database and vector search. Set `POSTGRES_PORT` in `.env` (for example `15432`) when another Postgres already uses 5432; services inside Compose still reach it on 5432 |
| redis | `redis:7.4-alpine` | 6379 | Cache, locks, live run state |
| temporal | `temporalio/auto-setup:1.25.2` | 7233 | Durable flow orchestration |
| temporal-ui | `temporalio/ui:2.58.1` | 8233 | Workflow inspection UI (http://localhost:8233) |
| evidence | `chrislusf/seaweedfs:4.52` | 8333 (S3 API) | Screenshots and transcripts of runs ([ADR 0018](../adr/0018-evidence-storage.md)). The API and the orchestrator upload to it; download links point at `127.0.0.1:8333` |
| keycloak | `quay.io/keycloak/keycloak:26.8.2` | 8080 | Single sign-on (development mode); imports the `chainwright` realm from `keycloak/` on first start |
| studio | built from `apps/studio/Dockerfile` | 3001 | Web studio ([guide](../guides/studio.md)) |
| api | built from `apps/api/Dockerfile` | 3000 | Control-plane API ([control plane](../architecture/control-plane.md)); `curl 127.0.0.1:3000/health`. Starts runs as Temporal workflows (`CW_RUN_EXECUTOR=temporal`). The image includes headless Chromium for the studio's **Explore the real pages** ([ADR 0040](../adr/0040-studio-explores-in-the-api.md)), which runs earlier steps with `deploy/compose/secrets/` |
| mcp | built from `apps/mcp/Dockerfile` | 8073 | MCP server for AI assistants over Streamable HTTP at `http://127.0.0.1:8073/mcp` ([guide](../guides/mcp.md#2b-shared-in-docker-compose-http)). Each assistant sends its own API token; the server forwards it to the API (`http://api:3000`) and keeps none |
| llm-gateway | built from `services/llm-gateway/Dockerfile` | 8090 | Every AI call: routes each task to a provider, holds the provider keys, redacts personal data, keeps budgets and the audit log ([LLM gateway](llm-gateway.md)); settings in `deploy/compose/llm-gateway.yaml`, usage, model choices and audit log in the `llm-gateway-data` volume. Dashboard at `http://127.0.0.1:8090/dashboard`. `cw author --gateway http://127.0.0.1:8090` |
| orchestrator | built from `services/orchestrator/Dockerfile` | none | Temporal worker that runs flows one activity per step, including web steps: the image includes headless Chromium and Playwright's ffmpeg (for `web.video`), so set `web.headless: false` only on machines with a screen ([orchestrated runs](../architecture/engine.md#orchestrated-runs)); uses the control-plane Postgres, reads `deploy/compose/secrets/`, and reads the same flows as the API (`/flows`, and checkouts of linked GitHub repositories in the `repos` volume) for runs started by schedules. `CW_WORKER_QUEUES` in `.env` limits the queues it serves. The image also has k6 v2.4.0 for load tests on the `perf` queue (AGPL-3.0, run unmodified; its licence is in `/usr/share/doc/k6`); `CW_K6` names another k6 program |

Optional profiles:

| Profile | Adds | Start with |
|---|---|---|
| `demo` | Demo Money, the system the [end-to-end demo](../guides/demo.md) tests (cash-out API, USSD menu and agent portal on 8070, its own `demo_money` database; it sends receipt SMS to Telco Sim), Demo Jira, where its failures are filed (8071), and Telco Sim (below) | `--profile demo`, or `npm run demo:seed` |
| `telco` | [Telco Sim](../guides/telco-sim.md), the stand-in SMS centre (SMPP on 2775, HTTP API and inbox page on 8072; secrets `telco_sim_token` and `telco_sim_smpp_password`), and Mailpit email test server (UI on 8025, SMTP on 1025) | `--profile telco` |
| `analytics` | ClickHouse 26.8 (LTS), where the API copies finished runs for trends when `CW_CLICKHOUSE_HOST=clickhouse` and `CLICKHOUSE_PASSWORD` are set in `.env` ([ADR 0064](../adr/0064-run-results-in-clickhouse.md)); data in the `ch-data` volume, no port on this machine | `--profile analytics` |
| `observability` | Grafana on 3002 | `--profile observability` |

## Configuration

| Variable | Used by | Notes |
|---|---|---|
| `POSTGRES_USER`, `POSTGRES_PASSWORD` | postgres, temporal, api | Temporal stores its data in the same Postgres; the API receives them as `CW_DB_USER` and `CW_DB_PASSWORD` |
| `POSTGRES_PORT` | postgres | Optional. The database's port on this machine (default 5432); only the port mapping changes |
| `EVIDENCE_ACCESS_KEY`, `EVIDENCE_SECRET_KEY` | evidence, api, orchestrator | S3 credentials of the evidence service; the API and orchestrator receive them as `CW_ARTIFACTS_ACCESS_KEY` and `CW_ARTIFACTS_SECRET_KEY` |
| `CW_ARTIFACTS_PUBLIC_ENDPOINT` | api, orchestrator | Optional. The evidence service's address in download links (default `http://127.0.0.1:8333`); change it when browsers reach the stack by another name |
| `CW_CLICKHOUSE_HOST` | api | Optional. `clickhouse` copies finished runs to the `analytics` profile's ClickHouse; unset, nothing is copied |
| `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` | clickhouse, api | ClickHouse's login (user default `chainwright`), created with the `chainwright` database on first start; the API receives them as `CW_CLICKHOUSE_USER` and `CW_CLICKHOUSE_PASSWORD` |
| `KEYCLOAK_ADMIN_PASSWORD` | keycloak | Admin user is `admin`. `npm run keycloak:dev-users` uses it to create local test users |
| `CW_STUDIO_SESSION_SECRET` | studio | At least 32 random characters; encrypts the studio's sign-in cookie |
| `CW_STUDIO_SIGN_IN_PROVIDERS` | studio | Optional. `alias=Name` of identity providers Keycloak brokers, offered on the sign-in page ([studio guide](../guides/studio.md#signing-in-with-your-organisations-account)) |
| `CW_GATEWAY_TOKEN` | llm-gateway, api, orchestrator | At least 24 random characters. Callers of the gateway send it; `cw author --gateway` reads it from `CW_GATEWAY_TOKEN` |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `NVIDIA_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY` | llm-gateway | Optional. Provider keys for the gateway's models ([list](llm-gateway.md#models-and-routes)); no other service receives them. The example `llm-gateway.yaml` routes everything to NVIDIA's free Nemotron 3.5 Super (`nvidia-nemotron-3.5-super`), which needs `NVIDIA_API_KEY` |
| `CW_FLOWS_DIR` | api, orchestrator | Optional. Folder of flows mounted at `/flows` (default `../../examples`, relative to `deploy/compose`): writable for the API, so the studio's editor can save tests there (ADR 0027), read-only for the orchestrator. Point it at your own tests folder; with the default, studio edits change the repository's examples ([flow sources](../architecture/control-plane.md#flow-sources-built-in-slice-16)) |
| `DEMO_MONEY_FAULT` | demo-money | Optional. `none` (default) or `double-fee`, the bug the [demo](../guides/demo.md) switches on |
| `DEMO_MONEY_SMPP_HOST`, `DEMO_MONEY_SMPP_PORT`, `DEMO_MONEY_SMPP_SYSTEM_ID`, `DEMO_MONEY_SMPP_PASSWORD_FILE` | demo-money | Set by the Compose file: where Demo Money sends cash-out receipts over SMPP (`telco-sim`, 2775, `TELCO_SIM_SMPP_SYSTEM_ID` or `esme`, the `telco_sim_smpp_password` secret). `DEMO_MONEY_SMS_SENDER` changes the sender (default `DemoMoney`). Without a host, Demo Money sends no SMS |
| `CW_SAMPLE_DATA` | api | Optional. `on` (default in Compose): on a start with no projects in the database, the API adds the **Examples** project (tests folder `flows`, the repository's example flows) and its **public** environment. `off` adds nothing. Nothing is added when `CW_FLOWS_DIR` points at another folder |
| `CW_RUN_EXECUTOR` | api | Optional. `temporal` (default): runs execute in the orchestrator. `in-process`: the API runs them itself, without Temporal |
| `CW_GITHUB_APP_ID` | api | Optional. The Chainwright GitHub App's id, for projects that take their tests from GitHub ([guide](../guides/github.md)). Save the app's private key as `deploy/compose/github/app.pem` (Git ignores it); Compose points `CW_GITHUB_APP_PRIVATE_KEY_FILE` at it only when the id is set. Checkouts go in the `repos` volume, which the orchestrator reads too |
| `CW_GITLAB_URL` | api | Optional. Your GitLab's address (`https://gitlab.com` or your own server), for projects that take their tests from GitLab ([guide](../guides/gitlab.md)). Save an access token with the `api` scope as `deploy/compose/gitlab/token` (Git ignores it); Compose points `CW_GITLAB_TOKEN_FILE` at it only when the address is set. `CW_GITLAB_API_URL` is needed only when the REST API is not at the address plus `/api/v4` |
| `CW_GITLAB_WEBHOOK_SECRET` | api | Optional. The secret token of GitLab's webhook, for merge request checks ([guide](../guides/gitlab.md#4-merge-request-checks)). GitLab must reach the API's `/v1/webhooks/gitlab` |
| `CW_BITBUCKET` | api | Optional. `on` for projects that take their tests from Bitbucket Cloud ([guide](../guides/bitbucket.md)). Save an access token as `deploy/compose/bitbucket/token` (Git ignores it); Compose points `CW_BITBUCKET_TOKEN_FILE` at it only when this is set |
| `CW_BITBUCKET_WEBHOOK_SECRET` | api | Optional. The secret of Bitbucket's webhook, for pull request checks ([guide](../guides/bitbucket.md#4-pull-request-checks)). Bitbucket must reach the API's `/v1/webhooks/bitbucket` |
| `CW_GIT_SYNC_SECONDS` | api | Optional. Seconds between pulls of linked repositories (default 300; `0` turns pulling off) |
| `CW_GITHUB_WEBHOOK_SECRET` | api | Optional. The GitHub App's webhook secret, for pull request checks ([guide](../guides/github.md#5-pull-request-checks)). GitHub must reach the API's `/v1/webhooks/github` from the internet, for example through your reverse proxy |
| `CW_JIRA_HTTP_HOSTS` | api | Optional. Jira hosts reachable over plain HTTP (default `demo-jira`, the demo's stand-in; set it empty to allow none) |
| `CW_STUDIO_URL` | api, studio | Optional. The studio's address as people reach it (default `http://localhost:3001`): sign-in returns there, and pull request results link to runs there. When you change it, add the new address to the `chainwright-studio` client's redirect URIs and web origins in Keycloak |
| `CW_MCP_ALLOWED_ORIGINS` | mcp | Optional. Comma-separated origins of web pages allowed to call the MCP server (for example `https://claude.ai`); empty by default, so requests from web pages are refused. Assistants outside a browser need none |
| `CW_BOOTSTRAP_TOKEN` | api | Optional. Set it to create the first API token, then remove it ([control plane](../architecture/control-plane.md#authentication-built-in-slice-14)) |
| `CW_SCIM_TOKEN` | api | Optional. Turns SCIM on for your directory (Entra ID, Okta) ([control plane](../architecture/control-plane.md#scim-built-in-slice-233a-adr-0068)) |

To use the API, follow the [API guide](../guides/api.md).

### Secrets for runs

Put each secret the flows use in `deploy/compose/secrets/`, one file per secret, named after it. The API reads the
folder read-only at `/run/chainwright/secrets` when a run starts; Git ignores the files.

```bash
printf '%s' 'the-value' > deploy/compose/secrets/login_pin   # ${secrets.login_pin}
```

See [control plane: secrets](../architecture/control-plane.md#secrets-built-in-slice-19). The same folder holds
the Jira API token for filing defects (`jira_api_token`, [Jira guide](../guides/jira.md)).

## Everyday commands

```bash
# Stop, keeping data
docker compose -f deploy/compose/docker-compose.yml stop
# Stop and delete all data volumes
docker compose -f deploy/compose/docker-compose.yml down -v
# Rebuild the API image after code changes
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d --build api
# Follow logs for one service
docker compose -f deploy/compose/docker-compose.yml logs -f temporal
# Check the file without starting anything (also run in CI)
npm run compose:check
```

## Production notes

This stack is for development and demos. Before production use: pin image versions you have tested,
use managed databases and object storage, keep secrets in a vault, run Keycloak in production mode
with TLS, or use the [Helm chart](kubernetes.md) on Kubernetes.
