# Chainwright documentation

## Using Chainwright

- [Getting started](guides/getting-started.md): install, run the tests, run your first flow
- [The end-to-end demo](guides/demo.md): test Demo Money's cash-out across its API, database and agent portal
- [Writing flows](guides/writing-flows.md): build a cross-channel flow step by step
- [AI Author](guides/ai-author.md): turn plain-English steps into runnable steps with Claude
- [Flow format reference](reference/flow-format.md): every field, expression, extraction and assertion
- [Database steps](guides/databases.md): connections, parameters, read-only safety
- [Web steps](guides/web.md): browser actions, element targets, sessions, screenshots
- [USSD steps](guides/ussd.md): dialling a USSD menu, replies and screens, the `ussd:` environment section
- [SMS steps](guides/sms.md): waiting for a receipt or one-time PIN by SMS, the `sms:` environment section
- [Mobile steps](guides/mobile.md): Android apps through an Appium server, targets in the names people see, the `mobile:` environment section
- [Load tests](guides/load-tests.md): `perf` steps run with k6, thresholds in plain words, the `perf:` environment section
- [Telco Sim](guides/telco-sim.md): the stand-in SMS centre that systems under test send SMS to, over SMPP or HTTP
- [Process templates](guides/templates.md): make a flow for a common process (such as cash-out) with `cw new`
- [Test data](guides/test-data.md): run a flow once per row of a CSV, YAML or JSON dataset
- [Tests in Excel](guides/excel.md): give business testers the tests as a sheet, one row per step, with `cw export`, and make tests from a sheet with `cw import`
- [CLI guide](guides/cli.md): `cw validate`, `cw list`, `cw run`, `cw author`, `cw new`, `cw export` and `cw import`
- [Suites and tags](guides/suites-and-tags.md): run many flows with one summary, report and exit code
- [CI integration](guides/ci-integration.md): Jenkins, GitHub Actions, GitLab CI
- [Tests from GitHub](guides/github.md): create the Chainwright GitHub App and link projects to repositories
- [Tests from GitLab](guides/gitlab.md): give the API a GitLab access token and link projects to GitLab projects
- [Tests from Bitbucket](guides/bitbucket.md): give the API a Bitbucket access token and link projects to Bitbucket Cloud repositories
- [Defects in Jira](guides/jira.md): file failing tests as Jira issues, with a link back to the run
- [Results in TestRail](guides/testrail.md): send each run's results to a TestRail test run, with a link back to the run
- [Results in Zephyr Scale](guides/zephyr.md): send each run's results to a Zephyr Scale test cycle in Jira
- [Results in Xray](guides/xray.md): import each run's results into Xray as a test execution in Jira
- [Notifications in Slack and Teams](guides/notifications.md): post failed runs, and the run that fixes them, to a Slack or Teams channel
- [API guide](guides/api.md): tokens, projects, environments, runs, live events and JUnit over HTTP
- [MCP server](guides/mcp.md): let Claude Code, Claude Desktop or another AI assistant list, read and check your tests

## How it works

- [Product vision](product/vision.md): what we are building and for whom
- [Architecture overview](architecture/overview.md): layers, services and how a run flows through them
- [Run engine](architecture/engine.md): exact execution behaviour, statuses and masking
- [Control plane](architecture/control-plane.md): the API service's endpoints, tables and configuration (being built)
- [Integrations](architecture/integrations.md): connector model, including Figma, Jira and CI tools
- [Architecture decisions (ADRs)](adr/README.md)

## Running it

- [Docker Compose stack](operations/docker-compose.md)
- [Kubernetes (Helm chart)](operations/kubernetes.md)
- [Secrets for flows (folder, Vault)](operations/secrets.md)
- [LLM gateway](operations/llm-gateway.md)
- [Security model](security/security-model.md)

## Developing it

- [Contributing](../CONTRIBUTING.md)
- [Repository structure](development/repo-structure.md)
- [Testing](development/testing.md)
- [Build plan](build-plan.md): the order of work, slice by slice, and how sessions pick up where the last stopped
- [Roadmap](roadmap.md) and [changelog](../CHANGELOG.md)
- [Design references](design/README.md): blueprint, wireframes and clickable prototype
