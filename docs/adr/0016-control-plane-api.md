# 0016: Control-plane API on NestJS with Kysely, zod and secret names only

> Amended 2026-11-25 (slice 1.2): NestJS **12**, not 11. Version 12 ships as ES modules, which matches the
> rest of the monorepo; nothing else in this decision changed.

- Status: Accepted
- Date: 2026-11-25

## Context

The CLI runs flows on one machine. The studio, schedules, Git sync and Jira all need a server that
stores projects, environments and runs and starts runs on request. The architecture overview names
NestJS and Postgres for this service ([ADR 0003](0003-typescript-everywhere.md)). Several smaller
choices must be fixed before building it, so sessions do not decide them differently:

- how the service talks to Postgres and changes its schema;
- how requests are validated, given that flow-schema already uses zod;
- how callers authenticate before Keycloak arrives with the studio;
- how live run progress reaches clients;
- how secrets are kept out of the control plane, as the security model requires.

## Decision

1. **NestJS 12 on its default Express adapter**, in a new workspace `apps/api` (`@chainwright/api`).
   The package compiles with `experimentalDecorators` and `emitDecoratorMetadata`; the rest of the
   monorepo keeps its current settings. The app is built by a `createApp()` function so tests start it
   in-process without a port.
2. **Kysely for queries, with Kysely's built-in migrator.** Migrations are TypeScript files in
   `apps/api/src/db/migrations/`, compiled with the app and run at startup. Queries stay close to SQL
   (like the engine's Postgres driver) and are fully typed. Connection settings are separate fields
   (`CW_DB_HOST`, `CW_DB_PORT`, `CW_DB_USER`, `CW_DB_PASSWORD`, `CW_DB_NAME`), never a URL.
3. **zod validates every request body and query**, through one Nest pipe. Flow content is validated
   by `@chainwright/flow-schema`, the same code the CLI uses.
4. **REST under `/v1`, JSON only.** `/health` and `/openapi.json` sit outside the version prefix. Errors
   always have the shape `{ "error": { "code", "message", "details"? } }`, and `message` says in plain
   words what went wrong and how to fix it.
5. **API tokens first, Keycloak later.** Tokens look like `cwt_<random>` and are shown once. The
   database keeps only their SHA-256 hash (they are long random values, so a slow hash adds nothing). A
   token has one of the roles from the security model (Owner, Admin, Author, Runner, Viewer) and either
   one project or all projects. A bootstrap admin token comes from `CW_BOOTSTRAP_TOKEN`. In M4 the API
   also accepts Keycloak access tokens, mapped onto the same roles.
6. **Live progress through server-sent events** at `GET /v1/runs/:runId/events`. The events are the
   engine's existing `RunEvent`s plus run-level `queued`, `started` and `finished`. Server-sent events go
   through proxies and need no extra library.
7. **The control plane stores secret names, never secret values.** Environments list the secret names
   they need. The process that executes flows resolves values through a `SecretProvider` (a mounted
   folder first, then Vault and cloud KMS), and results are masked before they are stored or streamed.
   An environment that contains a secret-like value (such as `password:` or `token:`) is rejected,
   as `--env-file` already does.
8. **Runs execute in the API process until the orchestrator exists** (M2). Run execution is behind a
   `RunExecutor` interface; M2 adds the Temporal implementation, and the in-process one stays for tests.
9. **Every change to projects, environments, tokens and schedules is written to an `audit_log` table**
   in the same transaction as the change.

The endpoints and tables are listed in [control plane](../architecture/control-plane.md).

## Consequences

- One validation library (zod) and one flow validator across CLI, API and studio.
- Schema changes are reviewable TypeScript files and run the same way in CI, Compose and production.
- Leaking the database exposes no secret values and no usable tokens.
- Decorator settings make `apps/api` slightly different from other packages; this is limited to that package.
- Until M2, a long run holds an API process; restarting the API marks unfinished runs `error` with a
  message saying the server restarted.

## Alternatives considered

- **Fastify instead of NestJS:** lighter, but the architecture already names NestJS and its modules,
  guards and OpenAPI support fit a growing API with many integrations.
- **Prisma or TypeORM:** Prisma needs a code generator and its own schema language; TypeORM's
  decorators and runtime behaviour are harder to predict. Kysely is typed SQL with no generation step.
- **class-validator DTOs:** the usual Nest choice, but it would add a second validation system beside zod.
- **WebSockets for live progress:** two-way traffic is not needed; server-sent events are simpler.
- **Keycloak from the first slice:** it blocks API work on identity setup that only the studio needs.
