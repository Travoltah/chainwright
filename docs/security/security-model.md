# Security model

Chainwright handles credentials for the systems it tests and evidence that can contain personal data,
and it uses AI models. This page lists each control and whether it is **built** or **planned**.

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

## Identity and access (planned)

- SSO through OIDC or SAML (Keycloak locally), MFA, SCIM user provisioning.
- Roles per project and environment: Owner, Admin, Author, Runner, Viewer.
- Production-like environments require approval to run.
- Scoped, expiring API tokens for CI: built for the control-plane API (see Secrets above).

## AI Author

**Sent to the model** (Claude by default, the OpenAI-compatible server named with `--base-url`, or the model the
[LLM gateway](../operations/llm-gateway.md) routes to with `--gateway`) for each step it compiles: the flow's name, description, context values, every step's id,
channel, name and intent, the names of values earlier steps save, `env.` key names (not values), dataset column
names (not rows), names of secrets already used (never values), and, when you ask for them, the page's
accessibility snapshot (`--page`), the pages the explorer reaches (`--explore`, or **Explore the real pages** in
the studio), and the API definition (`--spec`).

**Never sent:** secret values, environment values, dataset rows, database credentials, run results. With
`--explore`, environment values and the first data row are used to run the earlier steps on your machine, and
whatever the reached page shows is sent.

| Control | Status |
|---|---|
| Secret values never leave the machine; the model may only write `${secrets.name}` | Built |
| Page snapshots and API definitions are wrapped as untrusted data; the model is told to ignore instructions inside them | Built |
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
| Studio sign-in through Keycloak (OIDC, authorization code with PKCE); tokens kept server-side in an encrypted httpOnly cookie; the API verifies Keycloak tokens and enforces roles from one action table ([ADR 0026](../adr/0026-studio-sign-in-with-keycloak.md)) | Built |
| Roles per project for signed-in people (API tokens can be project-limited) | Planned |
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

## Runtime isolation (planned)

- Ephemeral runner containers: non-root, read-only filesystem, all Linux capabilities dropped.
- Egress allow-lists per environment.
- Tenant isolation by row and storage prefix.

## Supply chain

| Control | Status |
|---|---|
| Lockfile committed; CI installs with `npm ci` | Built |
| CI runs with read-only repository permissions | Built |
| Dependency and container scanning in CI, signed images (cosign), SBOMs | Planned |
| Signed commits on `main` | In use by the maintainer |

## Compliance targets

Immutable audit log, data residency options, SOC 2 Type II and ISO 27001 controls, and an on-premises
install are planned for the enterprise phase.

## Reporting a vulnerability

See [SECURITY.md](../../SECURITY.md).
