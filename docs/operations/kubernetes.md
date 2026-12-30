# Kubernetes

The Helm chart in [`deploy/helm/chainwright`](../../deploy/helm/chainwright) runs Chainwright on Kubernetes: the API,
the studio, the orchestrator's workers, the LLM gateway and the MCP server, from the same images as
[Docker Compose](docker-compose.md) ([ADR 0065](../adr/0065-helm-chart.md)).

Chainwright needs these services. The chart does not install them; you point it at them:

| Service | What for | Setting |
|---|---|---|
| PostgreSQL 16 with pgvector | Projects, runs, everything stored | `postgres.*` |
| Temporal | Runs, one activity per step, and schedules | `temporal.*` |
| S3-compatible storage | Evidence: screenshots, transcripts | `storage.*` |
| An OpenID Connect provider (Keycloak) | People signing in to the studio | `oidc.*` |
| ClickHouse (optional) | Trends and flakiness | `clickhouse.*` |

CI checks the chart with Helm 4.3.3 and validates what it renders against Kubernetes 1.34's schemas.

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
| `clickhouse-password` | With `clickhouse.host` | The ClickHouse user's password |
| `github-app-private-key` | With `github.appId` | The GitHub App's private key ([GitHub guide](../guides/github.md)) |
| `github-webhook-secret` | With `github.appId` | The GitHub App's webhook secret, for pull request checks |

A pod whose Secret lacks a key it needs does not start, and `kubectl describe pod` names the key.

Two more Secrets are optional:

- **Provider keys for the gateway** (`llmGateway.providerSecret`): keys named after the variables, such as
  `ANTHROPIC_API_KEY` or `NVIDIA_API_KEY` ([LLM gateway](llm-gateway.md)). Only the gateway sees them.
- **Secrets that flows use** (`flowSecrets.existingSecret`): one key per secret, named as flows use it
  (`${secrets.login_pin}` reads the key `login_pin`). The API and workers read them as files.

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

## Shared storage

The API and the workers share one volume (`sharedStorage`): the flow folder (`/data/flows`, where the studio saves
flows of projects not linked to Git) and the checkouts of linked repositories (`/data/repos`). It defaults to a
`ReadWriteMany` claim. On a single node, or with the API and workers kept on one node, `ReadWriteOnce` works too.
The claim, and the gateway's volume for budgets and its audit log, are kept when the release is uninstalled.

## What is not in the chart yet

- Postgres, Temporal, storage and Keycloak inside the chart, for trying it (build plan 22.1b).
- Workers that scale with the runs waiting (22.2).

Projects get their flows from Git on Kubernetes ([GitHub guide](../guides/github.md)); the Examples project is off
(`api.sampleData: false`), because its flows are not in the shared folder.
