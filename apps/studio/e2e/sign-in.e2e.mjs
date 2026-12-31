/**
 * Signing in through the organisation's identity provider (build plan 23.3c, ADR 0070), done when: in CI, a person
 * signs in to the studio through a stand-in OIDC provider brokered by Keycloak. The stand-in is a second Keycloak realm
 * with its own client and person; scripts/keycloak-identity-provider.mjs adds it to the chainwright realm, exactly as
 * an admin would add Entra ID or Okta. The studio offers it as "Sign in with Acme", which goes straight to the
 * provider; the person arrives in the studio with the role the script gave, and the API knows them by their username.
 *
 * Same needs as cash-out.e2e.mjs (Postgres, Keycloak with the chainwright realm and KEYCLOAK_ADMIN_PASSWORD, ports
 * 3000 and 3001 free). Set CW_E2E_SCREENSHOTS to a folder to keep screenshots.
 *
 *   npm run test:e2e
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';

const repo = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(repo, 'packages/engine/package.json'));
const { chromium } = require('playwright-core');
const pg = createRequire(join(repo, 'apps/api/package.json'))('pg');

const STUDIO = 'http://localhost:3001';
const API = 'http://127.0.0.1:3000';
const KEYCLOAK = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const BOOT = randomBytes(24).toString('hex');
const H = { authorization: `Bearer ${BOOT}`, 'content-type': 'application/json' };
const SUFFIX = randomBytes(3).toString('hex');
/** The stand-in organisation provider: a realm of its own. */
const IDP_REALM = `cw-e2e-acme-${SUFFIX}`;
const ALIAS = `acme-${SUFFIX}`;
const IDP_CLIENT = 'chainwright-broker';
const IDP_SECRET = randomBytes(24).toString('hex');
const PERSON = { username: `ada-${SUFFIX}`, password: randomBytes(12).toString('base64url'), firstName: 'Ada', lastName: 'Acme' };
const pgSettings = {
  host: process.env.CW_TEST_PG_HOST ?? 'localhost',
  port: Number(process.env.CW_TEST_PG_PORT ?? 5432),
  user: process.env.CW_TEST_PG_USER ?? 'postgres',
  password: process.env.CW_TEST_PG_PASSWORD ?? '',
};
const database = `cw_e2e_${randomBytes(4).toString('hex')}`;

const children = [];
const logs = { api: '', studio: '' };
let root;
let browser;
let adminToken;
const pageErrors = [];
const shots = process.env.CW_E2E_SCREENSHOTS;
const shot = async (page, name) => {
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
  }
};

function start(name, args, options) {
  const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => (logs[name] += d));
  child.stderr.on('data', (d) => (logs[name] += d));
  children.push(child);
  return child;
}

async function waitFor(what, check, seconds = 90) {
  for (let i = 0; i < seconds * 2; i++) {
    try {
      if (await check()) return;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what} did not start within ${seconds} s.\nAPI log:\n${logs.api.slice(-2000)}\nStudio log:\n${logs.studio.slice(-2000)}`);
}

/** Keycloak's admin API, as the master realm's admin. */
async function kc(method, path, body) {
  const res = await fetch(`${KEYCLOAK}/admin/realms${path}`, {
    method,
    headers: { authorization: `Bearer ${adminToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

/** Runs scripts/keycloak-identity-provider.mjs as an admin would; resolves with what it printed. */
function identityProviderScript(args) {
  return new Promise((done, fail) => {
    execFile(process.execPath, [join(repo, 'scripts/keycloak-identity-provider.mjs'), ...args], { cwd: repo, env: { ...process.env, KEYCLOAK_URL: KEYCLOAK, CW_IDP_CLIENT_SECRET: IDP_SECRET } }, (error, stdout, stderr) =>
      error ? fail(new Error(`The identity provider script failed: ${stderr || error.message}`)) : done(stdout),
    );
  });
}

describe('studio end to end: signing in through the organisation identity provider (23.3c done-when)', { timeout: 300_000 }, () => {
  before(async () => {
    const login = await fetch(`${KEYCLOAK}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? '' }),
    });
    assert.equal(login.status, 200, 'Keycloak takes KEYCLOAK_ADMIN_PASSWORD');
    adminToken = (await login.json()).access_token;

    // The stand-in organisation provider: a realm with a client for Chainwright and one person.
    const realm = await kc('POST', '', {
      realm: IDP_REALM,
      enabled: true,
      clients: [
        {
          clientId: IDP_CLIENT,
          enabled: true,
          protocol: 'openid-connect',
          publicClient: false,
          secret: IDP_SECRET,
          standardFlowEnabled: true,
          directAccessGrantsEnabled: false,
          redirectUris: [`${KEYCLOAK}/realms/chainwright/broker/${ALIAS}/endpoint`],
        },
      ],
      users: [
        {
          username: PERSON.username,
          enabled: true,
          email: `${PERSON.username}@example.invalid`,
          emailVerified: true,
          firstName: PERSON.firstName,
          lastName: PERSON.lastName,
          credentials: [{ type: 'password', value: PERSON.password, temporary: false }],
        },
      ],
    });
    assert.equal(realm.status, 201, `the stand-in realm is created: ${JSON.stringify(realm.body)}`);

    const printed = await identityProviderScript(['--alias', ALIAS, '--name', 'Acme', '--oidc', `${KEYCLOAK}/realms/${IDP_REALM}`, '--client-id', IDP_CLIENT, '--role', 'viewer']);
    assert.match(printed, new RegExp(`Added the OpenID Connect identity provider ${ALIAS} \\("Acme"\\)`));
    assert.match(printed, new RegExp(`CW_STUDIO_SIGN_IN_PROVIDERS=${ALIAS}=Acme`));

    const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    root = mkdtempSync(join(tmpdir(), 'cw-e2e-signin-'));
    mkdirSync(join(root, 'flows', 'payments'), { recursive: true });

    start('api', [join(repo, 'apps/api/dist/main.js')], {
      cwd: repo,
      env: {
        ...process.env,
        CW_API_PORT: '3000',
        CW_DB_HOST: pgSettings.host,
        CW_DB_PORT: String(pgSettings.port),
        CW_DB_NAME: database,
        CW_DB_USER: pgSettings.user,
        CW_DB_PASSWORD: pgSettings.password,
        CW_FLOWS_ROOT: join(root, 'flows'),
        CW_REPOS_DIR: join(root, 'repos'),
        CW_RUN_EXECUTOR: 'in-process',
        CW_BOOTSTRAP_TOKEN: BOOT,
        CW_OIDC_ISSUER: `${KEYCLOAK}/realms/chainwright`,
      },
    });
    start('studio', [join(repo, 'node_modules/next/dist/bin/next'), 'start', '--port', '3001'], {
      cwd: join(repo, 'apps/studio'),
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: '1',
        CW_STUDIO_URL: STUDIO,
        CW_STUDIO_OIDC_ISSUER: `${KEYCLOAK}/realms/chainwright`,
        CW_STUDIO_OIDC_CLIENT_ID: 'chainwright-studio',
        CW_STUDIO_API_URL: API,
        CW_STUDIO_SESSION_SECRET: randomBytes(32).toString('hex'),
        CW_STUDIO_SIGN_IN_PROVIDERS: `${ALIAS}=Acme`,
      },
    });
    await waitFor('The API', async () => (await fetch(`${API}/health`)).ok);
    await waitFor('The studio', async () => (await fetch(`${STUDIO}/`)).status < 500);
    const res = await fetch(`${API}/v1/projects`, { method: 'POST', headers: H, body: JSON.stringify({ slug: 'payments', name: 'Payments', flowsPath: 'payments' }) });
    assert.equal(res.status, 201, await res.text());
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    for (const child of children) child.kill();
    if (adminToken) {
      // Leave the chainwright realm as it was: no provider, no brokered person, no stand-in realm.
      await identityProviderScript(['--remove', ALIAS]).catch(() => undefined);
      const brokered = (await kc('GET', `/chainwright/users?exact=true&username=${PERSON.username}`).catch(() => ({ body: [] }))).body ?? [];
      for (const u of brokered) await kc('DELETE', `/chainwright/users/${u.id}`).catch(() => undefined);
      await kc('DELETE', `/${IDP_REALM}`).catch(() => undefined);
    }
    if (root) rmSync(root, { recursive: true, force: true });
    try {
      const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
      await admin.connect();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
    } catch {
      // The database is throwaway.
    }
  });

  it('signs a person in to the studio through the brokered provider (done when)', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(e.message));

    // The sign-in page offers the organisation provider first, and a Chainwright account as before.
    await page.goto(`${STUDIO}/`);
    assert.equal(await page.textContent(`a[data-provider="${ALIAS}"]`), 'Sign in with Acme');
    assert.equal(await page.locator('a.btn:text-is("Sign in with a Chainwright account")').count(), 1);
    await shot(page, 'signin-1-offers');

    // A provider the studio does not offer is refused in plain words.
    await page.goto(`${STUDIO}/auth/login?provider=nobody`);
    await page.waitForURL(/\/\?problem=/);
    assert.match(await page.textContent('[role="alert"]'), /"nobody" is not one of the ways to sign in here/);

    // "Sign in with Acme" goes straight to the organisation's own sign-in page, past Keycloak's.
    await page.click(`a[data-provider="${ALIAS}"]`);
    await page.waitForSelector('#username');
    assert.match(page.url(), new RegExp(`/realms/${IDP_REALM}/protocol/openid-connect/auth`), 'the stand-in provider asks, not the chainwright realm');
    await page.fill('#username', PERSON.username);
    await page.fill('#password', PERSON.password);
    await page.click('#kc-login');
    try {
      await page.waitForURL(`${STUDIO}/`, { timeout: 30_000 });
    } catch (err) {
      await shot(page, 'signin-stuck');
      throw new Error(`The sign-in did not come back to the studio; it stopped at ${page.url()}:\n${(await page.textContent('body'))?.slice(0, 1500)}`, { cause: err });
    }

    // They are in the studio, with the role the script gave everyone from the provider.
    await page.waitForSelector('.who .uname');
    assert.equal(await page.textContent('.who .uname'), `${PERSON.firstName} ${PERSON.lastName}`);
    assert.match(await page.textContent('.who'), /Viewer/);
    assert.equal(await page.locator('a:text-is("Payments")').count(), 1, 'a Viewer sees the projects');
    assert.equal(await page.locator('a.btn:has-text("New project")').count(), 0, 'and cannot create them');
    await shot(page, 'signin-2-in');

    // Keycloak linked them to the provider, by the username the provider gave.
    const [user] = (await kc('GET', `/chainwright/users?exact=true&username=${PERSON.username}`)).body;
    assert.ok(user, 'Keycloak made an account for the person on first sign-in');
    const links = (await kc('GET', `/chainwright/users/${user.id}/federated-identity`)).body;
    assert.deepEqual(links.map((l) => [l.identityProvider, l.userName]), [[ALIAS, PERSON.username]]);

    // The API knows them by that username, so projects can give them a role (ADR 0067).
    const given = await fetch(`${API}/v1/projects/payments/people/${PERSON.username}`, { method: 'PUT', headers: H, body: JSON.stringify({ role: 'admin' }) });
    assert.equal(given.status, 200);
    await page.goto(`${STUDIO}/projects/payments/settings`);
    await page.waitForSelector('.who');
    assert.match(await page.textContent('.who'), /Admin/, 'their role in the project applies');
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });
});
