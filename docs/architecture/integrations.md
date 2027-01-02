# Integrations

> Status: the connector SDK (`packages/connector-sdk`, [ADR 0029](../adr/0029-connector-sdk.md)) is built, and
> GitHub ([below](#github)): flows from a branch, studio saves as pull requests and pull request checks; and
> Jira defects ([below](#jira)), Slack and Teams messages ([Slack](#slack), [Teams](#microsoft-teams)) and TestRail, Zephyr Scale and Xray results ([TestRail](#testrail), [Zephyr Scale](#zephyr-scale), [Xray](#xray)). Today, CI tools integrate through the `cw` CLI and JUnit
> reports ([CI guide](../guides/ci-integration.md)).

## Connector model

Every connector is built on one SDK and declares up to four capabilities:

| Capability | Meaning | Example |
|---|---|---|
| Trigger | Starts runs from outside events | GitHub pull request, Figma version published |
| Source | Pulls requirements, specs, designs | Jira stories, OpenAPI specs, Figma prototypes |
| Sink | Pushes results, test cases, defects | Jira defects, TestRail results, Excel exports |
| Notify | Sends messages | Slack, Teams, email, PagerDuty |

```ts
// packages/connector-sdk/src/connector.ts
export interface Connector {
  id: string;                                  // "jira", "github", ...
  name: string;                                // "Jira"
  auth: ConnectorAuth;                         // oauth2 | api-token | app | none, with secret names only
  webhook?: WebhookScheme;                     // how the service signs webhooks; required with triggers
  triggers?: Record<string, TriggerHandler>;   // verified webhook -> run, or ignore with a reason
  sources?: Record<string, SourceHandler>;     // pull specs, designs, requirements
  sinks?: Record<string, SinkHandler>;         // push results, cases, defects (through the outbox)
  notify?: SinkHandler;                        // send messages (through the outbox)
  health(ctx: ConnectorContext): Promise<HealthReport>;
}

export const jira = defineConnector({
  id: 'jira',
  name: 'Jira',
  auth: { kind: 'api-token', secrets: ['JIRA_TOKEN'] },
  sinks: { defect: async ({ payload, idempotencyKey }, ctx) => ({ issueKey: 'PAY-12' }) },
  health: async (ctx) => ({ state: 'ok', message: 'Signed in.' }),
});
```

Every handler gets a `ConnectorContext`: the connector's settings for the project (never secrets), `secret(name)`
to read a credential from the secret store when it is needed, a logger and an abort signal.
`defineConnector` checks a connector when it loads and says what is wrong in plain words.

Rules every connector follows (the SDK enforces them):

- **Credentials by name.** A connector lists the secret names it needs; values live in the secret store (the vault),
  never in the database or test files. OAuth 2.0 is used where the service offers it.
- **Webhooks verified by HMAC** before anything in them is read. A connector declares its `WebhookScheme` (signature
  header, prefix, algorithm, encoding, and optionally a signed timestamp that refuses replays); `receiveWebhook`
  verifies in constant time, answers 401 for a bad signature and 400 for a body that is not JSON, and gives the
  trigger an event with its name and delivery id. A service that sends the shared secret itself instead of a
  signature uses `algorithm: 'token'`, also compared in constant time. `GITHUB_WEBHOOK` and `GITLAB_WEBHOOK` ship with
  the SDK.
- **Outside writes through the outbox.** Code calls `outbox.enqueue({ connector, operation, idempotencyKey,
  payload })`; it never calls a sink itself. The same key twice returns the first entry, so a retry never creates a
  duplicate Jira defect. A worker delivers due entries: a failure waits 30 seconds, then twice as long each time (up
  to an hour), for up to 8 attempts, after which the entry is `dead` with its last error. Sinks throw
  `PermanentDeliveryError` when retrying cannot help and `RetryLaterError` to wait as the service asks. Entries are
  kept in the `connector_outbox` table; several workers can deliver at once without taking the same entry. Delivery
  is at least once, so a sink looks for its earlier write (by the key) before writing again.
- **Health reported.** `checkHealth` runs a connector's `health()` with a 10-second limit and turns errors into a
  plain `down` message; a token that runs out within 7 days makes it `degraded`, and one that has run out `down`.
  The Integrations screen shows these.

## Catalogue

| Category | Tools |
|---|---|
| Source control | GitHub, GitLab, Bitbucket, Azure Repos |
| CI/CD | Jenkins, GitHub Actions, GitLab CI, Azure Pipelines, Bitbucket Pipelines, CircleCI, TeamCity, Argo CD |
| Test and work management | Jira, Xray, Zephyr Scale, TestRail, Azure Test Plans, qTest, Linear |
| Design and UI | Figma, Storybook, Zeplin, Penpot |
| API definitions | OpenAPI, Postman, WSDL, GraphQL, gRPC proto, Pact |
| Knowledge and requirements | Confluence, Notion, SharePoint, BPMN (Camunda) |
| Device and browser clouds | BrowserStack, Sauce Labs, LambdaTest, AWS Device Farm |
| Telco | SMPP gateways, USSD aggregators, Twilio, Infobip, Africa's Talking, GSM modem banks |
| Notifications and incidents | Slack, Microsoft Teams, email, PagerDuty, Opsgenie, webhooks |
| Observability | OpenTelemetry, Datadog, Grafana, New Relic, Splunk, Elastic |
| ITSM | ServiceNow, Jira Service Management |
| Identity and secrets | Okta, Microsoft Entra ID, Google, HashiCorp Vault, AWS Secrets Manager, Azure Key Vault |
| AI ecosystem | MCP server and client, Claude, OpenAI-compatible and self-hosted models |
| Files and exports | Excel (.xlsx), CSV, Gherkin, PDF, HTML, JUnit XML, Allure |

## Git hosts

`GitHost` in `@chainwright/connector-sdk` ([ADR 0072](../adr/0072-git-host-interface.md), built in slices 24.1a and
24.1b) is what Chainwright asks of any Git host when it links a repository, pulls it, saves flows as pull requests and
runs pull request checks:

| Method | Used for |
|---|---|
| `access(owner, name)` | Linking: how Chainwright reaches the repository (GitHub: the app installation), stored as the project's access |
| `repository(repo)` | Linking: the default branch |
| `clone(repo)` | Pulling: the clone address and a short-lived token sent as a header |
| `branchHead`, `fileAt` | Saves: the branch's commit and a file's text and version on it |
| `commit(repo, ref)` | Checks, optional: the full commit for a webhook that names a short hash (Bitbucket) |
| `createBranch`, `putFile` | Saves: the person's branch and the commit on it; a stale version fails with `file_changed` |
| `pullRequest`, `openPullRequest`, `addLabels` | Saves: the person's open pull request, a new one, and its labels |
| `setStatus(repo, sha, status)` | Checks: the `chainwright/<project>` commit status; a missing commit fails with `status_refused` |
| `webhook` | Checks: how the host signs its webhooks (GitHub: `X-Hub-Signature-256`; Azure DevOps: a Basic authentication password) |
| `readEvent(event)` | Checks: a verified webhook as `ping`, `push` (with its branch), `pull_request`, `other` or `invalid` |

A host fails with `GitHostError` (a `code` the API answers with, and 409 or 502). The API's repository, save and
check code (`apps/api/src/projects/repository.ts`, `flow-pull-requests.ts`, `checks.ts`) uses only this interface,
choosing the host by `projects.repo_provider`. Which pull requests run checks is decided once, by `decidePullRequest`
in the SDK, and `gitHostConnector(host)` gives every host the same `pull_request` trigger and `commit_status` sink,
under the host's id. Each host has its own webhook route, `POST /v1/webhooks/<host>`. `@chainwright/connector-sdk/testing`
exports `gitHostContract`, the behaviour every host must have, as test cases a host runs against its stand-in; GitHub
runs it in `connectors/github/src/host.test.ts`.

## GitLab

`connectors/gitlab` (`@chainwright/gitlab`, [ADR 0073](../adr/0073-gitlab-connector.md), built in slice 24.2a) is GitLab
(gitlab.com or self-managed) as a [Git host](#git-hosts), signed in with one access token (`api` scope, sent as
`PRIVATE-TOKEN`):

- **Git host.** `gitLabHost(client)`: a repository's access is the project's numeric id, owners may be nested groups
  (`acme/qa`), saves use the commits API with `last_commit_id` so a stale save fails with `file_changed`, pull
  requests are merge requests (by `iid`), and commit statuses are pipeline statuses (`failure` and `error` show as
  `failed`; setting a state the commit already has counts as done).
- **Webhooks.** `GITLAB_WEBHOOK` checks `X-Gitlab-Token`; `readGitLabEvent` reads `Merge Request Hook` (checks run when
  one is opened, reopened or updated with new commits) and `Push Hook` events.
- **Connector.** `gitlabConnector(client)`: the shared pull request trigger and commit status sink, and a health check
  that the token signs in.

Tests use `@chainwright/gitlab/testing`, a stand-in GitLab on a local port with local bare repositories. The API links
projects to GitLab (`"provider": "gitlab"`) and takes its webhooks at `POST /v1/webhooks/gitlab` (slice 24.2b,
[control plane](control-plane.md#flows-from-gitlab-built-in-slice-242b)); in the studio, people choose GitHub or GitLab
when linking, and the studio uses GitLab's words (merge request !7) for GitLab projects (slice 24.2c). Setting it up:
[Tests from GitLab](../guides/gitlab.md).

## Azure Repos

`connectors/azure-repos` (`@chainwright/azure-repos`, [ADR 0075](../adr/0075-azure-repos-connector.md), built in slice
24.3d) is Azure Repos as a [Git host](#git-hosts), on Azure DevOps Services (`https://dev.azure.com/<organization>`) or
Azure DevOps Server 2022 or later, signed in with one personal access token (the password of Basic authentication, and
for Git too):

- **Git host.** `azureReposHost(client)`: a repository's owner is its project and its access is the repository's id, so
  renames keep working; a file's version is its blob id; saves are pushes with the branch head as the old id, so a
  stale save fails with `file_changed`; labels are pull request tags; a status is set on the commit and on each open
  pull request at that commit, which branch policies can require (context `chainwright/<project>` is genre and name).
- **Service hooks.** `AZURE_REPOS_WEBHOOK` takes the secret as the password of the service hook's Basic
  authentication, and reads the event from the body's `eventType`; `readAzureReposEvent` reads `git.pullrequest.*`
  events (created and updated run checks) and `git.push`.
- **Connector.** `azureReposConnector(client)`: the shared pull request trigger and commit status sink, and a health
  check that the token works.

Tests use `@chainwright/azure-repos/testing`, a stand-in Azure DevOps on a local port with local bare repositories. The
API links projects to Azure Repos (`"provider": "azure-repos"`, in the organization set on the API) and takes its
service hooks at `POST /v1/webhooks/azure-repos` (slice 24.3e,
[control plane](control-plane.md#flows-from-azure-repos-built-in-slice-243e)); the studio follows in slice 24.3f.

## Bitbucket

`connectors/bitbucket` (`@chainwright/bitbucket`, [ADR 0074](../adr/0074-bitbucket-connector.md), built in slice 24.3a)
is Bitbucket Cloud as a [Git host](#git-hosts), signed in with one access token (repository, project or workspace; sent
as a bearer token, and by Git with the user name `x-token-auth`):

- **Git host.** `bitbucketHost(client)`: a repository's access is its UUID; files are read at a commit, with the last
  commit that changed them as their version; saves post to `/src` with the branch head as parent, so a stale save fails
  with `file_changed`; labels go on a `Labels:` line of the pull request's description, because Bitbucket has none;
  commit statuses are build statuses (`failure` and `error` show as `FAILED`; a status without a link links to the
  commit).
- **Webhooks.** `BITBUCKET_WEBHOOK` checks `X-Hub-Signature` (`sha256=` over the body); `readBitbucketEvent` reads
  `pullrequest:*` events (created and updated run checks) and `repo:push`. Bitbucket sends the head commit's short hash.
- **Connector.** `bitbucketConnector(client)`: the shared pull request trigger and commit status sink, and a health
  check that the token works.

Tests use `@chainwright/bitbucket/testing`, a stand-in Bitbucket on a local port with local bare repositories. The API
links projects to Bitbucket (`"provider": "bitbucket"`) and takes its webhooks at `POST /v1/webhooks/bitbucket`,
finding the full commit from the webhook's short hash with `GitHost.commit` (slice 24.3b,
[control plane](control-plane.md#flows-from-bitbucket-built-in-slice-243b)); in the studio, Bitbucket is one of the Git
hosts to choose when linking (slice 24.3c). Setting it up: [Tests from Bitbucket](../guides/bitbucket.md).

## GitHub

`connectors/github` (`@chainwright/github`, [ADR 0030](../adr/0030-flows-from-github.md)) signs in as the
Chainwright GitHub App: a short JWT signed with the app's private key, then an installation token for the
repository's owner, kept in memory for its hour. Built so far:

- **Source of flows.** A project linked to a repository (`PUT /v1/projects/:projectId/repository`) takes its flows
  from a branch. The API pulls it into a bare mirror and checks out each new commit into its own folder, so readers
  never see a half-updated folder ([control plane](control-plane.md#flows-from-github-built-in-slice-52)).
- **Health.** The connector's `health()` checks the app can sign in.
- **Branch source.** `sources.branch` returns the commit a branch points at.
- **Git host.** `gitHubHost(app)` is GitHub as a `GitHost` ([above](#git-hosts)); a repository's access is the
  installation id.

- **Saves as pull requests.** Saving a flow of a linked project commits it to the person's own branch and opens or
  adds to their pull request, labelled `ai-authored` when the AI Author wrote steps
  ([ADR 0031](../adr/0031-studio-saves-as-pull-requests.md)).
- **Pull request trigger.** The connector is `gitHostConnector(gitHubHost(app))`: it declares `GITHUB_WEBHOOK`, reads
  events with `readGitHubEvent` and has the shared `pull_request` trigger (`decidePullRequest`): a pull request into a linked branch that is opened, reopened or gets new commits runs the
  project's chosen tests from its head commit; forks and everything else are ignored with a reason. The API takes
  the webhook at `POST /v1/webhooks/github`, fetches the commit (`checkoutCommit`) and starts the run; a push to the
  branch pulls it ([ADR 0032](../adr/0032-pull-request-checks.md),
  [control plane](control-plane.md#pull-request-checks-built-in-slice-54)).
- **Commit status sink.** `sinks.commit_status` sets the `chainwright/<project>` status on the pull request's
  commit, pending and then the result, always through the outbox; the API runs the outbox worker while GitHub is set
  up.

The app needs Contents, Pull requests and Commit statuses (read and write) and Metadata, and the Pull request and Push
webhook events. Creating the app and linking projects: [Tests from GitHub](../guides/github.md). The studio
links, pulls and unlinks from Project settings. Tests use `@chainwright/github/testing`, a stand-in GitHub on a local port with local bare
repositories and a real key pair, so CI needs no GitHub account.

## Jira

`connectors/jira` (`@chainwright/jira`, [ADR 0033](../adr/0033-jira-defects.md)) signs in to Jira Cloud with an
account's email and API token, read by secret name when it delivers.

- **Defect sink.** `sinks.defect` files one failing test of one run: it comments on the open issue labelled for that
  test (`chainwright-<hash>`), or creates one with the failing step, the cause, the failed checks and a link to the
  run. A marker with the outbox key in every description and comment makes a repeated delivery find its earlier
  write. The API queues a defect for each failing test of a failed run of a project linked with
  `PUT /v1/projects/:projectId/jira` ([control plane](control-plane.md#jira-defects-built-in-slice-55)).
- **Health.** The connector's `health()` checks the account can sign in.

Tests use `@chainwright/jira/testing`, a stand-in Jira on a local port that keeps issues in memory and can be told to
fail, so CI needs no Jira site.

## TestRail

`connectors/testrail` (`@chainwright/testrail`, build plan 15.2, [ADR 0053](../adr/0053-testrail-results.md)) signs in to
TestRail's API v2 with an account's email and API key, read by secret name when it delivers.

- **Results sink.** `sinks.results` sends one Chainwright run: it adds a test run (`add_run`) with only the mapped
  cases, named *Chainwright: <project> on <environment>, <time> UTC*, whose description links back to the run, then
  adds a result per case (`add_results_for_cases`): Passed, Failed (with the failing step and cause) or Retest (steps
  not compiled yet), each with the link and, from a second up, the elapsed time. A marker with the outbox key in the
  description lets a repeated delivery find its test run (`get_runs`) and skip results already there (`get_tests`).
  TestRail busy or unreachable is retried; a refusal (unknown case, missing suite, wrong key) is given up and logged.
  The API queues one entry per finished run of a project linked with `PUT /v1/projects/:projectId/testrail`
  ([control plane](control-plane.md#testrail-results-built-in-slice-152-adr-0053)).
- **Health.** `health()` checks the account can sign in (`get_user_by_email`).

Tests use `@chainwright/testrail/testing`, a stand-in TestRail on a local port with projects, suites and cases, which
keeps test runs and results in memory and can be told to fail or to lose an answer.

## Zephyr Scale

`connectors/zephyr` (`@chainwright/zephyr`, build plan 15.3, [ADR 0054](../adr/0054-zephyr-scale-results.md)) uses
Zephyr Scale Cloud's REST API v2 with a bearer API access token, read by secret name when it delivers, at the API
address of the site's region (`https://api.zephyrscale.smartbear.com/v2` by default).

- **Results sink.** `sinks.results` sends one Chainwright run: it adds a test cycle (`POST /testcycles`) whose
  description links back to the run, then an execution per mapped test case (`POST /testexecutions`) with `Pass`,
  `Fail` or `Not Executed`, the time taken and an HTML comment with the link. A marker with the outbox key in the
  description lets a repeated delivery find its cycle (`GET /testcycles`) and skip executions already there
  (`GET /testexecutions`). The API queues one entry per finished run of a project linked with
  `PUT /v1/projects/:projectId/zephyr` ([control plane](control-plane.md#zephyr-scale-results-built-in-slice-153-adr-0054)).
- **Health.** `health()` checks the token against the project.

Tests use `@chainwright/zephyr/testing`, a stand-in on a local port with projects and test cases, which keeps
cycles and executions in memory and can be told to fail or to lose an answer.

## Xray

`connectors/xray` (`@chainwright/xray`, build plan 15.3b, [ADR 0055](../adr/0055-xray-results.md)) uses Xray Cloud's
API v2 (`https://xray.cloud.getxray.app/api/v2` by default). It signs in with an API key, a client id and a client
secret read by secret name when it delivers (`POST /authenticate`), and uses the short-lived token it gets back.

- **Results sink.** `sinks.results` sends one Chainwright run as one test execution (`POST /import/execution`, Xray's
  JSON format), with a description that links back to the run and a result per mapped test: `PASSED`, `FAILED` or
  `TODO`, with a plain-text comment and the link. A marker with the outbox key in the description lets a repeated
  delivery find its test execution among the project's 100 newest (GraphQL `getTestExecutions`) and import into it
  again, which only updates the results. The API queues one entry per finished run of a project linked with
  `PUT /v1/projects/:projectId/xray` ([control plane](control-plane.md#xray-results-built-in-slice-153b-adr-0055)).
- **Health.** `health()` signs in and checks the project.

Tests use `@chainwright/xray/testing`, a stand-in on a local port with projects and tests, which signs in, answers the
GraphQL query, keeps test executions in memory and can be told to fail or to lose an answer.

## Slack

`connectors/slack` (`@chainwright/slack`, [ADR 0051](../adr/0051-run-notifications.md)) posts run notices to Slack
through an incoming webhook (the secret holds the webhook URL) or the Web API's `chat.postMessage` with a bot token
(`CW_SLACK_API_URL`, default `https://slack.com/api`).

- **Notify.** `notify` formats a `RunNotice` from `@chainwright/connector-sdk` as Block Kit blocks with a plain-text
  fallback, escaping `&`, `<` and `>`. Slack busy or unreachable is retried; a refusal (removed webhook, wrong
  token, unknown channel, bot not in the channel) is given up and logged. The API queues one notice per run and
  channel for the rules set with `PUT /v1/projects/:projectId/notifications`
  ([control plane](control-plane.md#notifications-built-in-slice-141-adr-0051)).
- **Health.** `health()` says whether the channel's secret is set; Slack itself is only checked by posting.

Tests use `@chainwright/slack/testing`, a stand-in on a local port with one incoming webhook and `chat.postMessage`,
which keeps messages in memory and can be told to fail.

## Microsoft Teams

`connectors/teams` (`@chainwright/teams`, build plan 14.2, [ADR 0051](../adr/0051-run-notifications.md)) posts the same
run notice to a Teams channel as one Adaptive Card (version 1.4) through a workflow webhook (the Workflows app's
"Post to a channel when a webhook request is received"); the secret holds the webhook URL with its signature.

- **Notify.** The card has the headline (red, green or amber), the failing tests, a fact list and an **Open the
  run** button; Markdown that makes links or emphasis is escaped in names. Teams busy (429, 5xx) or unreachable is
  retried; 401 or 403 (no signature) and 404 (workflow deleted or off) are given up and logged.
- **Health.** `health()` says whether the secret is set; Teams is only checked by posting.

Tests use `@chainwright/teams/testing`, a stand-in workflow webhook that checks the card's shape and the signature,
keeps cards in memory and can be told to fail.

## Figma

Uses the Figma REST API (files, nodes, image renders, variables, Dev Resources) and webhooks
(`FILE_UPDATE`, `FILE_VERSION_UPDATE`, `LIBRARY_PUBLISH`).

1. **Tests from prototypes.** The Planner reads prototype connections (frame A → button → frame B) and drafts web or mobile flows before the feature is built.
2. **Visual conformance.** Frames are rendered and compared with runtime screenshots of the matching screen. A pixel diff catches drift; an AI judge ignores acceptable differences such as real data instead of placeholders.
3. **Design-token checks.** Figma variables (colours, spacing, type) are compared with the computed CSS of the built page.
4. **Fingerprints before code exists.** Layer and component names seed element fingerprints, which also strengthen self-healing.
5. **Design-change impact.** A new design version lists the affected flows and can run visual checks on staging.
6. **Links back.** Test results attach to frames as Dev Resources, so designers see status in Dev Mode.
