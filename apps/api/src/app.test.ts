import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, type ErrorBody } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase, type Db } from './db/database.js';

const baseEnv = { CW_DB_USER: 'chainwright', CW_DB_PASSWORD: 'test-only' };
// Nothing listens on port 1, so the database is unreachable. Tests with a real database are in db/database.test.ts.
const unreachableEnv = { ...baseEnv, CW_DB_HOST: '127.0.0.1', CW_DB_PORT: '1' };

describe('API app', () => {
  let app: NestExpressApplication;
  let db: Db;
  let base: string;

  before(async () => {
    const config = loadConfig(unreachableEnv);
    db = createDatabase(config.db);
    app = await createApp(config, { db, closeDatabaseOnShutdown: true, logger: false });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await app.close();
  });

  it('answers GET /health with 503 and a plain message when the database is unreachable', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 503);
    const body = (await res.json()) as { status: string; database: string; message: string };
    assert.equal(body.status, 'unavailable');
    assert.equal(body.database, 'unreachable');
    assert.match(body.message, /cannot reach its database at chainwright@127\.0\.0\.1:1\/chainwright/);
    assert.doesNotMatch(body.message, /test-only/, 'the password never appears');
  });

  it('refuses protected routes without a token before touching the database', async () => {
    const res = await fetch(`${base}/v1/tokens`);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, 'unauthenticated');
  });

  it('explains a sign-in token when single sign-on is not set up', async () => {
    const res = await fetch(`${base}/v1/me`, { headers: { authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln' } });
    assert.equal(res.status, 401);
    assert.match(((await res.json()) as ErrorBody).error.message, /not set up for single sign-on \(CW_OIDC_ISSUER is not set\)/);
  });

  it('explains a malformed Authorization header', async () => {
    const res = await fetch(`${base}/v1/tokens`, { headers: { authorization: 'Basic dXNlcjpwYXNz' } });
    assert.equal(res.status, 401);
    const body = (await res.json()) as ErrorBody;
    assert.match(body.error.message, /not in the right form/);
  });

  it('does not serve health under /v1', async () => {
    const res = await fetch(`${base}/v1/health`);
    assert.equal(res.status, 404);
  });

  it('returns the standard error shape with a plain message for unknown paths', async () => {
    const res = await fetch(`${base}/v1/nope`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.message, /No endpoint matches GET \/v1\/nope/);
  });

  it('explains a request body that is not JSON', async () => {
    const res = await fetch(`${base}/v1/anything`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name": ',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, 'invalid_json');
  });

  it('explains a request body that is too large', async () => {
    const res = await fetch(`${base}/v1/anything`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ big: 'x'.repeat(2_200_000) }),
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, 'body_too_large');
  });

  it('serves the OpenAPI document without a token', async () => {
    const res = await fetch(`${base}/openapi.json`);
    assert.equal(res.status, 200);
    const doc = (await res.json()) as { openapi: string; info: { version: string }; paths: Record<string, unknown> };
    assert.equal(doc.openapi, '3.1.0');
    assert.equal(doc.info.version, '0.2.0');
    assert.ok('/v1/projects/{projectId}/runs' in doc.paths);
    assert.equal((await fetch(`${base}/v1/openapi.json`)).status, 404, 'not served under /v1');
  });

  it('does not advertise Express', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.headers.get('x-powered-by'), null);
  });
});

describe('loadConfig', () => {
  it('uses defaults for optional settings', () => {
    const config = loadConfig(baseEnv);
    assert.equal(config.port, 3000);
    assert.deepEqual(config.db, {
      host: 'localhost',
      port: 5432,
      user: 'chainwright',
      password: 'test-only',
      database: 'chainwright',
    });
    assert.equal(config.bootstrapToken, undefined);
  });

  it('reads every setting as a separate field', () => {
    const config = loadConfig({
      ...baseEnv,
      CW_API_PORT: '8081',
      CW_DB_HOST: 'db',
      CW_DB_PORT: '6543',
      CW_DB_NAME: 'cw',
      CW_BOOTSTRAP_TOKEN: 'x'.repeat(40),
      CW_SECRETS_DIR: '/run/secrets',
    });
    assert.equal(config.port, 8081);
    assert.equal(config.db.host, 'db');
    assert.equal(config.db.port, 6543);
    assert.equal(config.db.database, 'cw');
    assert.deepEqual(config.secrets, { provider: 'folder', dir: '/run/secrets' });
  });

  it('reads the ClickHouse settings as separate fields, and turns copying off without a host', () => {
    assert.equal(loadConfig(baseEnv).clickhouse, undefined);
    assert.deepEqual(loadConfig({ ...baseEnv, CW_CLICKHOUSE_HOST: 'clickhouse', CW_CLICKHOUSE_PASSWORD: 'test-only' }).clickhouse, {
      host: 'clickhouse',
      port: 8123,
      user: 'default',
      password: 'test-only',
      database: 'chainwright',
      tls: false,
    });
    const set = loadConfig({ ...baseEnv, CW_CLICKHOUSE_HOST: 'ch.internal', CW_CLICKHOUSE_PORT: '8443', CW_CLICKHOUSE_USER: 'cw', CW_CLICKHOUSE_DATABASE: 'results', CW_CLICKHOUSE_TLS: 'true' });
    assert.deepEqual(set.clickhouse, { host: 'ch.internal', port: 8443, user: 'cw', password: '', database: 'results', tls: true });
    assert.throws(() => loadConfig({ ...baseEnv, CW_CLICKHOUSE_HOST: 'http://clickhouse:8123', CW_CLICKHOUSE_TLS: 'yes' }), (e: Error) => {
      assert.match(e.message, /CW_CLICKHOUSE_HOST is "http:\/\/clickhouse:8123"; set it to the host name only/);
      assert.match(e.message, /CW_CLICKHOUSE_TLS is "yes"; set it to true \(https\) or false \(http\)/);
      return true;
    });
    assert.equal(loadConfig({ ...baseEnv, CW_CLICKHOUSE_USER: 'cw', CW_CLICKHOUSE_PASSWORD: 'x' }).clickhouse, undefined, 'no host: nothing is copied');
  });

  it('reads the GitHub App and repository settings, with the key from a file', () => {
    const plain = loadConfig(baseEnv);
    assert.equal(plain.github, undefined);
    assert.equal(plain.reposDir, resolve('.chainwright/repos'));
    assert.equal(plain.gitSyncSeconds, 300);

    // Not a real key: the settings only read the file; GitHubApp checks the key when it is first used.
    const KEY = 'test key file contents\n';
    const dir = mkdtempSync(join(tmpdir(), 'cw-gh-config-'));
    try {
      const keyFile = join(dir, 'app.pem');
      writeFileSync(keyFile, KEY);
      const config = loadConfig({ ...baseEnv, CW_GITHUB_APP_ID: '123456', CW_GITHUB_APP_PRIVATE_KEY_FILE: keyFile, CW_GITHUB_URL: 'https://git.acme.example/', CW_REPOS_DIR: dir, CW_GIT_SYNC_SECONDS: '0' });
      assert.deepEqual(config.github, {
        appId: '123456',
        privateKey: KEY,
        apiUrl: 'https://api.github.com',
        gitUrl: 'https://git.acme.example',
      });
      assert.equal(config.reposDir, resolve(dir));
      assert.equal(config.gitSyncSeconds, 0);
      assert.equal(config.githubWebhookSecret, undefined);
      const hooked = loadConfig({ ...baseEnv, CW_GITHUB_APP_ID: '123456', CW_GITHUB_APP_PRIVATE_KEY_FILE: keyFile, CW_GITHUB_WEBHOOK_SECRET: 'a-webhook-secret-of-some-length' });
      assert.equal(hooked.githubWebhookSecret, 'a-webhook-secret-of-some-length');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.throws(() => loadConfig({ ...baseEnv, CW_GITHUB_APP_ID: 'my-app' }), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /CW_GITHUB_APP_ID is "my-app"; set it to the GitHub App's id/);
      assert.match(e.message, /CW_GITHUB_APP_PRIVATE_KEY_FILE is not set/);
      return true;
    });
    assert.throws(() => loadConfig({ ...baseEnv, CW_GITHUB_APP_ID: '1', CW_GITHUB_APP_PRIVATE_KEY_FILE: join(tmpdir(), 'no-such-key.pem') }), /that file cannot be read/);
    assert.throws(() => loadConfig({ ...baseEnv, CW_GITHUB_WEBHOOK_SECRET: 'short' }), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /CW_GITHUB_WEBHOOK_SECRET is set, but CW_GITHUB_APP_ID is not/);
      assert.match(e.message, /CW_GITHUB_WEBHOOK_SECRET is too short/);
      return true;
    });
    // GitLab (ADR 0073): a token file turns it on; gitlab.com unless CW_GITLAB_URL says otherwise.
    const glDir = mkdtempSync(join(tmpdir(), 'cw-gl-config-'));
    try {
      const tokenFile = join(glDir, 'token');
      writeFileSync(tokenFile, 'glpat-not-a-real-token\n');
      assert.deepEqual(loadConfig({ ...baseEnv, CW_GITLAB_TOKEN_FILE: tokenFile }).gitlab, { apiUrl: 'https://gitlab.com/api/v4', gitUrl: 'https://gitlab.com', token: 'glpat-not-a-real-token' });
      const own = loadConfig({ ...baseEnv, CW_GITLAB_TOKEN_FILE: tokenFile, CW_GITLAB_URL: 'https://git.acme.example/', CW_GITLAB_WEBHOOK_SECRET: 'a-gitlab-secret-token-long-enough' });
      assert.deepEqual([own.gitlab?.apiUrl, own.gitlab?.gitUrl, own.gitlabWebhookSecret], ['https://git.acme.example/api/v4', 'https://git.acme.example', 'a-gitlab-secret-token-long-enough']);
      writeFileSync(tokenFile, '  \n');
      assert.throws(() => loadConfig({ ...baseEnv, CW_GITLAB_TOKEN_FILE: tokenFile }), /CW_GITLAB_TOKEN_FILE is ".*", but that file is empty/);
    } finally {
      rmSync(glDir, { recursive: true, force: true });
    }
    assert.equal(loadConfig(baseEnv).gitlab, undefined);
    assert.throws(() => loadConfig({ ...baseEnv, CW_GITLAB_TOKEN_FILE: join(tmpdir(), 'no-such-token') }), /CW_GITLAB_TOKEN_FILE is ".*", but that file cannot be read/);
    assert.throws(() => loadConfig({ ...baseEnv, CW_GITLAB_URL: 'https://gitlab.example', CW_GITLAB_WEBHOOK_SECRET: 'short' }), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /CW_GITLAB_URL is set, but CW_GITLAB_TOKEN_FILE is not/);
      assert.match(e.message, /CW_GITLAB_WEBHOOK_SECRET is set, but CW_GITLAB_TOKEN_FILE is not/);
      assert.match(e.message, /CW_GITLAB_WEBHOOK_SECRET is too short/);
      return true;
    });
    // Bitbucket Cloud (ADR 0074): a token file turns it on; bitbucket.org and its API unless set otherwise.
    const bbDir = mkdtempSync(join(tmpdir(), 'cw-bb-config-'));
    try {
      const tokenFile = join(bbDir, 'token');
      writeFileSync(tokenFile, 'bb-not-a-real-token\n');
      assert.deepEqual(loadConfig({ ...baseEnv, CW_BITBUCKET_TOKEN_FILE: tokenFile }).bitbucket, { apiUrl: 'https://api.bitbucket.org/2.0', gitUrl: 'https://bitbucket.org', token: 'bb-not-a-real-token' });
      const own = loadConfig({ ...baseEnv, CW_BITBUCKET_TOKEN_FILE: tokenFile, CW_BITBUCKET_API_URL: 'http://127.0.0.1:9/2.0/', CW_BITBUCKET_WEBHOOK_SECRET: 'a-bitbucket-secret-long-enough' });
      assert.deepEqual([own.bitbucket?.apiUrl, own.bitbucket?.gitUrl, own.bitbucketWebhookSecret], ['http://127.0.0.1:9/2.0', 'https://bitbucket.org', 'a-bitbucket-secret-long-enough']);
      writeFileSync(tokenFile, '  \n');
      assert.throws(() => loadConfig({ ...baseEnv, CW_BITBUCKET_TOKEN_FILE: tokenFile }), /CW_BITBUCKET_TOKEN_FILE is ".*", but that file is empty/);
    } finally {
      rmSync(bbDir, { recursive: true, force: true });
    }
    assert.equal(loadConfig(baseEnv).bitbucket, undefined);
    assert.throws(() => loadConfig({ ...baseEnv, CW_BITBUCKET_URL: 'https://bitbucket.example', CW_BITBUCKET_WEBHOOK_SECRET: 'short' }), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /CW_BITBUCKET_URL or CW_BITBUCKET_API_URL is set, but CW_BITBUCKET_TOKEN_FILE is not/);
      assert.match(e.message, /CW_BITBUCKET_WEBHOOK_SECRET is set, but CW_BITBUCKET_TOKEN_FILE is not/);
      assert.match(e.message, /CW_BITBUCKET_WEBHOOK_SECRET is too short/);
      return true;
    });
    // Azure DevOps (ADR 0075): a token file and the organization's address turn it on.
    const azDir = mkdtempSync(join(tmpdir(), 'cw-az-config-'));
    try {
      const tokenFile = join(azDir, 'token');
      writeFileSync(tokenFile, 'az-not-a-real-token\n');
      assert.deepEqual(loadConfig({ ...baseEnv, CW_AZURE_DEVOPS_TOKEN_FILE: tokenFile, CW_AZURE_DEVOPS_URL: 'https://dev.azure.com/acme/' }).azureDevOps, { url: 'https://dev.azure.com/acme', token: 'az-not-a-real-token' });
      const own = loadConfig({ ...baseEnv, CW_AZURE_DEVOPS_TOKEN_FILE: tokenFile, CW_AZURE_DEVOPS_URL: 'https://devops.example/DefaultCollection', CW_AZURE_DEVOPS_GIT_URL: 'file:///tmp/git/', CW_AZURE_DEVOPS_WEBHOOK_SECRET: 'an-azure-secret-long-enough' });
      assert.deepEqual([own.azureDevOps?.gitUrl, own.azureDevOpsWebhookSecret], ['file:///tmp/git', 'an-azure-secret-long-enough']);
      assert.throws(() => loadConfig({ ...baseEnv, CW_AZURE_DEVOPS_TOKEN_FILE: tokenFile }), /CW_AZURE_DEVOPS_URL is not. Set it to your organization's address/);
      assert.throws(() => loadConfig({ ...baseEnv, CW_AZURE_DEVOPS_TOKEN_FILE: tokenFile, CW_AZURE_DEVOPS_URL: 'https://dev.azure.com' }), /CW_AZURE_DEVOPS_URL is "https:\/\/dev.azure.com"; .*with the organization's name/);
      writeFileSync(tokenFile, '  \n');
      assert.throws(() => loadConfig({ ...baseEnv, CW_AZURE_DEVOPS_TOKEN_FILE: tokenFile, CW_AZURE_DEVOPS_URL: 'https://dev.azure.com/acme' }), /CW_AZURE_DEVOPS_TOKEN_FILE is ".*", but that file is empty/);
    } finally {
      rmSync(azDir, { recursive: true, force: true });
    }
    assert.equal(loadConfig(baseEnv).azureDevOps, undefined);
    assert.throws(() => loadConfig({ ...baseEnv, CW_AZURE_DEVOPS_URL: 'https://dev.azure.com/acme', CW_AZURE_DEVOPS_WEBHOOK_SECRET: 'short' }), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /CW_AZURE_DEVOPS_URL or CW_AZURE_DEVOPS_GIT_URL is set, but CW_AZURE_DEVOPS_TOKEN_FILE is not/);
      assert.match(e.message, /CW_AZURE_DEVOPS_WEBHOOK_SECRET is set, but CW_AZURE_DEVOPS_TOKEN_FILE is not/);
      assert.match(e.message, /CW_AZURE_DEVOPS_WEBHOOK_SECRET is too short/);
      return true;
    });
    assert.throws(() => loadConfig({ ...baseEnv, CW_STUDIO_URL: 'studio' }), /CW_STUDIO_URL is "studio"/);
    assert.equal(loadConfig({ ...baseEnv, CW_STUDIO_URL: 'https://studio.example/' }).studioUrl, 'https://studio.example');
    assert.throws(() => loadConfig({ ...baseEnv, CW_GIT_SYNC_SECONDS: '5' }), /CW_GIT_SYNC_SECONDS is "5"; set it to 0 \(off\) or a whole number of seconds from 30 up/);
    assert.equal(loadConfig(baseEnv).sampleData, false);
    assert.equal(loadConfig({ ...baseEnv, CW_SAMPLE_DATA: 'on' }).sampleData, true);
    assert.throws(() => loadConfig({ ...baseEnv, CW_SAMPLE_DATA: 'yes' }), /CW_SAMPLE_DATA is "yes"; set it to on or off\./);
  });

  it('reads single sign-on settings, with Keycloak defaults', () => {
    assert.equal(loadConfig(baseEnv).oidc, undefined);
    assert.deepEqual(loadConfig({ ...baseEnv, CW_OIDC_ISSUER: 'http://localhost:8080/realms/chainwright/' }).oidc, {
      issuer: 'http://localhost:8080/realms/chainwright',
      jwksUrl: 'http://localhost:8080/realms/chainwright/protocol/openid-connect/certs',
      audience: 'chainwright-api',
    });
    const inCompose = loadConfig({ ...baseEnv, CW_OIDC_ISSUER: 'http://localhost:8080/realms/cw', CW_OIDC_JWKS_URL: 'http://keycloak:8080/realms/cw/protocol/openid-connect/certs', CW_OIDC_AUDIENCE: 'cw-api' }).oidc;
    assert.equal(inCompose?.jwksUrl, 'http://keycloak:8080/realms/cw/protocol/openid-connect/certs');
    assert.equal(inCompose?.audience, 'cw-api');
    assert.throws(() => loadConfig({ ...baseEnv, CW_OIDC_AUDIENCE: 'cw-api' }), /CW_OIDC_ISSUER is not\. Set CW_OIDC_ISSUER to turn on single sign-on/);
    assert.throws(() => loadConfig({ ...baseEnv, CW_OIDC_ISSUER: 'keycloak' }), /CW_OIDC_ISSUER is "keycloak"; set it to a URL/);
  });

  it('reads the SCIM token, which must be long and differ from the bootstrap token', () => {
    const long = 'x'.repeat(32);
    assert.equal(loadConfig({ ...baseEnv, CW_SCIM_TOKEN: long }).scimToken, long);
    assert.equal(loadConfig(baseEnv).scimToken, undefined);
    assert.throws(() => loadConfig({ ...baseEnv, CW_SCIM_TOKEN: 'short' }), /CW_SCIM_TOKEN is too short/);
    assert.throws(() => loadConfig({ ...baseEnv, CW_SCIM_TOKEN: long, CW_BOOTSTRAP_TOKEN: long }), /give the directory a token of its own/);
  });

  it('lists every problem at once, in plain words', () => {
    assert.throws(
      () => loadConfig({ CW_API_PORT: 'eighty', CW_BOOTSTRAP_TOKEN: 'short' }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.problems.length, 4);
        assert.match(err.message, /CW_API_PORT is "eighty"/);
        assert.match(err.message, /CW_DB_USER is not set/);
        assert.match(err.message, /CW_DB_PASSWORD is not set/);
        assert.match(err.message, /CW_BOOTSTRAP_TOKEN is too short/);
        return true;
      },
    );
  });
});
