import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { can, notAllowed, type Me } from './access.js';
import { loadStudioConfig, StudioConfigError, type StudioConfig } from './config.js';
import { authorizeUrl, createPkce, endKeycloakSession, exchangeCode, needsRefresh, refreshSession, SignInError } from './oidc.js';
import { safeReturnTo, seal, unseal, type LoginState, type Session } from './session.js';

const SECRET = 'a-test-session-secret-of-32-chars!!';
const config: StudioConfig = loadStudioConfig({
  CW_STUDIO_OIDC_ISSUER: 'http://localhost:8080/realms/chainwright',
  CW_STUDIO_OIDC_INTERNAL_ISSUER: 'http://keycloak:8080/realms/chainwright/',
  CW_STUDIO_SESSION_SECRET: SECRET,
});
const NOW = 1_800_000_000;

describe('studio settings', () => {
  it('uses local defaults and trims trailing slashes', () => {
    assert.equal(config.publicUrl, 'http://localhost:3001');
    assert.equal(config.apiUrl, 'http://localhost:3000');
    assert.equal(config.clientId, 'chainwright-studio');
    assert.equal(config.internalIssuer, 'http://keycloak:8080/realms/chainwright');
    assert.equal(loadStudioConfig({ CW_STUDIO_OIDC_ISSUER: 'https://sso.example.com/realms/x', CW_STUDIO_SESSION_SECRET: SECRET }).internalIssuer, 'https://sso.example.com/realms/x', 'the internal address defaults to the public one');
  });

  it('reads the identity providers the sign-in page offers', () => {
    assert.deepEqual(config.signInProviders, []);
    const base = { CW_STUDIO_OIDC_ISSUER: 'http://localhost:8080/realms/chainwright', CW_STUDIO_SESSION_SECRET: SECRET };
    assert.deepEqual(loadStudioConfig({ ...base, CW_STUDIO_SIGN_IN_PROVIDERS: ' acme = Acme Corp , partner ' }).signInProviders, [
      { alias: 'acme', name: 'Acme Corp' },
      { alias: 'partner', name: 'partner' },
    ]);
    assert.throws(() => loadStudioConfig({ ...base, CW_STUDIO_SIGN_IN_PROVIDERS: 'Acme Corp' }), /each entry is alias=Name, for example acme=Acme Corp/);
    assert.throws(() => loadStudioConfig({ ...base, CW_STUDIO_SIGN_IN_PROVIDERS: 'acme=A,acme=B' }), /names acme twice/);
  });

  it('lists every problem at once, in plain words', () => {
    assert.throws(
      () => loadStudioConfig({ CW_STUDIO_SESSION_SECRET: 'short', CW_STUDIO_API_URL: 'api:3000' }),
      (e: unknown) => {
        assert.ok(e instanceof StudioConfigError);
        assert.match(e.message, /CW_STUDIO_OIDC_ISSUER is not set\. Set it to a URL such as http:\/\/localhost:8080\/realms\/chainwright/);
        assert.match(e.message, /CW_STUDIO_API_URL is "api:3000"; set it to a URL such as http:\/\/api:3000/);
        assert.match(e.message, /CW_STUDIO_SESSION_SECRET must be at least 32 random characters.*openssl rand -base64 32/);
        return true;
      },
    );
  });
});

describe('session cookie', () => {
  const session: Session = { accessToken: 'at', refreshToken: 'rt', accessExpires: NOW + 300, refreshExpires: NOW + 1800 };

  it('round-trips, and is unreadable without the secret', async () => {
    const future = Math.floor(Date.now() / 1000) + 600;
    const sealed = await seal(session, SECRET, future);
    const decoded = sealed.split('.').map((part) => Buffer.from(part, 'base64url').toString('latin1')).join('');
    assert.ok(!decoded.includes('refreshToken'), 'encrypted, not just encoded');
    assert.deepEqual(await unseal<Session>(sealed, SECRET), session);
    assert.equal(await unseal(sealed, 'another-secret-of-at-least-32-chars'), undefined);
    assert.equal(await unseal(`${sealed.slice(0, -4)}AAAA`, SECRET), undefined, 'tampered');
    assert.equal(await unseal(undefined, SECRET), undefined);
  });

  it('expires with the sign-in', async () => {
    const past = Math.floor(Date.now() / 1000) - 60;
    assert.equal(await unseal<LoginState>(await seal({ state: 's', verifier: 'v', returnTo: '/' }, SECRET, past), SECRET), undefined);
  });

  it('only returns to pages on the studio', () => {
    assert.equal(safeReturnTo('/projects/payments'), '/projects/payments');
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '', null, 'projects']) assert.equal(safeReturnTo(bad), '/');
  });
});

describe('Keycloak sign-in', () => {
  it('sends the browser to the public Keycloak address with PKCE', () => {
    const pkce = createPkce();
    assert.equal(pkce.challenge, createHash('sha256').update(pkce.verifier).digest('base64url'));
    const url = new URL(authorizeUrl(config, 'state-1', pkce.challenge));
    assert.equal(url.origin + url.pathname, 'http://localhost:8080/realms/chainwright/protocol/openid-connect/auth');
    assert.equal(url.searchParams.get('client_id'), 'chainwright-studio');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:3001/auth/callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('state'), 'state-1');
    assert.equal(url.searchParams.get('kc_idp_hint'), null);
    assert.equal(new URL(authorizeUrl(config, 's', pkce.challenge, 'acme')).searchParams.get('kc_idp_hint'), 'acme', 'straight to the organisation provider');
  });

  it('swaps the code for tokens at the internal address, and refreshes them', async () => {
    const seen: { url: string; form: URLSearchParams }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), form: new URLSearchParams(String(init?.body)) });
      return new Response(JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 300, refresh_expires_in: 1800 }), { status: 200 });
    }) as typeof fetch;
    const session = await exchangeCode(config, 'code-1', 'verifier-1', fake, NOW);
    assert.deepEqual(session, { accessToken: 'at-1', refreshToken: 'rt-1', accessExpires: NOW + 300, refreshExpires: NOW + 1800 });
    assert.equal(seen[0]?.url, 'http://keycloak:8080/realms/chainwright/protocol/openid-connect/token');
    assert.equal(seen[0]?.form.get('code_verifier'), 'verifier-1');
    assert.equal(seen[0]?.form.get('grant_type'), 'authorization_code');
    assert.equal(seen[0]?.form.get('client_secret'), null, 'a public client sends no secret');
    await refreshSession(config, session, fake, NOW);
    assert.equal(seen[1]?.form.get('grant_type'), 'refresh_token');
    assert.equal(seen[1]?.form.get('refresh_token'), 'rt-1');
    assert.equal(needsRefresh(session, NOW + 250), false);
    assert.equal(needsRefresh(session, NOW + 280), true, 'refreshes 30 seconds early');
  });

  it('ends the Keycloak session with the refresh token when signing out', async () => {
    let seen: { url: string; form: URLSearchParams } | undefined;
    const ok = (async (url: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(url), form: new URLSearchParams(String(init?.body)) };
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const session: Session = { accessToken: 'at', refreshToken: 'rt-9', accessExpires: NOW, refreshExpires: NOW };
    assert.equal(await endKeycloakSession(config, session, ok), true);
    assert.equal(seen?.url, 'http://keycloak:8080/realms/chainwright/protocol/openid-connect/logout');
    assert.equal(seen?.form.get('refresh_token'), 'rt-9');
    assert.equal(seen?.form.get('client_id'), 'chainwright-studio');
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    assert.equal(await endKeycloakSession(config, session, down), false, 'signing out of the studio still works');
  });

  it('explains a refused sign-in and an unreachable Keycloak', async () => {
    const refused = (async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Code not valid' }), { status: 400 })) as typeof fetch;
    await assert.rejects(exchangeCode(config, 'c', 'v', refused), (e: Error) => e instanceof SignInError && /Keycloak did not complete the sign-in \(Code not valid\)\. Try signing in again/.test(e.message));
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await assert.rejects(exchangeCode(config, 'c', 'v', down), /cannot reach Keycloak at http:\/\/keycloak:8080\/realms\/chainwright\/protocol\/openid-connect\/token/);
  });
});

describe('what the studio shows', () => {
  const viewer: Me = { kind: 'user', actor: 'user:vera', name: 'Vera', role: 'viewer', projectId: null, can: { 'environments.write': false } };
  const admin: Me = { ...viewer, role: 'admin', can: { 'environments.write': true } };

  it('shows an action only when the API allows it (done when, studio half)', () => {
    assert.equal(can(viewer, 'environments.write'), false);
    assert.equal(can(admin, 'environments.write'), true);
    assert.equal(can(admin, 'not.an.action'), false);
    assert.equal(can(undefined, 'environments.write'), false);
    assert.equal(notAllowed(viewer, 'change environments'), 'Your role (Viewer) cannot change environments. Ask an admin for more access.');
  });
});
