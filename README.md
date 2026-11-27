# Chainwright

Chainwright is an AI-driven test automation platform that tests **whole business processes**, not just individual screens or endpoints. One test (a *flow*) can dial a USSD menu, call an API, check the database, wait for the SMS and confirm the result in a web portal, with each step's output feeding the next.

```
USSD *123#  →  API GET /transactions  →  DB wallet balance  →  SMS receipt  →  Web agent portal
```

Testers write steps in plain English or record them. AI agents turn them into runnable tests, keep them working when the app changes, and explain failures. A deterministic engine runs them, so runs are fast, cheap and repeatable.

> **Status: early development (v0.1).** The flow format, validator, run engine, API, Database (Postgres) and Web (Playwright) channels and the `cw` CLI work today. The other channels, the web studio, AI agents and integrations are on the [roadmap](docs/roadmap.md). "Chainwright" is a working title.

## What works today

| Area | Status |
|---|---|
| Flow file format (`*.flow.yaml`) with schema and semantic validation | Working |
| `${...}` expressions: chaining values between steps, arithmetic | Working |
| Run engine: setup/steps/teardown, extraction, assertions, retries, timeouts, secret masking | Working |
| API channel (HTTP/JSON) | Working |
| Database channel: Postgres, read-only by default, real query parameters, server-side timeouts | Working |
| Data rows: run a flow once per row of a CSV, YAML or JSON dataset | Working |
| Web channel (Playwright): browser actions, page checks, screenshots, session per run | Working |
| AI Author: plain-English steps compiled into runnable steps with Claude (`cw author`) | Working (needs a Claude API key) |
| `cw validate`, `cw list` and `cw run` CLI, JUnit reports for CI | Working |
| Suites chosen by folders and tags (`cw run flows/ --tags smoke`) | Working |
| Docker Compose infrastructure (Postgres, Redis, Temporal, S3-compatible evidence storage, Keycloak) | Defined |
| MySQL, SQL Server and Oracle drivers | Planned |
| USSD, SMS, Mobile, Performance channels | Planned |
| Web studio, self-healing, triage and other agents, integrations | Planned |

## Quick start

Requirements: Node.js 22 or later (24 recommended), npm 10+. Docker is only needed for the infrastructure stack.

```bash
npm install
npm test                       # builds everything and runs the test suite
npm run validate:examples      # checks the example flows

# Run a real flow against a public test API (needs internet access)
node apps/cli/dist/bin.js run examples/flows/public-api-smoke.flow.yaml \
  --env-file examples/env/public.yaml --junit reports/smoke.junit.xml
```

A flow looks like this:

```yaml
flow: Public API smoke test
id: examples.public-api-smoke
steps:
  - id: create_post
    name: Create a post
    channel: api
    request:
      method: POST
      url: "${env.baseUrl}/posts"
      body: { title: "Chainwright smoke test", userId: 1 }
    extract: { postId: body.id, userId: body.userId }
    assert: { status: 201 }

  - id: get_author
    name: Read the author of the post
    channel: api
    request: { url: "${env.baseUrl}/users/${create_post.userId}" }
    assert: { status: 200, body.email: "contains:@" }
```

## Documentation

Start at the [documentation index](docs/README.md). Key pages:

- [Getting started](docs/guides/getting-started.md) and the [AI Author](docs/guides/ai-author.md)
- [Flow format reference](docs/reference/flow-format.md), [web steps](docs/guides/web.md), [database steps](docs/guides/databases.md) and [test data](docs/guides/test-data.md)
- [CLI guide](docs/guides/cli.md), [suites and tags](docs/guides/suites-and-tags.md) and [CI integration](docs/guides/ci-integration.md)
- [Architecture overview](docs/architecture/overview.md) and [engine behaviour](docs/architecture/engine.md)
- [Architecture decisions](docs/adr/README.md)
- [Security model](docs/security/security-model.md)
- [Roadmap](docs/roadmap.md) and [changelog](CHANGELOG.md)

## Repository layout

```
apps/cli/              The cw command (validate, run)
packages/flow-schema/  Flow format: schema, parser, validator, expression language
packages/engine/       Run engine, channel adapters, reports
examples/              Example flows and environment files
deploy/compose/        Docker Compose stack for local development
docs/                  All documentation, including ADRs
```

Details: [repository structure](docs/development/repo-structure.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). Every change ships with its tests and documentation updates, and uses [Conventional Commits](https://www.conventionalcommits.org/).

## Security

Do not put secrets in flow files or environment files. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).
