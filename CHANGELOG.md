# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Projects from Azure Repos in the API (ADR 0075): `PUT /v1/projects/:projectId/repository` takes
  `"provider": "azure-repos"`, with the Azure DevOps project as `owner` (names may have spaces). Saves become tagged pull
  requests, and `POST /v1/webhooks/azure-repos` takes Azure DevOps' service hook, checked by its basic authentication
  password. Pull requests run the chosen tests and get statuses on the commit and the pull request, and pushes pull
  the branch. New settings: `CW_AZURE_DEVOPS_TOKEN_FILE`, `CW_AZURE_DEVOPS_URL`, `CW_AZURE_DEVOPS_GIT_URL` and
  `CW_AZURE_DEVOPS_WEBHOOK_SECRET`. Migration 0030.
- Azure Repos as a Git host (ADR 0075): the new `@chainwright/azure-repos` connector signs in to Azure DevOps
  (dev.azure.com or Azure DevOps Server 2022 or later) with a personal access token, and implements the Git host
  interface. It keeps repositories by their id, saves with pushes, tags pull requests, and sets statuses on the commit
  and on its open pull requests. The SDK's webhook schemes can now take a shared secret as a Basic authentication
  password (`AZURE_REPOS_WEBHOOK`) and read the event from the body. A stand-in Azure DevOps runs the Git host
  contract. Linking Azure Repos in the API and the studio comes next.
- Projects from Bitbucket in the studio (ADR 0074): **Project settings** offers Bitbucket as a Git host, reading
  pasted Bitbucket addresses. Compose turns it on with `CW_BITBUCKET=on` and the token in
  `deploy/compose/bitbucket/token`, with `CW_BITBUCKET_WEBHOOK_SECRET`; the Helm chart has `bitbucket.enabled` and the
  Secret keys `bitbucket-token` and `bitbucket-webhook-secret`. New guide: [Tests from Bitbucket](docs/guides/bitbucket.md).
  The studio's end-to-end test runs the loop against a stand-in Bitbucket.
- Projects from Bitbucket Cloud in the API (ADR 0074): `PUT /v1/projects/:projectId/repository` takes
  `"provider": "bitbucket"`; saves become pull requests (labels on the description's last line);
  `POST /v1/webhooks/bitbucket` runs checks on pull requests (reported as build statuses, the full commit found from the
  webhook's short hash) and pulls on pushes. New settings `CW_BITBUCKET_TOKEN_FILE`, `CW_BITBUCKET_URL`,
  `CW_BITBUCKET_API_URL` and `CW_BITBUCKET_WEBHOOK_SECRET`; migration 0029. `GitHost` gains an optional `commit`.
- Bitbucket Cloud as a Git host (ADR 0074): a new `@chainwright/bitbucket` connector signs in with an access token and
  passes the Git host contract (repositories by UUID, saves through `/src`, pull requests with labels on a description
  line, build statuses, signed `pullrequest:*` and `repo:push` webhooks). The SDK adds `BITBUCKET_WEBHOOK`. Projects
  cannot be linked to Bitbucket yet; that comes with the API and studio.
- Projects from GitLab in the studio (ADR 0073): **Project settings** offers GitHub or GitLab when linking (GitLab
  projects in nested groups, pasted addresses included), and the studio uses GitLab's words for GitLab projects
  (merge request !7, **Merge request checks**). A pull request run's `pullRequest` now has `provider`. Compose reads
  `CW_GITLAB_URL`, `CW_GITLAB_API_URL` and `CW_GITLAB_WEBHOOK_SECRET` with the token in `deploy/compose/gitlab/token`;
  the Helm chart has `gitlab.url` and `gitlab.apiUrl` with the Secret keys `gitlab-token` and `gitlab-webhook-secret`.
  New guide: [Tests from GitLab](docs/guides/gitlab.md). The studio's end-to-end test runs the GitHub loop against a
  stand-in GitLab.
- Projects from GitLab in the API (ADR 0073): `PUT /v1/projects/:projectId/repository` takes `"provider": "gitlab"`
  and a group with subgroups as `owner`; saves become merge requests; `POST /v1/webhooks/gitlab` runs checks on merge
  requests (reported as pipeline statuses) and pulls on pushes. New settings `CW_GITLAB_TOKEN_FILE`, `CW_GITLAB_URL`,
  `CW_GITLAB_API_URL` and `CW_GITLAB_WEBHOOK_SECRET`; migration 0028 lets `repo_provider` be `gitlab`.
- The GitLab connector (`@chainwright/gitlab`, ADR 0073): GitLab (gitlab.com or self-managed) as a Git host, signed in
  with an access token, with merge requests, labels, pipeline statuses and its merge request and push webhooks, and a
  stand-in GitLab for tests. It passes the same Git host contract as GitHub. The connector SDK checks GitLab's
  webhook secret token (`GITLAB_WEBHOOK`). Linking projects to GitLab comes next.
- Pull request checks on the Git host interface: `GitHost` gains commit statuses, the host's webhook signature
  scheme and `readEvent`, which reads a verified webhook into events every host shares. `decidePullRequest` and
  `gitHostConnector` in the connector SDK give every host the same pull request trigger and commit status sink, and
  each host has its own webhook route (`POST /v1/webhooks/<host>`; GitHub's is unchanged). `gitHostContract` now
  also checks statuses and signed webhooks. No change in behaviour. See
  [integrations](docs/architecture/integrations.md#git-hosts) and ADR 0072.
- A Git host interface: `GitHost` in the connector SDK covers linking, pulling and saving flows as pull requests,
  GitHub implements it, and the API's repository and save code uses only the interface. `gitHostContract`
  (`@chainwright/connector-sdk/testing`) is the behaviour every host must have, run against GitHub's stand-in. No
  change in behaviour. See [integrations](docs/architecture/integrations.md#git-hosts) and ADR 0072.
- A tamper-evident audit log: the database chains each entry to the one before it with SHA-256 and refuses changes
  and deletes. `GET /v1/audit/verify` reports the first changed or removed entry, and catches a rewritten chain
  against a recorded checkpoint; `GET /v1/audit/export` downloads the log with its hashes as JSON Lines or CSV.
  Migration `0027` chains existing entries. See the
  [control plane](docs/architecture/control-plane.md#audit-log-built-in-slice-234-adr-0071) and ADR 0071.
- Sign-in with your organisation's account: `npm run keycloak:identity-provider` adds an OpenID Connect or SAML
  identity provider (Entra ID, Okta, ...) to the chainwright realm, brokered by Keycloak, optionally giving everyone
  from it a role. With `CW_STUDIO_SIGN_IN_PROVIDERS` (Helm: `studio.signInProviders`) the studio's sign-in page
  offers **Sign in with <Name>**, straight to that provider. See the
  [studio guide](docs/guides/studio.md#signing-in-with-your-organisations-account) and ADR 0070.
- SCIM groups: the directory keeps groups and their members in step at `/v1/scim/v2/Groups`, and a project gives a
  group a role with `PUT /v1/projects/:projectId/groups/:group`, so access follows group membership. A person's own
  project role still comes first. `GET /v1/groups` lists the directory's groups. New tables `groups`, `group_members`
  and `project_group_roles` (migration `0026`). See the
  [control plane](docs/architecture/control-plane.md#scim-built-in-slice-233a-adr-0068) and ADR 0069.
- SCIM people: with `CW_SCIM_TOKEN` set, an organisation's directory (Entra ID, Okta) creates, changes, turns off
  and removes people through SCIM 2.0 at `/v1/scim/v2`. A person turned off or removed is refused with 403
  `account_disabled` on every request, even with a valid sign-in. New `people` table (migration `0025`). See the
  [control plane](docs/architecture/control-plane.md#scim-built-in-slice-233a-adr-0068) and ADR 0068.
- Roles per project in the studio: pages inside a project show and hide actions by the person's role there, and the
  project's settings have a People section where admins give, change and remove roles. See the
  [studio guide](docs/guides/studio.md#roles-per-project).
- Roles per project for people: `PUT /v1/projects/:projectId/people/:username` gives a signed-in person a role inside
  one project that replaces their Keycloak role there, higher or lower; project admins manage them without granting
  above their own, and `GET /v1/me?project=` reports the role and actions inside a project. See the
  [API guide](docs/guides/api.md#13-roles-per-project-for-people) and ADR 0067.
- Flow secrets from AWS Secrets Manager: `CW_SECRETS_PROVIDER=aws` reads them from one JSON secret with the AWS SDK's
  usual credentials, on the API and the workers, in Docker Compose and with the Helm chart's
  `flowSecrets.provider: aws` (and `serviceAccount.annotations` for an IAM role). See
  [Secrets for flows](docs/operations/secrets.md) and ADR 0066.
- Flow secrets from HashiCorp Vault: `CW_SECRETS_PROVIDER=vault` reads them from one key/value secret, on the API and
  the workers, in Docker Compose and with the Helm chart's `flowSecrets.provider: vault`. See
  [Secrets for flows](docs/operations/secrets.md) and ADR 0066.
- Workers that scale with the work waiting on Kubernetes: the Helm chart's `orchestrator.autoscaling` scales each
  worker with KEDA on its Temporal queues, keeps it while runs are in progress and lets it go to zero afterwards. See
  [Kubernetes](docs/operations/kubernetes.md#autoscaling).
- The Helm chart's `trial.enabled`: small PostgreSQL, Temporal, storage and Keycloak inside the release for trying
  Chainwright on kind or a test cluster. CI installs the chart on kind for every commit and runs a flow through the
  API. See [Kubernetes](docs/operations/kubernetes.md#try-it).
- A Helm chart for Kubernetes (`deploy/helm/chainwright`): the API, studio, orchestrator workers (one Deployment per
  set of queues), LLM gateway and MCP server, pointed at the PostgreSQL, Temporal, storage, Keycloak and ClickHouse you
  already run, with passwords and keys from a Kubernetes Secret. See
  [Kubernetes](docs/operations/kubernetes.md) and ADR 0065.
- The studio's Trends page: the pass rate by day over 7 to 365 days, in every environment or one, the flaky tests
  with why and their latest results linking to their runs, and every test's pass rate and times. The trends API
  now gives each test's ten newest results (`recent`) (build plan 21.3, ADR 0064).
- Trends and flakiness in the API: `GET /v1/projects/:projectId/trends` gives each test's pass rate and duration by
  day over 1 to 365 days, in one environment or all, and marks flaky tests (passed and failed on the same commit, or
  without commits, alternating results); `GET .../trends/steps?test=` does the same for one test's steps. Read from
  ClickHouse; without it, 503 with how to set it up (build plan 21.2, ADR 0064).
- Finished runs are copied to ClickHouse for trends and flakiness: the API writes each run, its tests, steps and
  load test slices to four tables a few seconds after it finishes, from either executor, and retries while ClickHouse
  is down; a run copied again replaces its rows. Turned on with `CW_CLICKHOUSE_HOST` (and `CW_CLICKHOUSE_PORT`,
  `_USER`, `_PASSWORD`, `_DATABASE`, `_TLS`); in Compose with `--profile analytics`, whose ClickHouse is now pinned to
  26.8.66.20 with a health check. Runs record the commit their tests came from (build plan 21.1, ADR 0064).
- The studio shows load test results on the run page: the numbers (requests a second, failures, average, p50, p95,
  p99, slowest), each threshold met or missed, and charts of response times and requests a second over the test,
  with values on hover and a table of every 5-second slice. The environment form takes the `perf:` section. A load
  test's results are now one piece of evidence (`application/x-load-test-results+json`, the output data and the
  slices), and the first and last slices' rates are over the time the test ran in them (build plan 20.3b, ADR 0063).
- Load tests run through the API and the orchestrator: environments take a `perf:` section (`perf.k6` is refused;
  workers choose their k6 with `CW_K6`), the orchestrator image includes k6 v2.4.0 for the `chainwright-perf`
  queue, and runs keep the load test summary and requests over time inline (build plan 20.3a, ADR 0063).
- Load tests run with `cw run`: a `perf` step sends its request from many virtual users with k6 and passes when its
  thresholds are met, naming any it missed in plain words. The environment's new `perf:` section lists the hosts load
  tests may call and caps users and duration. Evidence has a summary, requests over time, the k6 script (with nothing
  from the flow in it) and k6's output (build plan 20.2, ADR 0063).
- Load test steps are designed (ADR 0063): a `perf` step's `request` can be copied from an API step
  (`request: { from: <step id> }`), its profile takes `thinkTime`, its thresholds are `avg`, `p50`, `p90`, `p95`,
  `p99`, `max`, `errors` and `throughput`, and `expect: { status }` says what a good response is. Validation checks
  them; the runner follows (build plan 20.1).
- `cw record --mobile` picks elements by name as well as number (`tap Views`, `type edit Chainwright`), waits for
  the screen to settle after each action, and gives the recorded step `timeout: 2m`. CI records the ApiDemos
  journey on an Android emulator from a script and runs the recording (build plan 19.6b).
- `cw record --mobile` records a mobile step: it lists the elements on the device's screen, does what you pick (tap,
  type, press a key, swipe) through Appium, and writes each action with a target in the names people see. Typed
  secrets are written as `${secrets.<name>}`. Lines can be piped in for scripted recordings (build plan 19.6a,
  ADR 0062).
- The AI Author writes mobile steps (build plan 19.5b): with `--explore` (or exploring in the studio) and a `mobile:` section, it runs the earlier steps on the device, opening the app when needed, and writes each mobile step against an outline of the screen it starts on, marked as untrusted data. Its prompt now describes the mobile actions and targets, and `--page` grounds web steps only.
- Self-healing for mobile steps (build plan 19.5a, ADR 0048 and ADR 0061): passing `tap`, `fill` and `read` actions keep fingerprints of their elements, and a missing element is matched against the screen with web's rules: `mobile.heal: suggest` names the likely element and proposes the fix, `use` goes on with it. Accepting a fix for a mobile step changes its target in the flow file.
- Mobile in the studio (build plan 19.4b): the environment form takes the `mobile:` section, and the run page lists a web or mobile step's actions, each marked passed or failed, above its screenshots. Web and mobile action logs (`text/x-action-log`) now stay inline in stored runs instead of becoming files.
- Mobile steps run from the API and the orchestrator: environments stored in the control plane take `mobile:` (checked like `--env-file`, with `passwordSecret` added to the secret names), and orchestrated runs keep one Appium session across steps on any `mobile` worker, ended when the flow finishes (build plan 19.4, ADR 0061).
- A `mobile-device` CI job runs the example mobile flows (`examples/mobile/`) on an Android emulator through Appium 4.1 and the UiAutomator2 driver, against Appium's sample app ApiDemos, pinned and checked by SHA-256 (build plan 19.3). `npm run validate:examples` also checks `examples/mobile`.
- Mobile steps run (build plan 19.2, [ADR 0061](docs/adr/0061-mobile-steps-with-appium.md)): `cw run` drives an Android app through an Appium 3 server named in the environment file's new `mobile:` section, with actions (`launch`, `tap`, `fill`, `press`, `scroll`, `swipe`, `hideKeyboard`, `waitFor`, `expect`, `read`, `screenshot`) and targets in the names people see (role and name, label, text, hint, test id, or XPath). One Appium session per run; screenshots, a transcript and the screen at failure as evidence; typed secrets masked. See [Mobile steps](docs/guides/mobile.md).
- Design for mobile steps ([ADR 0061](docs/adr/0061-mobile-steps-with-appium.md), build plan 19.1): they will drive an Appium 3 server over WebDriver, one action at a time, with targets in the names people see and a `mobile:` environment section. The [flow-format reference](docs/reference/flow-format.md) describes them as designed.

## [0.2.0] - 2026-12-29

Phase 2, "Process power" (build plan milestones M8 to M18). Release notes: [docs/releases/v0.2.0.md](docs/releases/v0.2.0.md).

### Added

- Release 0.2.0 (build plan 18.2): every package, `cw --version`, the MCP server and the OpenAPI document say 0.2.0.
- Security pass for Phase 2 (build plan 18.1): the secret scan also finds Figma tokens, Slack and Teams webhook URLs
  and signed workflow URLs, and the [security model](docs/security/security-model.md) covers the telco channels,
  the MCP server, the Triage agent, test data, notifications, test management, Figma and recording.
- Studio: **Record a test** records a web test by using the site in a browser the API runs, shown live on the
  page; the recorded actions are listed as they happen and saved as a new test or as the last step of one
  ([studio guide](docs/guides/studio.md#recording-a-test), build plan 17.2b).
- Recording sessions in the API (build plan 17.2, [ADR 0060](docs/adr/0060-web-recorder.md)): `POST /v1/projects/:projectId/recordings` opens a headless browser on an environment's site; `.../events` streams pictures of the page and the recorded actions as server-sent events, `.../input` clicks, types, presses keys and scrolls, and `.../finish` returns the flow file with the recorded step for the usual save. Authors only, two at a time per API, audited as `flow.record`.
- Web recorder (build plan 17.1, [ADR 0060](docs/adr/0060-web-recorder.md)): `cw record <file> [--url] [--env-file] [--step]` opens a browser and records clicks, typing, Enter and Escape, ticks and choices as a web step with people-style targets (label, placeholder, role and name; CSS only as a last resort), into a new flow or as a new step of an existing one. Typed values that look like secrets become `${secrets.<name>}` and are never written.
- Visual checks against the design (build plan 16.3, [ADR 0059](docs/adr/0059-figma-visual-checks.md)): `expect: { screenshot, figma: { frame: <link>, token: "${secrets.figma_token}" } }` compares the page with a Figma frame, rendered by Figma's images API on each run, instead of a stored baseline. A difference fails with the screenshot, the design and a difference image. Validation rejects a Figma token written in the flow. New `web.figmaApiUrl` setting.
- Tests from Figma designs (build plan 16.2, [ADR 0058](docs/adr/0058-figma-grounding.md)): `cw author --figma <link>` reads a Figma prototype through the Figma API and grounds web steps in an outline of its screens (texts, components and where each linked button goes), so the Author can write steps before the page is built. The token is the secret `figma_token` (`CW_SECRET_FIGMA_TOKEN`).
- Screenshot reviews in the studio (build plan 16.1c): **Screenshots** in a project's sidebar lists failed visual checks with the baseline, the new screenshot and the difference side by side, with **Approve as the baseline** and **Dismiss**, and filters by status. A run step whose visual check failed links to its review. `GET /v1/runs/:runId` steps gain `visual` (the screenshot, browser, outcome and changed share).
- Screenshot reviews (build plan 16.1b, [ADR 0057](docs/adr/0057-screenshot-reviews.md)): runs through the API and the orchestrator compare visual checks with the project's approved baselines. A check with no baseline, or one that differs, fails and opens a review with the screenshot, the baseline and the difference image; `GET /v1/projects/:projectId/screenshot-reviews` lists them, and `POST .../screenshot-reviews/:id/approve` (Author, audited as `screenshot.approve`) makes the screenshot the baseline for later runs. `.../dismiss` closes a review and keeps the baseline. Migration `0022_screenshots`.
- Visual checks (build plan 16.1, [ADR 0056](docs/adr/0056-visual-checks.md)): `expect: { screenshot: checkout }` in a web step compares the page, the whole scrolled page (`fullPage`) or one element (`target`) with a baseline screenshot, with masked areas (`mask`) and a `tolerance`. A difference fails the step with the screenshot, the baseline and a difference image (changes in red). `cw run --update-screenshots` saves new baselines as `screenshots/<flow id>/<name>-<browser>.png` next to the flow, to commit and review with it. [Web guide](docs/guides/web.md#visual-checks).
- Results in Xray (build plan 15.3b, [ADR 0055](docs/adr/0055-xray-results.md)): `PUT /v1/projects/:projectId/xray` links a Jira project in Xray (the project key, optionally the Jira site and a regional API address, and the names of the secrets with the API key's client id and secret, checked by signing in first). Each finished run then imports one test execution with a result per mapped test (PASSED, FAILED with the failing step and why, or TODO), linking back to the run; a test is mapped by the link's `cases` or the flow's `requirement: Xray:PAY-12`. Delivered through the outbox, so a lost answer never adds a second test execution. `GET /v1/runs/:runId` shows the test execution as `xray`. New connector `@chainwright/xray` with a stand-in for tests. [Guide](docs/guides/xray.md).
- Results in Zephyr Scale (build plan 15.3, [ADR 0054](docs/adr/0054-zephyr-scale-results.md)): `PUT /v1/projects/:projectId/zephyr` links a Jira project in Zephyr Scale (the project key, optionally the Jira site and the EU API address, and the API access token by secret name, default `zephyr_api_token`), checked with Zephyr Scale before it is saved. Each run that finishes from then on adds a test cycle with an execution per test mapped to a test case, by `requirement: Zephyr:PAY-T12` in the flow or by the link's `cases`: Pass, Fail (with the failing step and cause) or Not Executed, linking back to the run in the studio. `GET /v1/runs/:runId` answers `zephyr` with the cycle and its link. New `@chainwright/zephyr` connector; migration `0020_zephyr`. Guide: [Results in Zephyr Scale](docs/guides/zephyr.md).
- Results in TestRail (build plan 15.2, [ADR 0053](docs/adr/0053-testrail-results.md)): `PUT /v1/projects/:projectId/testrail` links a TestRail project (site, account email, project id, the suite for projects with several, and the API key by secret name, default `testrail_api_key`), checked with TestRail before it is saved. Each run that finishes from then on adds a TestRail test run with the tests mapped to cases, by `requirement: TestRail:C12` in the flow or by the link's `cases`, and a result for each (Passed, Failed with the failing step and cause, or Retest), linking back to the run in the studio. `GET /v1/runs/:runId` answers `testRail` with the test run's link. Run summaries keep each flow's `requirement`. New `@chainwright/testrail` connector; migration `0019_testrail`. Guide: [Results in TestRail](docs/guides/testrail.md).
- `cw import` (build plan 15.1b, [ADR 0052](docs/adr/0052-tests-as-sheets.md)): `cw import tests.xlsx --out flows/imported` makes a flow per test from a sheet, with a plain-English step per row (Step, What it does and Expected result become `name`, `intent` and `expected`) for `cw author` to compile. Columns are found by heading and only Test, Step and Channel are needed; a row with no Test continues the test above, and missing ids are made from the names. When the File column names the flow a test came from, its description, tags, requirement, data and context are kept. Rows it cannot use are listed with the reason. Guide: [Tests in Excel](docs/guides/excel.md#import).
- `cw export` (build plan 15.1, [ADR 0052](docs/adr/0052-tests-as-sheets.md)): `cw export flows --out tests.xlsx` writes the flows as an Excel workbook for business testers, one row per step with the test, file, part, the step's sentence, channel, what it does and the expected result. Steps gain an optional plain-English `expected`, which the AI Author turns into checks; without one, the export describes the step's checks in words. Guide: [Tests in Excel](docs/guides/excel.md).
- Notifications in the studio (build plan 14.3, [ADR 0051](docs/adr/0051-run-notifications.md)): **Project settings → Notifications** lists the Slack and Teams channels and rules, and Admins add and remove them and **Send a test message** to a channel, with Slack's or Teams' refusal shown next to the button. New `POST /v1/projects/:projectId/notifications/test`, which posts a test message straight away. Guide: [Notifications in Slack and Teams](docs/guides/notifications.md#in-the-studio).
- Notifications in Microsoft Teams (build plan 14.2, [ADR 0051](docs/adr/0051-run-notifications.md)): a notifications channel can be `{ "name": "qa-team", "type": "teams" }`, posting each run notice as an Adaptive Card through a Teams workflow webhook whose URL is in the secret `teams_webhook_url` (or the one `webhookSecret` names). The same rules apply: on failure, on recovery or on every run. New `@chainwright/teams` connector. Guide: [Notifications in Slack and Teams](docs/guides/notifications.md).
- Notifications in Slack (build plan 14.1, [ADR 0051](docs/adr/0051-run-notifications.md)): `PUT /v1/projects/:projectId/notifications` sets a project's chat channels (a Slack incoming webhook, or a bot token and a channel, each named by secret) and rules that post on `failure`, on `recovery` (the tests pass again after a failed run) or on `every_run`, optionally only in some environments. Each run posts once to each channel, through the connector outbox, with the failing tests, their step and cause, and a link to the run. New `@chainwright/slack` connector and `CW_SLACK_API_URL` setting; migration `0018_notifications`. Guide: [Notifications in Slack](docs/guides/notifications.md).
- New test from a template in the studio (build plan 13.3, ADR 0050): **New from a template** on the Tests page lists Chainwright's templates and the project's own (`templates/` in its flows folder), and a form with a field per parameter makes the test and opens it; linked projects get a pull request. The API serves them: `GET /v1/projects/:projectId/templates` and `POST /v1/projects/:projectId/templates/:name/flow`. The API image now includes `templates/`. ADR 0049 is corrected: placeholders in keys are filled in too.
- The `loan-disbursement`, `sim-swap-check` and `kyc-upgrade` templates (build plan 13.2c). Demo Money does not serve these, so their defaults are examples to change with `--set`; a test checks that every template Chainwright ships makes a valid flow. Each has an entry in the [Process templates guide](docs/guides/templates.md#templates-in-chainwright).
- The `p2p-transfer` and `airtime-top-up` templates, and the `cash-out` template made runnable as it is (build plan 13.2b): its agent-portal step now has browser actions, and the menu choices, screen and SMS texts, API paths and balance query are parameters whose defaults match Demo Money. `examples/demo/env/templates.yaml` runs the three against Demo Money, and an integration test makes each with `cw new` and runs it there. Each has an entry in the [Process templates guide](docs/guides/templates.md#templates-in-chainwright).
- Demo Money sends money and buys airtime (build plan 13.2): `POST /api/transfers` and `POST /api/airtime`, USSD menu options **4. Send money** and **5. Buy airtime**, a receipt SMS for each (and a message to the recipient of a transfer), and reversals for both. Transactions show their `kind` and `counterparty`; an existing `demo_money` database gains the columns when Demo Money starts. See [the demo guide](docs/guides/demo.md#what-demo-money-has).
- Process templates and `cw new` (build plan 13.1, [ADR 0049](docs/adr/0049-process-templates.md)): `cw new` lists the templates and `cw new --template cash-out --set msisdn=... --set agent=...` writes a flow that validates, asking in a terminal for values not given. A template is a flow file with a `template:` section (title, description, parameters with defaults, examples and choices) and `{{name}}` placeholders; `--templates <folder>` adds a team's own. The first template is `cash-out`. Guide: [Process templates](docs/guides/templates.md).
- Triage on the run page and in Jira (build plan 12.5c, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): the studio's run page shows why each failing test most likely failed (**Product bug**, **Test needs updating**, **Environment problem** or **Flaky test**, how sure, from a rule or the model, the evidence and a next step), in the summary and on the failing step, and fills it in without a reload when triage finishes. Jira issues and comments include the triage; a failed run's defects wait for triage, at most 60 seconds.
- Triage by model (build plan 12.5b, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): with `CW_GATEWAY_URL` set, a failed test no rule classifies goes to the LLM gateway's `triage` task for its project (redacted and budgeted like every gateway call) with the step, its failed checks, evidence excerpts and recent results, and the answer (`product_bug`, `test_needs_update`, `environment` or `flaky`, with confidence, summary, evidence and next step) is stored with `source: "model"`. Failures with the same step and message share one call, and a run makes at most ten; anything the model is not asked about or cannot answer stays not classified, saying why.
- Triage of failed runs by rules (build plan 12.5, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): a few seconds after a run with failed tests finishes, each failing test is classified, whichever executor ran it, and `GET /v1/runs/:runId` returns it as `triage` (category, confidence, summary, evidence, next step, and the rule). An unreachable system or a 502, 503 or 504 is `environment`, a missing element healing found is `test_needs_update`, and a test that failed at the same step before and passed since is `flaky`; anything else is not classified yet. Stored in a new `run_triage` table (migration `0017_run_triage`); triage never changes a result. Step messages for network failures now say why (`fetch failed: connect ECONNREFUSED 127.0.0.1:8081`).
- The review queue in the studio (build plan 12.4c, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): **Proposed fixes** in the sidebar lists the fixes self-healing found, each with the change in one line, the match, how many runs found it, the element as it was and the page as it is now with the likely element outlined, and what matched. Authors accept (as a pull request for a linked project) or reject each one; filters show waiting, accepted, rejected, stale or all. The run page shows a failed step's **Likely fix** and links a step to its proposed fix.
- Accepting a proposed fix (build plan 12.4b, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): `POST /v1/projects/:projectId/heal-proposals/:proposalId/accept` (Authors and up, audited as `heal.accept`) changes only that target of that step in the flow file, keeping comments and every other line; a project linked to GitHub gets the change as a commit and pull request instead (ADR 0031). When the file no longer has the old target there, the proposal becomes `stale`, nothing is written, and the answer is 409 `proposal_stale`. An accepted fix is not opened again by later runs.
- Proposed fixes (build plan 12.4, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): each fix self-healing finds is kept with the project in a new `heal_proposals` table (migration `0016_heal_proposals`), one per flow file, step, action and new target, with the score, what matched, the best three, the element as it was in its last passing run and the "Likely fix outlined" screenshot. Runs that find the same fix again count it instead of adding another. `GET /v1/projects/:project/heal-proposals` lists them (`?status=proposed`, the default, `accepted`, `rejected`, `stale` or `all`), and `POST /v1/projects/:project/heal-proposals/:id/reject` (Authors and up, audited as `heal.reject`) rejects one: that fix is not proposed again for that step, and `heal: use` does not use it. In both executors. See [the web guide](docs/guides/web.md#when-the-page-changes-self-healing).
- The heal option everywhere (build plan 12.3e, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): schedules take `heal` (`off`, `suggest` or `use`; `null` on `PATCH` clears it) and every run they start uses it; the MCP server's `start_run` takes `heal` and reports how many steps healed and how each one did; the studio's run form has **If an element is missing** (as the environment says, suggest a fix, use the likely element, or do not look), and the run page marks healed steps, says which target was missing and which element the run used instead, counts healed steps and shows the run's choice. "Run again with the same values" keeps the choice. The CLI has no `--heal`, because `cw run` keeps no fingerprints. See [the studio guide](docs/guides/studio.md#runs).
- Healing within a run (build plan 12.3d, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): with `heal: use` in the environment's `web:` section, or the new run option `"heal": "use"` on `POST /v1/projects/:project/runs` (which wins over the environment; `off` and `suggest` too), a web action whose element is missing is tried on the likely element, and when that works the step passes, marked healed. The rest of the flow run uses the new target wherever a step names the old one. Healed steps count as passed; the run detail shows `heal.used` (and `carried`), `summary.steps.healed` counts them, and the JUnit report adds a `healed` property and a `system-out` line. Nothing carries over to the next run, the flow file is not changed, and the healed element does not replace the stored fingerprint. In both executors. The engine gains `RunOptions.heal` and `HealMode`. See [Keeping a run going](docs/guides/web.md#keeping-a-run-going-heal-use).
- Healing by meaning (build plan 12.3c, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): when the LLM gateway has an embedding model (an `embed:` section), a missing web element's name is also compared by meaning with the names of the 20 best matches by rules, so a button reworded from "Log in" to "Continue" in the same form is named as the likely fix. Meaning replaces the spelling score of the name only when it is higher, so it never rescues an element in another form or of another kind. The fingerprint's vector is stored with its model and reused. Without an embedding model, or when the gateway cannot be reached, the result is the rules result. The orchestrator gains `CW_GATEWAY_URL` and `CW_GATEWAY_TOKEN` (set in Compose); the API uses its existing ones. The engine gains `Healer.similarity`, `meaningPool` and `cosine`; `StoredFingerprints` takes a `TextEmbedder`. See [the web guide](docs/guides/web.md#when-the-page-changes-self-healing).
- Embeddings in the LLM gateway (build plan 12.3b, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): a new `embed:` section in the gateway file names an OpenAI-compatible `/embeddings` server (OpenAI, Ollama, vLLM, LM Studio; `baseUrl`, `model`, optional `apiKeyEnv`, `label` and `price`), and `POST /v1/embed` turns up to 64 texts into vectors with it. Embed calls take the same tokens and project header as completions, are redacted first, count against the project's budget, show on the dashboard and are audited (task `heal:embed`). Without an `embed:` section the gateway answers `404 embed_not_configured`. `packages/llm` gains `OpenAiCompatibleEmbedder`, `GatewayClient.embed` and the `not_configured` error code. Self-healing starts using it in 12.3c. See [Embeddings](docs/operations/llm-gateway.md#embeddings).
- Healing candidates by rules (build plan 12.3, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): when a web action in a run through the API or the orchestrator cannot find its element, Chainwright compares the page's buttons, links and fields with the element's stored fingerprint (name, text, labels, containers, attributes, place) and, when one is a clear winner (a match of 0.80 or more, 0.10 ahead of the next), names it in the step's message ("It is probably button \"Sign in\" now (match 0.84)") with a readable target that finds only it. The step still ends in error and the flow file is not changed. `GET /v1/runs/:runId` returns the result as each step's `heal` (candidate, evidence, the three best matches, or why there is none), with a screenshot that outlines the element. A new environment setting `web.heal` (`suggest` by default, or `off`) turns it off. The engine gains `RunOptions.healer` and `file`, `StepResult.heal`, and `rankElements` and `targetsFor`. See [the web guide](docs/guides/web.md#when-the-page-changes-self-healing).
- Element fingerprints (build plan 12.2, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): runs through the API, the orchestrator, schedules and pull request checks now remember each element a passing web step used: its role and accessible name, tag, text, allow-listed attributes, labels and nearest heading, named containers, position, page and a small PNG of it. They are read before each `click`, `fill`, `select`, `check`, `uncheck`, `press` and `read`, never for `expect` or `waitFor`, never include typed values, and are masked like the rest of the run. The new `element_fingerprints` table (migration `0015_element_fingerprints`) keeps the latest per project, flow file, step and action, with an empty pgvector `embedding` column for healing. **The control-plane Postgres now needs the pgvector extension**; the Compose image already has it, and CI's Postgres moves to `pgvector/pgvector:pg16`. The engine's `RunOptions.fingerprints` turns recording on; `cw run` does not record them. See [the web guide](docs/guides/web.md#what-a-fingerprint-holds).
- Self-healing and triage design (build plan 12.1, [ADR 0048](docs/adr/0048-self-healing-and-triage.md)): passing web actions will record a masked fingerprint of their element (role, accessible name, text, allow-listed attributes, nearby labels, position) stored per project with a pgvector embedding column; when an action's element is missing, candidates on the page are ranked by rules, then by embedding similarity when the gateway has an `embed` route, and only a clear winner (score 0.80 or more, 0.10 ahead) becomes a proposed fix with a unique people-style target. `expect` and `waitFor` never heal. A new `heal` setting (`off`, `suggest` by default, or `use`) decides whether a run only proposes the fix or also uses it for the rest of that run, marked as healed in the summary and JUnit; flow files change only when an Author accepts a fix in the review queue (directly or as a pull request). A Triage agent will classify each failing test as product bug, test needs updating, environment or flaky, by rules first and then the gateway's `triage` route, without changing the run's result. Build plan slices 12.2 to 12.5 build it.
- Run again with the same values (build plan 11.5b, [ADR 0047](docs/adr/0047-test-data-manager.md)): the studio's run page shows the run's seed, and once the run has finished, Runners and above can start it again with the same tests, environment, options and seed, so generated values repeat. The new run links back to the one it repeats. See [the studio guide](docs/guides/studio.md#runs).

- Test data in the studio (build plan 11.5, [ADR 0047](docs/adr/0047-test-data-manager.md)): a **Test data** page lists a project's data sets with the rows leased now; Authors create one by pasting CSV, YAML or JSON, replace its rows and delete it. A data set's page shows its rows and, under **Leased now**, each row a run holds (row, run, test file, how long, held or expired), with a **Release** button for a stuck run's row. New API endpoints `GET /v1/projects/:projectId/data-sets/:name/leases` and `DELETE .../leases/:leaseId` (Author, audited as `pool_lease.release`); the data set list gains `leased`. See [the studio guide](docs/guides/studio.md#test-data).

- Pools in Temporal (build plan 11.4c, [ADR 0047](docs/adr/0047-test-data-manager.md)): runs in Temporal workers and scheduled runs now run flows with `data: { pool }` instead of listing them as problems. Each of the flow's `take` runs is stored without a row; the `flowRun` workflow leases a free row in an activity before the first step (in the same `pool_leases` table as in-process runs), waits on a durable timer that looks again every 15 seconds while every row is held, up to `wait`, renews the lease every minute while the flow runs and releases it after teardown. A run that gets no row fails without a step, naming who holds the rows. New `run_flows` columns `pool`, `lease_id` and `error` (migration `0014_run_flow_pools`). See [the engine](docs/architecture/engine.md).

- Pool leases in the control plane (build plan 11.4b, [ADR 0047](docs/adr/0047-test-data-manager.md)): runs through the API now run flows with `data: { pool }`, leasing rows of the project's stored data set in the new `pool_leases` table (migration `0013_pool_leases`). A lease is exclusive per project, pool and row key across runs and API instances, lasts 5 minutes, is renewed every minute and is released after teardown; expired leases are taken over, and the API frees the leases of runs interrupted by a restart. A run with no free row waits up to the flow's `wait`, then fails naming the flow files and runs holding the pool's rows. The run summary's rows show each lease; `row` is refused for pool flows. Runs through Temporal and schedules list pool flows as problems until 11.4c. See [Data sets](docs/architecture/control-plane.md#data-sets-built-in-slice-113b-adr-0047).

- Pools in flows and the CLI (build plan 11.4, [ADR 0047](docs/adr/0047-test-data-manager.md)): `data: { pool: agents, take: 1, wait: 10m }` runs a flow `take` times, each run on a row of the data set `agents` that it leases before its first step and releases after teardown. `cw run` leases within its own process, so its parallel rows and flows never hold the same row; a run that waits longer than `wait` (default 10m, at most 60m) fails without running a step, with a message naming the pool and the flows holding its rows. `_key` names each row (two rows with one key are an error), each run's result records its lease (`lease: { pool, key }`), and JUnit reports a run that got no row as an error. Runs through the API refuse pool flows until 11.4b. See [Accounts that only one test uses at a time](docs/guides/test-data.md#accounts-that-only-one-test-uses-at-a-time-pools).

- Data sets in the control plane (build plan 11.3b, [ADR 0047](docs/adr/0047-test-data-manager.md)): `GET /v1/projects/:projectId/data-sets` and `GET`, `PUT` and `DELETE .../data-sets/:name` store named rows per project, sent as rows or as CSV, YAML or JSON text (at most 10,000 rows and 1 MB; Viewers read, Authors change; audited). Secret values are refused with `400 secret_value`; `secret:<name>` cells are kept. Runs from the API, the studio, MCP clients, schedules and pull request checks now run flows with `data: { set }` once per row: the rows are copied in when the run starts (in-process and through Temporal), the run records each data set's hash in `selection.dataSets`, and the rows' secret references join the secrets the run reads and masks. New table `data_sets` (migration `0012_data_sets`). The API's request size limit is now 2 MB. See [Data sets](docs/architecture/control-plane.md#data-sets-built-in-slice-113b-adr-0047).

- Data sets in flows and the CLI (build plan 11.3, [ADR 0047](docs/adr/0047-test-data-manager.md)): `data: { set: agents }` runs a flow once per row of a named data set. `cw run`, `cw validate` and `cw list` read `agents.csv`, `.yaml`, `.yml` or `.json` from `--data-sets <folder>` (default `data-sets`). In any dataset, a cell `secret:<name>` refers to a secret: the step that reads it gets the secret's value (`CW_SECRET_<NAME>` locally), masked everywhere. See [Secrets in rows](docs/guides/test-data.md#secrets-in-rows).

- Generated values (build plan 11.2, [ADR 0047](docs/adr/0047-test-data-manager.md)): flows can write `${gen.uuid}`, `${gen.digits(n)}`, `${gen.int(min, max)}`, `${gen.alnum(n)}`, `${gen.msisdn}`, `${gen.email}` and `${gen.pick(...)}` in `context` and step fields for fresh values each run. Values come from the run's seed and where they are written, so a retry sends the same value, each data row gets its own, and a run started with an earlier run's seed sends the same values again: `cw run --seed`, `seed` in `POST /v1/projects/:projectId/runs` and in the MCP server's `start_run`. The seed is printed after `cw run`, and is in `--json` output, the JUnit report (`chainwright.seed`), and the run's `selection` and `summary`; schedules and pull request checks always use a new one. Validation refuses unknown generators, wrong arguments, generators in database queries for `data:`, and context values that read other values. See [Generated values](docs/reference/flow-format.md#generated-values-gen) and the [test data guide](docs/guides/test-data.md#fresh-values-for-every-run).

- Test data manager design (build plan 11.1, [ADR 0047](docs/adr/0047-test-data-manager.md)): generators in expressions (`${gen.uuid}`, `${gen.digits(n)}`, `${gen.int(min, max)}`, `${gen.alnum(n)}`, `${gen.msisdn}`, `${gen.email}`, `${gen.pick(...)}`) seeded per run by where they are written, so retries and reruns with the run's seed get the same values; data sets stored per project and used with `data: { set: name }`, with `secret:<name>` cells instead of secret values; and pools, `data: { pool: name, take, wait }`, whose rows are leased in Postgres to one flow run at a time. The [flow format reference](docs/reference/flow-format.md) describes the design; it is built in 11.2 to 11.5.

- MCP server over Streamable HTTP (build plan 10.4, ADR 0046): the `mcp` Compose service (`apps/mcp/Dockerfile`) serves AI assistants at `http://127.0.0.1:8073/mcp`, statelessly, for both 2025 and 2026 MCP clients. Each request carries the caller's own token (`Authorization: Bearer`), which is forwarded to the API and kept nowhere; requests without one are refused with a plain message. Web pages may call it only from origins in `CW_MCP_ALLOWED_ORIGINS`. Outside Docker, `cw-mcp-http`. The [MCP guide](docs/guides/mcp.md) shows Claude Code and Claude Desktop configurations for stdio and HTTP, and a new CI job (`mcp-guide`, `npm run check:mcp-guide`) connects to each of them as written and runs `public-api-smoke` through them. This completes M10.

- MCP server, run tools and prompts (build plan 10.3, ADR 0046): `start_run` starts a run (paths, tags, environment, row, fail-fast) and waits up to `waitSeconds` (default 60, at most 300) by reading it every 2 seconds, with progress notifications, instead of the API's `wait: true`; a run still going is answered with its id. `list_runs` lists a project's latest runs, and `get_run` reads one run with each failed step's message, the checks that failed (expected and actual) and evidence as short-lived links (`steps: "all"` and `outputs: true` show more). Prompts `run_tests`, `explain_failure` and `draft_flow`, and the resource `chainwright://reference/flow-format`, copied from the docs page by `npm run sync:mcp-reference`. The API records runs started with the header `X-Chainwright-Client: mcp` as `trigger: "mcp"`, and the studio shows them as started "through an AI assistant (MCP)". The [MCP guide](docs/guides/mcp.md) covers them.

- MCP server, read tools (build plan 10.2, ADR 0046): `apps/mcp` (`cw-mcp`) serves AI assistants over stdio with the official MCP SDK (2.4.0). Tools `list_projects`, `list_environments`, `list_flows`, `read_flow` and `validate_flow` call the API with the caller's token (`CW_API_URL`, `CW_TOKEN`), so its role and project limit apply; failures come back as plain tool errors. New guide: [MCP server](docs/guides/mcp.md). The API gains `POST /v1/projects/:projectId/flows/validate` (any role), which checks flow text as if it were saved at a path and stores nothing.

- MCP server design (build plan 10.1, [ADR 0046](docs/adr/0046-mcp-server.md)): AI assistants will list, read, validate and run tests through `apps/mcp`, a thin client of the API that acts with the caller's own token (so roles and project limits apply and secret values are never reachable). Tools: `list_projects`, `list_environments`, `list_flows`, `read_flow`, `validate_flow`, `start_run`, `list_runs` and `get_run`; prompts `run_tests`, `explain_failure` and `draft_flow`; the flow-format reference as a resource. It runs over stdio and, in Compose, over Streamable HTTP. The [architecture overview](docs/architecture/overview.md#mcp-server-for-ai-assistants) names the tools.

- The whole cash-out demo (build plan 9.5): Demo Money sends each cash-out's receipt SMS over SMPP to Telco Sim (`DEMO_MONEY_SMPP_HOST`, `_PORT`, `_SYSTEM_ID`, `_PASSWORD_FILE`, `_SMS_SENDER`; set in Docker Compose), and the demo's **Agent cash-out** flow is now the reference flow across every channel: it withdraws over USSD, then checks the transactions API, the wallet balance, the receipt SMS and the agent portal. It runs from the studio and the API through Temporal, and with the `double-fee` fault on it fails at the balance check. Both demo environments gain an `sms:` section; local runs need `CW_SECRET_TELCO_SIM_TOKEN`. The [demo guide](docs/guides/demo.md) is updated.

- SMS steps from the API and the studio (build plan 9.4): environments stored in the control plane take the `sms:` section (checked like `--env-file`; its `tokenSecret` joins the environment's secret names), and runs, schedules, pull request checks and **Explore the real pages** pass it on. In Temporal, an SMS wait with more than 30 seconds left checks the inbox for 5 seconds, then waits 10 seconds in a durable timer, so a long wait holds no worker and survives worker restarts; the run page shows the message received. In the engine, adapters get a per-run `memory` kept in the run state (the SMS adapter keeps the messages it matched there) and can hand back a long wait with `WaitAgain`.

- SMS steps run (build plan 9.3, ADR 0045): `cw run` waits for an SMS in the inbox named in the environment file's new `sms:` section (`inbox`, `tokenSecret`, `pollInterval`), today Telco Sim's. A step passes when a message to `waitFor.to` arrives that matches `from` and `contains`, and returns `id`, `text`, `from`, `to`, `receivedAt` and `waitedMs`; regex extraction reads the text. No match within the wait (default 30s) fails the step, with the latest messages to that number as evidence. An SMS step's time limit is its wait plus 5 seconds. Adapters get the run's start as `runStartedAt`. New guide: [SMS steps](docs/guides/sms.md), and an example, `examples/flows/sms-otp.flow.yaml`.

- Telco Sim (build plan 9.2, ADR 0045): a stand-in SMS centre, `services/telco-sim`. Systems under test send SMS to it over SMPP 3.4 (port 2775: transmitter, transceiver and receiver binds, `submit_sm` with GSM 7-bit, Latin-1 and UCS-2 text, long messages joined from their parts, delivery receipts) or over HTTP (`POST /api/messages` on port 8072). The inbox API `GET /api/messages?to=&since=&now=&limit=` lists them newest first and corrects `since` for clock differences, and an inbox page at `/` shows them. Messages stay in memory. It runs in Docker Compose under the `telco` and `demo` profiles; `npm run demo:seed` writes its secrets (`telco_sim_token`, `telco_sim_smpp_password`) and starts it. The package also exports an SMPP client. New guide: [Telco Sim](docs/guides/telco-sim.md).

- SMS design (build plan 9.1, ADR 0045): SMS steps will wait for messages in the inbox of **Telco Sim**, a stand-in SMS centre that the system under test sends to over SMPP 3.4 or HTTP, read with a new `sms:` environment section (`inbox`, `tokenSecret`, `pollInterval`). Only messages that arrived after the step started count, with Telco Sim correcting for clock differences. Outputs will be `text`, `from`, `to`, `receivedAt` and `waitedMs`, and long waits will hold no worker in Temporal. The [flow format](docs/reference/flow-format.md), [engine](docs/architecture/engine.md) and [CLI](docs/guides/cli.md) pages describe the design; Telco Sim arrives in 9.2 and the runner in 9.3.

- USSD in the studio (build plan 8.4b): the run page shows a USSD step's session as a conversation (what was dialled and replied, each screen, how the session ended), and the environment form's YAML box takes the `ussd:` section. USSD transcripts (content type `text/x-ussd-session`) stay inline in stored runs instead of going to evidence storage. The AI Author writes USSD steps: its prompt has the full USSD step format and the environment's USSD service code and phone number, and with exploring on (`cw author --explore`, or **Explore the real pages**) it dials the code and is shown the first screen, wrapped as untrusted data, to choose menu numbers. In the engine, `FlowExplorer.ussdMenu()` and `USSD_SESSION_TYPE`.

- USSD in the API and the orchestrator (build plan 8.4a): environments stored in the control plane take the `ussd:` section (checked like `--env-file`, secret values refused), and runs in both executor modes, schedules, pull request checks and the studio's **Explore the real pages** pass it to the USSD runner; USSD steps run on the `chainwright-telco` queue. `npm run demo:seed` gives the demo's `stack` environment Demo Money's USSD callback, so **Agent cash-out over USSD** runs from the studio through Temporal. `cw author --explore` also runs earlier USSD steps.

- Demo Money USSD menu (build plan 8.3): `POST /ussd` answers `*123#` over the CON/END callback with the balance, a cash-out at an agent (agent number, amount, a confirmation with the fee, PIN) and a mini statement. Cash-outs share the API's code, so the `double-fee` fault applies. New demo flow `examples/demo/flows/payments/cash-out-ussd.flow.yaml`, and `examples/demo/env/local.yaml` gains a `ussd:` section. The [demo guide](docs/guides/demo.md) shows it passing and failing at the balance check with the fault on.

- USSD steps run (build plan 8.2, ADR 0044): `cw run` dials the USSD application named in the environment file's new `ussd:` section (`url`, `serviceCode`, `msisdn`, `networkCode`, `screenTimeout`, `protocol: callback`), sends each reply over the CON/END HTTP callback, and returns `screens`, `finalScreen`, `ended`, `sessionId` and `durationMs`, with a transcript as evidence. USSD steps take an optional `msisdn` and need only `session` or `inputs` to run. A session that ends before every reply is sent fails the step with the last screen; slow screens, error statuses and answers that are not USSD stop it with a plain message. A reply containing `*` gets a validation warning. In the engine: `UssdAdapter`, `parseUssdConfig` and `createDefaultAdapters({ ussd })`. New guide: [USSD steps](docs/guides/ussd.md).

- USSD runner design (build plan 8.1, ADR 0044): Chainwright will play the mobile network's part for `ussd` steps, talking to the USSD application over the CON/END HTTP callback most aggregators use, with a new `ussd:` environment section, an optional `msisdn` on the step, and the outputs `screens`, `finalScreen`, `ended`, `sessionId` and `durationMs`. The [flow format](docs/reference/flow-format.md), [engine](docs/architecture/engine.md) and [CLI](docs/guides/cli.md) pages describe the design; the runner itself arrives in 8.2.

### Changed

- Datasets no longer accept secret values: a value in a column whose name ends in a secret word (`pin`, `password`, `token`, `otp`, `secret`, `apiKey`, ...) is now an error in `cw validate`, `cw run` and runs through the API, in dataset files, inline rows and `--data`. Write `secret:<name>` in the cell instead (build plan 11.3).

- SMS steps count messages that arrived after the **run** started, not after the SMS step started, and skip messages an earlier SMS step of the run already matched (ADR 0045, amended). The SMS is usually sent during an earlier step, such as the cash-out, so the first design ignored the very message the flow waits for.

- A step whose queue no worker serves (for example USSD steps when no worker serves `telco`) no longer waits forever: after 10 minutes it ends in `error` with a message naming the queue and the `CW_WORKER_QUEUES` value that serves it, and the run goes on to its cleanup.

### Fixed

- With Temporal, an API that stops while it waits for a run's workflow now stops waiting cleanly instead of failing when the Temporal connection closes; the workers finish the run and store its result as before.

### Security

- The MySQL driver `mysql2` moves from 3.24.6 to 3.25.0, which fixes a high-severity advisory (GHSA-f763-mv98-7rv9: SQL injection when the server runs in `NO_BACKSLASH_ESCAPES` SQL mode). The CI security job caught it.
- The SQL Server driver `tedious` moves from 20.3.9 to 20.4.4, which fixes a high-severity advisory (GHSA-2mw9-3rwf-qwcg: a server could send a packet-size change that put the driver into an endless loop). The CI security job caught it the day after release 0.1.0.

## [0.1.0] - 2026-12-14

The first release: the MVP of build plan Phase 1 (milestones M1 to M7). Release notes: [docs/releases/v0.1.0.md](docs/releases/v0.1.0.md).

### Added

- Security pass (build plan 7.3, ADR 0043): a new `security` job in CI runs `npm run audit:deps` (`npm audit`, failing on moderate or worse) and `npm run secret-scan`, a scan of the tracked files and, with `-- --history`, every commit for provider keys, Chainwright tokens, private keys, signed JSON web tokens and passwords in connection URLs (masked in its output; `secret-scan: allow` marks a deliberately fake value). Neither found anything today. The studio now sends security headers on every page: it refuses to be shown in a frame on another site (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), and sends `nosniff`, `Referrer-Policy: same-origin` and a `Permissions-Policy`. The [security model](docs/security/security-model.md) now starts with a threat model (assets, trust boundaries, threats and what stops them, residual risks) and a review log, and its identity, runtime and supply-chain sections say what is built.

- Getting started with the full stack (build plan 7.2): `npm run stack:env` writes `deploy/compose/.env` from `.env.example` with a new random value for every `CHANGE_ME` and a bootstrap token, never overwriting an existing file, and `docker compose up -d` then brings up everything. With the new `CW_SAMPLE_DATA=on` (Compose's default; the API's default is off), the API adds an **Examples** project (the repository's example flows) and its **public** environment on a start with an empty database, so the studio has tests to run straight away; the audit log names `system:sample-data`. The [getting-started guide](docs/guides/getting-started.md) now starts with the full stack: settings, start, sign-in, the sample tests, the API, plain-English tests and the demo; the command-line path follows. The README's status table and quick start are brought up to date. The [API guide](docs/guides/api.md) walks through its own project, `walkthrough`, so it works next to the sample data; CI writes its throwaway `.env` with `npm run stack:env`.

- The end-to-end demo files its failure in Jira (build plan 7.1c, ADR 0042): **Demo Jira**, a small local stand-in for Jira Cloud in `services/demo-money` (the REST calls Chainwright's connector makes, with basic authentication, issue pages and **Mark as done**, issues in memory), runs in Docker Compose under the `demo` profile as `demo-jira` on port 8071. `npm run demo:seed` now also writes `demo_jira_token`, builds and starts Demo Jira, and links the demo project to it, unless the project is linked to another Jira site. The API's new `CW_JIRA_HTTP_HOSTS` names hosts a Jira site may use over plain HTTP (Compose: `demo-jira`); every other site must still be `https://`. The [demo guide](docs/guides/demo.md) now walks the whole loop, from the plain-English test to the filed issue.

- The end-to-end demo in the stack (build plan 7.1b): `npm run demo:seed` writes the demo's missing secret files in `deploy/compose/secrets/` (random values; the PIN is 1357), starts Demo Money with `--profile demo`, and creates the `demo` project (tests folder `demo/flows`) with its `stack` environment (`examples/demo/env/stack.yaml`) through the API; running it again brings them up to date. It uses `CW_TOKEN` (an all-projects Admin token), or `CW_BOOTSTRAP_TOKEN` from `deploy/compose/.env`, and `CW_API_URL`. The [demo guide](docs/guides/demo.md) now runs the cash-out from the studio through Temporal, with its evidence in storage, shows the failure on the run page, and writes the test in plain English.

- Demo Money, the end-to-end demo's system under test (build plan 7.1a, ADR 0041): a small mobile-money service in `services/demo-money` with a cash-out API, a wallets database (its own `demo_money` database on the stack's Postgres, read by flows through the read-only login `demo_money_reader`) and an agent portal. It runs in Docker Compose under the new `demo` profile on port 8070 and reads its token and passwords from `deploy/compose/secrets/`. Its `double-fee` fault (`PUT /api/admin/fault` or `DEMO_MONEY_FAULT`) takes the fee twice while reporting the normal fee. The demo flow `examples/demo/flows/payments/cash-out.flow.yaml` checks the API, the balance and the portal, and fails at the balance check when the fault is on. New guide: [the end-to-end demo](docs/guides/demo.md).

- The Author explorer in the studio (build plan 6.8b, ADR 0040): the plain-English editor has **Explore the real pages** next to the environment the Author uses. The API then runs the earlier steps for real with that environment and its secrets, in a fresh browser for each step it writes, and grounds each web step in the page it reaches. Each written step shows **Page used:** with that page, or why it had none. `POST /v1/projects/:projectId/flows/author` takes `explore: true` (needs `environment`; 400 without one, 429 when two explorations already run on the API, 503 without a browser), results gain `grounding`, and each exploration is audited as `flow.explore`. The API image now runs on Debian (`node:24-bookworm-slim`) with Playwright's headless Chromium. `chromiumInstalled()` in the engine now also finds the headless-only build that server images have.

- The Author explorer (build plan 6.8, ADR 0039): `cw author --explore` runs a flow's earlier steps for real, in one browser session (any channel, with the first data row), and grounds each web step in the page it starts on, including steps the Author has just written. Each web step's result says which page it was written against (`Page: Written against … after running …`). Exploring stops at the first step that cannot run yet or does not pass, and later steps fall back to `--page`. Secret values are masked in the page's address, title and snapshot. In the engine, `FlowExplorer` and `WebAdapter.currentPage(runId)`; in the Author, `authorFlow` takes a `PageExplorer` and results gain `grounding`. Cleanup steps are not run; explore against a test environment.

- Browser videos and traces in the API and the studio (build plan 6.7b, ADR 0038): runs started through the API (in-process or Temporal) keep the recordings that `web.video` and `web.trace` ask for in evidence storage, in the new `run_recordings` table (migration `0011_run_recordings`). `GET /v1/runs/:runId` returns them as `recordings` (file, flow id, data row and evidence with short-lived download links). The studio's run page shows **Browser recording of this test** under each step: the video plays on the page and **Download trace** gets the trace. The orchestrator's `endRun` activity stores them from the worker that holds the browser. Without evidence storage, recordings are left out with a message. Anyone who can read a run can download its traces, which hold typed secrets.

- Docker Compose: `POSTGRES_PORT` in `deploy/compose/.env` sets the local port of Chainwright's database (default 5432), for machines where another Postgres already uses 5432. Services inside Compose still reach it on 5432.

- Browser videos and Playwright traces (build plan 6.7, ADR 0037): the environment file's `web.video` and `web.trace` take `off` (default), `on-failure` or `on`, and `cw run --video` / `--trace` override them. Each run records its browser session; with `--evidence` the kept recordings are written as `run-<n>-browser-video.webm` and `run-<n>-playwright-trace.zip` beside the run's step files (open a trace with `npx playwright-core show-trace`). In the engine, `endRun` receives whether the run passed and may return evidence, which `runFlow` puts in the new `RunResult.evidence` (kinds `video` and `trace`). Video needs Playwright's ffmpeg (`npx playwright-core install ffmpeg`). Traces hold typed values, secrets included; keep evidence folders protected.

- Parallel flows in the studio (build plan 6.6c, ADR 0036): the run form for several tests and the pull request checks form have a **Tests at the same time** field (1 to 16, default 1, one after another); the run page says "Up to N tests at the same time" when a run used more than 1, and the pull request checks sentence says so too.

- Parallel flows in the API and the orchestrator (build plan 6.6b, ADR 0036): `POST /v1/projects/<slug>/runs`, schedules and pull request checks take `parallelFlows` (1 to 16, default 1) and store it in their selection; schedules and checks saved before it run one flow at a time. In-process runs pass it to the engine and send each step's `step:start` with its `step:end` while flows run together. The Temporal `suiteRun` workflow starts up to that many flows at once (its input gains an optional `parallelFlows`, left out when it is 1, so older runs replay unchanged); with `failFast` no flow starts after one fails.

- Parallel flows in a suite (build plan 6.6, ADR 0036): `cw run --parallel-flows <n>` lets up to `n` flows of a suite (1 to 16) run at the same time; without it flows still run one after another. Each flow prints as one block when it ends; the summary, JSON, JUnit and evidence keep suite order. With `--fail-fast` no flow starts after one fails and the running ones finish. In the engine, `runSuite` takes `parallelFlows`, and `onEvent` and `onRow` now also receive the flow each event belongs to. Use it only for flows that do not share test data. See [Suites and tags](docs/guides/suites-and-tags.md#running-flows-at-the-same-time).

- Datasets from database queries in the API and the orchestrator (build plan 6.5b, ADR 0035): runs started from the studio, the API, schedules and pull request checks now run a flow's data query when the run starts, with the run's environment (env values, databases and secrets), then run its rows like any other dataset; Temporal runs snapshot the rows first, so workers never query again. A query that fails makes its flow a file that cannot run; the rest of the run still runs. Asking for one row (`row`) keeps only that row of the result.

- Datasets from database queries (build plan 6.5, ADR 0035): `data: { connection, query, params }` runs a `SELECT` once when the run starts and runs the flow once per result row, its columns read as `${data.<column>}`. The query goes through the Database channel (same connections, password secrets and drivers), must start with `SELECT` or `WITH`, takes `params` from env, secrets and context, and may return 1 to 500 rows. `cw validate` checks it without running it; in a suite, a query that fails stops only its flow. See [Test data](docs/guides/test-data.md).

- Parallel data rows in the API and the orchestrator (build plan 6.4b, ADR 0034): runs started from the studio, the API, schedules and pull request checks now follow a flow's `parallelRows`. In-process runs pass it to the engine; the Temporal `suiteRun` workflow starts up to that many row children at once (its input gains an optional `parallelRows` list, left out when every limit is 1). Step positions and live event ids follow the order steps finish, so a live stream misses nothing; while rows run together, each step's `step:start` event comes with its `step:end`.

- Parallel data rows (build plan 6.4, ADR 0034): a flow with a dataset can set `parallelRows: <n>` (1 to 16) to let up to `n` rows run at the same time; without it rows still run one after another. `cw run --parallel-rows <n>` overrides it for one run. Output prints each row as one block when it finishes; JSON, JUnit and evidence keep dataset order. Each row is still its own run with its own saved values and browser session. See [Test data](docs/guides/test-data.md#running-rows-at-the-same-time).

- Oracle database driver (build plan 6.3): set `driver: oracle` on a connection, with the service name as `database` (default port 1521; tested with Oracle Database 23ai Free). It uses node-oracledb's thin mode, so no Oracle Client libraries are needed. Values are sent as binds, each query runs in its own transaction, a read-only connection runs only `SELECT` and `WITH` statements and always rolls back, and a step past its timeout is cancelled on the server. Unquoted column names come back in capitals, as Oracle names them; decimals come back as text with their scale and dates as ISO text in UTC. See [Database steps](docs/guides/databases.md).

- SQL Server database driver (build plan 6.2): set `driver: sqlserver` on a connection (default port 1433; tested with SQL Server 2022). Values are sent as parameters, each query runs in its own transaction, a query that sends several statements is refused, and a step past its timeout is cancelled on the server. SQL Server has no read-only transactions, so a read-only connection runs only `SELECT` and `WITH` statements and always rolls back. Decimals, money, big integers and dates come back as text, as with the other drivers. `:name` parameters skip `[bracketed]` names. See [Database steps](docs/guides/databases.md).

- MySQL database driver (build plan 6.1): set `driver: mysql` on a connection under `databases:` in an environment file (default port 3306; tested with MySQL 8.4). Queries run as prepared statements in their own transaction, read-only unless `readOnly: false`, one statement per step, and a step that runs past its timeout is cancelled on the server with `KILL QUERY`. Decimals, big integers and dates come back as text, as with Postgres. `:name` parameters skip backtick-quoted names. See [Database steps](docs/guides/databases.md).

- Jira defects in the studio (build plan 5.5b): **Project settings → Defects in Jira** links a Jira Cloud project (checked with Jira, problems next to their field) or stops filing, and a run's page lists its Jira issues with links, or why one is not filed yet. New [Jira guide](docs/guides/jira.md) for the account, its API token as the `jira_api_token` secret, and linking. The GitHub end-to-end test now covers the M5 loop: a test written in the studio opens a pull request, its check runs and fails, and exactly one Jira issue is filed.

- Jira defects (build plan 5.5, ADR 0033): link a Jira Cloud project with `PUT /v1/projects/<slug>/jira` (site, project key, issue type, account email and the name of the secret with its API token; checked with Jira before it is saved). Each failing test of a failed run is filed as a Jira issue with the failing step, the cause in plain words, the failed checks and a link to the run in the studio; while that issue is open, later failures of the same test are added to it as comments. Filing goes through the connector outbox, so Jira being down is retried and one failure never files twice. `GET /v1/runs/<id>` lists the run's issues as `defects`. New package `@chainwright/jira` with a stand-in Jira for tests; the API's outbox worker now delivers for every connector.

- Pull request checks in the studio and Compose (build plan 5.4b): **Project settings → Pull request checks** chooses the folders or files, tags and environment that run on pull requests into the linked branch, or turns them off, with problems shown next to their field. Runs started by a pull request show it (number, title, commit and author) on the run page, and the Runs page says *Pull request #12 by amina*. Compose passes `CW_GITHUB_WEBHOOK_SECRET` and `CW_STUDIO_URL` to the API, and `CW_STUDIO_URL` can now be set in `.env`. The GitHub guide's curl example for checks has its line breaks back.

- Pull request checks (build plan 5.4, ADR 0032): the GitHub App's webhook (`POST /v1/webhooks/github`, signed with the new `CW_GITHUB_WEBHOOK_SECRET`) runs a project's chosen tests when a pull request into its linked branch is opened, reopened or gets new commits. The tests run from the pull request's own commit and the result shows on the pull request as the commit status `chainwright/<project>` (pending, then passed, failed or why it could not run), delivered through the connector outbox and linking to the run when `CW_STUDIO_URL` is set. Choose the tests with `PUT /v1/projects/<slug>/repository/checks`; pull requests from forks are not run, and a repeated webhook starts no second run. Runs show the pull request that started them (`pullRequest`), and a push to the linked branch pulls it at once. The GitHub App needs **Commit statuses: read and write** and the Pull request and Push events ([GitHub guide](docs/guides/github.md#5-pull-request-checks)).

- Studio saves as pull requests (build plan 5.3b): the plain-English editor and the visual builder work again for projects linked to GitHub. Saving opens a pull request from your own branch (or adds a commit to your open one) and links to it; reopening a test continues from your open pull request; steps the AI Author wrote since the last save label the pull request `ai-authored`. **New test** is offered again on the Tests page.

- Saves as pull requests (build plan 5.3, ADR 0031): saving a flow of a project linked to GitHub (`PUT /v1/projects/:projectId/flows/source`) now commits it to the person's own branch (`chainwright/<person>/<file>-<id>`) and opens a pull request labelled `chainwright` (201), or adds a commit to their open one (200); the answer has `commit` and `pullRequest`. An optional `ai` (model and steps) labels the pull request `ai-authored`. `GET .../flows/source?version=mine` returns the caller's open version with its pull request. A change made on GitHub meanwhile answers `409 flow_changed`. New table `flow_drafts` (migration `0008`); audit action `flow.pull_request`. The GitHub App now needs Contents and Pull requests: read and write. The `409 flows_from_git` answer is gone.

- Tests from GitHub in the studio and Compose (build plan 5.2b): **Project settings → Tests from GitHub** links a project to a repository (owner/name or its address, optional branch and folder, problems shown next to their field), shows the branch, the commit the tests come from and why the last pull failed, and offers **Pull now** and **Unlink the repository**. The Tests page says where the tests come from; a linked project's tests are read-only in the studio (no New test, editor closed, builder view-only) until studio saves become pull requests. Compose shares checkouts between the API and the orchestrator in a new `repos` volume and takes the GitHub App from `CW_GITHUB_APP_ID` and `deploy/compose/github/app.pem`. New guide [Tests from GitHub](docs/guides/github.md) on creating the Chainwright GitHub App. New end-to-end test `apps/studio/e2e/github.e2e.mjs`.

- Flows from GitHub (build plan 5.2, ADR 0030): a project can be linked to a GitHub repository with `PUT /v1/projects/:projectId/repository` (branch and flows folder optional), and its flows then come from the repository instead of `flowsPath`: listings, the flow view, runs and schedules. The API signs in as the Chainwright GitHub App, checks each pulled commit out whole into its own folder before using it, pulls every `CW_GIT_SYNC_SECONDS` (default 300) or on `POST .../repository/sync`, and keeps the last good commit when a pull fails. `DELETE .../repository` unlinks. Saving a flow of a linked project answers `409 flows_from_git` until studio saves become pull requests. New settings `CW_REPOS_DIR`, `CW_GITHUB_APP_ID`, `CW_GITHUB_APP_PRIVATE_KEY_FILE`, `CW_GITHUB_API_URL`, `CW_GITHUB_URL` and `CW_GIT_SYNC_SECONDS` (the orchestrator reads `CW_REPOS_DIR` too); projects now show `repository`. New package `connectors/github`; the API image includes Git.

- Connector SDK (build plan 5.1, ADR 0029): `packages/connector-sdk`, what every connector (GitHub, Jira and later ones) is built on. It has the connector interface with plain checks when a connector loads, HMAC webhook verification (GitHub's scheme included; signed timestamps refuse replays), an outbox that delivers outside writes with doubling retries and idempotency keys so a retry never writes twice, and health checks that warn before a token runs out. New table `connector_outbox` (migration `0006`).

- Studio dashboard (build plan 4.7): a project now opens on its dashboard, with the runs of the last 7, 30 or 90 days in numbers, the tests failing now with the first step that failed and what it said, the pass rate of each business process (test) by folder with a strip of its latest results, and the recent runs. The environments list moved to **Environments** (`/projects/<slug>/environments`).

- API: `GET /v1/projects/:projectId/dashboard?days=` gives recent runs, the pass rate by flow and the failing flows with their first failed step, worked out from the runs of the last 1 to 90 days.

- Studio end-to-end test in CI (`npm run test:e2e`, the M4 done-when): with Keycloak, the API and the studio, a business tester creates, runs and reads a cash-out test in plain English without touching YAML, and finds it on the dashboard.

- Studio visual builder (build plan 4.6, [ADR 0028](docs/adr/0028-visual-builder-yaml-source-of-truth.md)): a test as a React Flow diagram next to its YAML, with edits in either shown in the other straight away. Drag steps to reorder them or move them between sections; add, change, move and remove steps from the diagram; problems show on their step and line while typing (checked in the browser with the flow-schema package); the cursor in the YAML selects its step. Diagram changes leave every other line of the file exactly as it was. Viewers see the diagram read only. A broken test can be fixed in its YAML pane.

- Studio plain-English editor (build plan 4.5, [ADR 0027](docs/adr/0027-studio-edits-flow-files.md)): Authors and above create or change a test as sentences with a channel each; the AI Author writes each step through the LLM gateway, one step at a time, with its confidence, notes and questions; answers are added to the sentence and the Author asks again; saving checks the test is valid and never overwrites someone else's newer change. The YAML's comments and untouched steps are kept exactly.

- `PUT /v1/projects/:projectId/flows/source` saves a flow file (Author role, valid flows only, inside the project folder, audit log, `hash` against lost updates); `GET .../flows/source` now returns `hash`. `POST /v1/projects/:projectId/flows/author` runs the AI Author on a draft through the gateway without saving (`CW_GATEWAY_URL`, `CW_GATEWAY_TOKEN`). New actions `flows.write` and `flows.author`.

- Studio runs (build plan 4.4): Runners and above start a run from the tests list (the tests shown) or a test's page, choosing the environment. The run page updates live (the API's event stream, passed through the studio so the browser never holds the token): steps grouped by test and data row, the chosen step's message, checks with expected and actual values, saved values and evidence (requests, responses as readable JSON, transcripts, logs and screenshots from evidence storage), and a summary with Cancel run and Download JUnit report. A Runs page lists a project's runs. Viewers can read runs but not start or cancel them.

- Studio tests list and flow view (build plan 4.3): a project's tests grouped by folder or by tag, with a tag filter, search, channels, steps, data rows and a Ready, warnings or Broken status; a page per test with its details, its problems linked to their lines, the flow file with line numbers and each error or warning under its line, and its steps in order linked to where they start. Projects now open on their tests.

- `GET /v1/projects/:projectId/flows/source?file=...` returns one flow file: its text, its listing and issues with line numbers, and an outline of its steps with the line each starts on. Only `*.flow.yaml` files inside the project folder are served.

- Studio projects and environments screens (build plan 4.2): a sidebar layout in the prototype's design; projects list, new project (slug and tests folder suggested from the name), project settings and deletion (Owners, confirmed by typing the slug); environments list, and one page per environment to view it or, for Admins and Owners, edit it as setting rows, secret names and a YAML box for test data, databases and web settings. Problems from the API appear next to the row or field they are about, and what was typed is kept. Viewers see the same pages read-only.

- Web studio (`apps/studio`, Next.js) with Keycloak sign-in ([ADR 0026](docs/adr/0026-studio-sign-in-with-keycloak.md), [guide](docs/guides/studio.md)): projects, their environments, and editing an environment for Admins and Owners. Sign-in uses the authorization code flow with PKCE; tokens stay in an encrypted httpOnly cookie on the studio's side. Docker Compose adds a `studio` service on port 3001 (`CW_STUDIO_SESSION_SECRET`) and imports a `chainwright` realm into Keycloak; `npm run keycloak:dev-users` creates local test users with random passwords.

- The API accepts Keycloak access tokens when `CW_OIDC_ISSUER` is set (`CW_OIDC_JWKS_URL`, `CW_OIDC_AUDIENCE`); the role is the highest `chainwright-api` client role. `GET /v1/me` says who is calling and which actions their role allows; routes declare their action from one table (`auth/permissions.ts`), so the studio hides exactly what the API refuses.

- 29 more built-in gateway models, free and low cost ([ADR 0025](docs/adr/0025-free-and-low-cost-models.md)): NVIDIA (Nemotron 3 Ultra, Nemotron 3.5 Lightning, Mistral Large 4, Kimi K3.1 Pro; free), Google Gemini 3.8 Flash and Flash-Lite (free tier), Groq gpt-oss-120b and 20b (free tier), OpenRouter (four free models plus DeepSeek, Qwen, GLM, GPT-5 nano, GPT-5.6 Luna, Mistral, Gemini, Grok and Llama at low cost) and xAI Grok 4.3 and 4.7. New key variables `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` and `XAI_API_KEY`, passed only to the gateway. Models have a `group` and a `note` (also in the gateway file); the dashboard groups them by provider, tags free ones, shows rate limits and data-use notes, and can hide models without a key. The startup log says how many models are ready.

- LLM gateway dashboard and model catalogue ([ADR 0024](docs/adr/0024-model-catalogue-and-usage-dashboard.md)): `GET /dashboard` chooses the model for each route (saved across restarts) and shows tokens used, tokens remaining, cost and calls by project, model and day. Built-in models: Claude Opus 5.5, Sonnet 5.5, Haiku 5.5 (with prices) and NVIDIA's free hosted `gpt-oss-120b` (`NVIDIA_API_KEY`); add models or prices under `models:`. The example Compose gateway file routes to the free NVIDIA model.

- OpenAI-compatible models: `apiKeyEnv` and `cw author --api-key-env` name the variable holding the key; strict JSON Schema requests fall back to JSON mode when a server rejects them (`jsonMode: object` to skip the first try).

- LLM gateway budgets, audit log and cache ([ADR 0023](docs/adr/0023-gateway-budgets-audit-cache.md)): token budgets per project per UTC day or month (`budget:` in the gateway file), refused with HTTP 429 `budget_reached` and a message that says how to raise the limit; callers name their project with `X-Chainwright-Project` (`cw author --gateway <url> --project <slug>`) or use a project token (`projectTokens:`); an audit log of every call with redacted prompts and replies in `CW_GATEWAY_DATA_DIR/audit/`; an opt-in response cache (`cache:`). Docker Compose keeps usage and the audit log in the `llm-gateway-data` volume.

- PII redaction in the LLM gateway ([ADR 0022](docs/adr/0022-pii-redaction.md)): emails, phone numbers (MSISDN), national IDs, IBANs and account numbers, payment cards and labelled names are replaced with keyed placeholders before any provider call, and put back into the answer the caller reads. `redaction:` in the gateway file disables kinds, allows exact values or turns it off; the call log counts replaced values per kind.

- LLM gateway service, `services/llm-gateway` ([ADR 0021](docs/adr/0021-llm-gateway-service.md), [guide](docs/operations/llm-gateway.md)): `POST /v1/complete` routes each AI call by task (`author`, `heal`, `triage`, `default`) to the provider and model in a YAML routes file (`CW_GATEWAY_CONFIG`), holds the provider keys, checks a shared bearer token (`CW_GATEWAY_TOKEN`) and logs each call without its content. Docker Compose runs it as `llm-gateway` on port 8090 with routes in `deploy/compose/llm-gateway.yaml`; `.env` needs `CW_GATEWAY_TOKEN`.

- `cw author --gateway <url>` sends the Author's requests through the LLM gateway with only `CW_GATEWAY_TOKEN`; `GatewayClient` in `@chainwright/llm`.

- `packages/llm` (`@chainwright/llm`): one provider-neutral interface for AI calls (`LlmClient.complete`, plain-JSON requests and responses, `LlmError` codes), with a Claude provider and an OpenAI-compatible provider for OpenAI and self-hosted servers such as vLLM, Ollama and LM Studio.

- `cw author --provider openai-compatible --base-url <url> --model <id>` compiles steps with any OpenAI-compatible server; the key is read from `OPENAI_API_KEY` when set.

- Schedules ([ADR 0019](docs/adr/0019-schedules.md)): `POST /v1/projects/:projectId/schedules` creates a Temporal schedule from a five-field cron expression, a time zone, an environment and a selection; `GET`, `PATCH` (change, pause, resume), `DELETE` and `POST .../trigger` (run now). When it fires, the orchestrator's `scheduledRun` workflow stores a fresh run from the flows and environment as they are then and runs it; runs show `trigger: "schedule"` and `scheduleId`. Needs `CW_RUN_EXECUTOR=temporal`. New table `schedules` and column `runs.schedule_id` (migration `0005_schedules`).

- Evidence files ([ADR 0018](docs/adr/0018-evidence-storage.md)): screenshots and transcripts are uploaded to S3-compatible storage (`CW_ARTIFACTS_*` settings on the API and the orchestrator), and `GET /v1/runs/:runId` gives each file a short-lived signed download link (`download.url`, 15 minutes by default). Docker Compose gains an `evidence` service (SeaweedFS, S3 API on port 8333).

- `POST /v1/runs/:runId/cancel` cancels a run in both executor modes: the running step stops, the rest is skipped, cleanup steps still run, later flows are listed as not run, and the run ends `cancelled` (audit `run.cancel`). The engine's `runFlow`, `runFlowForRows` and `runSuite` take a `signal`; teardown steps are never interrupted, and a wait between retries ends at once.

- Durable waits: in Temporal mode each retry attempt is its own `runStep` activity and the retry delay is a workflow timer, so a step that polls every few minutes holds no worker while it waits (engine option `durableRetries`). Workers send heartbeats every second so a cancellation stops a running step within seconds.

- The API can run flows in Temporal: `CW_RUN_EXECUTOR=temporal` (the default in Docker Compose) stores a snapshot of the selected flows and data rows and starts a `suiteRun` workflow with one `flowRun` child per flow and row; `finishRun` stores the run's status, summary and JUnit report. Live events follow runs in other processes through Postgres `NOTIFY` with a 2-second fallback. The M1 run, event and secrets tests run in both modes, and the CI guide job now runs through Temporal. New shared package `packages/runs`.

- One activity per step in the orchestrator (ADR 0017): `planFlow`, `runStep`, `endRun` and `finishFlow` activities on queues per channel; flow snapshots and run state in Postgres (`run_flows`, migration `0004_orchestration`); `runStep` is idempotent, heartbeats, and notes in the evidence when a step ran again after a lost worker; cancellation skips the remaining main steps and still runs cleanup; web steps go back to the worker that holds the run's browser. The engine gains `signal`, `cancelled` and `stepTimeBudget()`. Tested by killing a worker process mid-step and seeing a new worker finish the run.

- Orchestrator walking skeleton (`services/orchestrator`, Temporal TypeScript SDK 1.26): a `flowRun` workflow that runs a whole flow as one activity, a worker that connects with retries and reads secrets from `CW_SECRETS_DIR`, `startFlowRun()` for clients, and an `orchestrator` service in Docker Compose. CI runs the workflow tests against Temporal's local development server.

- ADR 0017 and the orchestrated-run design: a `suiteRun` workflow with `flowRun` children, one `runStep` activity per step calling the engine, flows and run state in Postgres (never in Temporal history), task queues per channel, one worker owning a run's browser, cleanup after cancellation, versioning rules.

- Engine step API: `startRun`, `runNextStep`, `finishRun` and `endRun` run a flow one step at a time with a plain-JSON `RunState` (no secret values), so each step can run as a separate activity. `runFlow` now runs on top of it with unchanged behaviour.

- `GET /openapi.json`: an OpenAPI 3.1 document for the control-plane API, built from the zod schemas that validate requests plus response schemas checked against real responses in tests. New [API guide](docs/guides/api.md) (`docs/guides/api.md`) from an empty stack to a finished run with `curl`; a new CI job (`api-guide`) starts Postgres and the API with Docker Compose and runs every example (`npm run check:api-guide`).

- Secrets on the server: a `SecretProvider` interface in the engine with folder and `CW_SECRET_` providers. The API reads secrets from `CW_SECRETS_DIR` (Compose mounts `deploy/compose/secrets/`), only the names a run needs (environment secrets plus `${secrets.x}` in the selected flows), and never stores or streams the values.

- Live run events: `GET /v1/runs/:runId/events` streams `run:queued`, `run:started`, `step:start`, `step:end` and `run:finished` as server-sent events, masked, and ends when the run finishes. Finished runs are replayed from the database with the same event ids, and `Last-Event-ID` resumes a stream.

- Runs in the control-plane API: `POST /v1/projects/:projectId/runs` (paths, tags, exclude tags, environment, row, fail-fast, optional `wait`), `GET /v1/projects/:projectId/runs` (newest first, paged), `GET /v1/runs/:runId` (summary and every step) and `GET /v1/runs/:runId/junit`. Runs execute in the API process behind a `RunExecutor` interface; each step is stored as it finishes, masked, and runs left unfinished by a restart are marked `error` with a plain message. Migration `0003_run_results`.

- `GET /v1/projects/:projectId/flows` lists a project's flows with tags, channels, data rows and validation issues: the same entries as `cw list --json`, with `tags` and `excludeTags` filters. Flows are read from `flowsPath` inside the new `CW_FLOWS_ROOT` setting (`/flows` in the image; Compose mounts `CW_FLOWS_DIR`, default `examples`). Paths and datasets outside the root are refused.

- Projects and environments in the control-plane API: `/v1/projects` (create, list, read, update, owner-only delete) and `/v1/projects/:projectId/environments/:name` (list, read, create or replace with `PUT`, delete). Environments hold the `env`, `data`, `databases` and `web` sections of an `--env-file`, checked the same way, plus secret names. Secret values are refused with `400 secret_value` and a message saying how to store and reference the secret. Every change is written to the audit log. The API image now includes the engine.

- API tokens (`apps/api`): every route except `/health` needs `Authorization: Bearer <token>`. `POST`, `GET` and `DELETE /v1/tokens` create (shown once), list and revoke tokens. Tokens are stored only as SHA-256 hashes, carry a role (viewer, runner, author, admin, owner) and a project or all-projects scope, can expire, and cannot grant a role above their creator's. `CW_BOOTSTRAP_TOKEN` creates the first token. Plain 401, 403 and 400 messages; request bodies validated with zod, listing every problem; token changes written to the audit log. Migration `0002_api_tokens`.

- Control-plane database (`apps/api`): Kysely 0.29 with migration `0001_initial` creating `projects`, `environments`, `runs`, `run_steps` and `audit_log` with check constraints for names and statuses. On start the API waits for Postgres, applies pending migrations in one transaction and exits with a plain message if it cannot connect or a migration fails. `GET /health` now checks the database and answers 503 with a plain message when it is unreachable.

- Control-plane API scaffold (`apps/api`, `@chainwright/api`, NestJS 12): `GET /health`, `/v1` prefix, one error shape with plain messages (unknown paths, invalid JSON, bodies over 1 MB, bad path encoding), `CW_*` configuration with every problem reported at once, a Dockerfile (non-root, healthcheck) and an `api` service in Docker Compose on `127.0.0.1:3000`. ADR 0016 amended to NestJS 12.

- Control-plane design: ADR 0016 (NestJS 11, Kysely with its migrator, zod validation, `/v1` REST, hashed API tokens with the security model's roles, server-sent events, secret names only, `RunExecutor` for in-process now and Temporal later) and a new `docs/architecture/control-plane.md` listing the M1 endpoints, tables and configuration.

- Build plan (`docs/build-plan.md`): the ordered plan for every remaining milestone, split into one-commit slices with "done when" checks, and a session protocol so work resumes cleanly after a session ends unexpectedly. Linked from CLAUDE.md, the roadmap and the docs index; MCP server added to the Phase 2 roadmap.

- AI Author (`@chainwright/author`, `cw author`): compiles plain-English step intents into runnable channel details with Claude (`claude-opus-5-5` by default). One structured request per step; proposals are validated like hand-written steps, corrected once on errors, and never written when invalid. Ambiguous intents return questions. Proposals are shown by default; `--write` saves them with a review comment. See `docs/guides/ai-author.md` and ADR 0015.

- Grounding for the Author: `--page` captures the page's accessibility snapshot (new `WebAdapter.snapshot`), `--spec` sends an API definition, `--env-file` lists env names and data columns. Secret values are never sent.

- Claude requests use structured JSON output, a cached system prompt and server-side refusal fallback; API errors are explained in plain words, including missing credentials.

- Web channel on Playwright: single-key actions (`goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `waitFor`, `expect`, `read`, `screenshot`), targets by role and name, label, text, placeholder, test id, title, alt text or CSS (with `nth`, `within`, `exact`), output `url`, `title` and `values`. See `docs/guides/web.md` and ADR 0014.

- One browser session per flow run (and data row), closed after teardown; screenshots after each web step and at failures; a transcript of every action with timings.

- Plain messages that say whether an element was missing, found but not ready, or its page did not load; ambiguous targets stop the step; failed page checks mark the step `failed` with a screenshot.

- `web:` section in environment files (browser, installed Chrome/Edge via `channel`, headless, base URL, viewport, action timeout, slowMo, HTTPS errors, locale, screenshots).

- `cw run --evidence <folder>` saves screenshots and text evidence as files; `cw run --headed` shows the browser.

- Validation of web actions with line numbers, and a warning for literal values typed into password or PIN fields.

- Engine: `StepError` for errors with evidence, `runId` and the `endRun` adapter hook; screenshots are excluded from masking.

- Example `examples/flows/web-smoke.flow.yaml` against Playwright's public TodoMVC demo; CI installs Chromium and runs the browser tests.

- Suites: `cw run` accepts several files and folders and runs every selected flow with one summary, one JUnit report and one exit code. `--tags` (comma = OR, repeated = AND), `--exclude-tags` and `--fail-fast`. Invalid flow files in the selection are reported and fail the suite without stopping other flows. See `docs/guides/suites-and-tags.md` and ADR 0013.

- `cw list` shows the flows a path and tag filter select (tags, channels, steps, data rows), with `--json`.

- `cw validate` reports duplicate flow ids across files.

- Engine: `runSuite`; `toJUnitXml` accepts suite results. Flow schema: tag filters (`parseTagFilter`, `matchesTags`, `describeTagFilter`).

- Data rows: a flow's `data:` can name a CSV, YAML or JSON dataset next to the flow (with `#name` for named sets) or list rows inline; the flow runs once per row, rows are isolated and every row runs. See `docs/guides/test-data.md` and ADR 0012.

- `cw run --data <file>` swaps the dataset and `cw run --row <n>` runs a single row; output is grouped per row and the summary suggests `--row` for a single failing row.

- `cw validate` loads dataset files and reports missing or unreadable files (errors) and rows lacking a column the steps read (warnings); inline datasets get the same warnings from `parseFlow`.

- Engine: `runFlowForRows` and `combineStatus`; `toJUnitXml` writes one test suite per row for dataset runs; `parseFlow` results expose `lineOf`.

- Examples: `public-api-users.flow.yaml` with `datasets/users.csv`, and a subscriber dataset for the cash-out flow.

- Database channel with a Postgres driver: named connections in the environment file's `databases:` section, passwords only through `passwordSecret`, read-only transactions by default, `:name` parameters sent as real query parameters, the step timeout applied as `statement_timeout`, TLS options, and query/result evidence. See `docs/guides/databases.md` and ADR 0011.

- Validation error when a database query uses a `:name` that has no value in `params`.

- A plain-English hint when YAML fails because of unquoted brackets inside an inline `{ }` map.

- `cw run` rejects environment files with unknown sections or a database `password:` key.

- Adapters receive the attempt's `timeoutMs` and may implement `close()`; `AdapterRegistry.close()` closes them.

- Example `examples/flows/postgres-smoke.flow.yaml` and `examples/env/local.yaml` for the Compose Postgres.

- Postgres integration tests, run in CI against a Postgres service container.

- Monorepo foundation: npm workspaces, strict TypeScript project references, editor and Git settings.

- `@chainwright/flow-schema`: the flow file format (`*.flow.yaml`) with seven channels (web, api, db, ussd, sms, mobile, perf), setup/steps/teardown phases, extraction, assertions, retries and timeouts.

- Flow validation with line numbers: unknown keys, duplicate step ids, steps with neither an intent nor channel details, references to unknown or later steps, values that are referenced but not extracted, and secrets written in plain text.

- The `${...}` expression language: paths, numbers, text, parentheses and `+ - * /`, without `eval`.

- `@chainwright/engine`: deterministic run engine with value chaining between steps, regex and path extraction, assertion matchers, retries, per-step timeouts, secret masking, cleanup steps that always run, and JUnit XML reports.

- API channel adapter (HTTP/JSON) with request and response evidence and redacted auth headers.

- `cw` CLI: `cw validate` and `cw run` with `--env-file`, `--junit` and `--json`, secrets from `CW_SECRET_*` variables, and CI-friendly exit codes.

- Example flows: the reference cross-channel cash-out flow and a runnable public API smoke test.

- Docker Compose stack for local infrastructure: Postgres with pgvector, Redis, NATS, Temporal, MinIO and Keycloak, plus optional profiles.

- GitHub Actions CI: build, tests, example validation and Compose validation.

- Documentation: architecture, engine behaviour, flow format reference, guides, security model, roadmap and ten architecture decision records.

### Changed

- Keycloak in Docker Compose and CI moves from 25.0, which no longer gets security fixes, to 26.8.2. Its admin settings are now `KC_BOOTSTRAP_ADMIN_USERNAME` and `KC_BOOTSTRAP_ADMIN_PASSWORD`; `.env` keeps `KEYCLOAK_ADMIN_PASSWORD`. Keycloak in development mode keeps its data inside the container, so the first start after the upgrade imports the realm again: run `npm run keycloak:dev-users` again for test users.

- A step written only in plain English now says to add its details or have the AI Author write them (`cw author`, or the studio's plain-English editor), instead of saying the Author is not built yet.

- The AI Author is now offered the environment's database connection names (`cw author --env-file`, and the studio's environment), so database steps name the right `connection:` instead of falling back to `default`. Its instructions also show that `click` takes its target directly (`click: { role: button, name: Log in }`), a mistake a model made while writing the demo. When no earlier step has opened a page, the Author explorer now shows the environment's start page (`web.baseUrl`) for the first web step, unless `cw author --page` gives one; in the studio, that step used to get no page and guessed its element names.

- The public API examples (`public-api-smoke`, `public-api-users`, `examples/env/public.yaml`) use dummyjson.com, whose test data is in English, instead of jsonplaceholder.typicode.com. Environments copied from the old example need `baseUrl: https://dummyjson.com`.

- Docker Compose mounts the flows folder writable for the API (the studio saves tests there); the orchestrator keeps it read-only.

- The AI Author calls its model through the new `packages/llm` interface ([ADR 0020](docs/adr/0020-llm-interface.md)). Requests to Claude are unchanged. `ClaudeCompiler` is replaced by `LlmCompiler` (any `LlmClient`) and `createCompiler`; `describeApiError` moved to `describeClaudeError` in `@chainwright/llm`.

- The orchestrator reads the flows folder (`CW_FLOWS_ROOT`) to prepare scheduled runs; Docker Compose mounts the same `/flows` into it as into the API. Choosing flows for a run (`prepareRun`, `projectFolder`) moved from the API to `packages/runs`.

- Docker Compose: the `minio` service is replaced by `evidence` (SeaweedFS), because MinIO no longer publishes container images. `.env` now uses `EVIDENCE_ACCESS_KEY` and `EVIDENCE_SECRET_KEY` instead of `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`.

- The JUnit suite for flows that did not run is now named "Not run (stopped by --fail-fast or a cancellation)".

- The control-plane schema, migrations and connection helpers moved from `apps/api/src/db` to a new shared package, `packages/store` (`@chainwright/store`). The orchestrator now needs the `CW_DB_*` settings and serves the queues in `CW_WORKER_QUEUES`.

- NATS left the Docker Compose stack: Temporal task queues route steps to workers ([ADR 0017](docs/adr/0017-orchestrated-runs.md), which supersedes ADR 0008).

- A missing secret now says how to provide it, for example `Secret "pin" is not set. Set the CW_SECRET_PIN environment variable.` (was `"secrets.pin" has no value`).

- `cw list --json` entries now include `issues` (every validation error and warning with its line), and file paths use `/` on every system. Flow finding and loading moved from the CLI into the engine (`flow-source.ts`) so the CLI and the API share it.

- A project's `flowsPath` must be relative (no leading `/` or drive letter).

- The CLI source is split into modules: `shared.ts`, `flows.ts`, `validate.ts`, `list.ts`, `run.ts` and `main.ts`.

- CI guide examples run tag-based suites.

- CI uses `actions/checkout@v7` and `actions/setup-node@v7`, which run on a supported Node.js version (the v4 actions ran on deprecated Node.js 20). The CI guide examples match.

### Fixed

- The `eq:` and `not:` matchers ignore spaces around their value, like the numeric matchers, so `body.state: "eq: COMPLETED"` passes on `COMPLETED` (it compared against " COMPLETED"). `contains:` and `matches:` still use the text exactly.

- The orchestrator image includes headless Chromium and Playwright's ffmpeg, so web steps of runs started from the studio, the API, schedules and pull request checks run there instead of failing with "The chromium browser is not installed".

- Docker Compose runs the Temporal web UI 2.58.1 (was 2.31.2, whose page stayed blank in current browsers because its security policy blocked its own scripts).

- Studio plain-English editor: saving no longer rewraps long lines, re-flows `>` text, changes the spacing inside inline `{ }` and `[ ]` or before trailing comments, or drops the blank line above a moved step; untouched lines keep their exact text. Rows of fields sit side by side as intended, and the save bar no longer covers the page on phones.

- Docker Compose: the orchestrator no longer gets the API's sign-in settings (added to it by mistake in 4.1).

- Docker Compose: Keycloak 25 now gets an admin user (`KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD`; the Keycloak 26 names were ignored).

- Docker Compose: Grafana (profile `observability`) moved to port 3002, because the studio uses 3001.

- The built-in free NVIDIA model is now `nvidia-nemotron-3.5-super` (`nvidia/nemotron-3.5-super-vl-120b-a12b`), and the example Compose gateway file routes to it. NVIDIA retired `openai/gpt-oss-120b` on 2026-09-03, so `nvidia-gpt-oss-120b` failed every call with HTTP 410. A saved dashboard choice of the old model is skipped with a warning at startup.

- OpenAI-compatible servers: a retired model (HTTP 410) now says "... no longer offers model ... Choose another model", and errors include the `detail` of problem+json bodies such as NVIDIA's.

[Unreleased]: https://github.com/Travoltah/chainwright/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Travoltah/chainwright/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Travoltah/chainwright/releases/tag/v0.1.0
