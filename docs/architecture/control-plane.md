# Control plane

> Status: designed, being built (milestone M1 in the [build plan](../build-plan.md)). Decisions are in
> [ADR 0016](../adr/0016-control-plane-api.md). This page lists the first endpoints and tables; each
> slice that builds one updates this page.

The control plane (`apps/api`) stores projects, environments, API tokens and runs in Postgres, and
starts runs with the run engine. The studio, CI and, later, connectors talk only to this API.

```mermaid
flowchart LR
  Client["Studio / CI / curl"] -->|"REST /v1, Bearer token"| API["apps/api (NestJS)"]
  API --> PG[("Postgres: projects, environments, runs, audit")]
  API -->|"RunExecutor"| EX{{"in-process (M1) or Temporal (M2)"}}
  EX --> ENG["Run engine"]
  ENG -->|"SecretProvider"| SEC[("Secrets folder / Vault")]
  API -->|"SSE"| Client
```

## Endpoints (M1)

All paths below are under `/v1` unless shown otherwise. Every request except `/health` and
`/openapi.json` needs `Authorization: Bearer <token>`. `:projectId` accepts the project's id or its slug.

| Method and path | Purpose | Minimum role | Slice |
|---|---|---|---|
| `GET /health` | Liveness (built); database reachability is added in 1.3 | none | 1.2 |
| `GET /openapi.json` | OpenAPI document | none | 1.10 |
| `POST /tokens` | Create a token (returned once) | Admin | 1.4 |
| `GET /tokens` | List tokens (no secrets) | Admin | 1.4 |
| `DELETE /tokens/:tokenId` | Revoke a token | Admin | 1.4 |
| `GET /projects`, `POST /projects` | List and create projects | Viewer / Admin | 1.5 |
| `GET /projects/:projectId`, `PATCH`, `DELETE` | Read, change, delete a project | Viewer / Admin / Owner | 1.5 |
| `GET /projects/:projectId/environments`, `POST` | List and create environments | Viewer / Admin | 1.5 |
| `GET /projects/:projectId/environments/:name`, `PUT`, `DELETE` | Read, replace, delete an environment | Viewer / Admin / Admin | 1.5 |
| `GET /projects/:projectId/flows` | Flows with tags, channels and validation issues (like `cw list --json`) | Viewer | 1.6 |
| `POST /projects/:projectId/runs` | Start a run: paths, tags, exclude tags, environment, rows, fail-fast | Runner | 1.7 |
| `GET /projects/:projectId/runs` | List runs, newest first, with paging | Viewer | 1.7 |
| `GET /runs/:runId` | Run with flow, row and step results (masked) | Viewer | 1.7 |
| `GET /runs/:runId/junit` | JUnit XML for the run | Viewer | 1.7 |
| `GET /runs/:runId/events` | Live progress as server-sent events | Viewer | 1.8 |

Roles are ordered Viewer < Runner < Author < Admin < Owner; a role can do everything the roles before it can.

Errors always look like this, with a plain `message`. Bodies that are not valid JSON (`invalid_json`), larger than
1 MB (`body_too_large`) and unknown paths (`not_found`) use the same shape:

```json
{ "error": { "code": "environment_not_found", "message": "Environment \"staging\" does not exist in project \"payments\". Create it with POST /v1/projects/payments/environments or pick one of: dev, uat." } }
```

## Tables (M1)

| Table | Key columns | Notes |
|---|---|---|
| `projects` | `id` (uuid), `slug` (unique), `name`, `flows_path`, `created_at`, `updated_at` | `flows_path` is a folder until Git sync (M5) |
| `environments` | `id`, `project_id`, `name` (unique per project), `config` (jsonb), `secret_names` (text[]), timestamps | `config` holds the `env`, `data`, `databases` and `web` sections of an environment file; no secret values |
| `api_tokens` | `id`, `name`, `token_hash` (unique), `role`, `project_id` (null = all projects), `created_at`, `last_used_at`, `revoked_at` | Only the SHA-256 hash is stored |
| `runs` | `id`, `project_id`, `environment_id`, `status`, `selection` (jsonb), `trigger`, `created_by`, `queued_at`, `started_at`, `finished_at`, `summary` (jsonb) | `status`: `queued`, `running`, `passed`, `failed`, `incomplete`, `cancelled`, `error` |
| `run_steps` | `id`, `run_id`, `flow_id`, `row_label`, `phase`, `step_id`, `status`, `attempts`, `started_at`, `duration_ms`, `outputs` (jsonb), `message`, `evidence` (jsonb) | Step statuses match the engine's; everything is masked before it is written |
| `audit_log` | `id` (bigserial), `at`, `actor`, `action`, `target_type`, `target_id`, `details` (jsonb) | Written in the same transaction as the change |

Run status `error` means the platform could not finish the run (for example, the server restarted
mid-run). It is different from `failed`, which means the system under test did not behave as expected.

## Running it

```bash
npm run build
CW_DB_USER=chainwright CW_DB_PASSWORD=... node apps/api/dist/main.js
curl 127.0.0.1:3000/health
```

Or with Docker Compose: the `api` service builds `apps/api/Dockerfile` (see [Docker Compose stack](../operations/docker-compose.md)).
If a setting is missing or invalid, the API lists every problem and exits with code 1 instead of starting.

## Configuration

| Variable | Meaning |
|---|---|
| `CW_API_PORT` | Port to listen on (default `3000`) |
| `CW_DB_HOST`, `CW_DB_PORT`, `CW_DB_NAME` | Postgres location (defaults `localhost`, `5432`, `chainwright`) |
| `CW_DB_USER`, `CW_DB_PASSWORD` | Postgres login (required) |
| `CW_BOOTSTRAP_TOKEN` | First admin token (at least 32 characters), used to create real tokens; remove it afterwards |
| `CW_SECRETS_DIR` | Folder the secret provider reads (one file per secret name) |
