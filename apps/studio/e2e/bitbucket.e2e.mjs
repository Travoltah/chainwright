/**
 * The studio's Bitbucket end-to-end test (build plan 24.3c): the GitHub loop of github.e2e.mjs against a stand-in
 * Bitbucket Cloud. An admin links a project to a Bitbucket repository (after choosing GitHub, which this server has not
 * set up, is refused next to the host field), sees its tests and where they come from, pulls a new commit with
 * "Pull now", runs a test from it, changes it in the editor (a pull request with its label on the description's last
 * line, then a second commit to it), chooses the tests for pull request checks, sees the pull request's check run and
 * its build statuses on Bitbucket (through a signed webhook that names the commit by its short hash, as Bitbucket's
 * do), and unlinks the repository. Bitbucket is the stand-in from @chainwright/bitbucket/testing, so CI needs no
 * Bitbucket account.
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
import { startStandIns } from './stand-ins.mjs';

const repo = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(repo, 'packages/engine/package.json'));
const { chromium } = require('playwright-core');
const pg = createRequire(join(repo, 'apps/api/package.json'))('pg');
const { startFakeBitbucket } = await import(pathToFileURL(join(repo, 'connectors/bitbucket/dist/testing.js')).href);
const { BITBUCKET_WEBHOOK, signWebhook } = await import(pathToFileURL(join(repo, 'packages/connector-sdk/dist/index.js')).href);

const STUDIO = 'http://localhost:3001';
const API = 'http://127.0.0.1:3000';
const KEYCLOAK = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const BOOT = randomBytes(24).toString('hex');
const GATEWAY_TOKEN = randomBytes(16).toString('hex');
const WEBHOOK_SECRET = randomBytes(16).toString('hex');
const H = { authorization: `Bearer ${BOOT}`, 'content-type': 'application/json' };
const FULL = 'acme/payments-tests';
const pgSettings = {
  host: process.env.CW_TEST_PG_HOST ?? 'localhost',
  port: Number(process.env.CW_TEST_PG_PORT ?? 5432),
  user: process.env.CW_TEST_PG_USER ?? 'postgres',
  password: process.env.CW_TEST_PG_PASSWORD ?? '',
};
const database = `cw_e2e_${randomBytes(4).toString('hex')}`;

/** A flow that checks a small local service answers; it needs nothing else to pass. */
const flow = (id, name) => `flow: ${name}\nid: ${id}\nsteps:\n  - id: ping\n    name: The service answers\n    channel: api\n    request: { url: "\${env.target}/" }\n    assert: { status: 200 }\n`;

const children = [];
const logs = { api: '', studio: '' };
let root;
let bb;
let browser;
let users;
let target;
let service;
let standIns;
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
    execFile(process.execPath, [join(repo, 'scripts/keycloak-dev-users.mjs'), 'admin'], { cwd: repo, env: { ...process.env, KEYCLOAK_URL: KEYCLOAK } }, (error, stdout, stderr) => {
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

describe('studio end to end: tests from Bitbucket (24.3c)', { timeout: 600_000 }, () => {
  before(async () => {
    users = await keycloakUsers();
    const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();

    bb = await startFakeBitbucket();
    standIns = await startStandIns({ gatewayToken: GATEWAY_TOKEN });
    bb.addRepository(FULL, { 'README.md': '# Payments tests\n', 'flows/smoke/ping.flow.yaml': flow('payments.ping', 'Ping') });
    service = createServer((_req, res) => res.end('ok'));
    await new Promise((r) => service.listen(0, '127.0.0.1', r));
    target = `http://127.0.0.1:${service.address().port}`;
    root = mkdtempSync(join(tmpdir(), 'cw-e2e-bb-'));
    mkdirSync(join(root, 'flows', 'payments'), { recursive: true });
    writeFileSync(join(root, 'flows', 'payments', 'local.flow.yaml'), flow('payments.local', 'Local folder test'));
    const tokenFile = join(root, 'bitbucket_token');
    writeFileSync(tokenFile, bb.token);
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
        CW_BITBUCKET_TOKEN_FILE: tokenFile,
        CW_BITBUCKET_URL: bb.gitUrl,
        CW_BITBUCKET_API_URL: bb.apiUrl,
        CW_BITBUCKET_WEBHOOK_SECRET: WEBHOOK_SECRET,
        CW_GIT_SYNC_SECONDS: '0',
        CW_STUDIO_URL: STUDIO,
        CW_RUN_EXECUTOR: 'in-process',
        CW_BOOTSTRAP_TOKEN: BOOT,
        CW_GATEWAY_URL: standIns.url,
        CW_GATEWAY_TOKEN: GATEWAY_TOKEN,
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
    await bb?.close();
    await standIns?.close();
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

  it('links a Bitbucket repository, pulls, runs, saves as a pull request, checks it and unlinks', async () => {
    const { ctx, page: a } = await signIn('admin');
    const settings = `${STUDIO}/projects/payments/settings`;

    // GitHub is not set up on this server: choosing it is refused next to the host field, and what was typed is kept.
    await a.goto(settings);
    await a.fill('#repository', `https://bitbucket.org/${FULL}/src/main/flows`);
    await a.fill('#path', 'flows');
    await a.click('button:has-text("Link repository")');
    await a.waitForSelector('#provider-err');
    assert.match(await a.textContent('#provider-err'), /GitHub/);

    // Link it on Bitbucket: the workspace and repository come from the pasted address.
    await a.selectOption('#provider', 'bitbucket');
    await a.click('button:has-text("Link repository")');
    await a.waitForSelector('.notice:has-text("Linked the repository. The tests now come from Bitbucket.")', { timeout: 60_000 });
    assert.match(await a.textContent('#repo-h'), /Tests from Bitbucket/);
    assert.match(await a.textContent('section[aria-labelledby="repo-h"]'), /acme\/payments-tests\/flows/);
    await shot(a, 'bb-1-linked');

    // The tests page lists the repository's tests and says where they come from.
    await a.goto(`${STUDIO}/projects/payments/tests`);
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), /The flows in acme\/payments-tests\/flows on Bitbucket, branch main, commit [0-9a-f]{7}/);
    assert.equal(await a.locator('a:text-is("Ping")').count(), 1);
    assert.match(await a.textContent('main'), /takes its tests from Bitbucket\. Saving a change opens a pull request/);

    // A new commit on Bitbucket shows after "Pull now".
    const second = bb.commit(FULL, { 'flows/smoke/status.flow.yaml': flow('payments.status', 'Status page') });
    await a.click('button:has-text("Pull now")');
    await a.waitForSelector('.notice:has-text("Pulled the repository")', { timeout: 60_000 });
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), new RegExp(`commit ${second.slice(0, 7)}`));

    // Run the new test; the run uses that commit's file.
    await a.click('a:text-is("Status page")');
    await a.waitForSelector('.outline');
    const testPage = a.url();
    await a.selectOption('#run-env', 'staging');
    await a.click('.runform button:has-text("Run this test")');
    await a.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await a.waitForSelector('.summary .pill:has-text("Passed"), .summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 90_000 });
    assert.equal(await a.locator('.summary .pill').first().textContent(), 'Passed', await a.textContent('main'));

    // Change the test in the editor: the save opens a pull request into main, labelled on its description's last line.
    await a.goto(testPage);
    await a.click('a.btn:has-text("Edit in plain English")');
    await a.waitForSelector('#flow-name');
    await a.fill('#flow-name', 'Status page check');
    await a.click('button:has-text("Save changes")');
    await a.waitForSelector('.editor > .notice, .editor > .problem', { timeout: 60_000 });
    assert.match(await a.textContent('.editor > div[role]'), /Opened pull request #1/, `stand-in Bitbucket calls: ${bb.calls.slice(-12).join(', ')}`);
    assert.equal(await a.locator('.notice a:has-text("Open pull request #1 on Bitbucket")').count(), 1);
    const [first] = bb.pullRequests(FULL);
    assert.deepEqual({ target: first.target, labels: bb.labels(FULL, 1) }, { target: 'main', labels: ['chainwright'] });
    assert.match(bb.fileAt(FULL, first.source, 'flows/smoke/status.flow.yaml'), /^flow: Status page check$/m);
    assert.match(bb.fileAt(FULL, 'main', 'flows/smoke/status.flow.yaml'), /^flow: Status page$/m);
    await shot(a, 'bb-2-pull-request');

    // Reopening continues from the open pull request; the next save adds a commit to it.
    await a.reload();
    await a.waitForSelector('#flow-name');
    assert.equal(await a.inputValue('#flow-name'), 'Status page check');
    await a.fill('#flow-name', 'Status page answers');
    await a.click('button:has-text("Save changes")');
    await a.waitForSelector('.notice:has-text("to pull request #1")', { timeout: 60_000 });
    assert.equal(bb.pullRequests(FULL).length, 1);

    // Pull request checks: smoke with staging.
    await a.goto(settings);
    assert.match(await a.textContent('section[aria-labelledby="checks-h"]'), /Pull request checks.*Off: pull requests into main run no tests.*repository's webhook/s);
    await a.fill('#checks-paths', 'smoke');
    await a.selectOption('#checks-env', 'staging');
    await a.click('button:has-text("Run these tests on pull requests into main")');
    await a.waitForSelector('.notice:has-text("Saved the pull request checks")', { timeout: 60_000 });

    // Bitbucket sends the signed webhook for pull request #1, naming its commit by the short hash.
    const sha = bb.head(FULL, first.source);
    const raw = JSON.stringify(bb.pullRequestEvent(FULL, 1, 'pullrequest:updated', { shortHash: true }));
    const hook = await fetch(`${API}/v1/webhooks/bitbucket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-event-key': 'pullrequest:updated', 'x-request-uuid': 'e2e-bb-1', 'x-hub-signature': signWebhook(BITBUCKET_WEBHOOK, WEBHOOK_SECRET, raw) },
      body: raw,
    });
    assert.equal(hook.status, 202, await hook.text());
    let statuses = [];
    for (const until = Date.now() + 90_000; Date.now() < until; await new Promise((r) => setTimeout(r, 250))) {
      statuses = bb.statuses(FULL, sha);
      if (statuses.length >= 2) break;
    }
    assert.deepEqual(statuses.map((s) => s.state), ['INPROGRESS', 'SUCCESSFUL'], JSON.stringify(statuses));
    assert.equal(statuses[1].key, 'chainwright/payments');
    assert.equal(statuses[1].description, 'All 2 tests passed.', 'smoke holds Ping and Status page');
    assert.match(statuses[1].url, new RegExp(`^${STUDIO}/projects/payments/runs/[0-9a-f-]{36}$`));

    // The status links to the run, which names the pull request that started it.
    await a.goto(statuses[1].url);
    await a.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 60_000 });
    assert.match(await a.textContent('main'), /Pull request #1 by chainwright-bot/);
    assert.equal(await a.locator(`a[href="https://bitbucket.example/${FULL}/pull-requests/1"]`).count(), 1, 'the run links to the pull request');
    assert.match(await a.textContent('main'), new RegExp(`commit ${sha.slice(0, 7)}`));
    await shot(a, 'bb-3-pull-request-run');

    // Unlink: back to the project folder.
    await a.goto(settings);
    await a.click('summary:has-text("Unlink the repository")');
    await a.click('button:has-text("Yes, unlink it")');
    await a.waitForSelector('.notice:has-text("Unlinked the repository")');
    await a.goto(`${STUDIO}/projects/payments/tests`);
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), /The flows in payments/);
    await ctx.close();

    assert.deepEqual(pageErrors, []);
  });
});
