import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, type ErrorBody } from './app.js';
import { ConfigError, loadConfig } from './config.js';

const baseEnv = { CW_DB_USER: 'chainwright', CW_DB_PASSWORD: 'test-only' };

describe('API app', () => {
  let app: NestExpressApplication;
  let base: string;

  before(async () => {
    app = await createApp(loadConfig(baseEnv), { logger: false });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await app.close();
  });

  it('answers GET /health without a version prefix', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', service: 'chainwright-api' });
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
      body: JSON.stringify({ big: 'x'.repeat(1_100_000) }),
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, 'body_too_large');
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
    assert.equal(config.secretsDir, '/run/secrets');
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
