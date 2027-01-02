# Testing

## Run the tests

```bash
npm test
```

This builds every package with `tsc -b` and runs all `*.test.js` files under `packages/*/dist` and
`apps/*/dist` with Node's built-in test runner (`node:test`). No extra test framework is needed.

Run one package's tests after a build:

```bash
npm run build
node --test "packages/engine/dist/**/*.test.js"
```

Tests that need Postgres are skipped unless `CW_TEST_PG_HOST` is set. Start a throwaway database with more
connections than the default 100, because test files run in parallel (one per CPU core) and each starts an API
with its own connection pool; with too few, tests fail with *too many clients* or dropped connections:

```bash
docker run -d --name cw-test-pg -e POSTGRES_PASSWORD=local-test-only -p 127.0.0.1:55432:5432 pgvector/pgvector:pg16 -c max_connections=300
CW_TEST_PG_HOST=127.0.0.1 CW_TEST_PG_PORT=55432 CW_TEST_PG_USER=postgres CW_TEST_PG_PASSWORD=local-test-only npm test
docker rm -f cw-test-pg
```

The trends tests also need ClickHouse (`CW_TEST_CH_HOST`, `_PORT`, `_USER`, `_PASSWORD`); each test file makes its
own database there:

```bash
docker run -d --name cw-test-ch -e CLICKHOUSE_USER=chainwright -e CLICKHOUSE_PASSWORD=local-test-only -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 -p 127.0.0.1:58123:8123 clickhouse/clickhouse-server:26.8.66.20
CW_TEST_CH_HOST=127.0.0.1 CW_TEST_CH_PORT=58123 CW_TEST_CH_USER=chainwright CW_TEST_CH_PASSWORD=local-test-only CW_TEST_PG_HOST=... npm test
docker rm -f cw-test-ch
```

The Helm chart's checks (`scripts/helm-chart.test.mjs`) run Helm and kubeconform in Docker, at versions pinned in the
file. Turn them on with `CW_TEST_HELM=1` and Docker running; kubeconform downloads the Kubernetes schemas:

```bash
CW_TEST_HELM=1 node --test scripts/helm-chart.test.mjs
```

The Vault secret provider's integration test needs a Vault in development mode (`CW_TEST_VAULT_ADDR`,
`CW_TEST_VAULT_TOKEN`) as well as Postgres; each run writes its own secret path and deletes it afterwards:

```bash
docker run -d --name cw-test-vault -e VAULT_DEV_ROOT_TOKEN_ID=local-test-only -p 127.0.0.1:58200:8200 hashicorp/vault:2.2.2
CW_TEST_VAULT_ADDR=http://127.0.0.1:58200 CW_TEST_VAULT_TOKEN=local-test-only CW_TEST_PG_HOST=... npm test
docker rm -f cw-test-vault
```

## Where tests live

Next to the code, as `*.test.ts`:

| File | Covers |
|---|---|
| `packages/flow-schema/src/expression.test.ts` | Template finding, expression parsing and arithmetic, numeric text, durations |
| `packages/flow-schema/src/parse.test.ts` | Valid flows, YAML errors with lines, unknown channels and keys, duplicate ids, references, plain-text secrets |
| `packages/engine/src/assert.test.ts` | Assertion matchers, extraction, paths, masking |
| `packages/flow-schema/src/dataset.test.ts` | CSV parsing, YAML/JSON datasets and named sets, selector errors, row labels, data columns a flow reads, inline-dataset warnings |
| `packages/flow-schema/src/tags.test.ts` | Tag filters: OR within a group, AND across groups, exclusions, case, descriptions |
| `packages/engine/src/suite-runner.test.ts` | Suites: combined status, dataset flows inside suites, fail-fast, problems, JUnit for suites |
| `packages/engine/src/dataset-runner.test.ts` | Running per row: isolation, defaults, combined status, events, original row numbers, JUnit per row |
| `packages/flow-schema/src/sql.test.ts` | Named SQL parameters: numbering, reuse, casts, quotes, comments, dollar quoting |
| `packages/engine/src/adapters/db.test.ts` | Database adapter with a fake driver: connection settings, parameters, evidence, missing connection or secret, driver errors |
| `packages/engine/src/adapters/mysql.test.ts` | Integration against real MySQL (6.1): writable setup and cleanup, decimals, big integers and dates as text, read-only blocking, server-side timeouts with the pool still usable, repeated parameters and backtick names, one statement per step, connection and login failures (skipped unless `CW_TEST_MYSQL_HOST` is set) |
| `packages/engine/src/adapters/sqlserver.test.ts` | Which statements a read-only SQL Server connection runs; integration against real SQL Server 2022 (6.2): writable setup and cleanup, decimals, big integers and dates as text, a write refused on a read-only connection and a `SELECT ... INTO` undone, server-side timeouts with the pool still usable, a parameter used twice, bracketed names, a second statement refused, connection and login failures (integration skipped unless `CW_TEST_MSSQL_HOST` is set) |
| `packages/engine/src/adapters/oracle.test.ts` | Oracle `NUMBER` values with and without decimal places and trailing semicolons; integration against Oracle Database 23ai Free (6.3): writable setup and cleanup, decimals, big integers and timestamps, capitalised and quoted column names, a write refused on a read-only connection, server-side timeouts with the pool still usable, a parameter used twice, connection, login and unknown-service failures (integration skipped unless `CW_TEST_ORACLE_HOST` is set) |
| `packages/engine/src/adapters/postgres.test.ts` | Integration against real Postgres: writable setup and cleanup, read-only blocking, server-side timeouts, casts, connection failures (skipped unless `CW_TEST_PG_HOST` is set) |
| `packages/flow-schema/src/web.test.ts` | Web actions and targets: every action type, nesting, plain-English mistakes, line numbers, typed-password warning; visual checks against a Figma frame (16.3): frame links, and a token written in the flow rejected |
| `packages/flow-schema/src/mobile.test.ts` | Mobile actions and targets (19.2): every action, the bare words `launch` and `hideKeyboard`, plain-words mistakes with where they are (CSS, unknown roles, keys, directions, visual checks), descriptions, and validation (a PIN typed in plain text warns; a wrong target is reported on its action) |
| `apps/api/src/runs/load-tests.integration.test.ts` | Load tests through the API (20.3a), in both executor modes, with k6 installed: a `perf` step copied from an API step passes and its run keeps the summary and results inline; environments refuse `perf.k6` and check `perf.hosts`. The orchestrator's `workflows.integration.test.ts` runs a load test on a worker serving only the `flows` and `perf` queues |
| `packages/engine/src/adapters/perf.test.ts` | Load tests (20.2, ADR 0063): allowed hosts, the `perf:` section, the generated k6 script (profile, thresholds, statuses, nothing from the request), percentiles and 5-second buckets from k6's JSON output, missed thresholds in words; then flows against a stand-in server through the stand-in k6 (`fakeK6`) and, where k6 is installed (CI installs v2.4.0), the real k6: a pass with the request copied from an API step and its secret kept out of the script, a missed p95, failed requests, `expect.status`, hosts and limits refused, k6 missing or stopping. `cw run` with a `perf:` section is in `apps/cli/src/main.test.ts` |
| `packages/engine/src/adapters/mobile.test.ts` | Mobile steps (19.2, ADR 0061) against the stand-in Appium server in `@chainwright/engine/testing`: reading a screen (roles, names, hints, test ids, `nth`, the XPath subset, absolute XPaths, missing and ambiguous targets), the `mobile:` section and capabilities, a sign-in with a masked PIN, a read balance and a scroll to a statement row in one session per run, a failed check with the screen at failure, a missing element, basic auth for a device farm, no `mobile:` section, and an Appium server that cannot be reached. `cw run` with a `mobile:` section is in `apps/cli/src/main.test.ts` |
| `packages/engine/src/adapters/web.test.ts` | Real Chromium against a local test portal: login and checks across steps, values and regex extraction, masking, screenshots, session isolation per row, failed checks, missing / not-ready / ambiguous elements, base URL; web settings (skipped if Chromium is not installed) |
| `packages/author/src/author.test.ts` | Author with a scripted model: step selection, prompt contents (available values, untrusted page data), validation feedback and correction, giving up without changing the file, questions, errors, comments and kept fields |
| `packages/author/src/compiler.test.ts` | `LlmCompiler` through `ClaudeProvider`: the exact Claude request (unchanged by the LLM interface), retries passing thinking blocks back, refusal, truncation and error messages; and through a scripted `LlmClient`: task, schema, text replay, provider names in messages. Never calls the API |
| `packages/llm/src/claude.test.ts` | Claude provider: request shape (structured output, caching, refusal fallback, effort, token limit), replay of earlier turns, refusals with category, usage, `LlmError` codes and messages. Fake SDK client |
| `packages/llm/src/openai-compatible.test.ts` | OpenAI-compatible provider against a local HTTP server: request body, key, JSON schema, refusals, truncation, every HTTP error, unreachable server, timeout, bad URL |
| `packages/llm/src/gateway.test.ts` | `GatewayClient` against a local HTTP server: request and token, error codes kept, wrong token, not the gateway, unreachable, bad URL |
| `services/llm-gateway/src/config.test.ts` | Gateway settings, routes file parsing and its error messages, routing by task with fallbacks, routes that stop startup, credential warnings |
| `services/llm-gateway/src/server.test.ts` | The gateway over HTTP with scripted providers: health, routing, replay kept, call log without prompts, token checks, invalid and oversized requests, provider error codes and statuses, round trip with `GatewayClient` |
| `services/llm-gateway/src/redaction/detectors.test.ts` | Table of texts with the PII each must yield (every kind, labels, JSON inside JSON strings, non-ASCII names, several per text) and a table of test-automation text that must be left alone |
| `services/llm-gateway/src/redaction/redactor.test.ts` | Placeholders: same value same placeholder, stable across requests, keyed; system prompt and earlier answers redacted, replay and schema not; restoring (JSON-safe, unknown placeholders kept); disabled kinds, allowed values, off |
| `services/llm-gateway/src/redaction/gateway-redaction.test.ts` | Every detector table case through a real gateway, in the system prompt, messages, an API definition and an earlier answer: no original value or its digits reach the provider, nothing detectable remains, the caller gets the values back; non-PII text unchanged; counts in the log |
| `apps/api/src/auth/oidc.test.ts` | A Keycloak-signed viewer gets 403 creating a project or a token, before the database (routes inside a project read the person's project role first, so 4.1's environment case is in `people.integration.test.ts`); admins pass; `GET /v1/me`; no role, expired, wrong audience or issuer, forged signature; fetching keys and an unreachable key set. A local key stands in for Keycloak |
| `apps/studio/src/lib/dashboard.test.ts` | Dashboard view (4.7): pass rates rounded down and coloured, the 7, 30 and 90-day periods, business processes grouped by folder, result strips oldest first, the failed-step line and the headline numbers |
| `apps/studio/e2e/cash-out.e2e.mjs` | **The M4 done-when, end to end** (`npm run test:e2e`, not part of `npm test`): Keycloak, the API, the studio and Chromium. A business tester signs in, writes an agent cash-out test in plain English (API and web steps), the AI Author writes the steps through a stand-in gateway and asks one question, which the tester answers; the test is saved as a valid flow, run against a stand-in core API and agent portal, and read (steps and evidence); after a failing run, the dashboard shows the pass rate, the failing test with its failed check and the recent runs, and a viewer reads it on a phone. Later slices add their own: proposed fixes (12.4c) and screenshot reviews (16.1c: a check with no baseline, then a changed page, each approved from the Screenshots page after following the failed step's link) and recording (17.2b: an Author clicks the API browser's picture and types, sees the two actions listed, and saves them as a new test) and mobile (19.4b: a mobile test runs against the stand-in Appium server, and its run page lists the actions and shows the screenshot, which loads from evidence storage) and load tests (20.3b: a load test runs with k6 against a small local server, and its run page shows the numbers, both thresholds met, the charts with their hover values, and the table of slices; it needs k6, and is skipped without it outside CI) and trends (21.3: five runs of a test that alternately passes and fails are copied to ClickHouse, the Trends page lists it as flaky with its five results, filters to its environment, and a result opens its run; it needs ClickHouse, `CW_TEST_CH_HOST`, and is skipped without it outside CI) and roles per project (23.2b: an admin gives the Keycloak viewer the Author role in a second project from its settings, offered only roles up to Admin; the viewer then sees Edit on a test there, with Author next to their name, and not on the same test in the first project, and sees the people list without the form). See [Studio end-to-end test](#studio-end-to-end-test) |
| `apps/studio/e2e/sign-in.e2e.mjs` | **Signing in through the organisation's identity provider** (23.3c done-when, `npm run test:e2e`): a second Keycloak realm stands in for the organisation's OIDC provider; `scripts/keycloak-identity-provider.mjs` adds it to the chainwright realm with `--role viewer`; the studio offers **Sign in with Acme**, which goes straight to the stand-in's page; the person comes back signed in as a Viewer with their name, Keycloak has linked them to the provider by username, an unknown provider is refused in plain words, and a project role given to that username applies. It removes the provider, the person and the realm afterwards |
| `scripts/keycloak-identity-provider.test.mjs` | The identity provider script against a fake Keycloak admin API: its options and plain-words refusals, the secret read from the environment, the provider and role mapper it saves, updating, and removing |
| `apps/studio/e2e/github.e2e.mjs` | **Tests from GitHub and defects in Jira in the studio** (5.2b to 5.5b, `npm run test:e2e`): against the stand-in GitHub, an admin links a project in Project settings (a wrong folder is refused next to its field), the Tests page lists the repository's tests with branch and commit, a new commit appears after **Pull now**, a test from it runs and passes, saving it in the editor opens a pull request (the project's branch untouched), reopening it continues from the pull request and the next save adds a commit to it, a new test written by the AI Author (stand-in gateway) opens a pull request labelled `ai-authored`, pull request checks refuse a folder with no tests next to its field and then save smoke with staging, a signed webhook for the pull request runs them from its commit and reports pending then success with a link to the run, the run page and Runs page name the pull request, Jira is linked in Project settings (a wrong key refused next to its field) against a stand-in Jira, the AI-written test's pull request fails its check and files exactly one Jira issue even when the webhook arrives twice (the M5 done-when), the run page links to the issue, and unlinking goes back to the project folder; then, against a stand-in Slack, an admin adds a notification channel in Project settings (a secret that is not on the server refused next to its field), adds a rule for failed runs in staging, and sends a test message that arrives once, with Slack's refusal shown next to the button when it is busy (14.3) |
| `apps/studio/src/lib/builder.test.ts` | Done-when for 4.6 (logic): the diagram drawn from the YAML (columns, run order, summaries, problems on their step and line, unreadable YAML); steps dragged within and between columns, moved up, down and to another section, added, changed and removed, each written into the YAML with every other line unchanged; the step under the cursor. The builder was checked live in a browser (drag, add, type in the YAML, save, conflicts, viewer, phone, dark mode) |
| `packages/author/src/figma.test.ts` | Figma designs for the Author (16.2): links to files and frames, the outline of a recorded file (`packages/author/fixtures/agent-portal.figma.json`: screens in link order, texts, components, links, overlays, back, URLs, hidden layers left out), the token header and plain errors for 403, 404, 429, 500 and no network, and the `<design>` block in web steps' prompts. The done-when, `cw author --figma --write` against a stand-in Figma API writing a flow that `cw validate` accepts, is in `apps/cli/src/main.test.ts` |
| `apps/studio/src/lib/recorder.test.ts` | Recording in the studio (17.2b): a click on the scaled picture as a page point, which keys are sent as typing or keys, merging typing into one request, and the test file name |
| `apps/studio/src/lib/screenshots.test.ts` | Screenshot reviews in the studio (16.1c): the review line for a missing or changed screenshot, pixel shares, filters, which buttons show for each status, picture sources, and finding the review of a run step by file, flow, screenshot and browser |
| `apps/studio/src/lib/editor.test.ts` | Done-when for 4.5 (logic): a flow as sentences with channels; an untouched file saved byte for byte (every example flow); swapping two steps only reorders lines; inline-list spacing kept; a changed intent clears the old details and the Author's comment; relabelling keeps hand-written details; adding, removing and reordering steps; a new test from sentences; ids and file names suggested; answers added to sentences. The editor was checked live with the real Author through the gateway |
| `apps/api/src/projects/flow-write.test.ts` | Saving flows: create, refuse a second create, refuse a save over a newer change, only valid flows inside the folder, size limit, links; the Author on a draft (scripted model) with environment and dataset names, one step at a time, errors |
| `apps/studio/src/lib/runs.test.ts` | Done-when for 4.4 (logic): live events applied to the timeline (a step running, then its result; repeats ignored; results without a start; a finished run never reopened); fresh API data merged with newer live updates; steps grouped by test and row; which step opens first; screenshots from signed links or why they are missing; JSON responses laid out; durations, statuses, run titles and the start request. The pages, live stream, evidence, JUnit download and cancel were checked live |
| `apps/studio/src/lib/flows.test.ts` | Done-when for 4.3 (logic): tests grouped by folder and by tag, tag counts, filtering by tag and search words, status labels, flow links; issues attached to their YAML line; YAML colouring keeps every character. The pages were checked live |
| `apps/api/src/projects/flow-file.test.ts` | Reading one flow file: text, details, outline with lines; a broken flow with its issues and lines; `..`, absolute paths, drive letters, other files, missing files, large files and symbolic links leading outside are refused |
| `apps/studio/src/lib/people.test.ts` | Roles per project in the studio (23.2b): roles offered up to your own, usernames checked and lowercased as Keycloak stores them, the API's refusals placed by field, and the notice after a change |
| `apps/studio/src/lib/forms.test.ts` | Done-when for 4.2 (logic): slug suggestions; environments to form rows and back without losing numbers or true/false; blank rows, duplicates, bad values, bad secret names and bad YAML; each API issue placed on its row, secret, YAML box or project field; dates in UTC. The screens were checked live against Keycloak and the API |
| `apps/studio/src/lib/studio.test.ts` | Studio settings; the encrypted session cookie (round trip, wrong secret, tampering, expiry); safe return paths; PKCE and the authorize address; code exchange, refresh and sign-out against a fake Keycloak; actions shown only when the API allows them |
| `services/llm-gateway/src/catalogue.test.ts` | Built-in catalogue: at least 30 models and 12 free ones across six providers; valid names, unique labels, one key and address per group, a price for each, notes for free and paid-only models, accepted by the gateway file schema |
| `services/llm-gateway/src/models.test.ts` | Catalogue: built-in models and prices, NVIDIA keyed by NVIDIA_API_KEY, routes by name or inline, file overrides, changing routes while running, saved choices, startup errors, key warnings, cost |
| `services/llm-gateway/src/ledger.test.ts` | Ledger totals per day, project and model; file survives a restart; today, month and 30-day ranges; report of tokens used, remaining against budgets and cost, unpriced models |
| `services/llm-gateway/src/dashboard-gateway.test.ts` | Done-when for 3.5: dashboard page and its content policy; admin endpoints need the shared token; switching the Author to NVIDIA Nemotron 3.5 Super (a stand-in server) sends the next `cw author` call there with the NVIDIA key and a strict schema; usage shows tokens, remaining budget and cost |
| `services/llm-gateway/src/budgets.test.ts` | UTC periods; refused once the budget is used, with the exact message and Retry-After; default budget per project and for calls with no project; usage file survives a restart; unreadable file explained |
| `services/llm-gateway/src/audit.test.ts` | One JSON line per call in a file per day; content off; retention deletes only old audit files; replay left out |
| `services/llm-gateway/src/cache.test.ts` | Keys on project, route and request; expiry; only complete answers; least recently used dropped |
| `services/llm-gateway/src/budgets-audit-gateway.test.ts` | Done-when for 3.4 through a real gateway: a project over budget is refused (429, `budget_reached`, how to raise it, no provider call), also via `cw author --gateway --project`; project tokens tied to their project; cache hits cost no call and no budget, `no-cache` bypasses; the audit log has every call with placeholders, not personal data |
| `services/llm-gateway/src/author-through-gateway.test.ts` | `cw author --gateway` against a test gateway with a scripted provider: compiles with only the gateway token, a retry carries replay data through the gateway, wrong token, gateway down, conflicting options |
| `packages/llm/src/create.test.ts` | Building a client from provider settings, and the messages for settings that cannot work |
| `packages/engine/src/runner.test.ts` | End-to-end runs against a local HTTP server: chaining, failures and cleanup, masking, incomplete runs, retries, timeouts, JUnit |
| `packages/engine/src/flow-source.test.ts` | Finding flow files, `isInside`, listing entries with rows and issues, datasets outside the root refused only when a root is given |
| `packages/engine/src/secrets.test.ts` | Folder and environment secret providers, unsafe names, missing-secret hints, finding `${secrets.x}` in a flow |
| `packages/engine/src/step-runner.test.ts` | Flows run one step at a time (state through JSON, new adapters per step) give the same results and events as `runFlow`; no secret values in the state; state is not changed in place; cancelled runs and the abort signal; step time budgets; end of run and wrong flow |
| `apps/cli/src/main.test.ts` | Help, validation of the repo examples and dataset files, error output, runs with env files, secrets and datasets (`--data`, `--row`), suites with tags, `--fail-fast`, invalid files, `cw list`, duplicate ids, `cw author` (proposal, `--write`, then the compiled flow runs; questions; option errors), exit codes |
| `apps/api/src/db/database.test.ts` | Integration against real Postgres in a fresh throwaway database: migrations apply once and are a no-op the second time, tables, defaults, cascades, check constraints, healthy `/health`, plain message for an unreachable database (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/auth/tokens.test.ts` | Token format and hashing, prefixes, role order, `Authorization` parsing, grant and project-scope rules |
| `connectors/github/src/host.test.ts` | GitHub as a Git host: `gitHostContract` (24.1a, 24.1b) against the stand-in GitHub, finding the repository and its default branch, reading files at a branch or commit, committing to a new branch and refusing a change based on an old version, opening, labelling and seeing a pull request merged, setting commit statuses and refusing one on a missing commit, and reading signed pull request and push webhooks while refusing a wrong signature |
| `packages/connector-sdk/src/git-host-checks.test.ts` | The shared Git host connector (24.1b) against a stub host: pull requests the host reads are decided and reported back to their head commit, everything else is ignored with the reason; statuses are set by the repository's access, ones queued before 24.1b with an installation id still go out, and a refused one is given up at once |
| `apps/api/src/audit-log/audit.integration.test.ts` | **A changed stored audit entry is detected** (23.4 done-when): real Postgres; entries written in parallel form one chain from 64 zeros; the database refuses updates, deletes and truncation; with triggers switched off (as a database owner could), a changed entry is reported as `changed` and a removed one as `removed_or_reordered`, a full rewrite of the chain is caught by a recorded checkpoint, and an unknown or malformed checkpoint is explained; JSON Lines and CSV exports with hashes and microsecond times; Runners and project-limited tokens refused |
| `apps/api/src/audit-log/backfill.integration.test.ts` | Migration `0027_audit_chain` chains the entries written before it, and new entries follow them |
| `apps/api/src/scim/scim.integration.test.ts` | **A person created and removed through SCIM, and their access follows** (23.3a): real Postgres and locally signed Keycloak tokens; a person turned off with Entra ID's `"False"` is refused with `account_disabled`, turned back on with Okta's path-less PATCH, removed and still refused, created again with a new id; PUT clearing attributes; `uniqueness` conflicts; only the SCIM token accepted, and nowhere else; SCIM error shape and filters; discovery routes and paging; SCIM off without `CW_SCIM_TOKEN` |
| `apps/api/src/scim/groups.integration.test.ts` | **A person added to a group through SCIM gains its role in a project and loses it when removed** (23.3b): Entra ID's add and one-member remove, `GET /v1/me?project=`, a person's own role before the highest group role, refusals naming the group, Okta's member replace, removed people leaving groups, deleted groups taking their roles, unique names, unknown members refused, PUT, filters and `excludedAttributes`, `GET /v1/groups`, and admins limited to their own role |
| `apps/api/src/scim/groups.test.ts` | Reading SCIM groups, member PatchOps as Entra ID and Okta send them, and the group filters |
| `apps/api/src/scim/users.test.ts` | Reading SCIM users, PatchOps as Entra ID and Okta send them, and the `userName`/`externalId` filters |
| `apps/api/src/auth/people.integration.test.ts` | **A person who is an Author in one project and a Viewer in another** (23.2a): real Postgres and locally signed Keycloak tokens; saving a flow allowed in one project and refused in the other, `GET /v1/me?project=`, a project role that lowers the Keycloak role, also on `/v1/runs/:runId`, a Viewer refused an environment change (4.1), admins giving roles up to their own and not changing roles above theirs, audit entries, refused usernames, and tokens unaffected |
| `apps/api/src/auth/tokens.integration.test.ts` | Real Postgres via `startTestApi()` (`apps/api/src/test-support.ts`): 401 for missing, unknown, revoked and expired tokens; bootstrap token; token shown once and never stored; 403 for low roles and escalation; validation issues; project-scoped tokens; revoke; audit entries (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/environments/content.test.ts` | Secret-looking keys and credential-shaped values, the advice in each message, database passwords, `${secrets.x}` as a value, `databases`/`web` checks matching `--env-file` |
| `apps/api/src/projects/projects.integration.test.ts` | Real Postgres: project create, duplicate slug, validation, update, owner-only delete; environment create and replace, secret values refused without echoing them, invalid settings, viewer read-only, project-limited tokens, audit entries (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/projects/flows.integration.test.ts` | Real Postgres: the flows listing equals `cw list --json` for `examples/flows`, with and without tag filters; missing folder, absolute and escaping `flowsPath` (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/runs/runs.integration.test.ts` | Runs in both modes (in-process, and Temporal when `CW_TEST_TEMPORAL=1`). Real Postgres and a local HTTP server: a dataset flow run through the API gives the same steps and status as `cw run --json`; background runs store every step and a summary; no secret value in `runs` or `run_steps`; tag and row selection; selections refused before a run is created; JUnit download; paging; roles and scope; unfinished runs marked `error` after a restart; the dashboard's pass rate by flow and failing flows with their first failed step (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/runs/events.test.ts` | Event ids, replaying stored runs without evidence, the in-process event hub |
| `apps/api/src/runs/events.integration.test.ts` | Both modes. Real Postgres: a client that connects mid-run gets every event in order and the stream ends after `run:finished`; no secret value in the stream; replay after the run equals the live stream; `Last-Event-ID`; 404 and 401 (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/trends/trends.integration.test.ts` | Trends and flakiness through the API (21.2), from runs recorded in ClickHouse: the test that passed and failed on one commit is flaky, one a commit broke is not, nor a data row that always fails beside one that passes; alternating results without commits are; pass rates, days, durations and steps as recorded, matching the OpenAPI schemas; a run through the API shows up once copied; without ClickHouse, 503 with how to set it up. `trends.test.ts` checks the flakiness rules |
| `apps/api/src/trends/copy.integration.test.ts` | Copying runs to ClickHouse (21.1), both modes. Real Postgres and ClickHouse (`CW_TEST_CH_HOST`): a finished run appears in `runs`, `tests` and `steps`; a run that finished while ClickHouse answered 503 (a stand-in in front of it) waits uncounted and is copied once it answers; a run copied again replaces its rows; with k6, a load test's slices appear in `load_slices`. `clickhouse.test.ts` checks the HTTP client against a stand-in: the password only in a header, JSONEachRow inserts, and which errors count against a run |
| `apps/api/src/runs/evidence.integration.test.ts` | Both modes. Real Postgres, S3 storage (`CW_TEST_S3_ENDPOINT`) and Chromium: a web flow's screenshots are stored and download through signed links |
| `connectors/github/src/github.test.ts` | The GitHub App's JWT (checked with the public key), plain errors (bad key, not installed, missing branch, wrong app id, unreachable), the installation token reused; against a stand-in GitHub and local bare repositories: each commit checked out into its own folder, a new commit pulled, the token never written into the mirror, the newest three checkouts kept, another branch, a symbolic link written as a plain file, and the writes saves use: reading a file on a branch, creating a branch, committing a file (refused when it changed meanwhile), opening, labelling and reading pull requests (needs `git`) |
| `apps/api/src/projects/flow-pull-requests.integration.test.ts` | Real Postgres and a stand-in GitHub (5.3): a save opens a pull request on the person's own branch labelled `chainwright` and `ai-authored`, `version=mine` returns their open version, a second save adds a commit to the same pull request, saves based on an older version or on a file changed on GitHub are refused, a merged pull request leads to a new one, new files, `flow_exists` and invalid flows (skipped unless `CW_TEST_PG_HOST` is set). `flow-pull-requests.test.ts` checks branch names |
| `connectors/github/src/triggers.test.ts` | Reading GitHub's webhooks (24.1b) into the shared events (ping, push and its branch, other events, a pull request's fields) and pull request decisions (5.4): a pull request into the branch runs the chosen tests on its head commit; other actions, branches, forks, closed pull requests and projects without checks are ignored with a reason; a signed webhook from the stand-in is verified; commit statuses set through the outbox (cut to 140 characters, a missing commit given up at once); a pull request commit fetched by its id and checked out, keeping the project's commit when older checkouts are removed (needs `git`) |
| `apps/api/src/projects/checks.integration.test.ts` | Real Postgres and a stand-in GitHub (5.4): webhooks with a wrong or missing signature or a non-JSON body are refused, a ping is answered, choosing checks is for Admins and is checked, an opened pull request runs the chosen tests from its own commit and reports pending then failure (with a link to the run), a repeated delivery starts no second run, new commits run again and report success, tests missing at the pull request's commit report an error, forks and other branches are ignored, a push pulls the branch, turning checks off and unlinking; without a webhook secret the API says to set it (skipped unless `CW_TEST_PG_HOST` is set). `checks.test.ts` checks the status wording |
| `connectors/jira/src/jira.test.ts` | Against a stand-in Jira (5.5): a failing test becomes one issue with its step, cause, checks and links; the same test failing again is a comment, never twice for one failure; a new issue once the old one is done; Jira down is retried and a lost answer does not file twice; a wrong project or issue type is given up, a missing token waits; the account, project and issue types; credentials only to `https://` sites |
| `connectors/slack/src/slack.test.ts` | Against a stand-in Slack (14.1): a run notice becomes a message with the headline, failing tests, facts and a button to the run, escaped so names cannot mention or link; recoveries and runs that could not finish; posting by incoming webhook and by bot token; Slack busy or unreachable is retried, a removed webhook, wrong token or unknown channel is given up and logged, and only `https://` addresses are posted to |
| `apps/api/src/projects/notifications.integration.test.ts` | Real Postgres and a stand-in Slack (14.1): settings are refused for a rule naming no channel, a bot token without a channel and missing secrets, and are for Admins; runs before the settings post nothing; a failed run posts once with its summary and link; the next passing run posts a recovery once and later passing runs nothing; a rule limited to `staging` posts with a bot token to its channel; nothing posts once removed (skipped unless `CW_TEST_PG_HOST` is set). `notifications.test.ts` checks rule matching and test counts |
| `apps/studio/src/lib/notifications.test.ts` | Notifications in the studio (14.3): channels and rules in words, adding a channel with its kind's default secret, adding and removing rules (a repeated rule refused), removing a channel with its rules, and the API's answers next to the fields |
| `apps/cli/src/export.test.ts` | `cw export` and .xlsx files (15.1): cells read back as written (escaped text, new lines, dropped control characters); what Excel saves back (shared strings, rich text, numbers, booleans, gaps) is read; a file that is not a workbook is refused plainly; the example flows export one row per step and read back with the same cells; checks are put in words unless a step has `expected`; files with mistakes are left out and listed; `--out` must be new (or `--force`) and end in `.xlsx` |
| `apps/cli/src/import.test.ts` | `cw import` (15.1b): the example flows exported and imported again keep every step's id, name, channel and intent, and their settings (context, tags, requirement, data found from the new folder), and validate; a tester's sheet with columns in any order, blank Test cells and no ids gives plain-English steps with made-up ids and `expected`; rows it cannot use (unknown channel or part, no step, a bad or repeated id, a test with only teardown) are named by row while the others are written; existing files need `--force`; wrong arguments, a missing or unreadable file, an unknown sheet and missing headings are explained |
| `connectors/testrail/src/testrail.test.ts` | TestRail results (15.2) against the stand-in: one test run with the mapped cases and a result each (passed, failed with step and cause, retest), linking back to the run; a lost answer or a failed result post never adds a run or a result twice; unknown cases and a missing suite are given up while a missing key waits; the account, project and suite checks, a wrong key and an unreachable site; case ids, sites, statuses, durations and names |
| `apps/api/src/projects/testrail.integration.test.ts` | TestRail through the API (15.2): linking checks the key secret, case ids, the project, the suite and the account; a finished run sends one test run with a result per mapped test (by `requirement:` and by `cases`) linking back to the run, shown in the run's `testRail`; a run with no mapped test sends nothing; unlinking |
| `connectors/zephyr/src/zephyr.test.ts` | Zephyr Scale results (15.3) against the stand-in: one test cycle with an execution per mapped test case (Pass, Fail with step and cause, Not Executed), with escaped HTML and a link back to the run; a lost answer or a failed post never adds a cycle or an execution twice; an unknown test case or project is given up while a missing token waits; the project check, a wrong token and an unreachable API; case keys, API addresses, statuses, names and cycle links |
| `apps/api/src/projects/zephyr.integration.test.ts` | Zephyr Scale through the API (15.3): linking checks the token secret, test case keys, the API address and the project; a finished run sends one test cycle with an execution per mapped test (by `requirement:` and by `cases`) linking back to the run, shown in the run's `zephyr` with the cycle's Jira link; a run with no mapped test sends nothing; unlinking |
| `packages/engine/src/visual.test.ts` | Visual checks (16.1): PNG files read back as written, every row filter, unreadable files explained; screenshots compared within the smoothing threshold, a changed colour failing with red in the difference image unless within the tolerance, another size failing |
| `packages/flow-schema/src/recorded.test.ts` | Recorded steps as flow text (17.2): a new flow named after its file, a free step id, a taken or invalid id and a file it cannot add to explained |
| `apps/api/src/projects/recordings.integration.test.ts` | Recording sessions (17.2): a recording on a stand-in site sends a JPEG frame, clicks and typing sent through the API come back as two recorded actions, finishing adds a valid step to an existing flow (kept as it was; a taken step id is explained and the recording stays open), the saved flow runs and passes, and `flow.record` is audited; plus a missing environment, no `web.baseUrl`, another site, nothing recorded yet, a key that is not allowed, the two-recording limit and discarding. Needs Postgres and Chromium |
| `packages/engine/src/recorder-web.test.ts` | The web recorder (17.1): recording TodoMVC (the same markup and behaviour as the vanilla demo, served by the test) gives placeholder, role-and-name and `nth` targets with no CSS, one `fill` per field and no focusing clicks, and the recorded flow passes when run (the done-when); a sign-in form's password and token become `${secrets.password}` and `${secrets.api_token}` with the values dropped, and a dropdown choice is recorded; secret spotting, naming, merging and YAML quoting. Browser parts skipped without Chromium. `cw record` writing a new file that `cw run` passes, and adding a step to an existing file unchanged otherwise, are in `apps/cli/src/main.test.ts` |
| `packages/engine/src/adapters/visual-web.test.ts` | Visual checks in Chromium (16.1): no baseline fails, `--update-screenshots` writes it next to the flow, the same page passes with a moving clock masked, a changed button colour fails with the baseline, the screenshot and a difference image, an element check, and a run without baselines ends in error. Against a Figma frame (16.3) with a stand-in images API: a page that matches the frame passes with no baseline, a changed colour fails with the design, the screenshot and a difference image and no review, a different size and a refused token are explained. Skipped without Chromium |
| `apps/api/src/heal/screenshots.integration.test.ts` | Screenshot reviews (16.1b), in both executor modes: a check with no baseline fails and opens a review, approving it makes the next run pass; a changed page fails with the baseline and the difference, the same review counts later runs, and approving the change makes the next run pass; dismissing keeps the baseline and a later failing run opens the review again. Needs Postgres and Chromium |
| `connectors/xray/src/xray.test.ts` | Xray results (15.3b) against the stand-in: one test execution with a result per mapped test (PASSED, FAILED with step and cause, TODO) and a link back to the run; a lost answer or a failed import never adds a second test execution; an unknown test or project is given up, a missing secret waits; health and a wrong API key |
| `apps/api/src/projects/xray.test.ts` | Xray mapping (15.3b): a requirement is taken only as `Xray:PAY-12`; the link's `cases` win |
| `apps/api/src/projects/xray.integration.test.ts` | Xray through the API (15.3b): linking checks both secrets, the API key, test keys, the API address and the project; a finished run imports one test execution with a result per mapped test, linking back to the run, and the run view shows it; nothing is sent for unmapped tests or once unlinked |
| `packages/flow-schema/src/sheet.test.ts` | Flows as sheet rows (15.1): checks in words, one row per step with setup and teardown, channels as words and back; flow and step ids made from names (15.1b) |
| `connectors/teams/src/teams.test.ts` | Against a stand-in Teams workflow webhook (14.2): a run notice becomes an Adaptive Card with a coloured headline, the failing tests, facts and an **Open the run** button, with link Markdown in names escaped; recoveries and runs that could not finish; Teams busy or unreachable is retried, a deleted workflow or a missing signature is given up and logged |
| `apps/api/src/projects/notifications-teams.integration.test.ts` | Real Postgres and a stand-in Teams (14.2): a Teams channel needs its webhook secret and takes no bot token or channel; a failed run posts one card with its summary and button; the next passing run posts a recovery card once, later passing runs nothing (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/projects/jira.integration.test.ts` | Real Postgres and a stand-in Jira (5.5): linking is refused for a missing or wrong token, an unknown project or issue type and a plain `http://` site, and is for Admins; runs that failed before the link file nothing; a failed run files one issue per failing test (a file that cannot run included) and lists them; the same test failing again comments on its issue; passing runs file nothing; while Jira is down the run says why; unlinking (skipped unless `CW_TEST_PG_HOST` is set). `jira.test.ts` checks how failing tests are read from a run |
| `apps/api/src/projects/repository.integration.test.ts` | Real Postgres and a stand-in GitHub: refused links (app not installed, missing folder, bad names), linking (Admin only) lists the repository's flows, saving makes a pull request and leaves the checkout unchanged, a new commit after a sync (Runner) and a run of the synced flows, a failed pull keeps the last good commit with the reason, another branch, unlinking goes back to `flowsPath`, audit entries (skipped unless `CW_TEST_PG_HOST` is set) |
| `packages/runs/src/sources.test.ts` | Where a project's flows are: a folder in `CW_FLOWS_ROOT`, or its commit's checkout in `CW_REPOS_DIR`, with the plain reason when they cannot be read |
| `packages/connector-sdk/src/connector.test.ts` | Connector shape checks with a plain message for each mistake (id, name, no capabilities, handler names, triggers without a webhook scheme, auth without secret names); the registry finds sinks and notify and refuses duplicate ids |
| `packages/connector-sdk/src/webhooks.test.ts` | HMAC verification: GitHub's signature format, a missing secret or signature, a wrong secret, a changed body, signed timestamps and stale webhooks; a verified webhook becomes an event, otherwise 401 or 400; GitLab's secret token (24.2a) sent as it is, a wrong, short or missing one refused; Azure DevOps' Basic authentication password (24.3d) with any user name, a wrong, malformed or missing one refused, and the event and its id read from the body |
| `apps/api/src/projects/gitlab.integration.test.ts` | Projects from GitLab (24.2b) against the stand-in GitLab and Postgres: GitHub without its app, a missing GitLab project and subgroups on GitHub refused; a project in a nested group linked, pulled and run; webhooks without the secret token refused and other events ignored; a merge request runs the chosen tests and reports pending then failed pipeline statuses linking to the run, updates without new commits and forks ignored, a push pulls the branch; a save becomes a labelled merge request and a save based on an older version is refused; unlinking |
| `apps/api/src/projects/azure-repos.integration.test.ts` | Projects from Azure Repos (24.3e) against the stand-in Azure DevOps and Postgres: GitHub without its app, spaces outside Azure DevOps, a missing repository and subgroups refused; a repository in a project whose name has a space linked by its id, pulled and run; a wrong service hook password refused and other events ignored; a pull request runs the chosen tests and reports pending then failed statuses on the commit and the pull request, linking to the run, an update on the same commit runs nothing more, merges and forks ignored, a push pulls the branch; a save becomes a tagged pull request and a save based on an older version is refused; unlinking |
| `apps/api/src/projects/bitbucket.integration.test.ts` | Projects from Bitbucket (24.3b) against the stand-in Bitbucket and Postgres: GitHub without its app, a missing repository and subgroups refused; a repository linked by its UUID, pulled and run; a wrong signature refused and other events ignored; a pull request named by its short hash runs the chosen tests on the full commit and reports in-progress then failed build statuses linking to the run, an update on the same commit runs nothing more, approvals and forks ignored, a push pulls the branch; a save becomes a pull request with its labels on the description's last line, and a save based on an older version is refused; unlinking |
| `connectors/azure-repos/src/host.test.ts` | Azure Repos as a Git host (24.3d): `gitHostContract` against the stand-in Azure DevOps, with the repository in a project and Azure DevOps' states and `git.pullrequest.*` events in the fixture |
| `connectors/azure-repos/src/azure-repos.test.ts` | Azure Repos' connector (24.3d): the repository kept and reached by its id, names in any case, cloned with the token as the password, a folder is not a file; a refused token, a missing repository or branch and an unreachable Azure DevOps say so plainly; the exact branch, not one with the same start; tags added once, long descriptions cut, statuses on the commit and on its open pull requests only; pull request events (created and updated run checks, a completed one is not open), forks and deleted forks, pushes, deleted branches, other and broken events; the health check |
| `connectors/bitbucket/src/host.test.ts` | Bitbucket Cloud as a Git host (24.3a): `gitHostContract` against the stand-in Bitbucket, with Bitbucket's build states and `pullrequest:*` events in the fixture |
| `connectors/bitbucket/src/bitbucket.test.ts` | Bitbucket's connector (24.3a): the repository kept by its UUID and cloned as `x-token-auth`, a folder is not a file; a refused token, a missing repository or branch and an unreachable Bitbucket say so plainly; labels on one description line and build status keys within 40 characters; pull request events (created and updated run checks, fulfilled does not), forks, short hashes, pushes, deleted branches, other and broken events; the health check |
| `connectors/gitlab/src/host.test.ts` | GitLab as a Git host (24.2a): `gitHostContract` against the stand-in GitLab, with the project in a nested group and GitLab's states and actions in the fixture |
| `connectors/gitlab/src/gitlab.test.ts` | GitLab's webhooks and connector (24.2a): merge requests opened, reopened or updated with new commits run checks, other updates and forks do not, with the reason; pushes, deleted branches, tags, other and broken events; pipeline statuses through the outbox (an error shows as failed, a repeat is done, descriptions cut to 255, a missing commit given up); a refused token, a missing project or branch and an already open merge request say so plainly |
| `packages/connector-sdk/src/outbox.test.ts` | The outbox in memory, through the shared contract in `outbox-contract.ts`: one entry and one delivery per idempotency key, doubling retry waits then giving up, permanent errors and Retry-After, `notBefore`, each due entry claimed by one worker, a lost lease taken over without recording the stopped worker's outcome, refused keys; plus retry spread, the delivery time limit and polling |
| `packages/connector-sdk/src/postgres-outbox.integration.test.ts` | The same contract against `connector_outbox` in real Postgres (concurrent claims with `skip locked`), the status check and entries removed with their project (skipped unless `CW_TEST_PG_HOST` is set) |
| `packages/connector-sdk/src/health.test.ts` | Health checks: a healthy report, an error or a slow service as `down` (the check is told to stop), a token running out soon (`degraded`) or already (`down`) |
| `packages/runs/src/artifacts.test.ts` | Evidence files with an in-memory store, storage settings, and (with `CW_TEST_S3_ENDPOINT`) a real S3 server: bucket creation, signed links |
| `apps/api/src/runs/cancel.integration.test.ts` | Both modes. Real Postgres: cancelling a running step and a step waiting 10 minutes to retry; cleanup runs, later flows are not run, roles and finished runs |
| `apps/api/src/runs/secrets.integration.test.ts` | Both modes. Real Postgres and a secrets folder: a flow using `${secrets.x}` passes, and the value is in no table, event stream or JUnit report; missing secrets and a missing `CW_SECRETS_DIR` explained (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/openapi/openapi.test.ts` | The OpenAPI document lists exactly the routes Nest serves; every `$ref` resolves; unique operation ids; public routes marked |
| `apps/api/src/openapi/openapi.integration.test.ts` | Real Postgres: calls every documented route and checks each answer against its published response schema (skipped unless `CW_TEST_PG_HOST` is set) |
| `apps/api/src/schedules/schedules.integration.test.ts` | Real Postgres; with `CW_TEST_TEMPORAL=1`, Temporal: refused schedules (cron field, time zone, environment, selection, role), the Temporal schedule and its next times, **a schedule that fires and starts a run that passes**, pause and change, a run stored in error when the environment is gone, deleting a schedule or its project removes the Temporal schedule. Without Temporal: `409 schedules_need_temporal` |
| `apps/api/src/schedules/cron.test.ts` | Cron expressions and time zones, with the plain message for each mistake |
| `services/orchestrator/src/scheduled.test.ts` | Real Postgres: a scheduled run stored from the schedule, environment and flows; a repeated call reuses it; runs stored in error when the environment, the flows or `CW_FLOWS_ROOT` are missing; a linked project's flows read from its commit in `CW_REPOS_DIR`; a deleted schedule starts nothing |
| `services/orchestrator/src/config.test.ts` | Worker settings, including `CW_FLOWS_ROOT`, `CW_REPOS_DIR` and `CW_GATEWAY_URL` (which needs `CW_GATEWAY_TOKEN`) |
| `services/orchestrator/src/activities.test.ts` | Real Postgres: step plans with time budgets; the example flow run step by step stores the same results as `runFlow`; a repeated call returns the stored outcome without calling the system again; out-of-order steps refused; cancelled and lost-browser steps; the re-run note in evidence; secrets masked in results and in the stored state (skipped unless `CW_TEST_PG_HOST` is set) |
| `services/orchestrator/src/workflows.integration.test.ts` | Temporal's local development server and real Postgres: the example flow one activity per step; two web steps sharing one browser; cancellation that still runs cleanup; **a worker process killed mid-step, after which a new worker finishes the run** with each step stored once (skipped unless `CW_TEST_PG_HOST` and `CW_TEST_TEMPORAL=1` are set; the first run downloads the Temporal CLI) |
| `packages/runs/src/secret-providers.test.ts` | Secret providers (23.1a, 23.1b): `CW_SECRETS_PROVIDER` and the Vault settings with their defaults and plain messages; against a stand-in Vault, one read for every name with the token in a header, nested mounts and paths, the namespace, a token file read again each time, a missing secret as missing names with a hint, and refusals, a sealed Vault and a wrong engine explained without the token; the AWS settings with the region from `AWS_REGION`; against the stand-in Secrets Manager (`@chainwright/runs/testing`, which checks each request's SigV4 signature itself), one signed read for every name, credentials from `AWS_ACCESS_KEY_ID` in the environment, a missing secret as missing names with a hint, and a wrongly signed request, a value that is not JSON and an unreachable endpoint explained |
| `apps/api/src/runs/vault.integration.test.ts` | **A flow run reads its secret from Vault** (23.1a), in process and in the workers: real Postgres and a Vault dev server (`CW_TEST_VAULT_ADDR`, `CW_TEST_VAULT_TOKEN`); the value appears in no table, and a missing key's message names where to add it |
| `apps/api/src/runs/aws-secrets.integration.test.ts` | **A flow run reads its secret from a stand-in Secrets Manager, with the request signed** (23.1b), in process and in the workers: real Postgres; the stand-in accepts only correctly signed requests, the value appears in no table, and a missing key's message names the secret to add it to |
| `scripts/helm-chart.test.mjs` | The Helm chart (22.1a, `CW_TEST_HELM=1`): `helm lint --strict` and rendering with the least settings and with every part on, every object valid against Kubernetes 1.34's schemas (kubeconform, strict); one message naming every missing setting; passwords and keys only through the Secret, and the Secret made from `secrets.values` with a checksum that restarts pods; the settings each container gets; one Deployment per worker with its queues, and refused queue and worker names; non-root pods without extra privileges; the studio, MCP server and gateway left out when turned off; with `trial.enabled` (22.1b), the in-chart PostgreSQL, Temporal, storage and Keycloak with everything pointed at them, only where their setting is empty, the realm equal to Compose's with the studio address put in, and the Keycloak admin password asked for; with `orchestrator.autoscaling` (22.2), one KEDA ScaledObject per worker with a trigger per queue and the running-run count, valid against the ScaledObject schema, and refused sizes; `flowSecrets.provider: vault` (23.1a) with the token from the Secret or a file, and no folder; `flowSecrets.provider: aws` (23.1b) with the region and secret, no folder, and the IAM role annotation on the service account |
| `apps/api/src/app.test.ts` | API starts in-process on a free port with an unreachable database: protected routes answer 401 without a token, `/health` answers 503, standard error shape for unknown paths, invalid JSON and oversized bodies, no `X-Powered-By`; configuration defaults and plain messages for every invalid setting |

## Browser tests

The Web-channel tests drive a real headless Chromium against a small portal served by the test itself.
Install the browser once; without it the tests are reported as skipped:

```bash
npx playwright-core install chromium chromium-headless-shell
```

CI installs it with `--with-deps` before running the tests.

## Studio end-to-end test

`npm run test:e2e` drives the studio in Chromium as a business tester would (`apps/studio/e2e/`). Each test file
starts the API and the studio itself (ports 3000 and 3001, one file at a time), with a fresh database, a temporary
tests folder and local stand-ins: one server for the LLM gateway, the core banking API and the agent portal, so it
needs no model key, and the stand-in GitHub from `@chainwright/github/testing` (Git must be installed). It needs
Postgres (the `CW_TEST_PG_*` variables below) and Keycloak with the chainwright realm on http://localhost:8080
(`KEYCLOAK_ADMIN_PASSWORD`); it creates the test users with `scripts/keycloak-dev-users.mjs`. Build first:

```bash
npm run build && npm run build -w @chainwright/studio
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env up -d keycloak
CW_TEST_PG_HOST=127.0.0.1 CW_TEST_PG_PORT=55432 CW_TEST_PG_USER=postgres CW_TEST_PG_PASSWORD=cw-local-test npm run test:e2e
```

Set `CW_E2E_SCREENSHOTS` to a folder to keep a screenshot of each stage. With `CW_TEST_S3_ENDPOINT`,
`CW_TEST_S3_ACCESS_KEY` and `CW_TEST_S3_SECRET_KEY`, the API keeps evidence files in that S3-compatible storage, and
the mobile test checks that its screenshot loads on the run page; without them it checks the page says storage is not
set up. CI starts Keycloak 26.8 with the realm and the S3 stand-in, and runs the test after building the studio.

## Postgres integration tests

These run only when `CW_TEST_PG_HOST` is set, and are reported as skipped otherwise. To run them
locally with a throwaway container:

```bash
docker run -d --rm --name cw-test-pg -e POSTGRES_PASSWORD=cw-local-test -p 127.0.0.1:55432:5432 pgvector/pgvector:pg16
export CW_TEST_PG_HOST=127.0.0.1 CW_TEST_PG_PORT=55432 CW_TEST_PG_USER=postgres \
       CW_TEST_PG_DATABASE=postgres CW_TEST_PG_PASSWORD=cw-local-test
npm test
docker stop cw-test-pg
```

CI starts a Postgres service container (the same `pgvector/pgvector:pg16` image as Compose, because the migrations
enable pgvector) and sets these variables, so the integration tests run on every push.

## MySQL integration tests

The MySQL driver's tests run only when `CW_TEST_MYSQL_HOST` is set. Locally (pick a free port; Windows reserves some
ranges, such as 53306):

```bash
docker run -d --rm --name cw-test-mysql -e MYSQL_ROOT_PASSWORD=cw-local-test -e MYSQL_DATABASE=chainwright_test -p 127.0.0.1:13306:3306 mysql:8.4
export CW_TEST_MYSQL_HOST=127.0.0.1 CW_TEST_MYSQL_PORT=13306 CW_TEST_MYSQL_USER=root CW_TEST_MYSQL_DATABASE=chainwright_test CW_TEST_MYSQL_PASSWORD=cw-local-test
npm test
docker stop cw-test-mysql
```

CI starts a MySQL 8.4 service container for them too.

## SQL Server integration tests

The SQL Server driver's tests run only when `CW_TEST_MSSQL_HOST` is set. The image is large (about 1.5 GB) and
needs 2 GB of memory:

```bash
docker run -d --rm --name cw-test-mssql -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=Cw-local-test-1 -p 127.0.0.1:11433:1433 mcr.microsoft.com/mssql/server:2022-latest
export CW_TEST_MSSQL_HOST=127.0.0.1 CW_TEST_MSSQL_PORT=11433 CW_TEST_MSSQL_USER=sa CW_TEST_MSSQL_PASSWORD=Cw-local-test-1
npm test
docker stop cw-test-mssql
```

The tests use the `master` database (set `CW_TEST_MSSQL_DATABASE` for another) and clean up the tables they make.
CI starts a SQL Server 2022 service container for them.

## Oracle integration tests

The Oracle driver's tests run only when `CW_TEST_ORACLE_HOST` is set. They use the community image of Oracle
Database Free, which creates the test user on first start:

```bash
docker run -d --rm --name cw-test-oracle -e ORACLE_PASSWORD=Cw-local-test-1 -e APP_USER=chainwright -e APP_USER_PASSWORD=cw-local-test -p 127.0.0.1:11521:1521 gvenzl/oracle-free:23-slim-faststart
# wait for "DATABASE IS READY TO USE!" in: docker logs -f cw-test-oracle
export CW_TEST_ORACLE_HOST=127.0.0.1 CW_TEST_ORACLE_PORT=11521 CW_TEST_ORACLE_SERVICE=FREEPDB1 CW_TEST_ORACLE_USER=chainwright CW_TEST_ORACLE_PASSWORD=cw-local-test
npm test
docker stop cw-test-oracle
```

CI starts the same image as a service container.

## Writing tests

- Prefer real behaviour over mocks: engine tests start a local HTTP server on a random port.
- Never call the internet or the Claude API from tests; inject a scripted `StepCompiler`, a scripted `LlmClient` or a fake client, or start a local OpenAI-compatible server. `examples/flows/public-api-smoke.flow.yaml` is for manual demos only.
- Cover the user-facing message, not just the status, because messages are part of the product.
- Every bug fix gets a test that fails without the fix.

`startTestApi({ executor: 'temporal' })` (`apps/api/src/test-support.ts`) starts Temporal's local development server
and orchestrator workers in the test process, sharing the test database and secrets; `RUN_MODES` lists the modes
to test (`temporal` only when Postgres and `CW_TEST_TEMPORAL=1` are set).

Evidence tests need an S3-compatible server: set `CW_TEST_S3_ENDPOINT`, `CW_TEST_S3_ACCESS_KEY` and
`CW_TEST_S3_SECRET_KEY`. Locally, for example:

```bash
docker run -d --name cw-s3-test -p 8333:8333 -e AWS_ACCESS_KEY_ID=test -e AWS_SECRET_ACCESS_KEY=local-test-only \
  chrislusf/seaweedfs:4.52 server -s3 -dir=/data -volume.max=100 -master.volumeSizeLimitMB=1024
```

## CI

`.github/workflows/ci.yml` runs `npm ci`, `npm test` (with Postgres and MySQL services for the integration tests),
`npm run validate:examples`, the studio build, the studio end-to-end test (with Keycloak) and
`npm run compose:check` on every push to `main` and every pull request. `npm test` there also checks the Helm chart
(`CW_TEST_HELM=1`).

The `database-drivers` job runs the SQL Server and Oracle driver tests against their own service containers; their
images are too large to share a runner's disk with Chromium and the rest of the build.

The `mobile-device` job (build plan 19.3, [ADR 0061](../adr/0061-mobile-steps-with-appium.md)) starts an Android
emulator (API level 34, with KVM) and Appium with the UiAutomator2 driver, at versions pinned in the job. It
installs Appium's sample app, ApiDemos, at a pinned release checked against its published SHA-256, and runs
`scripts/mobile-device-check.sh`: `examples/mobile/api-demos.flow.yaml` must pass, and
`examples/mobile/api-demos-wrong-value.flow.yaml` must fail with a message naming the field and both values. To run
it locally, start an emulator and Appium yourself ([Mobile steps](../guides/mobile.md)), install ApiDemos, and run
`cw run examples/mobile/api-demos.flow.yaml --env-file examples/mobile/emulator.yaml`.

The `kubernetes` job (build plan 22.1b, [ADR 0065](../adr/0065-helm-chart.md)) builds the five images from the
commit, loads them into a kind cluster (versions pinned in the job), installs the Helm chart with
`deploy/helm/chainwright/ci/kind-values.yaml` (everything inside the chart, with KEDA installed first) and runs
`scripts/kind-flow-check.sh`: the worker must scale to zero, a flow saved through the API must wake it and pass, and
the worker must scale back to zero (22.2). On failure it prints the pods, events
and logs. To run it locally, follow [Try it](../operations/kubernetes.md#try-it) and then the script.

The `security` job checks out the whole history and runs `npm run audit:deps` (fails on a known vulnerability of
moderate severity or worse) and `npm run secret-scan`, on the tracked files and then with `-- --history` on every
commit ([ADR 0043](../adr/0043-security-checks-in-ci.md)). Run both locally before pushing a change to dependencies.
Fake keys in tests must be built from pieces or marked with the comment `secret-scan: allow`.

The `api-guide` job starts Postgres, Temporal, the orchestrator and the API with Docker Compose (runs go through
Temporal) and runs every `bash` example in
[the API guide](../guides/api.md) with `scripts/check-api-guide.mjs` (`npm run check:api-guide` locally, with
the stack running and `curl` and `jq` installed). Blocks after a `<!-- not checked -->` line are skipped.
