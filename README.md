# Chainwright

Chainwright is an AI-driven test automation platform that tests **whole business processes**, not just individual screens or endpoints. One test (a *flow*) can dial a USSD menu, call an API, check the database, wait for the SMS and confirm the result in a web portal, with each step's output feeding the next.

```
USSD *123#  →  API GET /transactions  →  DB wallet balance  →  SMS receipt  →  Web agent portal
```

Testers write steps in plain English or record them. AI agents turn them into runnable tests, keep them working when the app changes, and explain failures. A deterministic engine runs them, so runs are fast, cheap and repeatable.

> **Status: v0.2.0** ([release notes](docs/releases/v0.2.0.md)). The API, Database, Web, USSD and SMS channels, the `cw` CLI, the AI Author, the control-plane API with Temporal orchestration, the web studio, self-healing and triage, test data, process templates, the web recorder, an MCP server, GitHub, Jira, Slack, Teams, TestRail, Zephyr Scale and Xray work today. Mobile and Performance channels and Kubernetes are on the [roadmap](docs/roadmap.md). "Chainwright" is a working title.

## What works today

| Area | Status |
|---|---|
| Flow file format (`*.flow.yaml`) with schema and semantic validation | Working |
| `${...}` expressions: chaining values between steps, arithmetic | Working |
| Run engine: setup/steps/teardown, extraction, assertions, retries, timeouts, secret masking | Working |
| API channel (HTTP/JSON) | Working |
| Database channel: Postgres, MySQL, SQL Server and Oracle, read-only by default, real query parameters | Working |
| Data rows from CSV, YAML, JSON or database queries; parallel rows and flows (opt-in) | Working |
| Web channel (Playwright): browser actions, page checks, screenshots, videos and traces | Working |
| `cw validate`, `cw list`, `cw run` and `cw author` CLI, suites by folders and tags, JUnit reports for CI | Working |
| AI Author: plain-English steps written as runnable steps, grounded in the real pages (Claude, or any model through the LLM gateway) | Working |
| LLM gateway: model routing, personal-data redaction, budgets, audit log | Working |
| Control-plane API, Temporal orchestration, evidence storage, schedules | Working |
| Web studio: plain-English editor, visual builder, live run pages, dashboard, sign-in through Keycloak | Working |
| GitHub (tests from a repository, saves as pull requests, checks) and Jira defects | Working |
| Docker Compose stack with sample data, and an end-to-end demo system | Working |
| USSD channel: CLI, API, orchestrator, studio (sessions shown as conversations) and the AI Author | Working |
| SMS, Mobile and Performance channels | Planned |
| Self-healing, triage and other agents; more integrations | Planned |

## Quick start

**The full stack** (studio, API, orchestrated runs, sample tests) needs Docker and Node.js 22 or later:

```bash
npm run stack:env              # writes deploy/compose/.env with random values
cd deploy/compose && docker compose up -d
cd ../.. && npm run keycloak:dev-users -- author   # a studio user; the password is shown once
```

Then open http://localhost:3001, sign in as `dev-author`, and run the tests of the **Examples** project. The
[getting-started guide](docs/guides/getting-started.md) walks through it, and [the end-to-end demo](docs/guides/demo.md)
shows a cross-channel test catching a bug and filing it in Jira.

**The command line only** needs Node.js 22 or later (24 recommended) and npm 10+:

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
