# Kubernetes

The Helm chart in [`deploy/helm/chainwright`](../../deploy/helm/chainwright) runs Chainwright on Kubernetes: the API,
the studio, the orchestrator's workers, the LLM gateway and the MCP server, from the same images as
[Docker Compose](docker-compose.md) ([ADR 0065](../adr/0065-helm-chart.md)).

Chainwright needs these services. You point the chart at them; to try the chart without
them, it can run small versions inside the release ([Try it](#try-it)):

| Service | What for | Setting |
|---|---|---|
| PostgreSQL 16 with pgvector | Projects, runs, everything stored | `postgres.*` |
| Temporal | Runs, one activity per step, and schedules | `temporal.*` |
| S3-compatible storage | Evidence: screenshots, transcripts | `storage.*` |
| An OpenID Connect provider (Keycloak) | People signing in to the studio | `oidc.*` |
| ClickHouse (optional) | Trends and flakiness | `clickhouse.*` |

CI checks the chart with Helm 4.3.3 and validates what it renders against Kubernetes 1.34's schemas.

## Try it

`trial.enabled: true` runs single-pod PostgreSQL, Temporal, SeaweedFS storage and Keycloak (development mode, with
the chainwright realm imported) inside the release, for any of `postgres.host`, `temporal.address`,
`storage.endpoint` and `oidc.issuer` left empty. They have no backups and no high availability, and people added to
that Keycloak are lost when its pod restarts, so use them only to try Chainwright. CI installs the chart this way on
kind for every commit, with KEDA, and checks that a run wakes the worker from zero and that it scales back down.

On kind, with the images built as in step 1 (no registry needed):

```bash
kind create cluster --name chainwright
for name in api studio orchestrator llm-gateway mcp; do kind load docker-image chainwright/$name:dev --name chainwright; done
# kind-values.yaml turns on autoscaling, which needs KEDA:
helm repo add kedacore https://kedacore.github.io/charts
helm install keda kedacore/keda --version 2.21.1 -n keda --create-namespace --wait
helm install cw deploy/helm/chainwright -n chainwright --create-namespace \
  -f deploy/helm/chainwright/ci/kind-values.yaml --wait --timeout 15m
```

`ci/kind-values.yaml` holds fixed passwords for CI; for anything you keep, copy it and change every value under
`secrets.values`. Then reach the studio, Keycloak and the storage at the addresses the defaults expect
(`trial.keycloakUrl`, `trial.storageUrl` and `studio.url`):

```bash
kubectl -n chainwright port-forward svc/cw-chainwright-studio 3001:3000 &
kubectl -n chainwright port-forward svc/cw-chainwright-keycloak 8080:8080 &
kubectl -n chainwright port-forward svc/cw-chainwright-storage 8333:8333 &
kubectl -n chainwright port-forward svc/cw-chainwright-api 3000:3000 &
```

Add a person in Keycloak's admin console (http://localhost:8080, user `admin`, the `keycloak-admin-password` value)
as in [the studio guide](../guides/studio.md), and open http://localhost:3001. The API's first token comes from the
`bootstrap-token` value ([API guide](../guides/api.md)).

## 1. Build and push the images

No images are published yet. Build them from the repository and push them to a registry your cluster can pull
from. The chart pulls `<registry>/chainwright/<name>:<tag>`:

```bash
docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/.env.example build \
  api studio orchestrator llm-gateway mcp
for name in api studio orchestrator llm-gateway mcp; do
  docker tag chainwright/$name:dev registry.example.com/chainwright/$name:dev
  docker push registry.example.com/chainwright/$name:dev
done
```

Then set `image.registry: registry.example.com` (and `imagePullSecrets` if the registry needs a sign-in).

## 2. Prepare the services

- **PostgreSQL:** a database (`postgres.database`, default `chainwright`) and a user who owns it. Chainwright creates
  its tables on first start and updates them on every upgrade.
- **Temporal:** a namespace (`temporal.namespace`, default `default`).
- **Storage:** an access key that can create and use the bucket (`storage.bucket`, default `chainwright-evidence`);
  Chainwright creates the bucket if it is missing. Evidence links point at `storage.endpoint`, or at
  `storage.publicEndpoint` when people's browsers reach the storage at another address.
- **Keycloak:** import the realm in
  [`deploy/compose/keycloak/chainwright-realm.json`](../../deploy/compose/keycloak/chainwright-realm.json), then
  change the `chainwright-studio` client's redirect URI, web origin and post-logout redirect URI from
  `http://localhost:3001` to your studio address. Add people and give them roles as in [the studio guide](../guides/studio.md).
  To let people sign in with your organisation's account, add your identity provider with
  `scripts/keycloak-identity-provider.mjs` and list it in `studio.signInProviders`
  ([studio guide](../guides/studio.md#signing-in-with-your-organisations-account)).

## 3. Make the Secret

Passwords and keys are never written in values. Put them in a Secret in the release's namespace:

```bash
kubectl create namespace chainwright
kubectl -n chainwright create secret generic chainwright \
  --from-literal=db-password='the PostgreSQL password' \
  --from-literal=storage-access-key='the storage access key' \
  --from-literal=storage-secret-key='the storage secret key' \
  --from-literal=gateway-token="$(openssl rand -base64 32)" \
  --from-literal=studio-session-secret="$(openssl rand -base64 32)"
```

| Key | Needed | What it is |
|---|---|---|
| `db-password` | Always | The PostgreSQL user's password |
| `storage-access-key`, `storage-secret-key` | Always | The storage keys |
| `gateway-token` | Always | Callers' token for the LLM gateway: at least 32 random characters |
| `studio-session-secret` | Always | Encrypts the studio's sign-in cookie: at least 32 random characters |
| `bootstrap-token` | Once | Creates the first API token on start ([control plane](../architecture/control-plane.md)); remove it afterwards |
| `scim-token` | If your directory uses SCIM | The bearer token your directory (Entra ID, Okta) sends to `/v1/scim/v2` ([control plane](../architecture/control-plane.md#scim-built-in-slice-233a-adr-0068)) |
| `clickhouse-password` | With `clickhouse.host` | The ClickHouse user's password |
| `github-app-private-key` | With `github.appId` | The GitHub App's private key ([GitHub guide](../guides/github.md)) |
| `github-webhook-secret` | With `github.appId` | The GitHub App's webhook secret, for pull request checks |
| `gitlab-token` | With `gitlab.url` | A GitLab access token with the `api` scope ([GitLab guide](../guides/gitlab.md)) |
| `gitlab-webhook-secret` | With `gitlab.url` | The secret token of GitLab's webhook, for merge request checks |
| `bitbucket-token` | With `bitbucket.enabled` | A Bitbucket Cloud access token ([Bitbucket guide](../guides/bitbucket.md)) |
| `bitbucket-webhook-secret` | With `bitbucket.enabled` | The secret of Bitbucket's webhook, for pull request checks |
| `vault-token` | With `flowSecrets.provider: vault` and no `tokenFile` | A Vault token that may read the flows' secret |

A pod whose Secret lacks a key it needs does not start, and `kubectl describe pod` names the key.

Two more Secrets are optional:

- **Provider keys for the gateway** (`llmGateway.providerSecret`): keys named after the variables, such as
  `ANTHROPIC_API_KEY` or `NVIDIA_API_KEY` ([LLM gateway](llm-gateway.md)). Only the gateway sees them.
- **Secrets that flows use** (`flowSecrets.existingSecret`): one key per secret, named as flows use it
  (`${secrets.login_pin}` reads the key `login_pin`). The API and workers read them as files. To read them from
  HashiCorp Vault instead, set `flowSecrets.provider: vault` and `flowSecrets.vault.address` (and `mount`, `path`,
  `namespace` as needed), with the token in the Secret's `vault-token` key or a file Vault Agent keeps
  (`flowSecrets.vault.tokenFile`). To read them from AWS Secrets Manager, set `flowSecrets.provider: aws` and
  `flowSecrets.aws.region` (and `secretId`, `endpoint` as needed), and give the pods an IAM role: with IRSA, annotate
  the service account (`serviceAccount.annotations`, for example `eks.amazonaws.com/role-arn: arn:aws:iam::...`), or
  associate the role with it through EKS Pod Identity. See [Secrets for flows](secrets.md).

To try the chart without making a Secret, set `secrets.values` with the same keys instead; the chart makes the
Secret. Those values are kept in plain text in the release's history, so use `secrets.existingSecret` for anything
real.

## 4. Install

Write a values file with at least these settings:

```yaml
image:
  registry: registry.example.com
postgres:
  host: postgres.data.svc
temporal:
  address: temporal-frontend.temporal.svc:7233
storage:
  endpoint: http://seaweedfs-s3.storage.svc:8333
  publicEndpoint: https://evidence.example.com
oidc:
  issuer: https://sso.example.com/realms/chainwright
  # Where Chainwright reaches the same realm inside the cluster, if not at the issuer address.
  internalIssuer: http://keycloak.sso.svc:8080/realms/chainwright
studio:
  url: https://chainwright.example.com
secrets:
  existingSecret: chainwright
ingress:
  enabled: true
  className: nginx
  studioHost: chainwright.example.com
  apiHost: api.chainwright.example.com
```

```bash
helm upgrade --install chainwright deploy/helm/chainwright -n chainwright -f my-values.yaml
kubectl -n chainwright get pods -l app.kubernetes.io/instance=chainwright
```

Without a required setting, Helm stops before installing anything and names every missing one.
[`values.yaml`](../../deploy/helm/chainwright/values.yaml) explains every setting.

## Workers

Each entry in `orchestrator.workers` is a Deployment serving the Temporal queues it lists: `flows` (the run itself),
`api`, `web`, `telco`, `mobile` and `perf`. The default is one worker serving every queue. Split them to size each
kind of work on its own, for example browsers on larger nodes:

```yaml
orchestrator:
  workers:
    - name: worker
      queues: [flows, api, telco]
    - name: web
      queues: [web]
      replicas: 3
      resources: { requests: { cpu: "1", memory: 2Gi } }
      nodeSelector: { pool: browsers }
    - name: perf
      queues: [perf]
```

Every queue needs at least one worker; a step whose queue has none fails with a message naming the queue. A step
cut off because its worker stopped (a rollout, a node drained) runs again on another worker.

## Autoscaling

With [KEDA](https://keda.sh) 2.17 or later installed in the cluster, `orchestrator.autoscaling.enabled: true` gives
each worker a ScaledObject with KEDA's Temporal scaler, one trigger per queue it serves:

- it adds workers while its queues have more than `targetQueueSize` steps waiting per worker, up to `maxReplicas`;
- it keeps at least one while any run is in progress, because a step is only queued once its run reaches it, and a
  web worker keeps its runs' browsers between steps;
- once no run is in progress it scales down to `minReplicas`: zero by default, after `cooldownPeriod` (5 minutes).

```yaml
orchestrator:
  autoscaling:
    enabled: true
  workers:
    - name: worker
      queues: [flows, api, telco]
      autoscaling: { minReplicas: 1, maxReplicas: 3 }
    - name: web
      queues: [web]
      autoscaling: { minReplicas: 0, maxReplicas: 10, targetQueueSize: 2 }
```

A run started while its workers are at zero waits for one to start (steps wait up to 10 minutes for a worker), so the
first run after a quiet spell is slower; keep `minReplicas: 1` where that matters. Scaling past one worker follows the
backlog Temporal reports for each queue; a Temporal server that reports no task queue statistics still wakes a worker
for each run and lets it go afterwards, but never adds a second. Stopping a web
worker while a run is using its browser ends that run's later web steps in error, so fewer workers must be enough for
`scaleDownStabilizationSeconds` (10 minutes) before any is stopped. With autoscaling on, each worker's `replicas` is
ignored.

KEDA asks Temporal about each queue on every poll (`pollingInterval`, 15 seconds by default), and Temporal counts those
questions against its visibility limit for the namespace, `frontend.namespaceRPS.visibility`, which is 10 a second
by default. When KEDA's log shows `namespace rate limit exceeded`, the workers never wake: raise that limit in your
Temporal server's dynamic config (the trial's Temporal sets it to 200) or give KEDA a longer `pollingInterval`.

Autoscaling needs Temporal 1.27 or later. KEDA counts a worker's running runs with the `TemporalWorkerDeploymentVersion`
search attribute, which older servers reject; KEDA then counts no runs and logs why only at debug level, so workers at
zero never wake. The trial runs Temporal 1.29.7.

## Shared storage

The API and the workers share one volume (`sharedStorage`): the flow folder (`/data/flows`, where the studio saves
flows of projects not linked to Git) and the checkouts of linked repositories (`/data/repos`). It defaults to a
`ReadWriteMany` claim. On a single node, or with the API and workers kept on one node, `ReadWriteOnce` works too.
The claim, and the gateway's volume for budgets and its audit log, are kept when the release is uninstalled.

Projects get their flows from Git on Kubernetes ([GitHub guide](../guides/github.md), [GitLab guide](../guides/gitlab.md), [Bitbucket guide](../guides/bitbucket.md):
set `github.appId`, `gitlab.url` or `bitbucket.enabled`); the Examples project is off
(`api.sampleData: false`), because its flows are not in the shared folder.
