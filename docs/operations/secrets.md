# Secrets for flows

Flows use secrets as `${secrets.name}` (and data rows as `secret:<name>`). On the server, the process that runs the
step reads the value when the run needs it: the orchestrator's workers, or the API when it runs flows itself
(`CW_RUN_EXECUTOR=in-process`). Values never go through the API's requests or the database, and are masked as `••••`
everywhere they would appear ([control plane](../architecture/control-plane.md#secrets-built-in-slice-19)).

`CW_SECRETS_PROVIDER` picks where they come from. Set the same settings on the API and on every worker.

| Provider | `CW_SECRETS_PROVIDER` | Where each secret is |
|---|---|---|
| A folder | `folder`, or unset with `CW_SECRETS_DIR` set | A file named after the secret in `CW_SECRETS_DIR`, holding only the value |
| HashiCorp Vault | `vault` | A key named after the secret in one key/value (version 2) secret |
| AWS Secrets Manager | `aws` | A key named after the secret in one secret whose value is JSON |

Without either setting, flows get no secret values, and a step that needs one ends in `error` saying what to set.

## A folder

```bash
CW_SECRETS_DIR=/run/chainwright/secrets
```

Docker Compose mounts `deploy/compose/secrets/` there; the Helm chart mounts a Kubernetes Secret
(`flowSecrets.existingSecret`). A missing file makes the step say: `Add a file named "login_pin" holding the value to
the secrets folder (/run/chainwright/secrets).`

## HashiCorp Vault

Every flow secret is a key of one key/value (version 2) secret, `<mount>/<path>`:

```bash
vault kv put -mount=secret chainwright login_pin=4321 api_key=...
```

| Setting | Meaning |
|---|---|
| `CW_VAULT_ADDR` | Vault's address, for example `https://vault.example.com:8200` (required) |
| `CW_VAULT_TOKEN` | A token that may read the secret, or |
| `CW_VAULT_TOKEN_FILE` | a file holding one, read again for every lookup, as [Vault Agent](https://developer.hashicorp.com/vault/docs/agent-and-proxy/agent) keeps it renewed. Set exactly one |
| `CW_VAULT_MOUNT` | The key/value engine's mount (default `secret`) |
| `CW_VAULT_PATH` | The secret's path in it (default `chainwright`) |
| `CW_VAULT_NAMESPACE` | Vault Enterprise namespace, if you use one |

The token's policy needs only:

```hcl
path "secret/data/chainwright" {
  capabilities = ["read"]
}
```

Workers read the secret once for each step (the API, running flows itself, once when a run starts), so a changed
value applies to the next step or run. A key that is not there makes the step say: `Add the key "login_pin" to the secret/chainwright secret in Vault, for example: vault kv
patch -mount=secret chainwright login_pin=...` A refused token, an unreachable or sealed Vault, or a mount that is not
key/value version 2 ends the step in `error` with a message saying which; the token never appears in messages or
logs. At start, the API and workers log where they read secrets from.

In Docker Compose, set `CW_SECRETS_PROVIDER=vault`, `CW_VAULT_ADDR` and `CW_VAULT_TOKEN` (and optionally
`CW_VAULT_MOUNT`, `CW_VAULT_PATH`, `CW_VAULT_NAMESPACE`) in `deploy/compose/.env`. On Kubernetes, see
[Kubernetes](kubernetes.md#3-make-the-secret) (`flowSecrets.provider: vault`).

## AWS Secrets Manager

Every flow secret is a key of one secret whose value is JSON (the console's "key/value" view):

```bash
aws secretsmanager create-secret --name chainwright --secret-string '{"login_pin": "4321", "api_key": "..."}'
```

| Setting | Meaning |
|---|---|
| `CW_AWS_REGION` | The secret's region, for example `eu-west-1`. Without it, `AWS_REGION` is used; one of them is required |
| `CW_AWS_SECRET_ID` | The secret's name or ARN (default `chainwright`) |
| `CW_AWS_SECRETS_ENDPOINT` | Another address for Secrets Manager, such as a VPC endpoint. Usually unset |

Credentials come the AWS SDK's usual way, with nothing Chainwright-specific: an IAM role for the pod's service account
(IRSA) or EKS Pod Identity, an EC2 instance profile or ECS task role, a profile in `~/.aws`, or `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`). Their policy needs only:

```json
{
  "Effect": "Allow",
  "Action": "secretsmanager:GetSecretValue",
  "Resource": "arn:aws:secretsmanager:eu-west-1:111122223333:secret:chainwright-*"
}
```

plus `kms:Decrypt` on the secret's key if it has its own customer-managed key.

As with Vault, workers read the secret once for each step and the API once when a run starts, so a changed value
applies to the next step or run. A key that is not there (or no secret by that name) makes the step say:
`Add the key "login_pin" to the secret "chainwright" in AWS Secrets Manager (eu-west-1); its value is JSON with one key
per secret name.` Refused credentials, no credentials at all, a value that is not a JSON object, or an unreachable
endpoint end the step in `error` with a message saying which.

In Docker Compose, set `CW_SECRETS_PROVIDER=aws` and `CW_AWS_REGION` (and optionally `CW_AWS_SECRET_ID`) in
`deploy/compose/.env`, with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` unless the host gives credentials another
way. On Kubernetes, set `flowSecrets.provider: aws` and `flowSecrets.aws.region`, with the IAM role on the service
account ([Kubernetes](kubernetes.md#3-make-the-secret)).
