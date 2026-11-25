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
| `GET /health` | `200` with `"database": "ok"`, or `503` with a plain message when Postgres cannot be reached (built) | none | 1.2, 1.3 |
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

## Authentication (built in slice 1.4)

Every route except `/health` checks `Authorization: Bearer <token>`. The guard is registered for the whole app,
so a new route is protected unless it is marked `@Public()`. Routes set their lowest role with `@RequireRole`.

- **Tokens** look like `cwt_` plus 43 random characters. The full token is returned once, by `POST /v1/tokens`;
  the database keeps only its SHA-256 hash and a short prefix (for example `cwt_4WXVNCb3`) for listings.
- **Scope:** a token works for one project or for all projects. A project-limited token sees only its project's
  tokens, and tokens it creates stay in that project.
- **No escalation:** nobody can create or revoke a token with a higher role than their own, so only Owner tokens
  can create Owner tokens.
- **Expiry:** `expiresInDays` (1 to 3650) is optional. Use it for CI tokens.
- **Revoking** (`DELETE /v1/tokens/:tokenId`) takes effect on the next request and can be repeated safely.
  `GET /v1/tokens` hides revoked tokens unless `?includeRevoked=true`.
- **Last use** is recorded at most once a minute per token.
- Creating and revoking tokens is written to the audit log with the caller (`bootstrap` or `token:<id>`).

**First token:** start the API with `CW_BOOTSTRAP_TOKEN` set to at least 32 random characters. It acts as an
all-projects Owner. Use it once to create a real admin token, then remove it and restart:

```bash
curl -X POST 127.0.0.1:3000/v1/tokens -H "Authorization: Bearer $CW_BOOTSTRAP_TOKEN" \
  -H 'content-type: application/json' -d '{"name": "first-admin", "role": "admin"}'
```

`POST /v1/tokens` body: `name` (required), `role` (`viewer`, `runner`, `author`, `admin`, `owner`), `project`
(id or slug; omit for all projects, or for the caller's own project when the caller is project-limited),
`expiresInDays`. Unknown fields are rejected.

| Status | `code` | When |
|---|---|---|
| 401 | `unauthenticated` | No `Authorization` header, or not in the form `Bearer <token>` |
| 401 | `invalid_token`, `token_revoked`, `token_expired` | The token is unknown, revoked or past its expiry |
| 403 | `forbidden` | The token's role is too low, or it would create or revoke a token above its own role |
| 400 | `invalid_request` | The body or query is not valid; `details.issues` lists each field and problem |
| 404 | `token_not_found`, `project_not_found` | Missing, or outside the caller's project |

Errors always look like this, with a plain `message`. Bodies that are not valid JSON (`invalid_json`), larger than
1 MB (`body_too_large`) and unknown paths (`not_found`) use the same shape:

```json
{ "error": { "code": "environment_not_found", "message": "Environment \"staging\" does not exist in project \"payments\". Create it with POST /v1/projects/payments/environments or pick one of: dev, uat." } }
```

## Tables (M1)

Built in migration `0001_initial` (slice 1.3), except `api_tokens`, which arrives in `0002` with slice 1.4.
Types are in `apps/api/src/db/types.ts`. Projects are deleted with their environments, runs and steps; the audit
log is kept. Deleting an environment keeps its runs, which still show the environment's name.
Check constraints enforce the slug and environment name formats and the run, step and phase values.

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

## Schema changes

Migrations are TypeScript files in `apps/api/src/db/migrations/`, listed in order in `migrations/index.ts`.
On every start the API waits up to 30 seconds for Postgres, then applies pending migrations in one transaction
(Kysely's migrator, with a lock so several instances can start at once). If a migration fails, nothing is kept,
the API prints which migration failed and why, and exits with code 1. A released migration is never edited;
add a new one.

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
| `CW_BOOTSTRAP_TOKEN` | Optional all-projects Owner token (at least 32 characters) for creating the first real token; the API logs a warning while it is set. Remove it afterwards |
| `CW_SECRETS_DIR` | Folder the secret provider reads (one file per secret name) |
