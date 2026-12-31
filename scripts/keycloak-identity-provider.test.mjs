import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { identityProvider, parseArgs, roleMapper, run, UsageError } from './keycloak-identity-provider.mjs';

const env = { CW_IDP_CLIENT_SECRET: 'not-a-real-secret', KEYCLOAK_ADMIN_PASSWORD: 'admin-pw', KEYCLOAK_URL: 'http://kc.test' };
const oidc = ['--alias', 'acme', '--name', 'Acme', '--oidc', 'https://login.acme.test/realms/x/', '--client-id', 'chainwright', '--role', 'viewer'];

/** A Keycloak admin API that records calls and holds identity providers in memory. */
function fakeKeycloak() {
  const calls = [];
  const providers = new Map();
  const mappers = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' && init.headers?.['content-type'] === 'application/json' ? JSON.parse(init.body) : init.body;
    calls.push({ method, path, body });
    const reply = (status, json) => new Response(json === undefined ? null : JSON.stringify(json), { status });
    if (path === '/realms/master/protocol/openid-connect/token') return new URLSearchParams(body).get('password') === 'admin-pw' ? reply(200, { access_token: 't' }) : reply(401, {});
    if (path.endsWith('/identity-provider/import-config')) return reply(200, { issuer: 'https://login.acme.test/realms/x', authorizationUrl: 'https://login.acme.test/auth' });
    const m = /\/identity-provider\/instances(?:\/([^/]+))?(\/mappers)?(?:\/(.+))?$/.exec(path);
    if (m && m[2]) {
      if (method === 'GET') return reply(200, mappers);
      if (method === 'POST') {
        mappers.push({ ...body, id: `m${mappers.length}` });
        return reply(201);
      }
      mappers.splice(mappers.findIndex((x) => x.id === m[3]), 1);
      return reply(204);
    }
    if (m && m[1]) {
      const alias = decodeURIComponent(m[1]);
      if (method === 'GET') return providers.has(alias) ? reply(200, providers.get(alias)) : reply(404, {});
      if (method === 'PUT') return providers.set(alias, body), reply(204);
      if (method === 'DELETE') return providers.delete(alias), reply(204);
    }
    if (m && method === 'POST') return providers.set(body.alias, body), reply(201);
    return reply(500, { path });
  };
  return { calls, providers, mappers, fetchImpl };
}

describe('keycloak identity provider script', () => {
  it('reads an OpenID Connect provider, with the secret from the environment', () => {
    assert.deepEqual(parseArgs(oidc, env), {
      action: 'add',
      alias: 'acme',
      name: 'Acme',
      role: 'viewer',
      type: 'oidc',
      issuer: 'https://login.acme.test/realms/x',
      clientId: 'chainwright',
      clientSecret: 'not-a-real-secret',
    });
    assert.equal(parseArgs(['--alias', 'acme', '--saml-metadata', 'https://idp.test/md'], {}).type, 'saml');
    assert.deepEqual(parseArgs(['--remove', 'acme']), { action: 'remove', alias: 'acme' });
  });

  it('explains wrong command lines in plain words', () => {
    const refused = (argv, pattern, e = env) => assert.throws(() => parseArgs(argv, e), (err) => err instanceof UsageError && pattern.test(err.message));
    refused(['--oidc', 'https://x.test'], /--alias is required/);
    refused(['--alias', 'Acme Corp', '--oidc', 'https://x.test'], /--alias is required/);
    refused(['--alias', 'acme'], /exactly one of --oidc/);
    refused(['--alias', 'acme', '--oidc', 'login.acme'], /is not a URL/);
    refused(['--alias', 'acme', '--oidc', 'https://x.test'], /--client-id is required/);
    refused(['--alias', 'acme', '--oidc', 'https://x.test', '--client-id', 'c'], /Set CW_IDP_CLIENT_SECRET/, {});
    refused(['--alias', 'acme', '--oidc', 'https://x.test', '--client-id', 'c', '--client-secret', 'x'], /Unknown option\(s\): --client-secret/);
    refused([...oidc.slice(0, -1), 'superuser'], /--role must be one of/);
  });

  it('builds the provider and the role mapper Keycloak needs', () => {
    const rep = identityProvider(parseArgs(oidc, env), { issuer: 'https://login.acme.test/realms/x' });
    assert.equal(rep.providerId, 'oidc');
    assert.equal(rep.trustEmail, true);
    assert.equal(rep.config.issuer, 'https://login.acme.test/realms/x');
    assert.equal(rep.config.clientSecret, 'not-a-real-secret');
    assert.equal(rep.config.pkceEnabled, 'true');
    assert.deepEqual(roleMapper('acme', 'viewer').config, { syncMode: 'INHERIT', role: 'chainwright-api.viewer' });
  });

  it('adds, updates and removes the provider through the admin API', async () => {
    const kc = fakeKeycloak();
    const added = await run(parseArgs(oidc, env), env, kc.fetchImpl);
    assert.match(added[0], /Added the OpenID Connect identity provider acme \("Acme"\)/);
    assert.match(added[1], /http:\/\/kc\.test\/realms\/chainwright\/broker\/acme\/endpoint/);
    assert.match(added[3], /CW_STUDIO_SIGN_IN_PROVIDERS=acme=Acme/);
    assert.equal(kc.calls.find((c) => c.path.endsWith('/import-config')).body.fromUrl, 'https://login.acme.test/realms/x/.well-known/openid-configuration');
    assert.equal(kc.providers.get('acme').config.authorizationUrl, 'https://login.acme.test/auth');
    assert.deepEqual(kc.mappers.map((m) => m.config.role), ['chainwright-api.viewer']);

    const updated = await run(parseArgs([...oidc.slice(0, -2)], env), env, kc.fetchImpl);
    assert.match(updated[0], /^Updated/);
    assert.equal(kc.mappers.length, 0, 'without --role the role mapper goes');

    assert.match((await run({ action: 'remove', alias: 'acme' }, env, kc.fetchImpl))[0], /Removed the identity provider acme/);
    assert.match((await run({ action: 'remove', alias: 'acme' }, env, kc.fetchImpl))[0], /nothing to remove/);
    await assert.rejects(run({ action: 'remove', alias: 'acme' }, { ...env, KEYCLOAK_ADMIN_PASSWORD: 'wrong' }, kc.fetchImpl), /refused the admin password/);
  });
});
