/**
 * Helpers for tests that need a real Postgres. Tests that use them run when CW_TEST_PG_HOST is set
 * (CI sets it) and are skipped otherwise. Not used by the app itself.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { sql } from 'kysely';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { SecretProvider } from '@chainwright/engine';
import type { Client } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { FolderSecretProvider } from '@chainwright/engine';
import { GatewayClient } from '@chainwright/llm';
import { createWorkers, type RunningWorkers } from '@chainwright/orchestrator';
import { S3ArtifactStore, type ArtifactStore } from '@chainwright/runs';
import { createApp } from './app.js';
import type { ApiConfig, ClickHouseSettings } from './config.js';
import { ClickHouse } from './trends/clickhouse.js';
import { createDatabase, migrateToLatest, type Db } from './db/database.js';

const env = process.env;

export const pgEnabled = Boolean(env['CW_TEST_PG_HOST']);
export const pgSkip = pgEnabled ? false : 'set CW_TEST_PG_HOST to run';

/** Where runs execute in tests. `temporal` needs Postgres and CW_TEST_TEMPORAL=1 (the first run downloads the Temporal CLI). */
export type RunMode = 'in-process' | 'temporal';

/** S3-compatible storage for evidence tests (CI starts one); CW_TEST_S3_ENDPOINT, _ACCESS_KEY, _SECRET_KEY. */
export const s3Enabled = Boolean(env['CW_TEST_S3_ENDPOINT']);

/** An evidence store on the test S3 server. Tests share one bucket (keys start with the run id, so they never clash). */
export function testArtifactStore(): S3ArtifactStore {
  const endpoint = env['CW_TEST_S3_ENDPOINT'] ?? '';
  return new S3ArtifactStore({
    endpoint,
    publicEndpoint: endpoint,
    bucket: 'chainwright-test-evidence',
    region: 'us-east-1',
    accessKey: env['CW_TEST_S3_ACCESS_KEY'] ?? '',
    secretKey: env['CW_TEST_S3_SECRET_KEY'] ?? '',
    linkSeconds: 300,
  });
}
/** ClickHouse for the trends tests (CI starts one); CW_TEST_CH_HOST, _PORT, _USER, _PASSWORD. Needs Postgres too. */
export const chEnabled = pgEnabled && Boolean(env['CW_TEST_CH_HOST']);
export const chSkip = chEnabled ? false : 'set CW_TEST_PG_HOST and CW_TEST_CH_HOST to run';

/** A fresh ClickHouse database on the test server, for one test file. */
export async function testClickHouse(): Promise<ClickHouseSettings> {
  const server: ClickHouseSettings = {
    host: env['CW_TEST_CH_HOST'] ?? 'localhost',
    port: Number(env['CW_TEST_CH_PORT'] ?? 8123),
    user: env['CW_TEST_CH_USER'] ?? 'default',
    password: env['CW_TEST_CH_PASSWORD'] ?? '',
    database: 'default',
    tls: false,
  };
  const name = `cw_trends_test_${randomBytes(4).toString('hex')}`;
  await new ClickHouse(server).command(`CREATE DATABASE ${name}`);
  return { ...server, database: name };
}

export const RUN_MODES: RunMode[] = ['in-process', ...(pgEnabled && env['CW_TEST_TEMPORAL'] === '1' ? (['temporal'] as const) : [])];

export const pgServer: ApiConfig['db'] = {
  host: env['CW_TEST_PG_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_PG_PORT'] ?? 5432),
  user: env['CW_TEST_PG_USER'] ?? 'postgres',
  password: env['CW_TEST_PG_PASSWORD'] ?? '',
  database: env['CW_TEST_PG_DATABASE'] ?? 'postgres',
};

export interface TestApi {
  db: Db;
  /** The Temporal client the API uses, in temporal mode. */
  temporal?: Client;
  app: NestExpressApplication;
  base: string;
  /** Sends a request with an optional bearer token and JSON body; returns status, headers and parsed body. */
  call: (
    method: string,
    path: string,
    options?: { token?: string; body?: unknown },
  ) => Promise<{ status: number; headers: Headers; body: unknown }>;
  close: () => Promise<void>;
}

/** Creates a fresh, migrated database and an API listening on a free port. */
export async function startTestApi(
  options: {
    bootstrapToken?: string;
    /** CW_SCIM_TOKEN: turns SCIM on (ADR 0068). */
    scimToken?: string;
    flowsRoot?: string;
    /** CW_REPOS_DIR; default: a fresh temporary folder. */
    reposDir?: string;
    /** The GitHub App settings, for example a stand-in GitHub's. */
    github?: ApiConfig['github'];
    /** CW_GITHUB_WEBHOOK_SECRET. */
    githubWebhookSecret?: string;
    /** The GitLab settings, for example a stand-in GitLab's (ADR 0073). */
    gitlab?: ApiConfig['gitlab'];
    /** CW_GITLAB_WEBHOOK_SECRET. */
    gitlabWebhookSecret?: string;
    /** The Bitbucket settings, for example a stand-in Bitbucket's (ADR 0074). */
    bitbucket?: ApiConfig['bitbucket'];
    /** CW_BITBUCKET_WEBHOOK_SECRET. */
    bitbucketWebhookSecret?: string;
    /** The Azure DevOps settings, for example a stand-in Azure DevOps' (ADR 0075). */
    azureDevOps?: ApiConfig['azureDevOps'];
    /** CW_AZURE_DEVOPS_WEBHOOK_SECRET. */
    azureDevOpsWebhookSecret?: string;
    /** CW_STUDIO_URL, for links in commit statuses. */
    studioUrl?: string;
    /** How often pull request checks deliver statuses; default 200 ms in tests. */
    checksPollMs?: number;
    secretsDir?: string;
    secretProvider?: SecretProvider;
    executor?: RunMode;
    /** Evidence storage, shared by the API and (in temporal mode) the workers. */
    artifacts?: ArtifactStore;
    /** CW_GATEWAY_URL, for example a stand-in gateway's; both executors use it for healing by meaning. */
    gatewayUrl?: string;
    /** CW_CLICKHOUSE_*: finished runs are copied there (ADR 0064). */
    clickhouse?: ClickHouseSettings;
    /** Accept sign-in tokens from this issuer, checked against these keys instead of a real Keycloak's. */
    oidc?: { settings: NonNullable<ApiConfig['oidc']>; keys: NonNullable<ApiConfig['oidcKeys']> };
  } = {},
): Promise<TestApi> {
  const name = `cw_api_test_${randomBytes(4).toString('hex')}`;
  const admin = createDatabase(pgServer);
  await sql`create database ${sql.id(name)}`.execute(admin);
  const settings = { ...pgServer, database: name };
  const db = createDatabase(settings);
  await migrateToLatest(db);
  const executor = options.executor ?? 'in-process';
  const config: ApiConfig = {
    port: 0,
    db: settings,
    flowsRoot: options.flowsRoot ?? process.cwd(),
    reposDir: options.reposDir ?? (await mkdtemp(join(tmpdir(), 'cw-api-repos-'))),
    gitSyncSeconds: 0,
    sampleData: false,
    runExecutor: executor,
    temporal: { address: 'unused', namespace: 'default' },
  };
  if (options.bootstrapToken !== undefined) config.bootstrapToken = options.bootstrapToken;
  if (options.scimToken !== undefined) config.scimToken = options.scimToken;
  if (options.secretsDir !== undefined) config.secrets = { provider: 'folder', dir: options.secretsDir };
  if (options.github !== undefined) config.github = options.github;
  if (options.githubWebhookSecret !== undefined) config.githubWebhookSecret = options.githubWebhookSecret;
  if (options.gitlab !== undefined) config.gitlab = options.gitlab;
  if (options.gitlabWebhookSecret !== undefined) config.gitlabWebhookSecret = options.gitlabWebhookSecret;
  if (options.bitbucket !== undefined) config.bitbucket = options.bitbucket;
  if (options.bitbucketWebhookSecret !== undefined) config.bitbucketWebhookSecret = options.bitbucketWebhookSecret;
  if (options.azureDevOps !== undefined) config.azureDevOps = options.azureDevOps;
  if (options.azureDevOpsWebhookSecret !== undefined) config.azureDevOpsWebhookSecret = options.azureDevOpsWebhookSecret;
  if (options.studioUrl !== undefined) config.studioUrl = options.studioUrl;
  if (options.gatewayUrl !== undefined) config.gatewayUrl = options.gatewayUrl;
  if (options.clickhouse !== undefined) config.clickhouse = options.clickhouse;
  if (options.oidc !== undefined) {
    config.oidc = options.oidc.settings;
    config.oidcKeys = options.oidc.keys;
  }
  config.checksPollMs = options.checksPollMs ?? 200;

  // Temporal mode: a local Temporal server and orchestrator workers in this process, sharing the database
  // and the secrets the API would use.
  let temporal: { env: TestWorkflowEnvironment; workers: RunningWorkers; running: Promise<void> } | undefined;
  if (executor === 'temporal') {
    const env = await TestWorkflowEnvironment.createLocal();
    const secrets = options.secretProvider ?? (options.secretsDir !== undefined ? new FolderSecretProvider(options.secretsDir) : undefined);
    const workers = await createWorkers({
      connection: env.nativeConnection,
      db,
      flowsRoot: config.flowsRoot,
      reposDir: config.reposDir,
      ...(secrets ? { secrets } : {}),
      ...(options.artifacts ? { artifacts: options.artifacts } : {}),
      ...(options.gatewayUrl !== undefined
        ? { embedderFor: (project: string) => new GatewayClient({ url: options.gatewayUrl as string, token: process.env['CW_GATEWAY_TOKEN'] ?? '', project, timeoutMs: 8_000 }) }
        : {}),
    });
    temporal = { env, workers, running: workers.run() };
  }
  const app = await createApp(config, {
    db,
    logger: false,
    ...(options.secretProvider ? { secretProvider: options.secretProvider } : {}),
    ...(options.artifacts ? { artifactStore: options.artifacts } : {}),
    ...(temporal ? { temporalClient: temporal.env.client } : {}),
  });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  return {
    db,
    app,
    base,
    ...(temporal ? { temporal: temporal.env.client } : {}),
    call: async (method, path, opts = {}) => {
      const headers: Record<string, string> = {};
      if (opts.token !== undefined) headers['authorization'] = `Bearer ${opts.token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const init: RequestInit = { method, headers };
      if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
      const res = await fetch(base + path, init);
      const text = await res.text();
      // application/json and the +json types; not JSON Lines (application/x-ndjson).
      const json = /^application\/([\w.-]+\+)?json\b/.test(res.headers.get('content-type') ?? '');
      return { status: res.status, headers: res.headers, body: text === '' ? undefined : json ? JSON.parse(text) : text };
    },
    close: async () => {
      await app.close();
      if (temporal) {
        temporal.workers.shutdown();
        await temporal.running;
        await temporal.env.teardown();
      }
      await db.destroy();
      await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin);
      await admin.destroy();
    },
  };
}
