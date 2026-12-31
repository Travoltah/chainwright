# Roadmap

This page tracks what is built. Update it in the same change that builds something.
The order of work and the definition of done for each piece are in the [build plan](build-plan.md).

## Phase 1: MVP foundation (done: [v0.1.0](releases/v0.1.0.md), 2026-12-14)

- [x] Monorepo, strict TypeScript, CI on GitHub Actions
- [x] Flow format with schema and semantic validation (line-numbered issues)
- [x] `${...}` expression language: chaining values and arithmetic
- [x] Run engine: phases, extraction, assertions, retries, timeouts, masking, cleanup rules
- [x] API channel adapter
- [x] `cw validate` and `cw run` with env files, secrets, JSON and JUnit output
- [x] Docker Compose infrastructure stack
- [x] Documentation set and ADRs
- [x] Database channel: Postgres, read-only by default, real parameters, server-side timeouts
- [x] Database drivers for MySQL, SQL Server and Oracle
- [x] Data rows: run a flow once per row of a CSV, YAML, JSON or inline dataset (`data:`, `--data`, `--row`)
- [x] Parallel rows (opt-in) and datasets generated from database queries
- [x] Suites and tags: `cw run flows/ --tags smoke`, `--exclude-tags`, `--fail-fast`, `cw list`
- [x] Parallel flows in a suite (opt-in)
- [x] Control-plane API service (NestJS): tokens, projects, environments, flows, runs, live events, secrets folder, OpenAPI ([API guide](guides/api.md))
- [x] Temporal orchestrator calling the engine: one activity per step, runs that survive restarts, cancellation, durable waits, evidence files in S3 storage, schedules
- [x] Web channel (Playwright): actions, people-style targets, page checks, session per run, screenshots and transcripts, `--evidence`, `--headed`
- [x] Video and trace recording for web steps
- [x] AI Author: compile plain-English intents into validated steps with Claude (`cw author`), grounded by page snapshots and API definitions
- [x] Author explorer: replay earlier steps to ground multi-page web flows on every page
- [x] LLM gateway with PII redaction, budgets, audit log and pluggable providers
- [x] Web studio: plain-English editor, visual builder, run viewer, dashboard
- [x] Git sync (GitHub first), Jira defects
- [x] Full stack with sample data, an end-to-end demo, a security pass, and release 0.1.0

## Phase 2: Process power (done: [v0.2.0](releases/v0.2.0.md), 2026-12-29)

- [x] USSD channel: runner, Demo Money menu, API, orchestrator, studio and Author ([USSD steps](guides/ussd.md))
- [x] SMS channel with an SMPP simulator: Telco Sim, runner, API, orchestrator and the whole cash-out demo ([SMS steps](guides/sms.md))
- [x] MCP server for AI assistants: tools, prompts and the flow format over stdio and HTTP ([MCP server](guides/mcp.md))
- [x] Test data manager: seeded generators, data sets per project, leased account pools, test data in the studio ([Test data](guides/test-data.md))
- [x] Self-healing with a review queue; Triage agent ([Web guide](guides/web.md#when-the-page-changes-self-healing), [ADR 0048](adr/0048-self-healing-and-triage.md))
- [x] Process template library: `cw new` and New from a template in the studio ([Templates guide](guides/templates.md), [ADR 0049](adr/0049-process-templates.md), [ADR 0050](adr/0050-templates-in-the-studio.md))
- [x] Excel import/export, TestRail, Zephyr Scale and Xray: `cw export` and `cw import`, and each run's results sent to a test run, test cycle or test execution ([Excel](guides/excel.md), [TestRail](guides/testrail.md), [Zephyr Scale](guides/zephyr.md), [Xray](guides/xray.md))
- [x] Slack and Microsoft Teams notifications: rules for failures, recoveries or every run, set in Project settings ([Notifications in Slack and Teams](guides/notifications.md), [ADR 0051](adr/0051-run-notifications.md))
- [x] Figma: tests from prototypes (`cw author --figma`, [AI Author guide](guides/ai-author.md#writing-tests-from-a-figma-design)), visual checks against baselines approved in `cw run` or on the studio's Screenshots page, and against Figma frames ([Web guide](guides/web.md#visual-checks))
- [x] Web recorder: `cw record` and the studio's Record page ([Web guide](guides/web.md#recording-steps), [studio guide](guides/studio.md#recording-a-test))

## Phase 3: Scale

- [x] Mobile channel and mobile recorder: Android mobile steps through Appium, run with `cw run`, the API, the orchestrator and the studio, self-healing, written by the AI Author and recorded with `cw record --mobile`, checked on an Android emulator in CI ([Mobile steps](guides/mobile.md), [ADR 0061](adr/0061-mobile-steps-with-appium.md), [ADR 0062](adr/0062-mobile-recorder.md)); iOS follows
- [x] Flows as load tests (k6): `perf` steps with `cw run`, through the API and the orchestrator, and their results and charts on the studio's run page ([Load tests](guides/load-tests.md), [ADR 0063](adr/0063-load-tests-with-k6.md))
- [x] ClickHouse dashboards: finished runs copied to ClickHouse, trends and flaky tests in the API and on the studio's Trends page ([ADR 0064](adr/0064-run-results-in-clickhouse.md))
- [x] Kubernetes with Helm and KEDA runner autoscaling
- [x] SSO, RBAC and audit hardening: flow secrets from Vault or AWS Secrets Manager, roles per project, people and groups from the organisation's directory through SCIM, sign-in through its identity provider, and a tamper-evident, exportable audit log ([ADR 0066](adr/0066-secret-providers.md) to [ADR 0071](adr/0071-tamper-evident-audit-log.md))
- [ ] GitLab, Bitbucket and Azure DevOps

## Phase 4: Enterprise

- [ ] On-premises and air-gapped Helm install
- [ ] Self-hosted LLM support
- [ ] Explorer agent
- [ ] Selenium, Postman and JMeter importers
- [ ] Connector marketplace
- [ ] SOC 2 Type II audit
