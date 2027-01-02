# Getting started

There are two ways in:

- **[The full stack](#the-full-stack)** (about 15 minutes the first time, mostly building images): the studio, the
  API, runs through Temporal with their evidence kept, and sample tests to run straight away. Needs Docker.
- **[The command line only](#the-command-line-only)** (about five minutes): `cw` runs flow files on your machine.
  Needs Node.js.

## The full stack

You need Docker with Compose v2 (Docker Desktop, or Docker Engine with the Compose plugin), Git, and Node.js 22 or
later (24 recommended) for the helper scripts.

### 1. Get the code and write the settings

```bash
git clone git@github.com:Travoltah/chainwright.git
cd chainwright
npm run stack:env
```

`npm run stack:env` writes `deploy/compose/.env` from `.env.example`, with a new random value for every `CHANGE_ME`
and a bootstrap token for the API (`CW_BOOTSTRAP_TOKEN`). It never overwrites an existing `.env`. The file is
ignored by Git and is for this machine only. If another Postgres already uses port 5432, add `POSTGRES_PORT=15432`
to it.

### 2. Start it

```bash
cd deploy/compose
docker compose up -d
docker compose ps
```

The first start builds the Chainwright images (API, studio, orchestrator, LLM gateway), which takes several
minutes. When `docker compose ps` shows the API and the studio as healthy, everything is up:

| What | Where |
|---|---|
| Studio | <http://localhost:3001> |
| API | <http://127.0.0.1:3000> (`/health`, and `/openapi.json` for the OpenAPI document) |
| Temporal UI (how runs progress) | <http://localhost:8233> |
| LLM gateway dashboard | <http://127.0.0.1:8090/dashboard> (sign in with `CW_GATEWAY_TOKEN` from `.env`) |
| Keycloak (sign-in) | <http://localhost:8080> (admin `admin`, password `KEYCLOAK_ADMIN_PASSWORD` from `.env`) |

Everything listens on `127.0.0.1` only. [Docker Compose](../operations/docker-compose.md) lists every service and
setting.

**Sample data.** On its first start, with an empty database, the API adds an **Examples** project, whose tests are
the repository's `examples/flows` folder, and its **public** environment, which points the examples at a free public
test API (dummyjson.com) and Playwright's TodoMVC demo. Set `CW_SAMPLE_DATA=off` in `.env` before the first start to
begin empty.

### 3. Sign in to the studio

Keycloak starts with no users. Create local test users, one per role, from the repository root:

```bash
cd ../..
npm run keycloak:dev-users -- author viewer
```

```text
Test users in the chainwright realm (local development only; passwords are shown once):

  dev-author   <password>   author
  dev-viewer   <password>   viewer
```

Open <http://localhost:3001> and sign in as `dev-author`. Run the command again to reset the passwords.

### 4. Run the sample tests

In the studio, open **Examples**, then **Tests**:

1. Open **Public API smoke test** and choose **Run this test** with the **public** environment. It needs internet
   access.
2. The run page fills in as each step finishes: the request, the response laid out to read, and the checks. The run
   goes through Temporal; follow it at <http://localhost:8233>.
3. Run **Web smoke test** the same way: its step shows the browser's actions and a screenshot, kept in the stack's
   evidence storage.
4. On **Tests**, **Run all 5 tests** runs every test. `payments/cash-out.flow.yaml` and `postgres-smoke.flow.yaml` need systems
   the sample environment does not have, so they fail; the [end-to-end demo](demo.md) runs a cash-out against a
   system it brings with it.

To change a test, choose **Edit in plain English** or **Open in the visual builder** ([Studio](studio.md)). Saves go
to the repository's `examples` folder; point `CW_FLOWS_DIR` in `.env` at your own tests folder to keep them apart.

### 5. Use the API

The bootstrap token in `deploy/compose/.env` acts as an Owner. Use it to create a real token, then remove
`CW_BOOTSTRAP_TOKEN` from `.env` and run `docker compose up -d` again in `deploy/compose`:

```bash
BOOTSTRAP=$(grep '^CW_BOOTSTRAP_TOKEN=' deploy/compose/.env | cut -d= -f2)
curl -s -X POST 127.0.0.1:3000/v1/tokens -H "Authorization: Bearer $BOOTSTRAP"   -H 'content-type: application/json' -d '{"name": "me", "role": "admin"}'
```

The answer's `token` is shown once. Then, with that token, run the sample smoke test and wait for its result:

```bash
TOKEN=<the token from the answer>
curl -s -X POST 127.0.0.1:3000/v1/projects/examples/runs -H "Authorization: Bearer $TOKEN"   -H 'content-type: application/json' -d '{"paths": ["public-api-smoke.flow.yaml"], "environment": "public", "wait": true}'
```

See the [API guide](api.md).

### 6. Write tests in plain English

The studio's plain-English editor sends each sentence to the AI Author through the LLM gateway. The gateway's default
route uses NVIDIA's free Nemotron model: get a key at build.nvidia.com, add `NVIDIA_API_KEY=<key>` to `.env`, and run
`docker compose up -d llm-gateway` in `deploy/compose`. Other providers are in [LLM gateway](../operations/llm-gateway.md). Then choose
**New test** on the Tests page ([Writing tests in plain English](studio.md#writing-tests-in-plain-english)).

### 7. Next

- [The end-to-end demo](demo.md): a cash-out across an API, a database and a web portal, a bug that only the database
  check catches, and the failure filed in Jira, all on this machine (`npm install`, `npm run build`, then
  `npm run demo:seed`).
- Link a project to [GitHub](github.md), [GitLab](gitlab.md), [Bitbucket](bitbucket.md) or [Jira](jira.md).

**Stop the stack** with `docker compose down`; your projects, runs and evidence are kept in Docker volumes.
`docker compose down -v` deletes them too, and the next start adds the sample data again.

## The command line only

### 1. Install

You need Node.js 22 or later (24 recommended) and npm 10 or later.

```bash
git clone git@github.com:Travoltah/chainwright.git
cd chainwright
npm install
```

### 2. Build and test

```bash
npm test
```

This compiles every package (`tsc -b`) and runs the test suite. Everything should pass.

### 3. Validate the examples

```bash
npm run validate:examples
```

```
✓ examples/flows/payments/cash-out.flow.yaml
✓ examples/flows/public-api-smoke.flow.yaml

2 file(s) checked: 0 error(s), 0 warning(s)
```

### 4. Run a flow

The public API smoke test calls a free test API, so it needs internet access:

```bash
node apps/cli/dist/bin.js run examples/flows/public-api-smoke.flow.yaml --env-file examples/env/public.yaml
```

```
Running Public API smoke test (examples/flows/public-api-smoke.flow.yaml)
✓ create_post [API] Create a post 511 ms
✓ get_author [API] Read the author of the post 233 ms
✓ list_posts [API] List the author's posts and check there are some 108 ms

Run passed: 3 passed, 0 failed, 0 not compiled, 0 skipped in 0.9 s
```

The second step reads `${create_post.userId}`, a value the first step saved. That chaining is
what lets one flow follow a process across USSD, API, database, SMS and web.

To use `cw` as a command instead of `node apps/cli/dist/bin.js`, link it once:

```bash
npm link --workspace @chainwright/cli
cw --help
```

### 5. Try the cross-channel example

```bash
node apps/cli/dist/bin.js run examples/flows/payments/cash-out.flow.yaml
```

It stops at the first database step with `No database connection named "default"`, because this
example targets a real core-banking system you would describe in your own environment file. Its cleanup
step is skipped because the value it needs was never produced. The USSD, SMS and Web runners it also
needs are on the [roadmap](../roadmap.md).

### 6. Try a database flow

Start the local Postgres and run the database example. See [Database steps](databases.md#try-it-locally).

## Next steps

- [Write your own flow](writing-flows.md)
- Read the [flow format reference](../reference/flow-format.md)
- Add flows to your pipeline with the [CI guide](ci-integration.md)
- Run [the full stack](#the-full-stack) for the studio, the API and orchestrated runs
