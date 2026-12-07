# Roadmap

This page tracks what is built. Update it in the same change that builds something.
The order of work and the definition of done for each piece are in the [build plan](build-plan.md).

## Phase 1: MVP foundation (in progress)

- [x] Monorepo, strict TypeScript, CI on GitHub Actions
- [x] Flow format with schema and semantic validation (line-numbered issues)
- [x] `${...}` expression language: chaining values and arithmetic
- [x] Run engine: phases, extraction, assertions, retries, timeouts, masking, cleanup rules
- [x] API channel adapter
- [x] `cw validate` and `cw run` with env files, secrets, JSON and JUnit output
- [x] Docker Compose infrastructure stack
- [x] Documentation set and ADRs
- [x] Database channel: Postgres, read-only by default, real parameters, server-side timeouts
- [ ] Database drivers for MySQL (built), SQL Server (built) and Oracle
- [x] Data rows: run a flow once per row of a CSV, YAML, JSON or inline dataset (`data:`, `--data`, `--row`)
- [ ] Parallel rows (opt-in) and datasets generated from database queries
- [x] Suites and tags: `cw run flows/ --tags smoke`, `--exclude-tags`, `--fail-fast`, `cw list`
- [ ] Parallel flows in a suite (opt-in)
- [x] Control-plane API service (NestJS): tokens, projects, environments, flows, runs, live events, secrets folder, OpenAPI ([API guide](guides/api.md))
- [x] Temporal orchestrator calling the engine: one activity per step, runs that survive restarts, cancellation, durable waits, evidence files in S3 storage, schedules
- [x] Web channel (Playwright): actions, people-style targets, page checks, session per run, screenshots and transcripts, `--evidence`, `--headed`
- [ ] Video and trace recording for web steps
- [x] AI Author: compile plain-English intents into validated steps with Claude (`cw author`), grounded by page snapshots and API definitions
- [ ] Author explorer: replay earlier steps to ground multi-page web flows on every page
- [x] LLM gateway with PII redaction, budgets, audit log and pluggable providers
- [x] Web studio: plain-English editor, visual builder, run viewer, dashboard
- [x] Git sync (GitHub first), Jira defects

## Phase 2: Process power

- [ ] USSD channel with session simulator, SMS channel with SMPP simulator
- [ ] MCP server for AI assistants
- [ ] Test data manager
- [ ] Self-healing with a review queue; Triage agent
- [ ] Process template library
- [ ] Excel import/export, TestRail, Zephyr, Xray
- [ ] Slack and Microsoft Teams notifications
- [ ] Figma: tests from prototypes, visual checks
- [ ] Web recorder

## Phase 3: Scale

- [ ] Mobile channel (Appium or Maestro) and mobile recorder
- [ ] Flows as load tests (k6)
- [ ] ClickHouse dashboards
- [ ] Kubernetes with Helm and KEDA runner autoscaling
- [ ] SSO, RBAC and audit hardening
- [ ] GitLab, Bitbucket and Azure DevOps

## Phase 4: Enterprise

- [ ] On-premises and air-gapped Helm install
- [ ] Self-hosted LLM support
- [ ] Explorer agent
- [ ] Selenium, Postman and JMeter importers
- [ ] Connector marketplace
- [ ] SOC 2 Type II audit
