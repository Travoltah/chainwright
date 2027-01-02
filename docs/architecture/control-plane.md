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
  ENG -->|"SecretProvider"| SEC[("Secrets folder / Vault / AWS")]
  API -->|"SSE"| Client
```

## Endpoints (M1)

All paths below are under `/v1` unless shown otherwise. Every request except `/health` and
`/openapi.json` needs `Authorization: Bearer <token>`. `:projectId` accepts the project's id or its slug.

| Method and path | Purpose | Minimum role | Slice |
|---|---|---|---|
| `GET /health` | `200` with `"database": "ok"`, or `503` with a plain message when Postgres cannot be reached (built) | none | 1.2, 1.3 |
| `GET /openapi.json` | OpenAPI 3.1 document (built) | none | 1.10 |
| `POST /tokens` | Create a token (returned once) | Admin | 1.4 |
| `GET /tokens` | List tokens (no secrets) | Admin | 1.4 |
| `DELETE /tokens/:tokenId` | Revoke a token | Admin | 1.4 |
| `GET /projects/:projectId/people` | The people the project gives a role of their own (built) | Viewer | 23.2a |
| `PUT /projects/:projectId/people/:username` | Give a person a role in the project, or change it; never above the caller's own there; audited as `project_role.set` (built) | Admin | 23.2a |
| `DELETE /projects/:projectId/people/:username` | Remove it, so their Keycloak role applies again; harmless when there is none; audited as `project_role.remove` (built) | Admin | 23.2a |
| `GET /projects`, `POST /projects` | List and create projects (built) | Viewer / Admin (all projects) | 1.5 |
| `GET /projects/:projectId`, `PATCH`, `DELETE` | Read, change, delete a project (built) | Viewer / Admin / Owner | 1.5 |
| `GET /projects/:projectId/repository`, `PUT`, `DELETE` | Read, link or unlink the GitHub or GitLab repository the flows come from (built) | Viewer / Admin / Admin | 5.2, 24.2b |
| `POST /projects/:projectId/repository/sync` | Pull the linked repository now (built) | Runner | 5.2 |
| `PUT /projects/:projectId/repository/checks`, `DELETE` | Choose the tests that run on pull requests, or turn them off (built) | Admin | 5.4 |
| `POST /webhooks/github` | The GitHub App's webhook: pull requests run checks, pushes pull (built) | none (signed) | 5.4 |
| `POST /webhooks/gitlab` | GitLab's webhook: merge requests run checks, pushes pull (built) | none (secret token) | 24.2b |
| `POST /webhooks/bitbucket` | Bitbucket's webhook: pull requests run checks, pushes pull (built) | none (signature) | 24.3b |
| `POST /webhooks/azure-repos` | Azure DevOps' service hook: pull requests run checks, pushes pull (built) | none (basic authentication password) | 24.3e |
| `GET /projects/:projectId/jira`, `PUT`, `DELETE` | Read, link or unlink the Jira project failed runs file issues in (built) | Viewer / Admin / Admin | 5.5 |
| `GET /projects/:projectId/environments` | List environments (built) | Viewer | 1.5 |
| `GET /projects/:projectId/environments/:name`, `PUT`, `DELETE` | Read, create or replace, delete an environment (built) | Viewer / Admin / Admin | 1.5 |
| `GET /projects/:projectId/data-sets` | List data sets: names, row counts, columns, hashes (built) | Viewer | 11.3b |
| `GET /projects/:projectId/data-sets/:name`, `PUT`, `DELETE` | Read (with rows), create or replace, delete a data set (built, [ADR 0047](../adr/0047-test-data-manager.md)) | Viewer / Author / Author | 11.3b |
| `GET /projects/:projectId/data-sets/:name/leases` | The rows of the pool held now: row key and label, run, flow file, `leasedAt`, `expiresAt`, `expired` (built) | Viewer | 11.5 |
| `DELETE /projects/:projectId/data-sets/:name/leases/:leaseId` | Release a lease by hand, for a row a stuck run holds; audited as `pool_lease.release` (built) | Author | 11.5 |
| `GET /projects/:projectId/flows` | Flows with tags, channels and validation issues, the same entries as `cw list --json` (built) | Viewer | 1.6 |
| `POST /projects/:projectId/flows/validate` | Check flow text as if saved at `file`, storing nothing (built in 10.2, [ADR 0046](../adr/0046-mcp-server.md)) | Viewer | 10.2 |
| `POST /projects/:projectId/runs` | Start a run: paths, tags, exclude tags, environment, row, fail-fast (built) | Runner | 1.7 |
| `GET /projects/:projectId/runs` | List runs, newest first, with paging (built) | Viewer | 1.7 |
| `GET /projects/:projectId/dashboard` | Recent runs, pass rate by flow (business process) and failing flows with their first failed step, from the runs of the last 1 to 90 days (built) | Viewer | 4.7 |
| `GET /projects/:projectId/trends` | Each test's pass rate and duration by day, and its flakiness, from ClickHouse; `days` 1 to 365, optional `environment` (built) | Viewer | 21.2 |
| `GET /projects/:projectId/trends/steps` | The same for the steps of one test (`test`, its flow file) (built) | Viewer | 21.2 |
| `GET /runs/:runId` | Run with its summary and every step result, masked (built) | Viewer | 1.7 |
| `GET /runs/:runId/junit` | JUnit XML for a finished run (built) | Viewer | 1.7 |
| `GET /runs/:runId/events` | Live progress as server-sent events (built) | Viewer | 1.8 |
| `POST /runs/:runId/cancel` | Cancel a queued or running run; cleanup still runs (built) | Runner | 2.6 |
| `GET /projects/:projectId/schedules`, `POST` | List and create schedules (built) | Viewer / Admin | 2.8 |
| `GET /projects/:projectId/schedules/:scheduleId`, `PATCH`, `DELETE` | Read (with next times and last run), change or pause, delete a schedule (built) | Viewer / Admin / Admin | 2.8 |
| `POST /projects/:projectId/schedules/:scheduleId/trigger` | Start a schedule's run now (built) | Runner | 2.8 |
| `GET /projects/:projectId/heal-proposals` | Proposed fixes from self-healing, newest first; `?status=` proposed (default), accepted, rejected, stale or all (built) | Viewer | 12.4 |
| `POST /projects/:projectId/heal-proposals/:proposalId/reject` | Reject a proposed fix: not proposed again, not used by `heal: use`; audited as `heal.reject` (built) | Author | 12.4 |
| `POST /projects/:projectId/heal-proposals/:proposalId/accept` | Accept a proposed fix: only that target changes in the flow file, written directly or as a pull request for a linked project; 409 `proposal_stale` when the file no longer has the old target; audited as `heal.accept` (built) | Author | 12.4b |
| `GET /projects/:projectId/screenshot-reviews` | Failed visual checks waiting for a decision, newest first, with the screenshot, the baseline and the difference as base64 PNGs; `?status=` open (default), approved, dismissed or all (built) | Viewer | 16.1b |
| `GET /projects/:projectId/screenshot-reviews/:reviewId` | One screenshot review (built) | Viewer | 16.1b |
| `POST /projects/:projectId/screenshot-reviews/:reviewId/approve` | Make the screenshot the project's baseline for that flow, screenshot and browser; audited as `screenshot.approve` (built) | Author | 16.1b |
| `POST /projects/:projectId/recordings` | Start a recording in a headless browser in the API, on the environment's site (`environment`, optional `url` on its `web.baseUrl`); at most two open per API process (429 `record_busy`), Chromium only (503 `record_unavailable` without it); audited as `flow.record` (built) | Author | 17.2 |
| `GET /projects/:projectId/recordings/:recordingId` | The page's address and the actions recorded so far; only for the person who started it (built) | Author | 17.2 |
| `GET /projects/:projectId/recordings/:recordingId/events` | Server-sent events: `frame` (a JPEG of the page, base64, with its size in CSS pixels), `action` (a recorded action in one line), `end` (built) | Author | 17.2 |
| `POST /projects/:projectId/recordings/:recordingId/input` | A `click` at x, y, `type` text, `press` a key, or `scroll`; 204 (built) | Author | 17.2 |
| `POST /projects/:projectId/recordings/:recordingId/finish` | Close the browser and return the flow file with the recorded step (`file`, optional `step` and `base`), with the `hash` to save it with `PUT .../flows/source`; nothing is written (built) | Author | 17.2 |
| `DELETE /projects/:projectId/recordings/:recordingId` | Close the browser without keeping anything (built) | Author | 17.2 |
| `POST /projects/:projectId/screenshot-reviews/:reviewId/dismiss` | Close it and keep the baseline; a later run that still differs opens it again; 409 `review_decided` once approved; audited as `screenshot.dismiss` (built) | Author | 16.1b |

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
| 403 | `no_role` | A signed-in person has no Chainwright role in Keycloak |
| 503 | `sign_in_unavailable` | The API cannot read Keycloak's signing keys to check a sign-in token |
| 400 | `invalid_request` | The body or query is not valid; `details.issues` lists each field and problem |
| 404 | `token_not_found`, `project_not_found`, `environment_not_found`, `data_set_not_found`, `lease_not_found` | Missing, or outside the caller's project |

Errors always look like this, with a plain `message`. Bodies that are not valid JSON (`invalid_json`), larger than
2 MB (`body_too_large`; room for a 1 MB data set sent as CSV or YAML text) and unknown paths (`not_found`) use the same shape:

```json
{ "error": { "code": "environment_not_found", "message": "Environment \"staging\" does not exist in project \"payments\". Pick one of: dev, uat, or create it with PUT /v1/projects/payments/environments/staging." } }
```

## Single sign-on (built in slice 4.1)

With `CW_OIDC_ISSUER` set, the API also accepts Keycloak access tokens, which is how studio users call it
([ADR 0026](../adr/0026-studio-sign-in-with-keycloak.md), [studio guide](../guides/studio.md)). A bearer value that
looks like a JWT is checked against the realm's signing keys, issuer, audience (`chainwright-api` by default) and
expiry; anything else is treated as an API token, as before.

- **Role:** the highest client role of `chainwright-api` in the token (`viewer` ... `owner`). No role: 403 `no_role`.
  It covers every project, unless a project gives the person a role of its own (below).
- **Roles per project** (built in slice 23.2a, [ADR 0067](../adr/0067-roles-per-project.md)): a project can give a
  person, by Keycloak username (lowercase), a role that replaces their Keycloak role inside it, higher or lower
  (`/v1/projects/:projectId/people`). For each request a signed-in person makes, the guard finds the project it is
  about (`:projectId`, or the run's project on `/v1/runs/:runId` routes) and checks the action against their role
  there. Routes outside any project use the Keycloak role. A refusal says which role applied, for example
  `your role in this project is viewer`. API tokens keep their own role and project.
- **Roles for directory groups** (built in slice 23.3b, [ADR 0069](../adr/0069-scim-groups.md)): a project can give a
  group from the directory a role (`/v1/projects/:projectId/groups/:group`, by SCIM id or name). Inside the project,
  a person's own role comes first; otherwise the highest role of their groups there replaces their Keycloak role. A
  refusal names the group: `your role in this project is runner, from your group Runners`. `GET /v1/groups` lists
  the directory's groups.
- **Turned off in the directory** (built in slice 23.3a, [ADR 0068](../adr/0068-scim-people.md)): while SCIM is on,
  a person the organisation's directory turned off or removed through SCIM is refused with 403 `account_disabled`, whatever
  Keycloak says. People SCIM does not know keep their access (below).
- **Audit:** changes are recorded with the actor `user:<username>`.
- **Actions:** each route that needs more than Viewer declares an action from `apps/api/src/auth/permissions.ts`:

| Action | Lowest role | Routes |
|---|---|---|
| `projects.create`, `projects.update` | admin | `POST /v1/projects`, `PATCH /v1/projects/:projectId` |
| `projects.delete` | owner | `DELETE /v1/projects/:projectId` |
| `environments.write` | admin | `PUT` and `DELETE /v1/projects/:projectId/environments/:name` |
| `flows.write` | author | `PUT /v1/projects/:projectId/flows/source`, `POST .../heal-proposals/:proposalId/reject` and `/accept`, `POST .../screenshot-reviews/:reviewId/approve` and `/dismiss`, `POST .../recordings` (the other recording routes are for the person who started it) |
| `dataSets.write` | author | `PUT` and `DELETE /v1/projects/:projectId/data-sets/:name`, `DELETE .../leases/:leaseId` |
| `flows.author` | author | `POST /v1/projects/:projectId/flows/author` |
| `runs.start`, `runs.cancel` | runner | `POST /v1/projects/:projectId/runs`, `POST /v1/runs/:runId/cancel` |
| `schedules.write` | admin | `POST`, `PATCH` and `DELETE` on schedules |
| `schedules.trigger` | runner | `POST /v1/projects/:projectId/schedules/:scheduleId/trigger` |
| `tokens.manage` | admin | every `/v1/tokens` route |
| `people.manage` | admin | `PUT` and `DELETE /v1/projects/:projectId/people/:username` and `/v1/projects/:projectId/groups/:group` |
| `audit.read` | admin | `GET /v1/audit/verify` and `/v1/audit/export`, only with access to every project |

`GET /v1/me` (any role) says who is calling and returns this table as `can`, for example
`{"role": "viewer", "can": {"environments.write": false, ...}}`. With `?project=<id or slug>`, `role` and `can` are
for that project, and `project` names it. The studio hides actions from it; the API still
checks every request.

Sign-in tokens need care with addresses: the issuer in tokens is the address browsers use
(`http://localhost:8080/realms/chainwright` in Compose), while the API fetches keys from inside the network
(`CW_OIDC_JWKS_URL=http://keycloak:8080/...`).

## Projects and environments (built in slice 1.5)

**Projects.** `POST /v1/projects` takes `slug` (lowercase letters, digits and dashes; it cannot change later),
`name` and `flowsPath` (the folder of flows; no `..` segments). Only all-projects tokens can create projects.
`PATCH` changes `name` and `flowsPath`. `DELETE` needs the Owner role and removes the project with its
environments, runs and project-limited tokens; the audit log keeps its entries. A duplicate slug answers
`409 project_exists`. Project-limited tokens see only their project; others answer `404 project_not_found`.

**Environments** hold what an `--env-file` holds, as JSON, plus the names of the secrets the environment needs:

```bash
curl -X PUT 127.0.0.1:3000/v1/projects/payments/environments/staging -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{
    "env": {"baseUrl": "https://staging.example.com"},
    "data": {"msisdn": "254700000001"},
    "databases": {"core": {"host": "db.staging", "database": "core", "user": "qa", "passwordSecret": "core_db_password"}},
    "web": {"baseUrl": "https://portal.staging.example.com"},
    "secrets": ["login_pin"]
  }'
```

- `PUT` creates the environment (`201`) or replaces all of it (`200`); sections left out are removed.
  Names use letters, digits, `.`, `_` and `-`, up to 63 characters.
- The `databases`, `web`, `ussd` and `sms` sections are checked exactly as `cw run --env-file` checks them
  (`400 invalid_environment`). They are stored as written; defaults are applied when a run reads them.
- Responses list `secrets`: the names in `secrets` plus every `passwordSecret` and the `sms.tokenSecret`. Values are never stored.
- **Secret values are refused** with `400 secret_value`. `details.issues` names each field, and the message
  says what to do, for example: *env.loginPin looks like a secret value. Remove the value, store it as a secret
  (CW_SECRET_LOGIN_PIN when running locally), add "login_pin" to secrets, and use ${secrets.login_pin} in your
  flows.* The value itself is never repeated in the answer. Refused:
  - a non-empty value under a key whose last word is a secret word: `password`, `passwd`, `passcode`, `pwd`,
    `secret`, `token`, `pin`, `otp`, `credential(s)`, `cookie`, `authorization`, `apiKey`, `privateKey`,
    `accessKey`. So `dbPassword` and `x-api-key` are refused, while `tokenUrl`, `pinLength` and `secretName`
    are fine;
  - values shaped like credentials under any key: private keys, Chainwright, AWS, Anthropic, GitHub and Slack
    tokens, JSON Web Tokens, and URLs with a password in them;
  - `password` in a database entry (use `passwordSecret`);
  - `${secrets.name}` as a value: environment values are not filled in from secrets, so use the reference
    directly in flows.
- Creating, replacing and deleting environments is written to the audit log with the section and secret names,
  never the values.

## Data sets (built in slice 11.3b, [ADR 0047](../adr/0047-test-data-manager.md))

**Data sets** are named lists of rows that flows use with `data: { set: name }`, kept per project so teams can
change test data without changing flow files. `PUT` takes the rows, or a file's text with its format:

```bash
curl -X PUT 127.0.0.1:3000/v1/projects/payments/data-sets/agents -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{
    "format": "csv",
    "content": "_label,agent,pin\nAgent 7,40211,secret:agent_07_pin\nAgent 8,40212,secret:agent_08_pin\n"
  }'
# or: -d '{"rows": [{"_label": "Agent 7", "agent": "40211", "pin": "secret:agent_07_pin"}]}'
```

- `PUT` creates the data set (`201`) or replaces all of its rows (`200`). Names are lower-case letters, digits,
  `-` and `_` (at most 64). `format` is `csv` (a header row), `yaml` or `json` (one list of rows), read exactly
  as `cw run` reads data set files. Cells are text, numbers, `true`/`false` or empty; at most 10,000 rows and
  1 MB. Anything else answers `400 invalid_request` with `details.issues`.
- **Secret values are refused** with `400 secret_value`, as in environments: a value in a column whose name
  ends in a secret word (`pin`, `password`, `token`, ...). Write `secret:<name>` in the cell instead; responses
  list those names in `secrets`.
- Answers carry `name`, `rowCount`, `columns`, `secrets`, `hash` (sha256 of the rows) and timestamps; `GET` of
  one data set adds `rows`. Viewers read; Authors change (`dataSets.write`). Creating, replacing and deleting is
  audited (`data_set.create`, `data_set.update`, `data_set.delete`) with the row count, columns, hash and secret
  names.
- **Runs.** When a run starts (from the API, the studio, an MCP client, a schedule or a pull request check), each
  flow with `data: { set }` gets a copy of the data set's rows, in-process and in the Temporal snapshot alike, and
  the run records `selection.dataSets` (`{ "agents": "<hash>" }`). Changing or deleting the data set later never
  changes a run already started. `row` picks one row, as for dataset files. A data set that does not exist
  makes only that flow unable to run, with a message saying how to upload it.
- Secret references in the copied rows join the secrets the run reads (see Secrets below), and their values are
  masked like every secret.
- **Pools.** A flow with `data: { pool: name }` gets every row of the data set when the run starts (the hash is
  recorded the same way), and each of its `take` runs leases one row in `pool_leases` before its first step
  (`PostgresPoolLeaser` in `packages/runs`). A lease is exclusive per project, pool and row key, across runs, API
  instances and workers: `tryLease` inserts it, or takes over a lease whose `expires_at` has passed, in one
  statement. Leases last 5 minutes and are renewed every minute while the flow runs; they are deleted after
  teardown. A run with no free row looks again every second, up to the flow's `wait`, then fails without running a
  step, its message naming the pool and the flow files and runs holding its rows. At startup, the in-process API
  frees the leases of runs it marks as interrupted. The run summary's rows carry `lease: { pool, key }` (or
  `error` for a run that got no row); `row` is refused for pool flows (`400`).
- The data set list carries `leased` (rows held now) for each data set. `GET .../data-sets/:name/leases` lists the
  leases of the pool, oldest first, including expired ones not yet taken over. `DELETE .../leases/:leaseId` frees
  one at once (404 when it is already gone): another run may then take the row even while the run that held it is
  still going, so it is meant for stuck runs. The holding run carries on; its renewals and its own release then
  find nothing.
- Runs through Temporal and schedules lease in the same table (build plan 11.4c). The snapshot holds `take` flow
  runs per pool flow, each with the pool's rows and no row yet; the `flowRun` workflow leases a row in an activity
  before the first step, stores it on the flow run, renews the lease every minute from a workflow timer and
  releases it after teardown. While no row is free it waits on a durable timer that looks again every 15 seconds,
  so waiting holds no worker; after `wait` the flow run fails the same way as in-process. `finishRun` frees any
  lease the run still holds. See [the engine](engine.md).

## Flow sources (built in slice 1.6)

A project's flows are a folder on the API's machine, `flowsPath` inside `CW_FLOWS_ROOT`, unless the project is
linked to a GitHub repository ([below](#flows-from-github-built-in-slice-52)).
The orchestrator reads the same folder when a schedule fires, so give it the same `CW_FLOWS_ROOT`.
In Compose, `CW_FLOWS_ROOT` is `/flows`, a read-only mount of `CW_FLOWS_DIR` (default: the repository's
`examples` folder), so a project with `"flowsPath": "flows"` lists the example flows.

`GET /v1/projects/:projectId/flows` returns `{ "flows": [...] }` with the same entries, in the same order, as
`cw list . --json` run inside the project's folder: `file`, `id`, `name`, `tags`, `channels`, `steps`, `rows` and
`issues`, or `file`, `invalid` and `issues` for a file that cannot run. Optional query parameters work like the
CLI options: `?tags=smoke,payments` (repeat `tags` to require several groups) and `?excludeTags=slow`.

- `flowsPath` must be relative: absolute paths and `..` segments are refused when the project is saved.
- A folder that does not exist answers `409 flows_folder_not_found`; a path that leads outside
  `CW_FLOWS_ROOT` (for example through a symbolic link) answers `409 flows_path_outside_root`.
- Datasets outside `CW_FLOWS_ROOT` are refused, so a flow cannot make the API read other files.
- A folder with no flow files answers `200` with an empty list.

`GET /v1/projects/:projectId/flows/source?file=payments/cash-out.flow.yaml` (built in slice 4.3) returns one flow
file for the studio's flow view: `file`, `content` (the text as it is on disk), `listing` (the same entry as in the
list, with its issues and their line numbers), `description`, `requirement`, and `outline`: each setup, main and
teardown step with its `id`, `name`, `channel`, `intent` and the `line` where it starts. Any role can read it.

- `file` is a path inside the project folder, as the list gives it. Absolute paths and drive letters answer
  `400 invalid_request`, and so does a file that does not end in `.flow.yaml` (or `.flow.yml`).
- A file that does not exist, or a path that leads outside the project folder (with `..` or a symbolic link),
  answers `404 flow_not_found`, so the API never says what exists elsewhere on its machine.
- Files over 1 MB answer `413 flow_too_large`.
- The answer includes `hash`, the SHA-256 of `content`; send it back when saving.

`POST /v1/projects/:projectId/flows/validate` (built in slice 10.2, [ADR 0046](../adr/0046-mcp-server.md)) checks a
draft without saving it. Body: `file` (where it would be saved, so datasets next to it are found) and `content`. It
answers `200` with `file`, `valid` (no errors; warnings are allowed, as when saving), `errors`, `warnings`, `listing`
(the list entry, with every issue and its line) and `outline`, as `GET .../flows/source` gives them. Problems in the
flow are the answer, not an error. Any role can check. A `file` that is not a flow file path answers
`400 invalid_request`, and text over 1 MB `413 flow_too_large`. The MCP server's `validate_flow` tool uses it.

### Flows from GitHub (built in slice 5.2)

A project can take its flows from a GitHub repository instead of `flowsPath` ([ADR 0030](../adr/0030-flows-from-github.md)).
The API signs in as the Chainwright GitHub App (`CW_GITHUB_APP_ID`, `CW_GITHUB_APP_PRIVATE_KEY_FILE`), which the
repository's owner installs on the repositories Chainwright may read.

- `PUT /v1/projects/:projectId/repository` (Admin) with `{ "owner": "acme", "repo": "payments-tests", "branch": "main",
  "path": "flows" }` links it. `branch` defaults to the repository's default branch and `path` (the flows folder in
  the repository) to its top. The API pulls the branch and checks the folder exists before it saves anything, and
  answers the link: `provider`, `owner`, `repo`, `branch`, `path`, `commit` (the commit the flows come from),
  `syncedAt` and `syncError`. Linking again changes the branch or folder; the project's `repository` field shows the
  same object (null when not linked).
- `POST .../repository/sync` (Runner) pulls now. The API also pulls every `CW_GIT_SYNC_SECONDS` (default 300).
  A failed pull keeps the flows of the last good commit and records why in `syncError`.
- `DELETE .../repository` (Admin) unlinks: the flows come from `flowsPath` again and the checkouts are removed.
- Each pulled commit is checked out whole into its own folder in `CW_REPOS_DIR` before the project moves to it, so
  listings and runs never see a half-updated folder. Symbolic links in the repository are written as plain files.
  Listings, the flow view, runs and schedules all read the commit in `repository.commit`; the orchestrator needs
  the same `CW_REPOS_DIR`.
- Saving a flow of a linked project makes a pull request instead of writing the checkout ([below](#saves-as-pull-requests-built-in-slice-53)).
- Pull requests into the branch can run the project's tests and report a commit status ([below](#pull-request-checks-built-in-slice-54)).

### Flows from GitLab (built in slice 24.2b)

A project can also take its flows from a GitLab repository, on gitlab.com or a self-managed GitLab
([ADR 0073](../adr/0073-gitlab-connector.md)). The API signs in with one access token (`CW_GITLAB_TOKEN_FILE`, `api`
scope), and everything above works the same through the Git host interface ([ADR 0072](../adr/0072-git-host-interface.md)):

- `PUT /v1/projects/:projectId/repository` with `"provider": "gitlab"` links a GitLab project: `owner` is its group,
  with subgroups (`"acme/qa"`), and `repo` its name. `provider` defaults to `github`, where `owner` cannot have
  subgroups (`400`). The API finds the project's numeric id and keeps it, so a project that is renamed or moved keeps
  working; a project the token cannot read answers `409 repository_not_found`, and an API without GitLab settings
  `409 gitlab_not_configured`. The link answers `"provider": "gitlab"`.
- Saves become merge requests on the person's own branch, labelled as on GitHub; a file changed on GitLab meanwhile
  is refused with `409 flow_changed`.
- `POST /v1/webhooks/gitlab` takes GitLab's webhook. It needs no token: the `X-Gitlab-Token` header must be
  `CW_GITLAB_WEBHOOK_SECRET` (`401 webhook_refused`; without a secret `503 webhooks_not_configured`). A
  `Merge Request Hook` into the project's branch that opens, reopens or adds commits to a merge request runs the
  checks (created by `gitlab:<author>`), reported as pipeline statuses named `chainwright/<project slug>`: `pending`,
  then `success` or `failed` (GitLab has no `error`). Other updates and merge requests from forks are ignored with a
  reason. A `Push Hook` to the project's branch pulls it.

### Flows from Bitbucket (built in slice 24.3b)

A project can also take its flows from a Bitbucket Cloud repository ([ADR 0074](../adr/0074-bitbucket-connector.md)).
The API signs in with one access token (`CW_BITBUCKET_TOKEN_FILE`: a repository, project or workspace access token with
the repository write and pull request write scopes), through the same Git host interface:

- `PUT /v1/projects/:projectId/repository` with `"provider": "bitbucket"` links a repository: `owner` is its workspace
  and `repo` its slug (no subgroups, `400`). The API keeps the repository's UUID, so a renamed repository keeps working;
  a repository the token cannot read answers `409 repository_not_found`, and an API without Bitbucket settings
  `409 bitbucket_not_configured`. The link answers `"provider": "bitbucket"`.
- Saves become pull requests on the person's own branch. Bitbucket has no pull request labels, so the labels are the
  last line of the description (`Labels: chainwright, ai-authored`); a file changed on Bitbucket meanwhile is refused
  with `409 flow_changed`.
- `POST /v1/webhooks/bitbucket` takes Bitbucket's webhook. It needs no token: `X-Hub-Signature` must be the HMAC-SHA256
  of the body with `CW_BITBUCKET_WEBHOOK_SECRET` (`401 webhook_refused`; without a secret `503 webhooks_not_configured`).
  `pullrequest:created` and `pullrequest:updated` into the project's branch run the checks (created by
  `bitbucket:<author>`). Bitbucket names the commit by a 12-character short hash, so the API first finds the full commit
  (a commit that is gone reports an error status). Bitbucket sends `updated` for a new title too; a pull request's commit
  runs only once, so that starts nothing. Results are build statuses keyed `chainwright/<project slug>`: `INPROGRESS`,
  then `SUCCESSFUL` or `FAILED` (a run that could not finish is `FAILED` too). Other `pullrequest:*` events and pull
  requests from forks are ignored with a reason; `repo:push` to the project's branch pulls it.

### Flows from Azure Repos (built in slice 24.3e)

A project can also take its flows from an Azure Repos repository ([ADR 0075](../adr/0075-azure-repos-connector.md)),
on Azure DevOps Services or Azure DevOps Server 2022 or later.

The API signs in with one personal access token (`CW_AZURE_DEVOPS_TOKEN_FILE`, with the Code (read and write) and Code
(status) scopes). It works in one organization or collection (`CW_AZURE_DEVOPS_URL`), through the same Git host
interface:

- **Linking.** `PUT /v1/projects/:projectId/repository` with `"provider": "azure-repos"` links a repository.
  - `owner` is its Azure DevOps project and `repo` its name. Both may contain spaces (up to 64 characters), but
    subgroups are refused with `400`.
  - The API keeps the repository's id, so renaming the repository or the project does not break the link.
  - A repository the token cannot read answers `409 repository_not_found`. An API without Azure DevOps settings answers
    `409 azure_repos_not_configured`.
  - The link answers `"provider": "azure-repos"`.
- **Saves** become pull requests on the person's own branch, tagged `chainwright` (and `ai-authored`). A file changed in
  Azure DevOps meanwhile is refused with `409 flow_changed`.
- **Service hooks.** `POST /v1/webhooks/azure-repos` takes Azure DevOps' Web Hooks service hook.
  - It needs no API token: the password of its basic authentication must be `CW_AZURE_DEVOPS_WEBHOOK_SECRET`, with any
    user name (`401 webhook_refused`; without a secret `503 webhooks_not_configured`).
  - The event is the body's `eventType`, and the body's `id` is the delivery.
  - `git.pullrequest.created` and `git.pullrequest.updated` into the project's branch run the checks, created by
    `azure-repos:<display name>`. Azure DevOps sends `updated` for other changes too; a pull request's commit runs only
    once, so those start nothing.
  - Results are statuses named `chainwright/<project slug>` (genre `chainwright`), set on the commit and on the open
    pull request: `pending`, then `succeeded`, `failed` or `error`. A branch policy can require the pull request's.
  - Completed or abandoned pull requests, other `git.pullrequest.*` events and pull requests from forks are ignored with
    a reason. `git.push` to the project's branch pulls it.

| Answer | When |
|---|---|
| `409 github_not_configured` | The API has no GitHub App settings |
| `409 app_not_installed` | The app is not installed on the repository (or it does not exist) |
| `409 branch_not_found`, `409 repository_path_not_found` | The branch, or the folder at that commit, does not exist |
| `409 app_auth` | GitHub refused the app's sign-in or access (wrong id or key, or missing permission) |
| `409 repository_not_synced`, `409 checkout_missing`, `409 no_repos_dir` | Flows of a linked project cannot be read on this service; the message says what to do |
| `502 github_unreachable`, `502 fetch_failed` | GitHub or the pull failed; try again |
| `404 no_repository` | The project is not linked |

Linking and unlinking are written to the audit log (`project.repository.link`, `project.repository.unlink`).

#### Saves as pull requests (built in slice 5.3)

`PUT .../flows/source` on a linked project never writes the checkout ([ADR 0031](../adr/0031-studio-saves-as-pull-requests.md)).
The first save of a file by a person creates the branch `chainwright/<person>/<file>-<4 hex>` from the project
branch's head on GitHub, commits the file and opens a pull request labelled `chainwright` (`201`). While that pull
request is open, the same person's later saves of the file add commits to it (`200`); after it is merged or
closed, the next save opens a new one. The answer is `file`, `content`, `hash`, `commit` and `pullRequest`
(`number`, `url`, `branch`, `base`, `opened`, `labels`).

- `hash` is the version the editor loaded: the file in the caller's open pull request, which
  `GET .../flows/source?file=…&version=mine` returns with `pullRequest` (null when they have none), or else the
  file at the branch head on GitHub. A different version answers `409 flow_changed`; `null` for a file that exists
  answers `409 flow_exists`.
- An optional `ai: { "model": "…", "steps": ["withdraw", …] }` names the steps the AI Author wrote; the pull
  request gets the label `ai-authored`, and the commit message and description name them.
- The flow must be valid, as for folder projects (`400 invalid_flow`). GitHub failures answer as when linking.
- Audit log: `flow.pull_request`, with the branch, pull request, commit and any AI steps. The `flow_drafts` table
  remembers each person's open pull request per file.

#### Pull request checks (built in slice 5.4)

A pull request into a linked project's branch can run chosen tests from its own commit and report the result on the
pull request as a commit status ([ADR 0032](../adr/0032-pull-request-checks.md)).

- `PUT .../repository/checks` (Admin) with `{ "paths": ["smoke"], "tags": [], "excludeTags": [], "environment": "staging",
  "failFast": false, "parallelFlows": 1 }` chooses what runs; every field is optional (`paths` defaults to the whole flows folder,
  `environment` to none, `parallelFlows` to 1). It is checked like a schedule: an unknown environment answers `404 environment_not_found`
  and a selection that matches no flows `400`. The repository answer shows it as `checks` (null when off).
  `DELETE .../repository/checks` turns checks off; unlinking does too. Audit log: `project.repository.checks`,
  `project.repository.checks.off`.
- `POST /v1/webhooks/github` takes the GitHub App's webhook. It needs no token: the `X-Hub-Signature-256` signature
  must match `CW_GITHUB_WEBHOOK_SECRET` (`401 webhook_refused`), the body must be JSON (`400 webhook_invalid`), and
  without a secret the API answers `503 webhooks_not_configured`. It answers `202` at once with `event`,
  `deliveryId` and, for each project linked to the repository, `action` (`run`, `pull` or `ignore`) and a `reason`
  when ignored. It is the GitHub route of the per-host webhook routes (`POST /v1/webhooks/<host>`, ADR 0072): the
  route reads the event through the host's `GitHost` (`readEvent`), so pushes, pull requests, pings and other events
  are handled the same way for every host.
- `pull_request` events that open, reopen or add commits to a pull request into the project's branch run the
  checks: the API fetches the head commit, checks it out into its own folder and starts a run with
  `trigger: "pull_request"`, created by `github:<author>`, and the run's `pullRequest` (`provider`, `repository`,
  `number`, `title`, `url`, `commit`, `author`; `provider` is `github`, `gitlab`, `bitbucket` or `azure-repos`, and `github` for runs from before
  slice 24.2c). Pull requests from forks, into other branches, closed ones and other actions
  are ignored. A delivery repeated for the same pull request and commit starts no second run.
- The commit status is named `chainwright/<project slug>`: `pending` ("Running 3 tests with staging.") when the
  run starts, then `success`, `failure` (failed or incomplete) or `error` (could not start, cancelled or could not
  finish), linking to the run in the studio when `CW_STUDIO_URL` is set. Statuses are delivered by the outbox
  (the host's connector, `github`, operation `commit_status`), the result only after the pending status. The run
  stores which host and repository access the status goes to.
- `push` events to a project's branch pull it at once.

### Jira defects (built in slice 5.5)

A project can file its failing tests as Jira issues ([ADR 0033](../adr/0033-jira-defects.md)).

- `PUT /v1/projects/:projectId/jira` (Admin) with `{ "site": "https://acme.atlassian.net", "projectKey": "PAY",
  "email": "qa-bot@acme.example", "issueType": "Bug", "tokenSecret": "jira_api_token", "labels": ["regression"] }`
  links it. `issueType` defaults to `Bug` and `tokenSecret` to `jira_api_token`: the name of the secret in
  `CW_SECRETS_DIR` that holds the account's API token. The API reads the token and asks Jira for the account, the
  project and its issue types before it saves; it answers `409 jira_token_missing`, `jira_auth`,
  `jira_permission`, `jira_project_not_found` or `jira_issue_type` with what to fix, `502 jira_unreachable` when
  Jira cannot be reached, and `400` for a site that is not `https://`. The answer (and `GET`) is the link with
  `since`, the time from which failed runs are filed. Plain `http://` sites are refused except `localhost` and hosts
  in `CW_JIRA_HTTP_HOSTS` (Compose: `demo-jira`, the demo's stand-in, [ADR 0042](../adr/0042-demo-jira-stand-in.md)). `DELETE` unlinks; issues already filed stay in Jira. Audit log:
  `project.jira.link`, `project.jira.unlink`.
- When a run of a linked project ends `failed`, each failing test (and each file that could not run) is queued in
  the outbox as a `jira` `defect`, keyed `defect:<run id>:<test>`, once the run is triaged or 60 seconds after it
  finished (`TRIAGE_WAIT_MS`), whichever comes first. The connector comments on the open issue labelled
  for that test, or creates one with the summary *<test> fails at "<step>"*, the cause, the triage when the
  failure was classified (category, confidence, rule or model, summary and next step; slice 12.5c), the failed
  checks, the environment, who started the run and a link to it in the studio (`CW_STUDIO_URL`).
- `GET /v1/runs/:runId` answers `defects`: `test`, `state` (`filing`, `filed` or `failed`), `issueKey`, `url`,
  `commented` (added to an open issue) and `error` (why it is not filed yet).

### TestRail results (built in slice 15.2, [ADR 0053](../adr/0053-testrail-results.md))

A project can send each finished run's results to TestRail ([guide](../guides/testrail.md)).

- `PUT /v1/projects/:projectId/testrail` (Admin) with `{ "site", "email", "projectId", "suiteId"?, "keySecret"?, "cases"? }`
  links a TestRail project. The API key is read from the secret `keySecret` (default `testrail_api_key`;
  `409 testrail_key_missing` when it is not set); the account, the project and the suite are checked with TestRail
  first (`409 testrail_auth`, `testrail_not_found`, `testrail_suite` when a project with several suites has no
  `suiteId` or the suite is another project's; `502` when TestRail cannot be reached). `cases` maps flow files or
  flow ids to cases (`"C12"` or `12`; `400` for anything else). The answer (and `GET`) adds `since`, the first link,
  from which finished runs are sent. `DELETE` unlinks (`404 no_testrail` when not linked). Stored in
  `projects.testrail` (migration `0019_testrail`). Audit log: `project.testrail.link`, `project.testrail.unlink`.
- `TestRailReporter` looks at runs that finished `passed`, `failed` or `incomplete` with no `testrail_at` every poll
  interval. A test is sent when `cases` names its file or flow id, or its flow's `requirement` is `TestRail:C12`
  (or `C12`); the run summary keeps each flow's `requirement` for this. A run with mapped tests gets one outbox entry,
  `testrail` `results`, keyed `testrail:<run id>`, with a result per mapped test (status, duration, failing step and
  cause, data rows passed) and the run's studio link (`CW_STUDIO_URL`). Then the run gets `testrail_at`, sent or not.
- `GET /v1/runs/:runId` answers `testRail`: `state` (`sending`, `sent` or `failed`), `testRunId`, `url`, `results`
  and `error`; null when nothing was sent.

### Zephyr Scale results (built in slice 15.3, [ADR 0054](../adr/0054-zephyr-scale-results.md))

The same as for TestRail, for Zephyr Scale ([guide](../guides/zephyr.md)).

- `PUT /v1/projects/:projectId/zephyr` (Admin) with `{ "projectKey", "jiraSite"?, "apiUrl"?, "tokenSecret"?, "cases"? }`
  links a Jira project in Zephyr Scale. The token is read from the secret `tokenSecret` (default `zephyr_api_token`;
  `409 zephyr_token_missing`) and checked against the project (`409 zephyr_auth`, `zephyr_not_found`; `502` when
  Zephyr Scale cannot be reached). `apiUrl` defaults to the US region's API. `cases` maps flow files or ids to test
  cases (`PAY-T12`; `400` for anything else). `DELETE` unlinks (`404 no_zephyr`). Stored in `projects.zephyr`
  (migration `0020_zephyr`). Audit log: `project.zephyr.link`, `project.zephyr.unlink`.
- `ZephyrReporter` works like `TestRailReporter`, with `runs.zephyr_at`: a test is sent when `cases` names it or its
  flow's `requirement` is `Zephyr:PAY-T12` (or `PAY-T12`), as one outbox entry per run, `zephyr` `results`, keyed
  `zephyr:<run id>`.
- `GET /v1/runs/:runId` answers `zephyr`: `state`, `cycleKey`, `url` (the cycle in Jira, when `jiraSite` is set),
  `results` and `error`; null when nothing was sent.

### Xray results (built in slice 15.3b, [ADR 0055](../adr/0055-xray-results.md))

The same as for Zephyr Scale, for Xray ([guide](../guides/xray.md)).

- `PUT /v1/projects/:projectId/xray` (Admin) with `{ "projectKey", "jiraSite"?, "apiUrl"?, "clientIdSecret"?,
  "clientSecretSecret"?, "cases"? }` links a Jira project in Xray. The API key is read from the two secrets (default
  `xray_client_id` and `xray_client_secret`; `409 xray_key_missing`), signed in with and checked against the project
  (`409 xray_auth`, `xray_not_found`; `502` when Xray cannot be reached). `apiUrl` defaults to Xray's global API.
  `cases` maps flow files or ids to Xray tests (`PAY-12`; `400` for anything else). `DELETE` unlinks
  (`404 no_xray`). Stored in `projects.xray` (migration `0021_xray`). Audit log: `project.xray.link`,
  `project.xray.unlink`.
- `XrayReporter` works like `ZephyrReporter`, with `runs.xray_at`: a test is sent when `cases` names it or its flow's
  `requirement` is `Xray:PAY-12` (a bare `PAY-12` is not taken), as one outbox entry per run, `xray` `results`, keyed
  `xray:<run id>`.
- `GET /v1/runs/:runId` answers `xray`: `state`, `executionKey`, `url` (the test execution in Jira, when `jiraSite` is
  set), `results` and `error`; null when nothing was sent.

### Notifications (built in slice 14.1, [ADR 0051](../adr/0051-run-notifications.md))

A project can post its finished runs to chat channels ([guide](../guides/notifications.md)).

- `PUT /v1/projects/:projectId/notifications` (Admin) with `{ "channels": [...], "rules": [...] }` sets them. A
  channel is `{ "name": "alerts", "type": "slack" }` (an incoming webhook whose URL is in the secret
  `webhookSecret`, default `slack_webhook_url`) or `{ "name", "type": "slack", "tokenSecret", "channel": "#payments" }`
  (a bot token), or `{ "name": "qa-team", "type": "teams" }` (a Teams workflow webhook whose URL is in
  `webhookSecret`, default `teams_webhook_url`; slice 14.2). A rule is `{ "channel", "when": "failure" | "recovery" | "every_run", "environments": [...] }`.
  Channel names are unique and rules must name one (`400` otherwise); every named secret must be set
  (`409 notification_secret_missing`). Nothing is sent to Slack when saving. The answer (and `GET`) adds `since`,
  the first save, from which finished runs are posted. `DELETE` removes them (`404 no_notifications` when there are
  none). Stored in `projects.notifications` (migration `0018_notifications`). Audit log:
  `project.notifications.set`, `project.notifications.remove`.
- `RunNotifier` looks at finished runs with no `notified_at` every poll interval. A rule matches on `failure`
  (status `failed` or `error`), `recovery` (status `passed` when the last `passed`, `failed` or `error` run of the
  same paths, tags, excluded tags and row in the same environment failed) or `every_run`, within its
  `environments` if it has any. Each matched channel gets one outbox entry, `notify` for its connector (`slack` or `teams`), keyed
  `notify:<run id>:<channel>`, with a `RunNotice` (counts, up to five failing tests, environment, who started it,
  duration and the run's studio link from `CW_STUDIO_URL`). Then the run gets `notified_at`, matched or not.
- `POST /v1/projects/:projectId/notifications/test` (Admin, slice 14.3) with `{ "channel": "alerts" }` posts a test
  notice (event `test`, "a test message from Chainwright", sent by the caller) to that channel straight away, not
  through the outbox: `200 { channel, sent: true }`, `404 channel_not_found`, `409 notification_secret_missing` or
  `notification_refused`, `502 notification_unreachable`. Audit log: `project.notifications.test`.

### Triage of failed runs (built in slice 12.5, [ADR 0048](../adr/0048-self-healing-and-triage.md))

`RunTriager` in the API looks for finished runs with no `triaged_at`, whichever executor ran them, every poll
interval (`checksPollMs`, 2 seconds by default). For each failing test of a failed run (its first failing step,
as for Jira defects) it reads the step's message, checks, evidence and heal result, and the test's last 20 results
in the same project and environment, and applies the rules in order:

| Rule | Category | When |
|---|---|---|
| `unreachable` | `environment` | The message shows the connection failed: refused, reset, timed out, DNS, TLS or certificate errors (`ECONNREFUSED`, `ENOTFOUND`, `net::ERR_CONNECTION_REFUSED`, ...) |
| `gateway_status` | `environment` | The system answered 502, 503 or 504 (a `status` check or the response evidence) |
| `heal_candidate` | `test_needs_update` | Healing found the element a missing target most likely is now |
| `flaky_history` | `flaky` | The test failed at the same step in an earlier result and passed in a later one |

A rule's answer has confidence 0.9. A failure no rule fits goes to the model (slice 12.5b) when the API has
`CW_GATEWAY_URL`: a call to the gateway's `triage` task for the run's project, so its route, redaction, budgets and
audit log apply. It sends the step (channel, status, message, failed checks, the heal result), its evidence as text
excerpts (no screenshots), the test's last 20 results with their messages, and hints from them, and asks for JSON
matching `TRIAGE_SCHEMA` (category, confidence, summary, up to five evidence points, next step). Failures with the
same step and message share one call, at most 10 calls per run, each given 60 seconds. A failure the model is not
asked about, or cannot answer (the gateway is down, the budget is used up, the answer does not fit), is stored as
not classified (`category` null, `source` `none`) with a summary saying why. One `run_triage` row is written per failing test, and the run gets
`triaged_at`, also when nothing failed. `GET /v1/runs/:runId` answers `triage`: null until then, else per failing test
`test`, `stepId`, `category`, `confidence`, `summary`, `evidence`, `nextStep`, `source` and `rule`. Triage never
changes a run's status, summary or exit code.

### Copying runs to ClickHouse (built in slice 21.1, [ADR 0064](../adr/0064-run-results-in-clickhouse.md))

With `CW_CLICKHOUSE_HOST` set, `RunCopier` in the API looks for finished runs with no `trends_at`, whichever executor
ran them, every poll interval, oldest first, 50 at a time. Each run becomes rows in four ClickHouse tables, created
at the first copy (`CREATE TABLE IF NOT EXISTS`, in `CW_CLICKHOUSE_DATABASE`):

| Table | One row per | Columns besides the run's `run_id`, `project_id`, `project`, `environment`, `commit`, `finished_at` and `copied_at` |
|---|---|---|
| `runs` | finished run | `trigger`, `status`, `queued_at`, `started_at`, `duration_ms`, `tests`, `steps`, `failed_steps` (no `finished_at` repeat) |
| `tests` | test (flow file, else flow id) and data row | `test`, `flow_id`, `row_number` (0 without rows), `row_label`, `status` (`failed`, `error`, `passed` or `skipped`, from its steps), `steps`, `duration_ms` |
| `steps` | step | `test`, `flow_id`, `row_number`, `step_id`, `position`, `phase`, `channel`, `status`, `attempts`, `duration_ms` |
| `load_slices` | 5-second slice of a `perf` step | `test`, `step_id`, `position`, `at`, `requests`, `failed`, `throughput`, `p50`, `p95`, `max` |

No messages, outputs or evidence are copied. The tables are `ReplacingMergeTree(copied_at)`, so a run copied again
replaces its rows; read them with `FINAL`. The run row is written last, so a run in `runs` has all its other rows.
The run then gets `trends_at`. When ClickHouse cannot be reached or cannot take the rows, the sweep stops, logs
once, and tries again later, waiting twice as long each time up to five minutes; runs wait in Postgres meanwhile.
Only when ClickHouse refuses a run's rows themselves (400 or 413) is the run counted in `trends_failures`; after 5 it
gets `trends_at` and is left out. Runs that finished before ClickHouse was set up are copied too. Clearing
`trends_at` copies a run again.

A run records `commit` when it starts: the pull request's commit for a pull request check, else the commit a linked
project was last pulled at (null for projects reading a plain folder).

### Trends and flakiness (built in slice 21.2, [ADR 0064](../adr/0064-run-results-in-clickhouse.md))

`GET .../trends` and `GET .../trends/steps` read the copied runs from ClickHouse with `FINAL`, so a run copied twice
counts once. Values from the request reach ClickHouse as query parameters (`{name:Type}`), never in the SQL text.

- **Results** are one per run and data row; skipped ones are left out, and an error counts as not passing.
  `passRate` is passed / results. Durations are the median and 95th percentile in milliseconds, overall and per day
  (UTC, days with results only).
- **Flaky** means the test passed and failed on the same commit: `score` is the share of its commits run more than
  once whose results were mixed (`basis: commit`), and `commits` lists those, newest first. Runs with no commit
  (projects reading a plain folder) use the order of results instead (`basis: sequence`): a result unlike both the
  one before and the one after it is a flip, `score` is flips / (results - 2), and two or more flips make it flaky; a
  change that stays (a regression) is not a flip. Each data row is judged on its own and the flakiest decides, so a
  row that always fails next to one that always passes is not flaky. Fewer than three results without commits give
  `basis: null`.
- Each test has `recent`, its newest results (up to ten, newest first) with their runs, and `last`, the newest.
- Tests come back flaky first, then by pass rate, lowest first, with the environments that have results in the
  window. Without `CW_CLICKHOUSE_HOST` both answer 503 with how to set it up; before the first copy, no tests.

### Saving flows and the AI Author (built in slice 4.5, [ADR 0027](../adr/0027-studio-edits-flow-files.md))

`PUT /v1/projects/:projectId/flows/source` (Author role) saves a flow file from the studio's editor. Body: `file`
(a path inside the project folder ending in `.flow.yaml`), `content`, and `hash`: the hash the file had when it was
loaded, or `null` to create a new file. It answers `201` (created) or `200` with the saved file, as
`GET .../flows/source` does.

- Only valid flows are saved; a step with only a plain-English `intent` is valid. Otherwise `400 invalid_flow`, with
  `details.issues` (field, message, line).
- `409 flow_changed`: the file changed (or was deleted) since it was loaded; nothing is overwritten.
  `409 flow_exists`: `hash` is null but the file exists. `409 flows_read_only`: the API cannot write to the folder.
- Paths outside the project folder (also through links) answer `404 flow_not_found`; folders inside it are created
  as needed. The file is written to a temporary file and renamed. Audit log: `flow.create` or `flow.update`.

`POST /v1/projects/:projectId/flows/author` (Author role) runs the AI Author on a draft through the LLM gateway and
answers `200` with `source` (the text with accepted steps written in), `changed`, `model` and `results` (per step:
`status` compiled, needs_info or failed, `questions`, `notes`, `confidence`, `yaml`, `errors`, `warnings`). Nothing
is saved. Body: `file` (where the draft is or will be, so datasets next to it are found), `content`, optional
`stepIds` (default: every step that only has an intent) and `environment` (its setting, secret and database
connection names are offered to the Author), and `explore` (slice 6.8b). The studio sends one step per request.

With `explore: true` the API runs the draft's earlier steps for real in its own process, in a fresh headless
browser, with `environment`'s settings, its first data row and the secret values it and the flow name (from
`CW_SECRETS_DIR`), so each web step is written against the page it starts on
([ADR 0039](../adr/0039-author-explorer.md), [ADR 0040](../adr/0040-studio-explores-in-the-api.md)). Each web
step's result gains `grounding` (which page it was written against, or why it had none). Cleanup steps are not
run. Audit log: `flow.explore`, with the file, environment and steps. At most two explorations run at a time per
API process.

**Recordings** (slice 17.2, [ADR 0060](../adr/0060-web-recorder.md)) also run a headless browser in the API process:
`RecordingSession` from the engine, with the recorder of `cw record`. It starts only on the environment's own site
(`record_other_site` otherwise), since the browser is inside the API's network; links it follows later are the
person's choice, as when exploring. Chromium sends pictures through its screencast as the page changes; the events
stream starts with the latest one. Typing is shown once per field in the stream. A recording is kept in memory, only
its starter sees it, one idle for 10 minutes or open for an hour closes, and stopping the API closes them all.
`finish` reads the file from the project folder (or takes `base`, the text the studio has), adds the step with
`recordedFlowText` from the flow schema (the same as `cw record`), and returns it with the file's `hash`; the studio
saves it like an edit, so the usual conflict check, audit entry and pull request apply.

- `400 invalid_flow`: the draft has errors. `400 author_request`: a step id that does not exist.
  `400 explore_needs_environment`: `explore` without `environment`.
- `429 explore_busy`: two explorations are already running on this API.
- `503 author_unavailable`: the API has no `CW_GATEWAY_URL`. `503 explore_unavailable`: the API has no browser
  (the `chainwright/api` image includes one).
- The calls count against the project's budget on the gateway (ADR 0023).

## Runs (built in slice 1.7)

```bash
curl -X POST 127.0.0.1:3000/v1/projects/examples/runs -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"paths": ["public-api-smoke.flow.yaml"], "environment": "public", "wait": true}'
```

`POST /v1/projects/:projectId/runs` takes (all optional):

| Field | Meaning, matching `cw run` |
|---|---|
| `paths` | Files or folders inside the project's flows folder (default: all of it); no absolute paths or `..` |
| `tags`, `excludeTags` | Lists like `--tags` and `--exclude-tags`: each `tags` entry is one group (`"smoke,payments"`); a flow must match every group |
| `environment` | Environment name; its `env`, `data`, `databases`, `web`, `ussd` and `sms` sections are used as with `--env-file` |
| `row` | Run only this dataset row (1-based), like `--row`. Needs a selection of exactly one flow with a dataset |
| `failFast` | Stop after the first failed flow; the rest are listed as not run |
| `seed` | The seed for generated values (`${gen.*}`), like `--seed`: 1 to 64 letters, digits, `-` and `_`. Default: a new one. Stored in the run's `selection` and shown in its `summary`, so starting a run with an earlier run's seed sends the same values ([ADR 0047](../adr/0047-test-data-manager.md)). Schedules and pull request checks always use a new seed |
| `parallelFlows` | Run up to this many flows at the same time (1 to 16), like `--parallel-flows`; default 1, one after another ([ADR 0036](../adr/0036-parallel-flows.md)). Stored in the run's `selection` |
| `heal` | `off`, `suggest` or `use`: what web actions do when their element is missing, over each environment's `web.heal` ([ADR 0048](../adr/0048-self-healing-and-triage.md)). With `use`, a step that works on the likely element passes, marked healed. Stored in the run's `selection` when given; the run's `summary.steps.healed` counts healed steps |
| `wait` | `true`: answer `200` with the finished run. Otherwise answer `202` at once and follow the run with `GET /v1/runs/:runId` |

- The selection is checked before a run is created. No matching flows (`no_flows_match`), a missing path
  (`path_not_found`), an unknown environment (`environment_not_found`) or a `row` that does not fit answer
  `400` or `404`, and nothing is stored.
- A run is always a suite, like `cw run` with several files: files that cannot run are listed in
  `summary.problems` and make the run `failed`.
- The run's `trigger` is `api`, or `mcp` when the request carries the header `X-Chainwright-Client: mcp`, as the
  MCP server sends ([ADR 0046](../adr/0046-mcp-server.md), slice 10.3). Other values of the header are ignored.
- **Where runs execute** is set by `CW_RUN_EXECUTOR` (built in slice 2.5), behind one `RunExecutor` interface:
  - `temporal` (the default in Docker Compose): the API stores a snapshot of the selected flows and rows
    (`run_flows`) and starts the `suiteRun` workflow, whose id is the run id. Orchestrator workers run one
    activity per step and store every result ([orchestrated runs](engine.md#orchestrated-runs)). Runs survive
    API and worker restarts. The API's own `CW_SECRETS_DIR` is not used; workers read their own.
  - `in-process` (the default outside Compose, and in most tests): the API runs the engine itself. A restart
    marks unfinished runs `error`.

  Both store each step in `run_steps` as soon as it finishes, so `GET /v1/runs/:runId` shows progress, and give
  the run the same status, `summary` (counts, flows, rows, problems, not run) and JUnit report. The run, event
  and secrets tests run against both.
- Results are masked by the engine before they are stored, and the summary and report are masked again.
- **Healing candidates** (built in slice 12.3, [ADR 0048](../adr/0048-self-healing-and-triage.md)): runs in both
  executors pass the engine a healer that reads the project's `element_fingerprints`. When a web action's element is
  missing, the step's `heal` in `GET /v1/runs/:runId` says which element it most likely is now (`candidate`: a
  `target` that finds only it, `description`, `score`, `evidence`), the `best` three elements, or a `reason` there is
  none. It is `null` for steps that did not look. It is stored in `run_steps.outputs`. The environment's `web.heal: off`
  turns it off.
- **Visual checks** ([ADR 0057](../adr/0057-screenshot-reviews.md)): a step whose screenshot check failed has
  `visual` in `GET /v1/runs/:runId` (`name`, `variant` (the browser), `outcome` `missing` or `changed`, and the
  `ratio` of changed pixels), so a client can find its review; `null` otherwise.
- **Evidence files** (built in slice 2.7, [ADR 0018](../adr/0018-evidence-storage.md)): screenshots and
  transcripts (except USSD sessions, `text/x-ussd-session`, which stay inline for the run page's conversation
  view, slice 8.4b, and web and mobile action logs, `text/x-action-log`, which stay inline for the run page's list
  of actions, slice 19.4b) are uploaded to S3-compatible storage when the step is stored, and the step's evidence keeps
  `artifact: { key, bytes }` instead of the content. `GET /v1/runs/:runId` adds `download: { url, expiresAt }`
  to each file: a signed link that opens that one file without a token until it expires
  (`CW_ARTIFACTS_LINK_SECONDS`, default 15 minutes). Links are made when the run is read and never stored.
  Without storage settings, screenshots are left out with a message saying how to turn storage on; an upload
  that fails leaves that file out with the reason, and the step result stands.
- **Run recordings** (built in slice 6.7b, [ADR 0038](../adr/0038-stored-run-recordings.md)): browser videos and
  Playwright traces (`web.video`, `web.trace`) belong to a flow run or data row, not a step. They are uploaded the
  same way and kept in `run_recordings`, one row per flow run or data row that kept any: by the in-process executor
  when the flow finishes, and by the orchestrator's `endRun` activity on the worker that holds the browser, which
  first reads whether the flow run passed (for `on-failure`). `GET /v1/runs/:runId` returns them as `recordings`
  (`file`, `flowId`, `row`, `rowLabel`, `evidence`) with download links. Without storage they are left out with a
  message.
- Run status `error` means Chainwright, not the system under test, stopped the run; `message` says why. When
  the API starts, runs still `queued` or `running` from before are marked `error` ("The API restarted while
  this run was in progress"). When the API stops normally, it waits for running flows to finish first.
- Secrets come from the secrets folder; see [Secrets](#secrets-built-in-slice-19).
- `GET /v1/projects/:projectId/runs?limit=20` lists runs newest first. When there are more, `next` is set;
  pass it as `?before=<next>` for the next page.
- `GET /v1/runs/:runId/junit` downloads the JUnit XML. A run that has not finished, or that ended in `error`,
  answers `409 report_not_ready`.
- `POST /v1/runs/:runId/cancel` (Runner, built in slice 2.6) answers `202` with the run at once. The running step
  stops (it ends in `error` with "The run was cancelled during this step"), the remaining steps are skipped,
  cleanup (teardown) steps still run, flows and rows not started yet are listed as not run, and the run ends
  `cancelled` with its summary and JUnit report. A step waiting between retries is cancelled at once. A
  finished run answers `409 run_finished`. Cancelling is written to the audit log (`run.cancel`).
  - In `temporal` mode any API instance can cancel any run (it cancels the workflow).
  - In `in-process` mode only the instance running the run can; another answers `409 run_not_reachable`.

## Live run events (built in slice 1.8)

`GET /v1/runs/:runId/events` is a server-sent event stream (`text/event-stream`). It sends every event of the
run so far, then each new one as it happens, and ends after `run:finished`:

```
id: 2
event: step:start
data: {"position":0,"file":"public-api-smoke.flow.yaml","flowId":"examples.public-api-smoke","row":null,"rowLabel":null,"phase":"steps","stepId":"create_post","label":"Create a post","channel":"api"}
```

| Event | `id` | `data` |
|---|---|---|
| `run:queued` | `0` | `runId`, `status`, `queuedAt` |
| `run:started` | `1` | `runId`, `status`, `startedAt` |
| `step:start` | `2 + 2 × position` | Where the step is: `position`, `file`, `flowId`, `row`, `rowLabel`, `phase`, `stepId`, `label`, `channel` |
| `step:end` | `3 + 2 × position` | The same, plus `status`, `attempts`, `durationMs`, `message`, `assertions`, `extracted` |
| `run:finished` | `2 + 2 × steps` | `runId`, `status`, `finishedAt`, `message`, `summary` |

- Ids come from the run itself, so a stream for a finished run, replayed from the database, has the same ids
  and data as the live one. Send `Last-Event-ID` to get only later events; event-stream clients do this when
  they reconnect (the stream asks them to wait 2 seconds first).
- Values are masked, as in stored results. Evidence is not streamed; read it with `GET /v1/runs/:runId`.
- A comment line is sent every 15 seconds so proxies keep the connection open.
- The stream needs the usual `Authorization` header. The browser's built-in `EventSource` cannot send headers,
  so use a fetch-based event-stream client.
- **Runs executing elsewhere** (Temporal workers, or another API instance) are followed through Postgres: every
  stored step and the final result send `NOTIFY chainwright_run_events`, and the API also checks every 2 seconds.
  The stream ends when the run finishes. Events come from stored rows here, so a step's `step:start` arrives
  together with its `step:end`. In-process runs stream `step:start` as the step begins, except while data rows or flows
  run at the same time (`parallelRows`, ADR 0034; `parallelFlows`, ADR 0036): then each step's `step:start` comes
  with its `step:end`.
- Positions follow the order steps finish, so ids only grow. Steps of rows or flows that run together interleave.

## Secrets (built in slice 1.9)

Secret values never go through the API or the database. The process that runs flows reads them from the provider
`CW_SECRETS_PROVIDER` picks ([Secrets for flows](../operations/secrets.md)): the folder in `CW_SECRETS_DIR` (the
default when it is set), HashiCorp Vault (build plan 23.1a) or AWS Secrets Manager (23.1b). In the folder, each secret is one file named after it,
holding only the value. In Compose that folder is `deploy/compose/secrets/`, mounted read-only at
`/run/chainwright/secrets`:

```bash
printf '%s' '4321' > deploy/compose/secrets/login_pin   # used by ${secrets.login_pin}
```

- A run reads only the secrets it needs: the names its environment lists (`secrets` and every
  `passwordSecret`), every `${secrets.name}` in the selected flows, and every `secret:<name>` cell in their data
  rows (ADR 0047). Values are read when the run starts,
  so a changed file applies to the next run without restarting the API.
- Every value is masked as `••••` in step results, the summary, the JUnit report, events and error messages
  before anything is stored or sent.
- A step that needs a secret the folder does not have ends in `error` with a message such as
  `Secret "login_pin" is not set. Add a file named "login_pin" holding the value to the secrets folder (/run/chainwright/secrets).`
  Without `CW_SECRETS_DIR` or another provider, the message says to set it. The API also logs where it reads secrets
  from (or that it has none) at startup.
- Files in `deploy/compose/secrets/` are ignored by Git. Vault (`packages/runs/src/secret-providers.ts`) and AWS
  Secrets Manager (`packages/runs/src/aws-secrets.ts`) are behind the same `SecretProvider` interface.

## SCIM (built in slice 23.3a, [ADR 0068](../adr/0068-scim-people.md))

An organisation's directory (Microsoft Entra ID, Okta, ...) keeps Chainwright's people in step through SCIM 2.0 at
`/v1/scim/v2`. Set `CW_SCIM_TOKEN` to at least 32 random characters and give the directory that value as its bearer
token, and `https://<api>/v1/scim/v2` as its address. SCIM routes accept only that token, and it works nowhere else;
without it SCIM answers 404.

| Route | What it does |
|---|---|
| `GET /Users` | Lists people, with `filter=userName eq "..."` or `externalId eq "..."`, `startIndex` and `count` (at most 200) |
| `POST /Users` | Creates a person (201); 409 `uniqueness` if the `userName` is taken. A removed person created again gets a new `id` |
| `GET /Users/:id` | One person; 404 once removed |
| `PUT /Users/:id` | Replaces a person; attributes left out are cleared |
| `PATCH /Users/:id` | `add`, `replace`, `remove` on `active`, `userName`, `displayName`, `externalId`, `name.*`, `emails` (`"True"`/`"False"` accepted for `active`) |
| `DELETE /Users/:id` | Removes the person (204); they stay refused |
| `GET /Groups` | Lists groups, with `filter=displayName eq "..."` or `externalId eq "..."`, paging, and `excludedAttributes=members` (built in slice 23.3b, [ADR 0069](../adr/0069-scim-groups.md)) |
| `POST /Groups` | Creates a group with its `members` (people's SCIM ids); 409 `uniqueness` if the name is taken, without regard to case |
| `GET`, `PUT`, `DELETE /Groups/:id` | One group; `PUT` replaces its name and members; `DELETE` also removes the roles projects gave it |
| `PATCH /Groups/:id` | 204. `add`/`replace` on `members`, `remove` with `members[value eq "<id>"]`, `members` and a value, or `members` alone; `replace` of `displayName` |
| `GET /ServiceProviderConfig`, `/ResourceTypes`, `/Schemas` | What this SCIM supports: PATCH and filters; no bulk, sorting or ETags |

- `userName` is the Keycloak username, lowercase. Chainwright keeps `externalId`, `displayName`, `name.givenName`,
  `name.familyName`, one email (the primary or work one) and `active`, and ignores other attributes.
- While SCIM is on, a signed-in person whose `userName` is turned off (`active: false`) or removed is refused with
  403 `account_disabled` on every request. Everyone else, including people SCIM never mentioned, keeps their Keycloak
  and project roles. With `CW_SCIM_TOKEN` unset, the API does not look people up, and Keycloak alone decides.
- Bodies and answers are `application/scim+json`; errors are SCIM errors
  (`{"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status": "409", "scimType": "uniqueness", "detail": "..."}`).
- Only people created through `/Users` can be group members; removing a person takes them out of their groups.
- Changes are audited as `person.create`, `person.update`, `person.remove`, `group.create`, `group.update` and
  `group.remove`, with the actor `scim`.
- SCIM is not in the OpenAPI document; its discovery routes describe it.

## Audit log (built in slice 23.4, [ADR 0071](../adr/0071-tamper-evident-audit-log.md))

Every change is written to `audit_log` in the same transaction as the change. The log is tamper-evident:

- **Chained:** the database gives each entry the hash of the entry before it (`prev_hash`, 64 zeros for the first)
  and its own `hash`, SHA-256 over `prev_hash` and the entry's content. One writer at a time joins the chain, so ids
  follow chain order.
- **Not changeable:** the database refuses updates, deletes and truncation of `audit_log`.
- **`GET /v1/audit/verify`** recomputes every hash and answers `{ok, entries, head, problem}`. `problem` names the
  first entry that does not fit: `changed` (its content no longer matches its hash) or `removed_or_reordered` (it does
  not follow the entry before it). Keep `head` (`id` and `hash`) somewhere else, for example in your change tickets,
  and pass it later as `?checkpoint=<id>:<hash>`: the check then also fails (`checkpoint`) if that entry is gone or
  different, which catches a rewritten chain or entries cut off the end.
- **`GET /v1/audit/export`** downloads every entry with `prevHash` and `hash`, oldest first: JSON Lines (default) or
  `?format=csv`, optionally `?from=` and `?to=` (ISO times). `at` is given to the microsecond, as hashed.

Both need `audit.read` (Admin) and access to every project; a token limited to one project is refused.

## OpenAPI document (built in slice 1.10)

`GET /openapi.json` (no token needed) is an OpenAPI 3.1 document built from the code in `apps/api/src/openapi/`:

- Request bodies and query parameters come from the same zod schemas that validate requests, so the published
  rules (required fields, formats, unknown fields refused) are the ones the API applies.
- Response bodies are zod schemas in `openapi/schemas.ts`. `openapi.integration.test.ts` calls every documented
  route and checks each real answer against its schema, and `openapi.test.ts` checks that the document lists
  exactly the routes the app serves. A new route without documentation fails the tests.
- Each operation says its minimum role. Errors use the shared `Error` schema.

The [API guide](../guides/api.md) walks through the API with `curl`; CI runs its examples against the Compose stack.

## Schedules (built in slice 2.8)

A schedule starts a run of a project's flows on a cron expression ([ADR 0019](../adr/0019-schedules.md)). It
needs `CW_RUN_EXECUTOR=temporal`; in `in-process` mode, creating one answers `409 schedules_need_temporal`.

```bash
curl -X POST 127.0.0.1:3000/v1/projects/examples/schedules -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name": "weekday-smoke", "cron": "0 6 * * 1-5", "timezone": "Africa/Nairobi", "environment": "public", "tags": ["smoke"]}'
```

| Field | Meaning |
|---|---|
| `name` | Unique in the project; `:scheduleId` accepts it or the id. Letters, digits, `.`, `-` and `_` |
| `cron` | Five fields: minute, hour, day of month, month, day of week (`0`-`7`, `SUN`-`SAT`; `*`, lists, ranges and `*/15` steps). Each field is checked, and a mistake names the field |
| `timezone` | IANA time zone the cron expression is read in (default `UTC`) |
| `environment` | Environment name, looked up when the schedule fires |
| `paths`, `tags`, `excludeTags`, `failFast`, `parallelFlows` | What to run, as for `POST /runs` (no `row`). The schedule's `selection` always shows `parallelFlows` (1 for schedules saved before it existed) |
| `heal` | `off`, `suggest` or `use`, as for `POST /runs` ([ADR 0048](../adr/0048-self-healing-and-triage.md)); each run the schedule starts has it in its `selection`. The schedule's `selection` shows `heal: null` when it is not set, and `PATCH` with `null` clears it |
| `paused` | `true`: it fires only when triggered |

- **Saved in two places.** The row in `schedules` and a Temporal schedule with the same id are created,
  changed and deleted together; if Temporal refuses, nothing is saved (`503 temporal_unavailable`). The
  selection and environment are checked like a run request when the schedule is saved.
- **When it fires,** the orchestrator's `scheduledRun` workflow stores a fresh run from the schedule, reading
  the environment and the flows folder as they are then, and runs it like any other run
  ([orchestrated runs](engine.md#orchestrated-runs)). The run has `trigger: "schedule"`, `scheduleId`, and
  `createdBy: "schedule:<name>"`. If it cannot start (the environment was deleted, the selection matches
  nothing now), the run is stored as `error` with a message saying what to fix.
- **One at a time.** A firing while the schedule's last run is still going is skipped. After Temporal was down,
  firings missed in the last 10 minutes are made up.
- `GET` shows `nextRuns` (the next times, from Temporal; `null` when Temporal cannot be asked) and `lastRun`.
- `PATCH` changes any field; left-out fields keep their value, `null` clears `environment` or `paths`.
  `{"paused": true}` pauses it, `{"paused": false}` resumes it.
- `POST .../trigger` (Runner) starts a run now, even when paused or busy, and answers `202`.
- `DELETE` removes the schedule; its runs are kept with `scheduleId` cleared. Deleting the project deletes its
  schedules, in Temporal too.
- Creating, changing, deleting and triggering are written to the audit log (`schedule.create`,
  `schedule.update`, `schedule.delete`, `schedule.trigger`).

## Tables (M1)

Built in migration `0001_initial` (slice 1.3), except `api_tokens`, which arrives in `0002` with slice 1.4.
`0003_run_results` (slice 1.7) adds `runs.message`, `runs.junit_xml` and `run_steps.row_number`.
`0004_orchestration` (slice 2.4) adds `run_flows`, `runs.environment_config`, `runs.secret_names`,
`run_steps.run_flow_id` and `run_steps.flow_step` for orchestrated runs ([ADR 0017](../adr/0017-orchestrated-runs.md)).
`0005_schedules` (slice 2.8) adds `schedules` and `runs.schedule_id` ([ADR 0019](../adr/0019-schedules.md)).
`0006_connector_outbox` (slice 5.1) adds `connector_outbox`, the connectors' outbox ([ADR 0029](../adr/0029-connector-sdk.md)).
`0007_project_repositories` (slice 5.2) adds the `repo_*` columns of projects linked to a repository ([ADR 0030](../adr/0030-flows-from-github.md)).
`0008_flow_drafts` (slice 5.3) adds `flow_drafts`, each person's open pull request per flow file ([ADR 0031](../adr/0031-studio-saves-as-pull-requests.md)).
`0009_pull_request_checks` (slice 5.4) adds `projects.repo_checks` and `runs.trigger_key`, `trigger_details`, `report_to` and `reported_at` ([ADR 0032](../adr/0032-pull-request-checks.md)).
`0010_jira_defects` (slice 5.5) adds `projects.jira` and `runs.defects_at` ([ADR 0033](../adr/0033-jira-defects.md)).
`0011_run_recordings` (slice 6.7b) adds `run_recordings` ([ADR 0038](../adr/0038-stored-run-recordings.md)).
`0015_element_fingerprints` (slice 12.2) enables the pgvector extension and adds `element_fingerprints`
([ADR 0048](../adr/0048-self-healing-and-triage.md)), so the database must have pgvector (below).
`0016_heal_proposals` (slice 12.4) adds `heal_proposals`.
`0017_run_triage` (slice 12.5) adds `run_triage` and `runs.triaged_at`; runs that finished before it count as triaged.
`0024_project_roles` (slice 23.2a) adds `project_roles` ([ADR 0067](../adr/0067-roles-per-project.md)).
`0025_people` (slice 23.3a) adds `people` ([ADR 0068](../adr/0068-scim-people.md)).
`0027_audit_chain` (slice 23.4) adds `audit_log.prev_hash` and `hash`, chains the entries already there, and adds the triggers that chain new entries and refuse changes ([ADR 0071](../adr/0071-tamper-evident-audit-log.md)).
`0026_groups` (slice 23.3b) adds `groups`, `group_members` and `project_group_roles` ([ADR 0069](../adr/0069-scim-groups.md)).
`0023_run_trends` (slice 21.1) adds `runs.commit`, `runs.trends_at` and `runs.trends_failures` ([ADR 0064](../adr/0064-run-results-in-clickhouse.md)).
The schema, its types and migrations live in `packages/store` (`@chainwright/store`), shared by the API and the orchestrator.
Types are in `apps/api/src/db/types.ts`. Projects are deleted with their environments, schedules, runs and steps; the audit
log is kept. Deleting an environment keeps its runs, which still show the environment's name.
Check constraints enforce the slug and environment name formats and the run, step and phase values.

| Table | Key columns | Notes |
|---|---|---|
| `projects` | `id` (uuid), `slug` (unique), `name`, `flows_path`, `created_at`, `updated_at`, `repo_provider`, `repo_owner`, `repo_name`, `repo_branch`, `repo_path`, `repo_installation_id`, `repo_commit`, `repo_synced_at`, `repo_sync_error`, `repo_checks` (jsonb), `jira` (jsonb) | `repo_*` are set together when the project takes its flows from a repository, all null otherwise; `repo_provider` is `github`, `gitlab` (migration 0028), `bitbucket` (migration 0029) or `azure-repos` (migration 0030), and `repo_installation_id` is how that host reaches the repository (the GitHub App installation, the GitLab project id, the Bitbucket repository's UUID, the Azure Repos repository's id); `repo_commit` is the checkout the flows come from; `repo_checks` is what runs on pull requests (null when off); `jira` is where failed runs file issues (secret names only) |
| `environments` | `id`, `project_id`, `name` (unique per project), `config` (jsonb), `secret_names` (text[]), timestamps | `config` holds the `env`, `data`, `databases`, `web`, `ussd` and `sms` sections of an environment file; no secret values |
| `data_sets` | `id`, `project_id`, `name` (unique per project), `rows` (jsonb), `columns` (text[]), `row_count`, `content_hash`, `secret_names` (text[]), timestamps | Rows for `data: { set }` (migration `0012_data_sets`); no secret values, only `secret:<name>` references |
| `pool_leases` | `id`, `project_id`, `pool`, `row_key` (unique with project and pool), `row_label`, `run_id`, `flow_file`, `leased_at`, `expires_at` | Pool rows held by a flow run (migration `0013_pool_leases`); deleted after teardown, taken over once expired |
| `element_fingerprints` | `id`, `project_id`, `flow_file`, `step_id`, `action_index` (unique together), `fingerprint` (jsonb), `picture` (base64 PNG), `embedding` (pgvector, no fixed size), `embedding_model`, `run_id`, `environment`, `captured_at` | The element each web action used in the last run where its step passed (ADR 0048), written by runs in either executor; masked text, never a field's value. A later passing run replaces the row and keeps `embedding` only if the fingerprint is unchanged. `embedding` is the vector of the fingerprint's name, made the first time a heal compares names by meaning (12.3c), with the model that made it in `embedding_model`. `run_id` becomes null when that run is deleted; deleted with the project |
| `heal_proposals` | `id`, `project_id`, `flow_file`, `step_id`, `action_index`, `to_key` (unique together), `from_target`, `to_target` (jsonb), `description`, `score`, `evidence`, `best` (jsonb), `before_picture` (base64 PNG), `after_screenshot` (stored evidence), `status` (`proposed`, `accepted`, `rejected`, `stale`), `seen`, `first_run_id`, `last_run_id`, `decided_by`, `decided_at`, `created_at`, `updated_at` | Fixes self-healing proposed (ADR 0048 section 5), written by runs in either executor for each heal candidate except carried ones. The same fix found again updates its row: an open one counts the run in `seen`, an accepted or stale one opens again, a rejected one stays rejected. `before_picture` is the element from its fingerprint; `after_screenshot` is the step's "Likely fix outlined" screenshot. Deleted with the project |
| `run_triage` | `id`, `run_id`, `test` (unique together), `step_id`, `category` (`product_bug`, `test_needs_update`, `environment`, `flaky`, or null), `confidence`, `summary`, `evidence` (jsonb), `next_step`, `source` (`rule`, `model`, `none`), `rule`, `created_at` | What each failing test of a run most likely failed for (ADR 0048 section 6), written once by `RunTriager`. Deleted with the run |
| `api_tokens` | `id`, `name`, `token_hash` (unique), `role`, `project_id` (null = all projects), `created_at`, `last_used_at`, `revoked_at` | Only the SHA-256 hash is stored |
| `project_roles` | `project_id`, `username` (together the key), `role`, `granted_by`, `granted_at` | A person's role inside one project (ADR 0067); removed with the project |
| `people` | `id` (uuid, the SCIM id), `user_name` (unique, lowercase), `external_id`, `display_name`, `given_name`, `family_name`, `email`, `active`, `created_at`, `updated_at`, `removed_at` | People from the organisation's directory through SCIM (ADR 0068). Turned off or removed means refused; a removed person keeps their row |
| `groups` | `id` (uuid, the SCIM id), `display_name` (unique without regard to case), `external_id`, `created_at`, `updated_at` | Groups from the directory through SCIM (ADR 0069) |
| `group_members` | `group_id`, `person_id` (together the key) | Deleted with the group or the person; removing a person through SCIM deletes theirs |
| `project_group_roles` | `project_id`, `group_id` (together the key), `role`, `granted_by`, `granted_at` | The role a project gives everyone in a group; removed with the project or the group |
| `runs` | `id`, `project_id`, `environment_id`, `status`, `selection` (jsonb), `trigger`, `created_by`, `queued_at`, `started_at`, `finished_at`, `summary` (jsonb), `message`, `junit_xml`, `schedule_id`, `trigger_key`, `trigger_details` (jsonb), `report_to` (jsonb), `reported_at`, `defects_at`, `commit`, `trends_at`, `trends_failures` | `status`: `queued`, `running`, `passed`, `failed`, `incomplete`, `cancelled`, `error`. `trigger`: `api`, `mcp` (started through the MCP server), `schedule` or `pull_request`. `(project_id, trigger_key)` is unique; `report_to` is where the result goes (a commit status), `reported_at` when it was queued; `defects_at` when a failed run's Jira defects were queued; `commit` the commit its tests came from; `trends_at` when it was copied to ClickHouse |
| `schedules` | `id` (also the Temporal schedule id), `project_id`, `name` (unique per project), `cron`, `timezone`, `environment_name`, `selection` (jsonb), `paused`, `created_by`, timestamps | Deleting a schedule sets its runs' `schedule_id` to null |
| `run_steps` | `id`, `run_id`, `position`, `flow_id`, `flow_file`, `row_number`, `row_label`, `phase`, `step_id`, `status`, `attempts`, `started_at`, `duration_ms`, `outputs` (jsonb), `message`, `evidence` (jsonb), `run_flow_id`, `flow_step` | Step statuses match the engine's; everything is masked before it is written. `(run_flow_id, flow_step)` is unique |
| `run_recordings` | `id`, `run_id`, `run_flow_id` (unique), `flow_id`, `flow_file`, `row_number`, `row_label`, `evidence` (jsonb), `created_at` | Browser videos and traces of one flow run or data row, as evidence entries with file keys; deleted with the run |
| `run_flows` | `id`, `run_id`, `position`, `file`, `flow` (jsonb snapshot), `row_number`, `row_label`, `row_data`, `state` (jsonb `RunState`), `status`, `updated_at`, `finished_at`, `pool` (jsonb: name, `waitMs`, rows, `run`, `of`), `lease_id`, `error` | One flow (or data row) of an orchestrated run. `state` holds no secret values. A run of a pool flow gets its row columns and `lease_id` when it leases a row, or `error` with row 0 when none came free (migration `0014_run_flow_pools`) |
| `connector_outbox` | `id`, `connector`, `operation`, `idempotency_key` (unique per connector), `project_id`, `payload` (jsonb), `status`, `attempts`, `max_attempts`, `next_attempt_at`, `locked_until`, `last_error`, `result` (jsonb), timestamps, `delivered_at` | One write to an outside service. `status`: `pending`, `delivering`, `delivered`, `dead`. Written and delivered by `packages/connector-sdk`; deleted with its project |
| `flow_drafts` | `id`, `project_id`, `actor`, `file` (unique together), `repo_owner`, `repo_name`, `base_branch`, `branch`, `pr_number`, `pr_url`, timestamps | A person's pull request for one flow file of a linked project (ADR 0031); replaced when that pull request is merged or closed and they save again; deleted with its project |
| `audit_log` | `id` (bigserial), `at`, `actor`, `action`, `target_type`, `target_id`, `details` (jsonb), `prev_hash`, `hash` | Written in the same transaction as the change; chained and unchangeable ([above](#audit-log-built-in-slice-234-adr-0071)) |

Run status `error` means the platform could not finish the run (for example, the server restarted
mid-run). It is different from `failed`, which means the system under test did not behave as expected.

## Schema changes

Migrations are TypeScript files in `packages/store/src/migrations/`, listed in order in `migrations/index.ts`.
The API and the orchestrator both apply them at start; the migrator's lock makes that safe.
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
| `CW_DB_HOST`, `CW_DB_PORT`, `CW_DB_NAME` | Postgres location (defaults `localhost`, `5432`, `chainwright`). Postgres needs the [pgvector](https://github.com/pgvector/pgvector) extension, which the migrations enable (the Compose file's `pgvector/pgvector:pg16` image has it); without it the API stops at start and says so |
| `CW_DB_USER`, `CW_DB_PASSWORD` | Postgres login (required) |
| `CW_BOOTSTRAP_TOKEN` | Optional all-projects Owner token (at least 32 characters) for creating the first real token; the API logs a warning while it is set. Remove it afterwards |
| `CW_SCIM_TOKEN` | Optional, at least 32 characters, different from `CW_BOOTSTRAP_TOKEN`: the bearer token your directory sends to `/v1/scim/v2`. SCIM is off without it ([SCIM](#scim-built-in-slice-233a-adr-0068)) |
| `CW_FLOWS_ROOT` | Folder that holds every project's flows; `flowsPath` is relative to it (default: the current folder; `/flows` in the image). The API logs it at startup and warns if it is missing. The orchestrator needs the same folder for schedules |
| `CW_REPOS_DIR` | Where linked repositories are mirrored and each pulled commit is checked out (default `.chainwright/repos`; `/repos` in the image). Give the orchestrator the same folder |
| `CW_GITHUB_APP_ID`, `CW_GITHUB_APP_PRIVATE_KEY_FILE` | Optional. The Chainwright GitHub App's id and the path of its private key (`.pem`), read at start. Without them, projects cannot be linked to GitHub |
| `CW_GITHUB_API_URL`, `CW_GITHUB_URL` | GitHub's REST API and clone addresses (defaults `https://api.github.com`, `https://github.com`); set both for GitHub Enterprise Server |
| `CW_GIT_SYNC_SECONDS` | How often linked repositories are pulled (default `300`; `0` turns the background pull off; at least 30 otherwise) |
| `CW_GITHUB_WEBHOOK_SECRET` | Optional. The GitHub App's webhook secret (at least 16 characters). Without it, webhooks are refused, so pull requests are not checked |
| `CW_GITLAB_TOKEN_FILE` | Optional. The path of a file holding a GitLab access token with the `api` scope, read at start ([ADR 0073](../adr/0073-gitlab-connector.md)). Without it, projects cannot be linked to GitLab |
| `CW_GITLAB_URL`, `CW_GITLAB_API_URL` | GitLab's address (default `https://gitlab.com`) and its REST API (default the address plus `/api/v4`); set `CW_GITLAB_URL` for a self-managed GitLab |
| `CW_GITLAB_WEBHOOK_SECRET` | Optional. The secret token set on the GitLab webhook (at least 16 characters). Without it, GitLab webhooks are refused, so merge requests are not checked |
| `CW_BITBUCKET_TOKEN_FILE` | Optional. The path of a file holding a Bitbucket Cloud access token (repository, project or workspace), read at start ([ADR 0074](../adr/0074-bitbucket-connector.md)). Without it, projects cannot be linked to Bitbucket |
| `CW_BITBUCKET_URL`, `CW_BITBUCKET_API_URL` | Where repositories are cloned from (default `https://bitbucket.org`) and the REST API (default `https://api.bitbucket.org/2.0`); change them only for a proxy |
| `CW_BITBUCKET_WEBHOOK_SECRET` | Optional. The secret set on the Bitbucket webhook (at least 16 characters). Without it, Bitbucket webhooks are refused, so pull requests are not checked |
| `CW_AZURE_DEVOPS_TOKEN_FILE` | Optional. The path of a file holding an Azure DevOps personal access token with the Code (read and write) and Code (status) scopes, read at start ([ADR 0075](../adr/0075-azure-repos-connector.md)). Without it, projects cannot be linked to Azure Repos |
| `CW_AZURE_DEVOPS_URL` | Required with the token: the organization's address (`https://dev.azure.com/<organization>`) or, for Azure DevOps Server 2022 or later, the collection's (`https://<server>/<collection>`) |
| `CW_AZURE_DEVOPS_GIT_URL` | Where repositories are cloned from, when not `CW_AZURE_DEVOPS_URL`; set it only for a proxy |
| `CW_AZURE_DEVOPS_WEBHOOK_SECRET` | Optional. The password of the service hook's basic authentication (at least 16 characters). Without it, Azure DevOps service hooks are refused, so pull requests are not checked |
| `CW_STUDIO_URL` | Optional. The studio's address as people reach it; commit statuses link to the run there |
| `CW_SAMPLE_DATA` | Optional. `on` adds the Examples project (`flowsPath` `flows`) and its `public` environment at startup when the database has no projects and `CW_FLOWS_ROOT` is the repository's examples folder; audit actor `system:sample-data`. Default `off`; Compose sets `on` |
| `CW_SLACK_API_URL` | Optional. The Slack Web API address for bot token channels (default `https://slack.com/api`); tests point it at a stand-in |
| `CW_JIRA_HTTP_HOSTS` | Optional. Comma-separated host names a linked Jira site may use over plain `http://` (a local stand-in such as `demo-jira`); every other site must be `https://` |
| `CW_SECRETS_DIR` | Folder of secret files, one per secret, named after it (`/run/chainwright/secrets` in Compose). Without it or another provider, in-process runs get no secret values. In `temporal` mode the API reads secrets only for datasets from database queries (ADR 0035), which run when a run starts, and for its connectors' tokens |
| `CW_SECRETS_PROVIDER`, `CW_VAULT_*`, `CW_AWS_*` | Optional. `folder` (the default with `CW_SECRETS_DIR`), `vault`: HashiCorp Vault with `CW_VAULT_ADDR`, `CW_VAULT_TOKEN` or `CW_VAULT_TOKEN_FILE`, and optionally `CW_VAULT_MOUNT`, `CW_VAULT_PATH`, `CW_VAULT_NAMESPACE`, or `aws`: AWS Secrets Manager with `CW_AWS_REGION` (or `AWS_REGION`), and optionally `CW_AWS_SECRET_ID`, `CW_AWS_SECRETS_ENDPOINT`, with the AWS SDK's usual credentials ([Secrets for flows](../operations/secrets.md)). Settings that cannot work stop the API at start, saying which |
| `CW_ARTIFACTS_ENDPOINT` | S3-compatible evidence storage as this API reaches it (`http://evidence:8333` in Compose). Without it, screenshots are not kept |
| `CW_ARTIFACTS_PUBLIC_ENDPOINT` | The same storage as browsers reach it, used in download links (default: `CW_ARTIFACTS_ENDPOINT`) |
| `CW_ARTIFACTS_ACCESS_KEY`, `CW_ARTIFACTS_SECRET_KEY` | Storage credentials, as separate settings (never inside the endpoint address) |
| `CW_ARTIFACTS_BUCKET`, `CW_ARTIFACTS_REGION` | Bucket (default `chainwright-evidence`, created on first use) and region (default `us-east-1`) |
| `CW_ARTIFACTS_LINK_SECONDS` | How long download links work, 60 to 604800 seconds (default 900) |
| `CW_RUN_EXECUTOR` | `in-process` (default) or `temporal` (default in Compose): where runs execute |
| `CW_GATEWAY_URL`, `CW_GATEWAY_TOKEN` | Optional. The LLM gateway the studio's editor uses for the AI Author (`http://llm-gateway:8090` in Compose) and its token. Without them `POST .../flows/author` answers 503. In-process runs also use it to compare names by meaning when healing, if the gateway has an embedding model; give the orchestrator the same two |
| `CW_OIDC_ISSUER` | Optional. Turns on single sign-on: the issuer every Keycloak token must name, e.g. `http://localhost:8080/realms/chainwright` |
| `CW_OIDC_JWKS_URL` | Where the API reads the issuer's signing keys (default: Keycloak's `/protocol/openid-connect/certs` under the issuer; in Compose, the `keycloak:8080` address) |
| `CW_OIDC_AUDIENCE` | The audience tokens must carry, and the Keycloak client whose roles count (default `chainwright-api`) |
| `CW_CLICKHOUSE_HOST` | Optional. ClickHouse's host name, to copy finished runs there for trends (`clickhouse` in Compose with `--profile analytics`). Without it nothing is copied, and the other `CW_CLICKHOUSE_*` settings are unused |
| `CW_CLICKHOUSE_PORT`, `CW_CLICKHOUSE_TLS` | Its HTTP port (default `8123`) and `true` for https (default `false`) |
| `CW_CLICKHOUSE_USER`, `CW_CLICKHOUSE_PASSWORD` | Its login (default user `default`), as separate settings |
| `CW_CLICKHOUSE_DATABASE` | The database the tables go in (default `chainwright`); it must exist |
| `CW_TEMPORAL_ADDRESS`, `CW_TEMPORAL_NAMESPACE` | Temporal frontend (`host:port`, default `localhost:7233`; `temporal:7233` in Compose) and namespace (default `default`), in `temporal` mode. The API retries for about a minute at start, then exits with a plain message |
