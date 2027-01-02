// Checks the Helm chart in deploy/helm/chainwright: lint, render and Kubernetes schema validation.
// Helm and kubeconform run in Docker, so set CW_TEST_HELM=1 with Docker running (CI does).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { parseAllDocuments } from 'yaml';

const HELM_IMAGE = 'alpine/helm:4.3.3';
const KUBECONFORM_IMAGE = 'ghcr.io/yannh/kubeconform:v0.8.0';
const KUBERNETES_VERSION = '1.34.12';
// Schemas for KEDA's ScaledObject, at a fixed commit of the community CRD catalog.
const CRD_SCHEMAS = 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/a5b3d7a6b882caf19bebcbf67daa70e1ad7dc934/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json';

const chart = fileURLToPath(new URL('../deploy/helm/chainwright', import.meta.url));
const skip = process.env.CW_TEST_HELM ? false : 'set CW_TEST_HELM=1 with Docker running to check the Helm chart';

function docker(args, input) {
  const r = spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function helm(...args) {
  return docker(['run', '--rm', '--mount', `type=bind,src=${chart},dst=/chart,readonly`, HELM_IMAGE, ...args]);
}

/** Renders the chart with the given values files (relative to the chart) and --set pairs. */
function render(files, sets = []) {
  const r = helm('template', 'cw', '/chart', ...files.flatMap((f) => ['-f', `/chart/${f}`]), ...sets.flatMap((s) => ['--set', s]));
  return { ...r, objects: r.status === 0 ? parseAllDocuments(r.stdout).map((d) => d.toJS()).filter(Boolean) : [] };
}

function find(objects, kind, name) {
  const found = objects.find((o) => o.kind === kind && o.metadata.name === name);
  assert.ok(found, `${kind} ${name} is rendered`);
  return found;
}

function env(deployment, container = 0) {
  return Object.fromEntries(deployment.spec.template.spec.containers[container].env.map((e) => [e.name, e.value ?? e.valueFrom]));
}

describe('the Helm chart', { skip }, () => {
  it('passes helm lint with the least settings and with every part turned on', () => {
    for (const values of ['ci/minimal-values.yaml', 'ci/full-values.yaml', 'ci/kind-values.yaml']) {
      const r = helm('lint', '--strict', '/chart', '-f', `/chart/${values}`);
      assert.equal(r.status, 0, `${values}: ${r.stdout}${r.stderr}`);
    }
  });

  it('renders objects that pass Kubernetes schema validation', () => {
    for (const values of ['ci/minimal-values.yaml', 'ci/full-values.yaml', 'ci/kind-values.yaml']) {
      const rendered = render([values]);
      assert.equal(rendered.status, 0, rendered.stderr);
      const r = docker(['run', '--rm', '-i', KUBECONFORM_IMAGE, '-strict', '-summary', '-kubernetes-version', KUBERNETES_VERSION, '-schema-location', 'default', '-schema-location', CRD_SCHEMAS, '-'], rendered.stdout);
      assert.equal(r.status, 0, `${values}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /Invalid: 0, Errors: 0, Skipped: 0/);
    }
  });

  it('names every missing setting in one plain message', () => {
    const r = render([]);
    assert.notEqual(r.status, 0);
    for (const name of ['postgres.host', 'temporal.address', 'storage.endpoint', 'oidc.issuer', 'studio.url', 'secrets.existingSecret']) assert.match(r.stderr, new RegExp(name.replace('.', '\\.')));
    assert.match(r.stderr, /docs\/operations\/kubernetes\.md/);
    assert.match(r.stderr, /or set trial\.enabled to try it/);
  });

  it('asks for the secret when neither existingSecret nor values is set', () => {
    const r = render(['ci/minimal-values.yaml'], ['secrets.existingSecret=']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Chainwright needs these settings: secrets\.existingSecret \(the name of a Secret/);
  });

  it('reads passwords and keys from the secret, never from values', () => {
    const { objects } = render(['ci/minimal-values.yaml']);
    assert.equal(objects.filter((o) => o.kind === 'Secret').length, 0, 'no Secret is made when existingSecret is set');
    const api = env(find(objects, 'Deployment', 'cw-chainwright-api'));
    assert.deepEqual(api.CW_DB_PASSWORD, { secretKeyRef: { name: 'chainwright', key: 'db-password' } });
    assert.deepEqual(api.CW_ARTIFACTS_SECRET_KEY, { secretKeyRef: { name: 'chainwright', key: 'storage-secret-key' } });
    assert.deepEqual(api.CW_BOOTSTRAP_TOKEN, { secretKeyRef: { name: 'chainwright', key: 'bootstrap-token', optional: true } });
    const studio = env(find(objects, 'Deployment', 'cw-chainwright-studio'));
    assert.deepEqual(studio.CW_STUDIO_SESSION_SECRET, { secretKeyRef: { name: 'chainwright', key: 'studio-session-secret' } });
    assert.equal(api.CW_CLICKHOUSE_HOST, undefined, 'ClickHouse is off without a host');
    assert.equal(api.CW_GITHUB_APP_ID, undefined, 'GitHub is off without an app id');
    assert.equal(api.CW_GITLAB_TOKEN_FILE, undefined, 'GitLab is off without its address');
    assert.equal(api.CW_BITBUCKET_TOKEN_FILE, undefined, 'Bitbucket is off unless enabled');
  });

  it('makes the Secret from secrets.values for trying the chart, and restarts pods when it changes', () => {
    const a = render(['ci/minimal-values.yaml'], ['secrets.existingSecret=', 'secrets.values.db-password=first']);
    const b = render(['ci/minimal-values.yaml'], ['secrets.existingSecret=', 'secrets.values.db-password=second']);
    const secret = find(a.objects, 'Secret', 'cw-chainwright');
    assert.deepEqual(secret.stringData, { 'db-password': 'first' });
    const checksum = (r) => find(r.objects, 'Deployment', 'cw-chainwright-api').spec.template.metadata.annotations['checksum/secret'];
    assert.match(checksum(a), /^[0-9a-f]{64}$/);
    assert.notEqual(checksum(a), checksum(b));
  });

  it('points the API at the services it needs, with sample data off and runs in the workers', () => {
    const { objects } = render(['ci/minimal-values.yaml']);
    const api = env(find(objects, 'Deployment', 'cw-chainwright-api'));
    assert.equal(api.CW_DB_HOST, 'postgres.data');
    assert.equal(api.CW_TEMPORAL_ADDRESS, 'temporal-frontend.temporal:7233');
    assert.equal(api.CW_RUN_EXECUTOR, 'temporal');
    assert.equal(api.CW_SAMPLE_DATA, 'off');
    assert.equal(api.CW_FLOWS_ROOT, '/data/flows');
    assert.equal(api.CW_REPOS_DIR, '/data/repos');
    assert.equal(api.CW_GATEWAY_URL, 'http://cw-chainwright-llm-gateway:8090');
    assert.equal(api.CW_OIDC_ISSUER, 'https://sso.example.com/realms/chainwright');
    assert.equal(api.CW_SECRETS_DIR, undefined, 'no flow secrets folder unless flowSecrets is set');
    const studio = env(find(objects, 'Deployment', 'cw-chainwright-studio'));
    assert.equal(studio.CW_STUDIO_API_URL, 'http://cw-chainwright-api:3000');
    assert.equal(studio.CW_STUDIO_URL, 'https://chainwright.example.com');
    assert.equal(studio.CW_STUDIO_SIGN_IN_PROVIDERS, undefined, 'no organisation sign-in unless studio.signInProviders is set');
    assert.equal(env(find(objects, 'Deployment', 'cw-chainwright-mcp')).CW_API_URL, 'http://cw-chainwright-api:3000');
    const claim = find(objects, 'PersistentVolumeClaim', 'cw-chainwright-shared');
    assert.deepEqual(claim.spec.accessModes, ['ReadWriteMany']);
  });

  it("offers the organisation's identity providers on the studio's sign-in page", () => {
    const { objects, stderr } = render(['ci/minimal-values.yaml'], ['studio.signInProviders[0].alias=acme', 'studio.signInProviders[0].name=Acme Corp', 'studio.signInProviders[1].alias=partner']);
    assert.equal(env(find(objects, 'Deployment', 'cw-chainwright-studio')).CW_STUDIO_SIGN_IN_PROVIDERS, 'acme=Acme Corp,partner=partner', stderr);
    const missing = render(['ci/minimal-values.yaml'], ['studio.signInProviders[0].name=Acme']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /needs an alias/);
  });

  it('makes one Deployment per worker, serving its queues', () => {
    const minimal = render(['ci/minimal-values.yaml']).objects;
    assert.equal(env(find(minimal, 'Deployment', 'cw-chainwright-worker')).CW_WORKER_QUEUES, undefined, 'the default worker serves every queue');
    const { objects } = render(['ci/full-values.yaml']);
    const workers = objects.filter((o) => o.kind === 'Deployment' && o.metadata.labels['app.kubernetes.io/component'].startsWith('orchestrator-'));
    assert.deepEqual(workers.map((w) => [w.metadata.name, env(w).CW_WORKER_QUEUES, w.spec.replicas]), [
      ['cw-chainwright-worker', 'flows,api', 1],
      ['cw-chainwright-web', 'web', 3],
      ['cw-chainwright-perf', 'perf', 1],
    ]);
    const web = find(objects, 'Deployment', 'cw-chainwright-web').spec.template.spec;
    assert.deepEqual(web.nodeSelector, { pool: 'browsers' });
    const mounts = web.containers[0].volumeMounts;
    assert.deepEqual(mounts.find((m) => m.name === 'shared'), { name: 'shared', mountPath: '/data', readOnly: true });
    assert.deepEqual(mounts.find((m) => m.name === 'flow-secrets'), { name: 'flow-secrets', mountPath: '/run/chainwright/secrets', readOnly: true });
  });

  it('refuses unknown queues and badly named workers', () => {
    let r = render(['ci/minimal-values.yaml'], ['orchestrator.workers[0].name=w', 'orchestrator.workers[0].queues={web,video}']);
    assert.match(r.stderr, /queue "video"; use any of: flows, api, web, telco, mobile, perf/);
    r = render(['ci/minimal-values.yaml'], ['orchestrator.workers[0].name=Web_Worker']);
    assert.match(r.stderr, /worker named "Web_Worker"; use lowercase letters, digits and dashes/);
  });

  it('turns on optional parts with their settings', () => {
    const { objects } = render(['ci/full-values.yaml']);
    const deployment = find(objects, 'Deployment', 'cw-chainwright-api');
    const api = env(deployment);
    assert.equal(deployment.spec.template.spec.containers[0].image, 'ghcr.io/example/chainwright/api:0.3.0');
    assert.equal(api.CW_OIDC_JWKS_URL, 'http://keycloak.sso:8080/realms/chainwright/protocol/openid-connect/certs');
    assert.equal(api.CW_CLICKHOUSE_HOST, 'clickhouse.analytics');
    assert.equal(api.CW_CLICKHOUSE_TLS, 'true');
    assert.equal(api.CW_GITHUB_APP_ID, '123456');
    assert.equal(api.CW_GITHUB_APP_PRIVATE_KEY_FILE, '/run/chainwright/github/app.pem');
    assert.equal(api.CW_SECRETS_DIR, '/run/chainwright/secrets');
    assert.equal(api.CW_SLACK_API_URL, 'https://slack.example.com/api');
    const appKey = deployment.spec.template.spec.volumes.find((v) => v.name === 'github-app');
    assert.deepEqual(appKey.secret, { secretName: 'chainwright', items: [{ key: 'github-app-private-key', path: 'app.pem' }] });
    assert.equal(api.CW_GITLAB_URL, 'https://gitlab.example.com');
    assert.equal(api.CW_GITLAB_API_URL, undefined, 'the API address defaults to the address plus /api/v4');
    assert.equal(api.CW_GITLAB_TOKEN_FILE, '/run/chainwright/gitlab/token');
    assert.deepEqual(api.CW_GITLAB_WEBHOOK_SECRET, { secretKeyRef: { name: 'chainwright', key: 'gitlab-webhook-secret', optional: true } });
    const gitlabToken = deployment.spec.template.spec.volumes.find((v) => v.name === 'gitlab-token');
    assert.deepEqual(gitlabToken.secret, { secretName: 'chainwright', items: [{ key: 'gitlab-token', path: 'token' }] });
    assert.ok(deployment.spec.template.spec.containers[0].volumeMounts.some((m) => m.name === 'gitlab-token' && m.mountPath === '/run/chainwright/gitlab' && m.readOnly));
    assert.equal(api.CW_BITBUCKET_TOKEN_FILE, '/run/chainwright/bitbucket/token');
    assert.deepEqual(api.CW_BITBUCKET_WEBHOOK_SECRET, { secretKeyRef: { name: 'chainwright', key: 'bitbucket-webhook-secret', optional: true } });
    const bitbucketToken = deployment.spec.template.spec.volumes.find((v) => v.name === 'bitbucket-token');
    assert.deepEqual(bitbucketToken.secret, { secretName: 'chainwright', items: [{ key: 'bitbucket-token', path: 'token' }] });
    assert.ok(deployment.spec.template.spec.containers[0].volumeMounts.some((m) => m.name === 'bitbucket-token' && m.mountPath === '/run/chainwright/bitbucket' && m.readOnly));
    const gateway = find(objects, 'Deployment', 'cw-chainwright-llm-gateway');
    assert.deepEqual(gateway.spec.template.spec.containers[0].envFrom, [{ secretRef: { name: 'chainwright-providers' } }]);
    assert.equal(find(objects, 'ConfigMap', 'cw-chainwright-llm-gateway').data['llm-gateway.yaml'], 'routes:\n  default: nvidia-nemotron-3.5-super\n');
    const ingress = find(objects, 'Ingress', 'cw-chainwright');
    assert.deepEqual(ingress.spec.rules.map((r) => [r.host, r.http.paths[0].backend.service.name]), [
      ['chainwright.example.com', 'cw-chainwright-studio'],
      ['api.chainwright.example.com', 'cw-chainwright-api'],
      ['mcp.chainwright.example.com', 'cw-chainwright-mcp'],
    ]);
  });

  it('runs every container as a non-root user without extra privileges', () => {
    const { objects } = render(['ci/full-values.yaml']);
    const deployments = objects.filter((o) => o.kind === 'Deployment');
    assert.equal(deployments.length, 7);
    for (const d of deployments) {
      const pod = d.spec.template.spec;
      assert.equal(pod.securityContext.runAsNonRoot, true, d.metadata.name);
      assert.equal(pod.automountServiceAccountToken, false, d.metadata.name);
      for (const c of [...(pod.initContainers ?? []), ...pod.containers]) {
        assert.equal(c.securityContext.allowPrivilegeEscalation, false, `${d.metadata.name}/${c.name}`);
        assert.deepEqual(c.securityContext.capabilities.drop, ['ALL'], `${d.metadata.name}/${c.name}`);
      }
    }
  });

  it('leaves out the studio, MCP server and gateway when they are turned off', () => {
    const { objects } = render(['ci/minimal-values.yaml'], ['studio.enabled=false', 'studio.url=', 'mcp.enabled=false', 'llmGateway.enabled=false']);
    const names = objects.filter((o) => o.kind === 'Deployment').map((o) => o.metadata.name);
    assert.deepEqual(names.sort(), ['cw-chainwright-api', 'cw-chainwright-worker']);
    assert.equal(env(find(objects, 'Deployment', 'cw-chainwright-api')).CW_GATEWAY_URL, undefined);
  });

  it('with trial.enabled, runs PostgreSQL, Temporal, storage and Keycloak inside the release and points everything at them', () => {
    const { objects, status, stderr } = render(['ci/kind-values.yaml']);
    assert.equal(status, 0, stderr);
    const names = objects.filter((o) => o.kind === 'Deployment').map((o) => o.metadata.name).sort();
    for (const name of ['postgres', 'temporal', 'storage', 'keycloak']) assert.ok(names.includes(`cw-chainwright-${name}`), name);
    const api = env(find(objects, 'Deployment', 'cw-chainwright-api'));
    assert.equal(api.CW_DB_HOST, 'cw-chainwright-postgres');
    assert.equal(api.CW_TEMPORAL_ADDRESS, 'cw-chainwright-temporal:7233');
    const temporal = find(objects, 'Deployment', 'cw-chainwright-temporal');
    const dynamicConfig = find(objects, 'ConfigMap', 'cw-chainwright-temporal-config').data['dynamic-config.yaml'];
    assert.match(dynamicConfig, /frontend\.namespaceRPS\.visibility:\s+- value: 200/, 'KEDA\'s task queue lookups are not refused');
    assert.equal(env(temporal).DYNAMIC_CONFIG_FILE_PATH, '/etc/temporal/dynamic/dynamic-config.yaml');
    assert.equal(api.CW_ARTIFACTS_ENDPOINT, 'http://cw-chainwright-storage:8333');
    assert.equal(api.CW_ARTIFACTS_PUBLIC_ENDPOINT, 'http://localhost:8333');
    assert.equal(api.CW_OIDC_ISSUER, 'http://localhost:8080/realms/chainwright');
    assert.equal(api.CW_OIDC_JWKS_URL, 'http://cw-chainwright-keycloak:8080/realms/chainwright/protocol/openid-connect/certs');
    const studio = env(find(objects, 'Deployment', 'cw-chainwright-studio'));
    assert.equal(studio.CW_STUDIO_URL, 'http://localhost:3001');
    assert.equal(studio.CW_STUDIO_OIDC_INTERNAL_ISSUER, 'http://cw-chainwright-keycloak:8080/realms/chainwright');
    const postgres = find(objects, 'Deployment', 'cw-chainwright-postgres');
    assert.deepEqual(env(postgres).POSTGRES_PASSWORD, { secretKeyRef: { name: 'cw-chainwright', key: 'db-password' } });
    assert.equal(postgres.spec.template.spec.securityContext.runAsUser, 999);
    const keycloak = env(find(objects, 'Deployment', 'cw-chainwright-keycloak'));
    assert.equal(keycloak.KC_HOSTNAME, 'http://localhost:8080');
    assert.deepEqual(keycloak.KC_BOOTSTRAP_ADMIN_PASSWORD, { secretKeyRef: { name: 'cw-chainwright', key: 'keycloak-admin-password' } });
    for (const d of objects.filter((o) => o.kind === 'Deployment')) {
      for (const c of d.spec.template.spec.containers) assert.equal(c.securityContext.allowPrivilegeEscalation, false, d.metadata.name);
    }
  });

  it('imports the same realm as Docker Compose, with the studio address in place of localhost:3001', () => {
    const compose = readFileSync(new URL('../deploy/compose/keycloak/chainwright-realm.json', import.meta.url), 'utf8');
    assert.equal(readFileSync(`${chart}/files/chainwright-realm.json`, 'utf8'), compose, 'files/chainwright-realm.json is a copy of the Compose realm');
    const { objects } = render(['ci/kind-values.yaml'], ['studio.url=https://cw.example.com/']);
    const realm = JSON.parse(find(objects, 'ConfigMap', 'cw-chainwright-keycloak-realm').data['chainwright-realm.json']);
    const client = realm.clients.find((c) => c.clientId === 'chainwright-studio');
    assert.deepEqual(client.redirectUris, ['https://cw.example.com/auth/callback']);
    assert.deepEqual(client.webOrigins, ['https://cw.example.com']);
  });

  it('with trial.enabled, uses the services that are set instead of making them', () => {
    const { objects } = render(['ci/kind-values.yaml'], ['postgres.host=pg.data', 'oidc.issuer=https://sso.example.com/realms/cw']);
    const names = objects.filter((o) => o.kind === 'Deployment').map((o) => o.metadata.name);
    assert.ok(!names.includes('cw-chainwright-postgres') && !names.includes('cw-chainwright-keycloak'));
    assert.ok(names.includes('cw-chainwright-temporal') && names.includes('cw-chainwright-storage'));
    assert.equal(env(find(objects, 'Deployment', 'cw-chainwright-temporal')).POSTGRES_SEEDS, 'pg.data');
    assert.equal(env(find(objects, 'Deployment', 'cw-chainwright-api')).CW_OIDC_JWKS_URL, undefined);
  });

  it('asks for the Keycloak admin password when trial.enabled starts Keycloak', () => {
    const r = render([], ['trial.enabled=true', 'secrets.values.db-password=x']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /add keycloak-admin-password to secrets\.values/);
  });

  it('scales each worker with KEDA on its queues, keeping it while runs are in progress', () => {
    const { objects } = render(['ci/full-values.yaml'], ['orchestrator.autoscaling.enabled=true', 'orchestrator.workers[1].autoscaling.maxReplicas=8']);
    const scaled = objects.filter((o) => o.kind === 'ScaledObject');
    assert.deepEqual(scaled.map((o) => o.metadata.name), ['cw-chainwright-worker', 'cw-chainwright-web', 'cw-chainwright-perf']);
    const web = find(objects, 'ScaledObject', 'cw-chainwright-web').spec;
    assert.equal(web.scaleTargetRef.name, 'cw-chainwright-web');
    assert.deepEqual([web.minReplicaCount, web.maxReplicaCount, web.cooldownPeriod], [0, 8, 300]);
    assert.equal(web.advanced.horizontalPodAutoscalerConfig.behavior.scaleDown.stabilizationWindowSeconds, 600);
    assert.deepEqual(web.triggers, [{
      type: 'temporal',
      metadata: {
        endpoint: 'temporal-frontend.temporal:7233', namespace: 'chainwright', taskQueue: 'chainwright-web', queueTypes: 'activity',
        targetQueueSize: '5', activationTargetQueueSize: '0', includeRunningWorkflowCount: 'true', workflowTaskQueueForCount: 'chainwright-flows',
      },
    }]);
    const worker = find(objects, 'ScaledObject', 'cw-chainwright-worker').spec;
    assert.deepEqual(worker.triggers.map((t) => [t.metadata.taskQueue, t.metadata.queueTypes]), [['chainwright-flows', 'workflow,activity'], ['chainwright-api', 'activity']]);
    assert.equal(find(objects, 'Deployment', 'cw-chainwright-web').spec.replicas, undefined, 'KEDA sets the replicas');
    const every = render(['ci/minimal-values.yaml'], ['orchestrator.autoscaling.enabled=true']).objects;
    assert.equal(find(every, 'ScaledObject', 'cw-chainwright-worker').spec.triggers.length, 6, 'a worker serving every queue watches all six');
    // KEDA runs in its own namespace: a short service name gets the release's namespace (here helm template's "default").
    const short = render(['ci/kind-values.yaml']).objects;
    assert.equal(find(short, 'ScaledObject', 'cw-chainwright-worker').spec.triggers[0].metadata.endpoint, 'cw-chainwright-temporal.default.svc:7233');
    assert.equal(env(find(short, 'Deployment', 'cw-chainwright-worker')).CW_TEMPORAL_ADDRESS, 'cw-chainwright-temporal:7233', 'workers keep the short name');
    assert.equal(render(['ci/minimal-values.yaml']).objects.filter((o) => o.kind === 'ScaledObject').length, 0, 'off by default');
  });

  it('refuses worker sizes that cannot work', () => {
    const r = render(['ci/minimal-values.yaml'], ['orchestrator.autoscaling.enabled=true', 'orchestrator.workers[0].name=w', 'orchestrator.workers[0].autoscaling.minReplicas=4', 'orchestrator.workers[0].autoscaling.maxReplicas=2']);
    assert.match(r.stderr, /minReplicas 4 and maxReplicas 2; use a minReplicas from 0 to maxReplicas/);
    assert.match(render(['ci/minimal-values.yaml'], ['orchestrator.workers[0].queues={web}']).stderr, /a worker without a name; give each worker a name/);
  });

  it('reads flow secrets from Vault with flowSecrets.provider vault', () => {
    const vault = ['flowSecrets.provider=vault', 'flowSecrets.vault.address=https://vault.example.com:8200', 'flowSecrets.vault.path=teams/payments'];
    const { objects, stderr } = render(['ci/full-values.yaml'], vault);
    assert.equal(stderr, '');
    for (const name of ['cw-chainwright-api', 'cw-chainwright-web']) {
      const d = find(objects, 'Deployment', name);
      const e = env(d);
      assert.equal(e.CW_SECRETS_PROVIDER, 'vault', name);
      assert.equal(e.CW_VAULT_ADDR, 'https://vault.example.com:8200');
      assert.equal(e.CW_VAULT_MOUNT, 'secret');
      assert.equal(e.CW_VAULT_PATH, 'teams/payments');
      assert.deepEqual(e.CW_VAULT_TOKEN, { secretKeyRef: { name: 'chainwright', key: 'vault-token' } });
      assert.equal(e.CW_SECRETS_DIR, undefined, 'no folder');
      assert.equal(d.spec.template.spec.volumes.some((v) => v.name === 'flow-secrets'), false);
    }
    const file = env(find(render(['ci/minimal-values.yaml'], [...vault, 'flowSecrets.vault.tokenFile=/vault/secrets/token']).objects, 'Deployment', 'cw-chainwright-worker'));
    assert.equal(file.CW_VAULT_TOKEN_FILE, '/vault/secrets/token');
    assert.equal(file.CW_VAULT_TOKEN, undefined);
    assert.match(render(['ci/minimal-values.yaml'], ['flowSecrets.provider=vault']).stderr, /flowSecrets\.vault\.address is not set/);
    assert.match(render(['ci/minimal-values.yaml'], ['flowSecrets.provider=gcp']).stderr, /flowSecrets\.provider is "gcp"; set it to folder, vault or aws/);
  });

  it('reads flow secrets from AWS Secrets Manager with flowSecrets.provider aws, with the role on the service account', () => {
    const aws = [
      'flowSecrets.provider=aws',
      'flowSecrets.aws.region=eu-west-1',
      'flowSecrets.aws.secretId=teams/payments',
      'serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=arn:aws:iam::111122223333:role/chainwright',
    ];
    const { objects, stderr } = render(['ci/full-values.yaml'], aws);
    assert.equal(stderr, '');
    for (const name of ['cw-chainwright-api', 'cw-chainwright-web']) {
      const d = find(objects, 'Deployment', name);
      const e = env(d);
      assert.equal(e.CW_SECRETS_PROVIDER, 'aws', name);
      assert.equal(e.CW_AWS_REGION, 'eu-west-1');
      assert.equal(e.CW_AWS_SECRET_ID, 'teams/payments');
      assert.equal(e.CW_AWS_SECRETS_ENDPOINT, undefined);
      assert.equal(e.CW_SECRETS_DIR, undefined, 'no folder');
      assert.equal(d.spec.template.spec.volumes.some((v) => v.name === 'flow-secrets'), false);
    }
    const account = find(objects, 'ServiceAccount', 'cw-chainwright');
    assert.equal(account.metadata.annotations['eks.amazonaws.com/role-arn'], 'arn:aws:iam::111122223333:role/chainwright');
    const endpoint = env(find(render(['ci/minimal-values.yaml'], [...aws, 'flowSecrets.aws.endpoint=https://vpce-1.secretsmanager.example']).objects, 'Deployment', 'cw-chainwright-worker'));
    assert.equal(endpoint.CW_AWS_SECRETS_ENDPOINT, 'https://vpce-1.secretsmanager.example');
    assert.match(render(['ci/minimal-values.yaml'], ['flowSecrets.provider=aws']).stderr, /flowSecrets\.aws\.region is not set/);
  });
});
