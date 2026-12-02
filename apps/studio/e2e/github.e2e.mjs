/**
 * The studio's GitHub end-to-end test (build plan 5.2b): an admin links a project to a GitHub repository in the
 * studio, sees its tests and where they come from, pulls a new commit with "Pull now", runs a test from it, and
 * unlinks it again. GitHub is the stand-in from @chainwright/github/testing, so CI needs no GitHub account.
 *
 * Same needs as cash-out.e2e.mjs (Postgres, Keycloak with the chainwright realm, ports 3000 and 3001 free) plus Git.
 * Set CW_E2E_SCREENSHOTS to a folder to keep screenshots of each stage.
 *
 *   npm run test:e2e
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';

const repo = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(repo, 'packages/engine/package.json'));
const { chromium } = require('playwright-core');
const pg = createRequire(join(repo, 'apps/api/package.json'))('pg');
const { startFakeGitHub } = await import(pathToFileURL(join(repo, 'connectors/github/dist/testing.js')).href);

const STUDIO = 'http://localhost:3001';
const API = 'http://127.0.0.1:3000';
const KEYCLOAK = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const BOOT = randomBytes(24).toString('hex');
const H = { authorization: `Bearer ${BOOT}`, 'content-type': 'application/json' };
const pgSettings = {
  host: process.env.CW_TEST_PG_HOST ?? 'localhost',
  port: Number(process.env.CW_TEST_PG_PORT ?? 5432),
  user: process.env.CW_TEST_PG_USER ?? 'postgres',
  password: process.env.CW_TEST_PG_PASSWORD ?? '',
};
const database = `cw_e2e_${randomBytes(4).toString('hex')}`;

/** A flow that checks a small local service answers; it needs nothing else to pass. */
const flow = (id, name) => `flow: ${name}\nid: ${id}\nsteps:\n  - id: ping\n    channel: api\n    request: { url: "\${env.target}/" }\n    assert: { status: 200 }\n`;

const children = [];
const logs = { api: '', studio: '' };
let root;
let gh;
let browser;
let users;
let target;
let service;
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

function keycloakUsers() {
  return new Promise((done, fail) => {
    execFile(process.execPath, [join(repo, 'scripts/keycloak-dev-users.mjs'), 'admin', 'author'], { cwd: repo, env: { ...process.env, KEYCLOAK_URL: KEYCLOAK } }, (error, stdout, stderr) => {
      if (error) return fail(new Error(`Could not create the Keycloak test users: ${stderr || error.message}`));
      const rows = stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p[0]?.startsWith('dev-'));
      done(Object.fromEntries(rows.map(([username, password, role]) => [role, { username, password }])));
    });
  });
}

async function signIn(role) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${role}: ${e.message}`));
  await page.goto(`${STUDIO}/`);
  await page.click('a.btn:has-text("Sign in")');
  await page.waitForSelector('#username');
  await page.fill('#username', users[role].username);
  await page.fill('#password', users[role].password);
  await page.click('#kc-login');
  await page.waitForURL(`${STUDIO}/`);
  return { ctx, page };
}

describe('studio end to end: tests from GitHub (5.2b)', { timeout: 600_000 }, () => {
  before(async () => {
    users = await keycloakUsers();
    const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();

    gh = await startFakeGitHub();
    gh.addRepo('acme/payments-tests', { installationId: '42' }, {
      'README.md': '# Payments tests\n',
      'flows/smoke/ping.flow.yaml': flow('payments.ping', 'Ping'),
    });
    service = createServer((_req, res) => res.end('ok'));
    await new Promise((r) => service.listen(0, '127.0.0.1', r));
    target = `http://127.0.0.1:${service.address().port}`;
    root = mkdtempSync(join(tmpdir(), 'cw-e2e-gh-'));
    mkdirSync(join(root, 'flows', 'payments'), { recursive: true });
    writeFileSync(join(root, 'flows', 'payments', 'local.flow.yaml'), flow('payments.local', 'Local folder test'));
    const keyFile = join(root, 'app.pem');
    writeFileSync(keyFile, gh.privateKey);
    start('api', [join(repo, 'apps/api/dist/main.js')], {
      cwd: repo,
      env: {
        ...process.env,
        CW_API_PORT: '3000',
        CW_DB_HOST: pgSettings.host,
        CW_DB_PORT: String(pgSettings.port),
        CW_DB_USER: pgSettings.user,
        CW_DB_PASSWORD: pgSettings.password,
        CW_DB_NAME: database,
        CW_FLOWS_ROOT: join(root, 'flows'),
        CW_REPOS_DIR: join(root, 'repos'),
        CW_GITHUB_APP_ID: gh.appId,
        CW_GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
        CW_GITHUB_API_URL: gh.apiUrl,
        CW_GITHUB_URL: gh.gitUrl,
        CW_GIT_SYNC_SECONDS: '0',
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
      },
    });
    await waitFor('The API', async () => (await fetch(`${API}/health`)).ok);
    await waitFor('The studio', async () => (await fetch(`${STUDIO}/`)).status < 500);

    const call = async (method, path, body) => {
      const res = await fetch(`${API}${path}`, { method, headers: H, body: JSON.stringify(body) });
      assert.ok(res.ok, `${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    };
    await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'payments' });
    await call('PUT', '/v1/projects/payments/environments/staging', { env: { target } });
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    for (const child of children) child.kill();
    await gh?.close();
    if (service) await new Promise((r) => service.close(r));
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

  it('links a repository, pulls a new commit, runs from it and unlinks', async () => {
    const { ctx, page: a } = await signIn('admin');
    const settings = `${STUDIO}/projects/payments/settings`;

    // Before: the tests come from the project folder.
    await a.goto(`${STUDIO}/projects/payments/tests`);
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), /The flows in payments/);
    assert.equal(await a.locator('a:text-is("Local folder test")').count(), 1);

    // A wrong folder is refused next to its field, and nothing is linked.
    await a.goto(settings);
    await a.fill('#repository', 'https://github.com/acme/payments-tests');
    await a.fill('#path', 'tests');
    await a.click('button:has-text("Link repository")');
    await a.waitForSelector('#path-err');
    assert.match(await a.textContent('#path-err'), /no folder "tests"/);
    assert.equal(await a.inputValue('#repository'), 'https://github.com/acme/payments-tests', 'what was typed is kept');

    // Link it with the right folder.
    await a.fill('#path', 'flows');
    await a.click('button:has-text("Link repository")');
    await a.waitForSelector('.notice:has-text("Linked the repository")', { timeout: 60_000 });
    assert.match(await a.textContent('section[aria-labelledby="repo-h"]'), /acme\/payments-tests\/flows/);
    await shot(a, 'gh-1-linked');

    // The tests page lists the repository's tests and says where they come from; New test is not offered.
    await a.goto(`${STUDIO}/projects/payments/tests`);
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), /The flows in acme\/payments-tests\/flows on GitHub, branch main, commit [0-9a-f]{7}/);
    assert.equal(await a.locator('a:text-is("Ping")').count(), 1);
    assert.equal(await a.locator('a:text-is("Local folder test")').count(), 0);
    assert.equal(await a.locator('a.btn:has-text("New test")').count(), 0);

    // A new commit on GitHub shows after "Pull now".
    const second = gh.commit('acme/payments-tests', { 'flows/smoke/status.flow.yaml': flow('payments.status', 'Status page') });
    await a.click('button:has-text("Pull now")');
    await a.waitForSelector('.notice:has-text("Pulled the repository")', { timeout: 60_000 });
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), new RegExp(`commit ${second.slice(0, 7)}`));
    assert.equal(await a.locator('a:text-is("Status page")').count(), 1);
    await shot(a, 'gh-2-pulled');

    // Run the new test; the run uses that commit's file.
    await a.click('a:text-is("Status page")');
    await a.waitForSelector('.outline');
    assert.match(await a.textContent('main'), /takes its tests from GitHub/);
    assert.equal(await a.locator('a.btn:has-text("Edit in plain English")').count(), 0);
    await a.selectOption('#run-env', 'staging');
    await a.click('.runform button:has-text("Run this test")');
    await a.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await a.waitForSelector('.summary .pill:has-text("Passed"), .summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 90_000 });
    assert.equal(await a.locator('.summary .pill').first().textContent(), 'Passed', await a.textContent('main'));

    // The editor explains why it is closed.
    await a.goto(`${STUDIO}/projects/payments/editor`);
    assert.match(await a.textContent('.problem'), /change them in the repository/);

    // Unlink: back to the project folder.
    await a.goto(settings);
    await a.click('summary:has-text("Unlink the repository")');
    await a.click('button:has-text("Yes, unlink it")');
    await a.waitForSelector('.notice:has-text("Unlinked the repository")');
    await a.goto(`${STUDIO}/projects/payments/tests`);
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), /The flows in payments/);
    assert.equal(await a.locator('a:text-is("Local folder test")').count(), 1);
    await ctx.close();

    assert.deepEqual(pageErrors, []);
  });
});
