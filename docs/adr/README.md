# Architecture decision records

An ADR records one significant decision: the context, what we decided, and the consequences.
To add one, copy [template.md](template.md) to the next number and link it below.
ADRs are not edited after acceptance; a new ADR supersedes an old one.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-ai-authors-deterministic-runs.md) | AI writes and repairs tests; a deterministic engine runs them | Accepted |
| [0002](0002-temporal-orchestration.md) | Temporal for durable flow orchestration | Accepted |
| [0003](0003-typescript-everywhere.md) | TypeScript across the stack | Accepted |
| [0004](0004-docker-compose-first.md) | Docker Compose first, Kubernetes when scale or on-premises needs it | Accepted |
| [0005](0005-flows-as-yaml-in-git.md) | Flows are YAML files stored in the customer's Git repository | Accepted |
| [0006](0006-llm-gateway.md) | One LLM gateway with redaction and pluggable providers | Accepted |
| [0007](0007-pgvector-first.md) | pgvector before a dedicated vector database | Accepted |
| [0008](0008-nats-job-queues.md) | NATS JetStream for runner job queues | Superseded by 0017 |
| [0009](0009-npm-workspaces.md) | npm workspaces instead of pnpm and Turborepo | Accepted |
| [0010](0010-engine-as-library.md) | The run engine is a library shared by the CLI and the orchestrator | Accepted |
| [0011](0011-read-only-database-steps.md) | Database steps are read-only by default and use real parameters | Accepted |
| [0012](0012-datasets-beside-flows.md) | Datasets live beside flows; rows run isolated and one after another | Accepted |
| [0013](0013-suites-from-tags.md) | Suites are chosen by folders and tags, not suite files | Accepted |
| [0014](0014-web-channel-playwright.md) | Web channel on Playwright, with people-style targets and one session per run | Accepted |
| [0015](0015-ai-author.md) | The AI Author compiles one step per request, validated and reviewed before use | Accepted |
| [0016](0016-control-plane-api.md) | Control-plane API on NestJS with Kysely, zod and secret names only | Accepted |
| [0017](0017-orchestrated-runs.md) | Orchestrated runs: one activity per step, run state in Postgres, Temporal task queues instead of NATS | Accepted |
| [0018](0018-evidence-storage.md) | Evidence files in S3-compatible storage, with SeaweedFS in Docker Compose | Accepted |
| [0019](0019-schedules.md) | Schedules as Temporal schedules that start a fresh run when they fire | Accepted |
| [0020](0020-llm-interface.md) | One provider-neutral LLM interface in `packages/llm` | Accepted |
| [0021](0021-llm-gateway-service.md) | The LLM gateway as a small HTTP service that routes by task | Accepted |
| [0022](0022-pii-redaction.md) | PII redaction in the gateway with keyed placeholders | Accepted |
| [0023](0023-gateway-budgets-audit-cache.md) | Project budgets, audit log and response cache in the LLM gateway | Accepted |
| [0024](0024-model-catalogue-and-usage-dashboard.md) | Model catalogue, model choice and usage dashboard in the LLM gateway | Accepted |
| [0025](0025-free-and-low-cost-models.md) | Free and low-cost models in the gateway catalogue | Accepted |
| [0026](0026-studio-sign-in-with-keycloak.md) | Studio sign-in with Keycloak, roles enforced by the API | Accepted |
| [0027](0027-studio-edits-flow-files.md) | The studio edits flow files through the API, with the AI Author | Accepted |
| [0028](0028-visual-builder-yaml-source-of-truth.md) | The visual builder draws the YAML and writes back into it | Accepted |
| [0029](0029-connector-sdk.md) | Connectors share one SDK, and every outside write goes through an outbox | Accepted |
| [0030](0030-flows-from-github.md) | Projects take their flows from GitHub through the Chainwright GitHub App, one checkout per commit | Accepted |
| [0031](0031-studio-saves-as-pull-requests.md) | Studio saves of projects linked to GitHub become pull requests, one per person and flow file | Accepted |
| [0032](0032-pull-request-checks.md) | Pull requests into a linked branch run the project's chosen tests and report a commit status | Accepted |
| [0033](0033-jira-defects.md) | Failed runs file one Jira issue per failing test, through the outbox | Accepted |
| [0034](0034-parallel-data-rows.md) | Data rows run in parallel only when the flow asks, up to 16 at a time | Accepted |
| [0035](0035-datasets-from-queries.md) | Datasets can come from a read-only database query, run once when the run starts | Accepted |
| [0036](0036-parallel-flows.md) | The flows of a suite run in parallel only when the run asks, up to 16 at a time | Accepted |
| [0037](0037-browser-video-and-trace.md) | Browser videos and Playwright traces are recorded per run, opt-in, and kept as run evidence | Accepted |
| [0038](0038-stored-run-recordings.md) | Run recordings are stored with the run, in evidence storage, behind the run's read permission | Accepted |
| [0039](0039-author-explorer.md) | The Author explorer runs a flow's earlier steps to ground each web step in its real page | Accepted |
| [0040](0040-studio-explores-in-the-api.md) | The studio's Author explores in the API process, one fresh browser per step | Accepted |
| [0041](0041-demo-system-under-test.md) | The end-to-end demo tests Demo Money, a small system kept in the repository | Accepted |
| [0042](0042-demo-jira-stand-in.md) | The demo files its failure in Demo Jira, a local stand-in, reached over plain HTTP only by name | Accepted |
| [0043](0043-security-checks-in-ci.md) | CI audits dependencies with npm audit and scans for secrets with a script in the repository | Accepted |
| [0044](0044-ussd-runner.md) | The USSD runner plays the network's part over the CON/END HTTP callback | Accepted |
| [0045](0045-sms-via-telco-sim.md) | SMS steps read the inbox of Telco Sim, a stand-in SMS centre the system under test sends to | Accepted |
| [0046](0046-mcp-server.md) | The MCP server is a thin client of the API that acts with the caller's own token | Accepted |
| [0047](0047-test-data-manager.md) | Test data comes from seeded generators, data sets stored per project, and leased account pools | Accepted |
| [0048](0048-self-healing-and-triage.md) | Web steps heal from stored element fingerprints, changes go through review, and a Triage agent classifies failures | Accepted |
| [0049](0049-process-templates.md) | Process templates are flow files with a template section and {{name}} placeholders | Accepted |
| [0050](0050-templates-in-the-studio.md) | The studio makes tests from templates through the API, and projects keep their own in templates/ | Accepted |
| [0051](0051-run-notifications.md) | Projects post finished runs to chat channels by rules, through the connector outbox | Accepted |
| [0052](0052-tests-as-sheets.md) | Tests as sheets: one row per step, a plain-English expected result, and cw's own .xlsx files | Accepted |
| [0053](0053-testrail-results.md) | Each finished run sends its mapped tests' results to a new TestRail test run, through the outbox | Accepted |
| [0054](0054-zephyr-scale-results.md) | Each finished run sends its mapped tests' results to a new Zephyr Scale test cycle, as for TestRail | Accepted |
| [0055](0055-xray-results.md) | Each finished run imports its mapped tests' results into Xray as a new test execution | Accepted |
| [0056](0056-visual-checks.md) | Visual checks compare a screenshot with a baseline kept next to the flow | Accepted |
| [0057](0057-screenshot-reviews.md) | Server runs compare screenshots with approved baselines, and failed checks open reviews | Accepted |
| [0058](0058-figma-grounding.md) | The Author reads Figma prototypes as an outline of screens | Accepted |
| [0059](0059-figma-visual-checks.md) | Visual checks can compare with a Figma frame, rendered on each run | Accepted |
| [0060](0060-web-recorder.md) | The web recorder works out people-style targets in the page, as each event happens | Accepted |
| [0061](0061-mobile-steps-with-appium.md) | Mobile steps drive Appium over WebDriver, one action at a time | Accepted |
| [0062](0062-mobile-recorder.md) | The mobile recorder lists the screen and does what the person picks | Accepted |
| [0063](0063-load-tests-with-k6.md) | Load tests are `perf` steps that the engine turns into a k6 script | Accepted |
| [0064](0064-run-results-in-clickhouse.md) | Finished runs are copied to ClickHouse by the API, for trends and flakiness | Accepted |
| [0065](0065-helm-chart.md) | A Helm chart runs Chainwright's own services and points at the infrastructure you already run | Accepted |
| [0066](0066-secret-providers.md) | Flow secrets come from a provider picked by one setting, starting with Vault's key/value store | Accepted |
| [0067](0067-roles-per-project.md) | A project can give a signed-in person a role of its own, by Keycloak username | Accepted |
| [0068](0068-scim-people.md) | An organisation's directory keeps Chainwright's people in step through SCIM | Accepted |
| [0069](0069-scim-groups.md) | Projects give directory groups roles, kept in step through SCIM | Accepted |
| [0070](0070-brokered-sign-in.md) | People sign in with their organisation's account, brokered by Keycloak | Accepted |
| [0071](0071-tamper-evident-audit-log.md) | The audit log is a hash chain the database keeps, checked and exported through the API | Accepted |
| [0072](0072-git-host-interface.md) | One Git host interface, with GitHub as its first host | Accepted |
| [0073](0073-gitlab-connector.md) | GitLab as a Git host, signed in with an access token | Accepted |
| [0074](0074-bitbucket-connector.md) | Bitbucket Cloud as a Git host, signed in with an access token | Accepted |
| [0075](0075-azure-repos-connector.md) | Azure Repos as a Git host, signed in with a personal access token | Accepted |
