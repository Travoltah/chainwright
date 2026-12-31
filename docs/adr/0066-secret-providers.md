# 0066: Flow secrets come from a provider picked by one setting, starting with Vault's key/value store

- Status: Accepted
- Date: 2026-12-31

## Context

Flow secrets (`${secrets.name}`) have come from a mounted folder since slice 1.9, behind the engine's
`SecretProvider` interface: the process that runs the step asks for the names it needs and gets the values. Teams
that run Chainwright keep secrets in HashiCorp Vault or a cloud store, and copying them into files is one more place
for them to leak and go stale. Milestone M23 adds those stores (build plan 23.1a and 23.1b).

## Decision

- **`CW_SECRETS_PROVIDER` picks the provider** for the API and the workers alike: `folder` (the default when
  `CW_SECRETS_DIR` is set, so existing setups keep working) or `vault`, and `aws` in 23.1b. Reading the settings and
  making the provider live in `packages/runs/src/secret-providers.ts`, shared by both services; settings that cannot
  work stop the service at start with one message each.
- **Vault: one key/value (version 2) secret holds every flow secret**, one field per name (`CW_VAULT_MOUNT`,
  default `secret`; `CW_VAULT_PATH`, default `chainwright`). One read answers every name a step needs, the policy is one
  `read` line, and `vault kv patch` adds a secret.
- **Read over Vault's HTTP API with `fetch`**, no client library: one GET with the token in `X-Vault-Token` (and
  `X-Vault-Namespace` for Enterprise).
- **Tokens:** `CW_VAULT_TOKEN`, or `CW_VAULT_TOKEN_FILE` read again for every lookup so Vault Agent can renew it.
  Kubernetes and AppRole logins are left to Vault Agent rather than built in.
- **No caching.** Workers read for each step, as with the folder, so a rotated value applies at once and nothing is
  held in memory between steps.
- A secret not in Vault (no key, or no secret at the path) is a missing name, and the step's message says which key to
  add where. A refused token, an unreachable or sealed Vault, or a non-key/value mount ends the step in `error`
  naming the problem; the token appears in no message.

## Consequences

- Every Vault lookup is a network call on each step that uses secrets; a slow Vault slows steps, and an unavailable
  one fails them with a clear message.
- All flows of a deployment share one secret path, as they shared one folder. Secrets per project or environment
  would need a path per project, which no one has asked for yet.
- Compose and the Helm chart pass the settings (`flowSecrets.provider: vault`), and the token comes from the chart's
  Secret (`vault-token`) or Vault Agent's file.

## As built (23.1b): AWS Secrets Manager

- `CW_SECRETS_PROVIDER=aws` reads one secret (`CW_AWS_SECRET_ID`, default `chainwright`) whose value is a JSON object,
  one key per flow secret: the same shape as the Vault secret, and what the console's key/value editor makes.
- It uses the AWS SDK's Secrets Manager client (`@aws-sdk/client-secrets-manager`, the same release as the S3 client
  already used for evidence) rather than signing requests by hand, so every credential source the SDK knows (IRSA, EKS
  Pod Identity, instance and task roles, profiles, environment keys) works with nothing Chainwright-specific. The chart
  adds `serviceAccount.annotations` for IRSA.
- The region is required (`CW_AWS_REGION`, or the SDK's `AWS_REGION`) and checked at start; `CW_AWS_SECRETS_ENDPOINT`
  allows a VPC endpoint.
- No secret by that name is a missing name, as in Vault. Refused or missing credentials, KMS refusals, a value that is
  not a JSON object, and an unreachable endpoint each end the step with a message saying which.
- Tests use a stand-in Secrets Manager (`@chainwright/runs/testing`) that checks each request's Signature Version 4
  itself, so a test passes only when the SDK signed the request with the expected credentials.

## Alternatives considered

- **One Vault secret per flow secret:** a read per name and a policy line per secret, for no gain.
- **The `node-vault` client:** a dependency for one GET request.
- **Logging in with Kubernetes auth inside Chainwright:** Vault Agent does it, keeps the token fresh, and works the
  same in Compose and on Kubernetes.
