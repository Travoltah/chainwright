/**
 * Build plan slice 4.1, done when (API half): a viewer signed in through Keycloak cannot change an environment;
 * the API returns 403. A locally generated key stands in for Keycloak's signing key.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { createApp, type ErrorBody } from '../app.js';
import { loadConfig } from '../config.js';
import { createDatabase } from '../db/database.js';
import type { MeBody } from './me.controller.js';
import { createOidcVerifier, looksLikeJwt, roleFromClaims } from './oidc.js';
import { ACTIONS, allowedActions } from './permissions.js';

const ISSUER = 'http://localhost:8080/realms/chainwright';
const AUDIENCE = 'chainwright-api';
// Nothing listens on port 1, so the database is unreachable: these checks must not need it.
const env = { CW_DB_USER: 'chainwright', CW_DB_PASSWORD: 'test-only', CW_DB_HOST: '127.0.0.1', CW_DB_PORT: '1', CW_OIDC_ISSUER: ISSUER };

let privateKey: CryptoKey;
let jwk: JWK;

async function token(claims: Record<string, unknown>, options: { issuer?: string; audience?: string; expires?: string; key?: CryptoKey } = {}): Promise<string> {
  return new SignJWT({ preferred_username: 'vera', name: 'Vera Viewer', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setSubject('user-1')
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(options.expires ?? '5m')
    .sign(options.key ?? privateKey);
}
const withRoles = (...roles: string[]) => ({ resource_access: { [AUDIENCE]: { roles }, account: { roles: ['manage-account'] } } });

before(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
});

describe('Keycloak roles and actions', () => {
  it('takes the highest Chainwright role from the API client roles', () => {
    assert.equal(roleFromClaims(withRoles('viewer', 'runner'), AUDIENCE), 'runner');
    assert.equal(roleFromClaims(withRoles('uma_authorization'), AUDIENCE), undefined);
    assert.equal(roleFromClaims({ realm_access: { roles: ['admin'] } } as never, AUDIENCE), undefined, 'realm roles do not count');
    assert.equal(roleFromClaims({ resource_access: { other: { roles: ['owner'] } } }, AUDIENCE), undefined, 'roles of another client do not count');
  });

  it('tells a sign-in token from an API token', () => {
    assert.equal(looksLikeJwt('eyJhbGciOi.eyJzdWIiOi.c2ln'), true);
    assert.equal(looksLikeJwt('cwt_Ab3dE6gH_xyz'), false);
  });

  it('lists what each role may do', () => {
    assert.deepEqual(allowedActions('viewer'), Object.fromEntries(Object.keys(ACTIONS).map((a) => [a, false])));
    assert.equal(allowedActions('runner')['runs.start'], true);
    assert.equal(allowedActions('runner')['environments.write'], false);
    assert.equal(allowedActions('admin')['environments.write'], true);
    assert.equal(allowedActions('admin')['projects.delete'], false);
    assert.equal(allowedActions('owner')['projects.delete'], true);
  });
});

describe('sign-in tokens on the API', () => {
  let app: NestExpressApplication;
  let base: string;

  before(async () => {
    const config = { ...loadConfig(env), oidcKeys: createLocalJWKSet({ keys: [jwk] }) };
    app = await createApp(config, { db: createDatabase(config.db), closeDatabaseOnShutdown: true, logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  after(async () => {
    await app.close();
  });

  const call = async (method: string, path: string, bearer: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };

  // Routes inside a project first read the person's role there (ADR 0067), so they need the database; a Viewer's
  // refused environment change is in people.integration.test.ts. Routes outside any project refuse straight away.
  it('refuses a viewer who tries to create a project, before touching the database (done when)', async () => {
    const viewer = await token(withRoles('viewer'));
    const post = await call('POST', '/v1/projects', viewer, { slug: 'payments', name: 'Payments', flowsPath: 'payments' });
    assert.equal(post.status, 403);
    assert.equal((post.body as ErrorBody).error.code, 'forbidden');
    assert.match((post.body as ErrorBody).error.message, /needs the admin role or higher; your account has the viewer role\. Ask an admin to give you more access in Keycloak/);
    assert.equal((await call('POST', '/v1/tokens', viewer, { name: 'x', role: 'viewer' })).status, 403);
  });

  it('lets an admin past the role check (the unreachable database answers next)', async () => {
    const admin = await token({ ...withRoles('admin'), preferred_username: 'ada' });
    const put = await call('PUT', '/v1/projects/payments/environments/staging', admin, { env: {} });
    assert.notEqual(put.status, 403);
    assert.notEqual(put.status, 401);
  });

  it('says who is signed in and what they may do', async () => {
    const me = await call('GET', '/v1/me', await token(withRoles('viewer')));
    assert.equal(me.status, 200);
    const body = me.body as MeBody;
    assert.equal(body.kind, 'user');
    assert.equal(body.actor, 'user:vera');
    assert.equal(body.name, 'Vera Viewer');
    assert.equal(body.role, 'viewer');
    assert.equal(body.can['environments.write'], false);
    const admin = (await call('GET', '/v1/me', await token(withRoles('admin', 'viewer')))).body as MeBody;
    assert.equal(admin.role, 'admin');
    assert.equal(admin.can['environments.write'], true);
  });

  it('explains a token without a Chainwright role, an expired one, and one for another audience or issuer', async () => {
    const none = await call('GET', '/v1/me', await token({}));
    assert.equal(none.status, 403);
    assert.match((none.body as ErrorBody).error.message, /signed in as vera, but your account has no Chainwright role\. Ask an admin to give you one in Keycloak: client "chainwright-api"/);

    const expired = await call('GET', '/v1/me', await token(withRoles('viewer'), { expires: '-2m' }));
    assert.equal(expired.status, 401);
    assert.equal((expired.body as ErrorBody).error.code, 'token_expired');

    const otherAud = await call('GET', '/v1/me', await token(withRoles('viewer'), { audience: 'account' }));
    assert.equal(otherAud.status, 401);
    assert.match((otherAud.body as ErrorBody).error.message, /not meant for the Chainwright API/);

    const otherIss = await call('GET', '/v1/me', await token(withRoles('viewer'), { issuer: 'http://evil.example/realms/x' }));
    assert.match((otherIss.body as ErrorBody).error.message, /issued by another server, not http:\/\/localhost:8080\/realms\/chainwright/);

    const forged = await call('GET', '/v1/me', await token(withRoles('owner'), { key: (await generateKeyPair('RS256')).privateKey }));
    assert.equal(forged.status, 401);
    assert.equal((forged.body as ErrorBody).error.code, 'invalid_token');
  });
});

describe('fetching Keycloak keys', () => {
  let server: Server;
  let url: string;
  before(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`;
  });
  after(async () => {
    await new Promise<void>((ok) => server.close(() => ok()));
  });

  it('reads the signing keys from the key set URL', async () => {
    const verifier = createOidcVerifier({ issuer: ISSUER, jwksUrl: url, audience: AUDIENCE });
    assert.equal((await verifier.verify(await token(withRoles('author')))).role, 'author');
  });

  it('says so when the key set cannot be reached', async () => {
    const verifier = createOidcVerifier({ issuer: ISSUER, jwksUrl: 'http://127.0.0.1:1/certs', audience: AUDIENCE });
    await assert.rejects(verifier.verify(await token(withRoles('viewer'))), (e: Error & { status?: number; code?: string }) => e.status === 503 && e.code === 'sign_in_unavailable' && /cannot read the sign-in server's keys at http:\/\/127\.0\.0\.1:1\/certs/.test(e.message));
  });
});
