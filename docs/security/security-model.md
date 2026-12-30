# Security model

Chainwright handles credentials for the systems it tests and evidence that can contain personal data,
and it uses AI models. This page starts with the threat model (what is worth attacking, where the trust boundaries
are, and what stops each threat), then lists each control and whether it is **built**, **planned** or a **known limit**.

Last reviewed: 2026-12-29, in build plan slice 18.1 (see [Review log](#review-log)).

## Threat model

### What is worth protecting

| Asset | Where it lives | Why it matters |
|---|---|---|
| Credentials for the systems under test (API keys, database passwords, PINs) | Secret files mounted into the API and workers; `CW_SECRET_*` for the CLI | They reach real, often production-like, systems |
| Chainwright API tokens and studio sessions | Hashes in Postgres; an encrypted httpOnly cookie in the browser | They start runs, edit tests and read evidence |
| AI provider keys | The LLM gateway's settings only | They cost money and carry the organisation's account |
| Evidence (responses, screenshots, videos, traces) | S3-compatible storage, run rows in Postgres | They can hold personal data from test systems |
| Element fingerprints (ADR 0048) | `element_fingerprints` in Postgres; heal results in run steps | Page text near the elements tests use, and small pictures of them; masked like results, never a typed value |
| Test definitions | Flow files in a folder or a linked Git repository | Changing them changes what is checked, and what is sent where |
| GitHub App key, Jira tokens | Secret files read by the API | They write to repositories and issue trackers |
| TestRail, Xray and Zephyr Scale credentials; Figma tokens | Secret files read by the API; `CW_SECRET_*` for the CLI | They write test results to test management tools and read design files |
| Slack and Teams webhook URLs, Slack bot tokens | Secret files read by the API | Anyone holding a webhook URL can post to that channel |
| The telco simulator's token and SMPP password | `deploy/compose/secrets/` | They read every simulated SMS and send messages as the system under test |

### Trust boundaries

1. **People and CI → API and studio.** Every API route needs a token or a Keycloak sign-in, except health, the
   OpenAPI document, and the GitHub webhook, which is checked by its HMAC signature instead.
2. **API and workers → systems under test.** Flows send whatever the test says to whatever the environment names,
   with the secrets the environment lists. Anyone with the Author role can make the API process reach any address
   its network can reach.
3. **Chainwright → AI providers.** Prompts leave the machine. Secret values never do; personal data is replaced by
   the gateway.
4. **Model output → Chainwright.** The Author's proposals, and page text and API definitions fed to it, are
   untrusted. Proposals are validated like hand-written steps and shown for review.
5. **GitHub and Jira → API.** Webhooks are signed; Jira tokens are sent only to `https://` sites and named hosts.
6. **MCP clients → MCP server → API.** The MCP server holds no credentials of its own: each call uses the caller's
   API token against the public API, which decides what it may see and do. Over HTTP it listens on `127.0.0.1` by
   default and refuses web pages from origins not listed.
7. **Chainwright → notification and test management services.** Slack, Teams, TestRail, Xray, Zephyr Scale and
   Figma credentials come only from secrets and are sent only to `https://` addresses (or this machine, for
   stand-ins): the address in the webhook secret, or the service's API address in the project's settings.

### Threats and what stops them

| Threat | What stops it |
|---|---|
| A secret is committed to the repository | `.env` and secret folders are ignored; secret-looking literal values in flows and environments are refused or warned about; `npm run secret-scan` checks the files and the whole history in CI |
| A secret leaks through results, evidence or logs | Values are masked before results are stored or printed; auth headers are redacted; known limits: screenshots, videos and traces |
| Someone uses a stolen or guessed API token | 32 random bytes, stored and looked up only as a SHA-256 hash (a database leak exposes no usable token); scoped to a role and project; optional expiry; revocable |
| A user does more than their role allows | One action table decides every route; nobody can grant a role above their own; every change is in the audit log |
| A forged GitHub webhook starts runs | HMAC-SHA256 signature over the raw body, compared in constant time; refused without a configured secret |
| Another site frames the studio to trick a click (clickjacking) | `frame-ancestors 'none'` and `X-Frame-Options: DENY` on every studio page |
| Prompt injection through a page or API definition the Author reads | Wrapped as untrusted data; the model can only propose flow steps, which are validated and reviewed; it holds no tools and no secrets |
| An Author-role user points a flow at internal addresses (server-side request forgery) | Accepted by design: Authors can save and run any flow. Limit the API's and workers' network reach; egress allow-lists are planned |
| A flow file runs code | The expression language has no `eval`; unknown YAML keys are refused; database steps are read-only by default and use parameters |
| A web page calls a local MCP server with the visitor's network position (DNS rebinding) | The HTTP MCP server listens on `127.0.0.1` by default, needs a bearer token on every request, and refuses requests whose `Origin` is not in `CW_MCP_ALLOWED_ORIGINS` |
| A webhook URL or connector token leaks to another site | Webhook URLs and tokens come only from secrets; Slack, Teams, TestRail, Xray and Zephyr clients refuse plain-HTTP addresses other than this machine; the secret scan knows Slack and Teams webhook URLs, signed workflow URLs and Figma tokens |
| An Author browses internal pages through a recording | Accepted, as for flows: a recording starts on the environment's site but follows links anywhere the API's network reaches, as a saved flow could. Recordings need the Author role and are in the audit log |
| A vulnerable dependency | Exact versions in a committed lockfile, `npm ci`, and `npm audit` failing CI at moderate or worse |
| A vulnerable or replaced container image | Chainwright's images run as the `node` user; ports bind to `127.0.0.1`; known limit: third-party image tags are not pinned by digest, and nothing scans images yet |

### Residual risks to accept or plan for

- **The Compose stack is for one machine.** Keycloak runs in development mode, traffic is plain HTTP, and the
  bootstrap token is an all-projects Owner. Production needs TLS, Keycloak `start` with a database, and the
  bootstrap token removed.
- **Author-role users reach whatever the API's network reaches** (see above), by running flows, exploring pages
  for the AI Author, or recording.
- **The telco simulator is for tests.** Its HTTP API and SMPP port use a shared token and password, without TLS;
  keep it on a test network.
- **Evidence images, videos and traces are not masked.** Use test data.
- **Roles for signed-in people cover every project** (API tokens can be limited to one).


## Secrets

| Control | Status |
|---|---|
| Flow files reference secrets as `${secrets.name}`; values never live in flows or environment files | Built |
| Validation warns when keys such as `password`, `pin`, `token`, `apiKey` or `Authorization` have literal values | Built |
| Secret values (3+ characters) are masked as `••••` in messages, evidence, assertion details, JSON output and JUnit reports | Built |
| Run results stored by the control plane (steps, summary, JUnit) are masked before they are written; screenshots are not stored yet | Built |
| The API adapter redacts `Authorization`, `Cookie`, `X-Api-Key` and `Proxy-Authorization` headers in evidence | Built |
| CLI reads secrets only from `CW_SECRET_<NAME>` environment variables | Built |
| `.env` files are ignored by Git; Compose ports bind to `127.0.0.1` only | Built |
| Database passwords come only from secrets (`passwordSecret`); a `password:` key in an environment file is rejected | Built |
| The control-plane API resolves secrets from a mounted folder in the process that runs flows, reads only the names a run needs, and never stores or streams the values ([control plane](../architecture/control-plane.md#secrets-built-in-slice-19)) | Built |
| Secrets resolved inside runners from Vault or a cloud KMS; never sent to the control plane or an LLM | Planned |
| Jira API tokens are sent only to `https://` sites, `localhost`, or hosts named in `CW_JIRA_HTTP_HOSTS`; Docker Compose names only `demo-jira`, the demo's stand-in with a made-up token ([ADR 0042](../adr/0042-demo-jira-stand-in.md)) | Built |
| The control plane stores secret names only; environments with secret-like values are rejected with a message saying how to reference the secret ([control plane](../architecture/control-plane.md#projects-and-environments-built-in-slice-15)) | Built |
| API tokens stored only as SHA-256 hashes, shown once, scoped to a role and a project, optionally expiring; no one can grant a role above their own ([control plane](../architecture/control-plane.md#authentication-built-in-slice-14)) | Built |

## Flow files cannot run code

The `${...}` language supports paths, numbers, text and arithmetic only. It is parsed by a small
hand-written parser and never passed to `eval` or `Function`. Unknown YAML keys are rejected.

## Database steps

| Control | Status |
|---|---|
| Connections are read-only by default: each query runs in a `READ ONLY` transaction that is rolled back | Built |
| `:name` values are sent as driver parameters, never pasted into SQL (no injection through values) | Built |
| One statement per step (Postgres rejects several statements in a parameterised query) | Built |
| Step timeout applied as `statement_timeout`, so the server cancels slow queries | Built |
| TLS options per connection: `disable`, `require`, `verify-full` | Built |

See [ADR 0011](../adr/0011-read-only-database-steps.md). Also give test connections database users with only the rights they need.

## Web steps

| Control | Status |
|---|---|
| Typed values from `${secrets.name}` are masked in transcripts, messages and reports | Built |
| Validation warns when a literal value is typed into a field labelled password, PIN, secret or token | Built |
| Each flow run (and data row) gets its own browser session; no cookies or storage are shared | Built |
| `ignoreHttpsErrors` is off by default | Built |
| Screenshots are not masked (image data). Browsers hide password fields; other on-screen data is visible, so use test accounts | Known limit |
| Browser videos and Playwright traces (`web.video`, `web.trace`) are off by default and not masked. A trace holds every value typed, secrets included, so keep `--evidence` folders where reports are protected ([ADR 0037](../adr/0037-browser-video-and-trace.md)). Runs started through the API keep them in evidence storage, and anyone who can read the run can download them through short-lived links ([ADR 0038](../adr/0038-stored-run-recordings.md)) | Known limit |

## Identity and access

| Control | Status |
|---|---|
| Studio sign-in through Keycloak (OIDC, authorization code with PKCE); tokens kept server-side in an encrypted httpOnly cookie; the API verifies Keycloak tokens and enforces roles from one action table ([ADR 0026](../adr/0026-studio-sign-in-with-keycloak.md)) | Built |
| Roles Viewer < Runner < Author < Admin < Owner, each allowed what the roles before it are; nobody grants a role above their own | Built |
| Scoped, expiring API tokens for CI (see Secrets above) | Built |
| The studio sends `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and a `Permissions-Policy` that turns off camera, microphone and location | Built |
| A script Content-Security-Policy for the studio (Next.js inlines scripts, so it needs nonces on every page) | Planned |
| Roles per project for signed-in people (API tokens can be project-limited) | Planned |
| MFA and SCIM user provisioning (Keycloak supports both; Chainwright does not configure them) | Planned |
| Production-like environments require approval to run | Planned |

## AI Author

**Sent to the model** (Claude by default, the OpenAI-compatible server named with `--base-url`, or the model the
[LLM gateway](../operations/llm-gateway.md) routes to with `--gateway`) for each step it compiles: the flow's name, description, context values, every step's id,
channel, name and intent, the names of values earlier steps save, `env.` key names (not values), dataset column
names (not rows), names of secrets already used (never values), and, when you ask for them, the page's
accessibility snapshot (`--page`), the pages the explorer reaches (`--explore`, or **Explore the real pages** in
the studio), the first screen of the USSD menu the explorer dials (`--explore` with a `ussd:` section, secret
values masked), the environment's USSD service code and phone number, the API definition (`--spec`), and an
outline of a Figma design's screens: texts, component and layer names, and links (`--figma`).

**Never sent:** secret values, environment values, dataset rows, database credentials, run results. With
`--explore`, environment values and the first data row are used to run the earlier steps on your machine, and
whatever the reached page shows is sent.

| Control | Status |
|---|---|
| Secret values never leave the machine; the model may only write `${secrets.name}` | Built |
| Page snapshots, Figma designs, API definitions and USSD menus are wrapped as untrusted data; the model is told to ignore instructions inside them | Built |
| Recordings in the API start only on the environment's `web.baseUrl` site, need the Author role, are visible only to the person who started them, close after 10 idle minutes or an hour, are limited to two per API process, and are in the audit log (`flow.record`) ([ADR 0060](../adr/0060-web-recorder.md)) | Built |
| `cw record` never writes or keeps a value typed into a password field, a field named like a PIN, password, token or API key, or a value shaped like a key; the step gets `${secrets.<name>}` instead ([ADR 0060](../adr/0060-web-recorder.md)) | Built |
| Visual checks against a Figma frame name their token only as `${secrets.name}` (validation rejects a literal), send it only to Figma, and mask it in results ([ADR 0059](../adr/0059-figma-visual-checks.md)) | Built |
| `--figma` reads the Figma token only from the secret `figma_token` (`CW_SECRET_FIGMA_TOKEN`), sends it only to the Figma API, and never to the model ([ADR 0058](../adr/0058-figma-grounding.md)) | Built |
| `--explore` masks secret values (plain and URL-encoded) in the page's address, title and snapshot before sending them; it runs earlier steps against the environment only when asked and says so ([ADR 0039](../adr/0039-author-explorer.md)) | Built |
| The studio's **Explore the real pages** runs earlier steps in the API process with the chosen environment: only the secrets the environment and the flow name are read, the page is masked the same way, it needs the Author role (which includes starting runs) and an environment, every exploration is in the audit log (`flow.explore`), and at most two run at a time ([ADR 0040](../adr/0040-studio-explores-in-the-api.md)) | Built |
| Every proposal is validated like a hand-written step; invalid proposals are never written | Built |
| Proposals are shown for review by default; `--write` saves them with a comment naming the model, date and confidence | Built |
| Server-side refusal fallback; declined requests are reported, not hidden | Built |
| Credentials only from `ANTHROPIC_API_KEY` or an `ant auth login` profile; never stored by Chainwright | Built |
| With `--gateway`, provider keys stay on the LLM gateway; callers hold only the gateway token | Built |
| The gateway logs task, model, status and tokens per call, never prompts or answers | Built |

Page snapshots contain whatever text the page shows. Point `--page` and `--explore` at test environments with test
data; exploring also creates whatever the earlier steps create there. In the studio, the earlier steps run again
for every step the Author writes, and a draft's steps run inside the API's network, the same reach an Author has
by saving and running a flow.

## AI safety

| Control | Status |
|---|---|
| Personal data (emails, phone numbers, national IDs, accounts, cards, labelled names) is replaced with keyed placeholders by the LLM gateway before any provider call, and restored only in the answer the caller reads ([ADR 0022](../adr/0022-pii-redaction.md)) | Built |
| Calls straight to a provider (`cw author` without `--gateway`) are not redacted | Known limit |
| Studio edits of flow files: Author role, only valid `*.flow.yaml` files inside the project folder (links followed), refused when the file changed since it was loaded, every save in the audit log ([ADR 0027](../adr/0027-studio-edits-flow-files.md)) | Built |
| The studio's AI Author calls go through the LLM gateway, so redaction, budgets and the audit log apply | Built |
| Some free tiers in the gateway catalogue (Gemini, OpenRouter `:free`) may use prompts to train models; their dashboard notes say so, and redaction runs first ([ADR 0025](../adr/0025-free-and-low-cost-models.md)) | Known limit |
| Names without a title, label or role word, postal addresses and dates of birth are not detected | Known limit |
| Every gateway call is written to an audit log with its prompt and reply after redaction, project, tokens and outcome ([ADR 0023](../adr/0023-gateway-budgets-audit-cache.md)) | Built |
| Token budgets per project; calls over budget are refused. Teams can get project tokens so they cannot spend each other's budget | Built |
| The shared gateway token can name any project | Known limit: keep it to Chainwright services and operators |
| The gateway dashboard (model choice, usage) needs the shared token, is served with a strict Content-Security-Policy and keeps the token in the tab's session storage ([ADR 0024](../adr/0024-model-catalogue-and-usage-dashboard.md)) | Built; per-user sign-in comes with the studio |

Planned:

- Agents act only through allow-listed tools; no raw shell or secrets access.
- Customer data is not used for model training. Self-hosted models are supported for air-gapped installs.

## Runtime isolation

| Control | Status |
|---|---|
| Chainwright's images (API, orchestrator, studio, LLM gateway, Demo Money) run as the unprivileged `node` user | Built |
| Docker Compose publishes every port on `127.0.0.1` only | Built |
| Ephemeral runner containers with a read-only filesystem and all Linux capabilities dropped | Planned |
| Egress allow-lists per environment | Planned |
| Tenant isolation by row and storage prefix | Planned |

## Supply chain

| Control | Status |
|---|---|
| Lockfile committed; CI installs with `npm ci`; dependency versions are pinned exactly | Built |
| CI runs with read-only repository permissions | Built |
| Dependency audit in CI: `npm run audit:deps` (`npm audit`) fails on moderate or worse | Built |
| Secret scan in CI: `npm run secret-scan` checks the tracked files, and `-- --history` every commit, for provider keys, Chainwright tokens, private keys, signed JSON web tokens, passwords in connection URLs, Figma
tokens, and Slack and Teams webhook URLs. It prints only a masked value; a deliberately fake value can be marked `secret-scan: allow` | Built |
| Third-party images are pinned to a version tag, not a digest; `node:24-*` base images follow Node 24 patch releases | Known limit |
| Container image scanning, signed images (cosign), SBOMs | Planned |
| Signed commits on `main` | In use by the maintainer |

## Compliance targets

Immutable audit log, data residency options, SOC 2 Type II and ISO 27001 controls, and an on-premises
install are planned for the enterprise phase.

## Review log

**2026-12-14 (slice 7.3).**

- Dependency audit: `npm audit` found no known vulnerabilities in any dependency, runtime or development. It now
  runs in CI.
- Secret scan: no credentials in the tracked files or in any commit of the history. It now runs in CI.
- Keycloak was on 25.0, which no longer gets security fixes; upgraded to 26.8.2 (the admin settings are now
  `KC_BOOTSTRAP_ADMIN_USERNAME` and `KC_BOOTSTRAP_ADMIN_PASSWORD`; `.env` still names the password
  `KEYCLOAK_ADMIN_PASSWORD`).
- The studio sent no security headers, so another site could show it in a frame; it now refuses that.
- Checked and unchanged: the only routes without a token are health, the OpenAPI document and the signed GitHub
  webhook; tokens and webhook signatures are compared in constant time; every Chainwright image runs as a non-root
  user; every Compose port binds to `127.0.0.1`.
- This page now starts with a threat model, and the identity and runtime sections say what is built.

**2026-12-29 (slice 18.1), Phase 2.**

- Dependency audit: `npm audit` finds no known vulnerabilities, runtime or development.
- Secret scan: none in the tracked files or the history. The scan now also knows the credentials Phase 2 uses:
  Figma tokens, Slack incoming-webhook URLs, Teams webhook URLs and signed Teams or Power Automate workflow URLs.
- Telco (USSD, SMS, the telco simulator): PINs and other replies from secrets are masked in screens, transcripts
  and reports; the simulator compares its token and SMPP password in constant time, listens on `127.0.0.1` by
  default and runs as `node`. Recorded as a residual risk: it has no TLS.
- MCP server: it acts only with the caller's token through the public API; the HTTP transport needs a bearer token,
  listens on `127.0.0.1` by default and refuses unlisted web origins. Added as trust boundary 6.
- Triage agent and self-healing: inputs are masked before they leave the run, go through the gateway (redaction,
  budgets, audit log), and the model only classifies or proposes; fixes are applied only when a person accepts them.
- Test data, pools and generated values: dataset queries must be a SELECT and run through the database channel,
  read-only unless the connection says otherwise; rows are never sent to a model.
- Notifications and test management: webhook URLs and tokens come only from secrets and are refused for plain-HTTP
  addresses other than this machine; messages carry the run's stored results, which are masked. Added as trust boundary 7 and as assets.
- Figma and recording: already listed under AI Author. A recording can follow links off the environment's site;
  accepted, as Authors reach the same addresses with flows.
- Checked and unchanged: the routes without a token are still health, the OpenAPI document and the signed GitHub
  webhook; every Chainwright image (now seven) runs as `node`; every Compose port binds to `127.0.0.1`.

## Reporting a vulnerability

See [SECURITY.md](../../SECURITY.md).
