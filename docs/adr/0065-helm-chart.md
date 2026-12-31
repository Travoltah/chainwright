# 0065: A Helm chart runs Chainwright's own services and points at the infrastructure you already run

- Status: Accepted
- Date: 2026-12-30

## Context

[ADR 0004](0004-docker-compose-first.md) put Kubernetes off until scale or on-premises use needs it, and kept the
services stateless and configured through environment variables so the same images could move. Milestone M22 makes
that move: a Helm chart for the API, studio, orchestrator workers, LLM gateway and MCP server.

Teams that run Kubernetes nearly always run PostgreSQL, object storage and single sign-on already, often as managed
services, and want Chainwright to use those rather than bring its own. The common shortcut of bundling third-party
charts for databases is weaker than it was: the most used ones changed their image terms in 2025, and bundled
databases tend to be left in place for production by accident.

## Decision

- **One chart, `deploy/helm/chainwright`, for Chainwright's own services.** PostgreSQL, Temporal, S3-compatible storage,
  the OpenID Connect provider and ClickHouse are settings (`postgres.host`, `temporal.address`, `storage.endpoint`,
  `oidc.issuer`, `clickhouse.host`), not dependencies. Missing required settings stop the install with one message that
  names them all. For trying it, `trial.enabled` runs small single-pod versions inside the release (PostgreSQL with
  pgvector, Temporal's development setup, SeaweedFS, Keycloak in development mode with the realm imported), each only
  where its setting is empty. Off by default.
- **Passwords and keys come from a Kubernetes Secret** (`secrets.existingSecret`) with fixed key names, read through
  `secretKeyRef`, so no value passes through Helm. `secrets.values` makes the Secret for trying the chart, with a
  warning that the values stay in the release's history. Provider keys are a separate Secret that only the gateway
  sees, as in Compose. Flow secrets are a Secret mounted as the folder the API and workers already read.
- **Workers are a list.** Each `orchestrator.workers` entry is a Deployment with its queues in `CW_WORKER_QUEUES`, so
  browsers, load tests and mobile can be sized, placed and (in 22.2) scaled on their own.
- **One shared volume** holds the flow folder and the repository checkouts, mounted at `/data` (written by the API,
  read by workers) and prepared by an init container. It defaults to `ReadWriteMany`; the claim and the gateway's
  volume are kept when the release is uninstalled.
- **The gateway stays one pod** (`Recreate`), because budgets and its audit log live on its volume.
- **Locked-down pods:** non-root user 1000, no privilege escalation, every capability dropped, the default seccomp
  profile, and no service account token.
- **Images are built from the repository** and pushed by the people installing it, until images are published; the
  chart's default tag `dev` matches what `docker compose build` makes.
- **Checked in CI** with Helm and kubeconform in Docker (`scripts/helm-chart.test.mjs`): lint, rendering with the least
  settings and with every part on, schema validation of every object, and the settings that reach each container.

## As built (22.1b)

- The trial services use the same images and versions as Docker Compose. The realm is a copy of the Compose one in the
  chart's `files/` (a test keeps them equal), with the studio's address put in place of `http://localhost:3001`.
  Keycloak names `trial.keycloakUrl` as issuer, so tokens match what browsers see through port-forward.
- PostgreSQL runs as its image's user (999); everything else as user 1000, with no privilege escalation.
- The `kubernetes` CI job builds the five images from the commit, loads them into kind (v0.33.0, Kubernetes 1.34.11),
  installs the chart with `ci/kind-values.yaml` and runs `scripts/kind-flow-check.sh`: a flow saved through the API
  runs in the orchestrator's worker and must pass.

## As built (22.2)

- `orchestrator.autoscaling` gives each worker a KEDA ScaledObject with the Temporal scaler (KEDA 2.17+), one trigger
  per queue it serves (`workflow,activity` tasks for `flows`, `activity` for step queues). Every trigger keeps the
  worker while any run is in progress (`includeRunningWorkflowCount` on the `chainwright-flows` queue): steps are only
  queued when their run reaches them, web workers hold browsers between steps, and Temporal servers that report no
  backlog would otherwise never wake a worker at zero.
- That count needs Temporal 1.27 or later (KEDA's query names the `TemporalWorkerDeploymentVersion` search attribute),
  so the trial's Temporal moved from 1.25.2 to 1.29.7, the last `auto-setup` image; Compose stays on 1.25.2, which has
  no autoscaling. KEDA's lookups count against Temporal's visibility limit of 10 a second per namespace, so the trial
  raises `frontend.namespaceRPS.visibility` to 200, and KEDA's Temporal address is fully qualified because KEDA runs in
  its own namespace.
- Scale-down waits `scaleDownStabilizationSeconds` (10 minutes by default), because stopping a web worker mid-run
  loses that run's browser.
- In CI the `kubernetes` job installs KEDA 2.21.1 on kind and checks that the worker is at zero, that a run through the
  API scales it up and passes, and that it scales back to zero.
- Rejected: one ScaledJob per run (a pod for every run is slow to start and loses the shared browser pool); scaling on
  CPU (workers wait on systems under test, not on CPU).

## Consequences

- Installing needs the infrastructure first; the guide ([Kubernetes](../operations/kubernetes.md)) lists what each
  service needs, including the Keycloak client's addresses.
- Every new setting a service reads must be added to the chart as well as to Compose.
- With more than one node, the shared volume needs a storage class that offers `ReadWriteMany`, or the API and workers
  kept on one node.
- The API runs as one replica by default; running several is untested.

## Alternatives considered

- **Bitnami or other third-party charts as dependencies:** rejected for the reasons above; trying it gets small
  in-chart services instead.
- **A Kubernetes operator:** more than this needs while every service is a plain Deployment.
- **Kustomize bases:** no settings with checks and messages, and less familiar to the teams this is for.
- **A volume per folder (flows, checkouts):** two `ReadWriteMany` claims where one does.
