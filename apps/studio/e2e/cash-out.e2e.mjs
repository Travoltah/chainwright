/**
 * The studio's end-to-end test (build plan 4.7, the M4 done-when): a business tester signs in with Keycloak,
 * creates an agent cash-out test in plain English, has the AI Author write its steps (answering its question),
 * runs it, reads the run and its evidence, and finds it on the dashboard, all without touching YAML.
 *
 * It starts the API and the studio itself, against Postgres, Keycloak and the stand-ins in stand-ins.mjs.
 * Run it after `npm run build` and `npm run build -w @chainwright/studio` with:
 *
 *   npm run test:e2e
 *
 * Needs Postgres (CW_TEST_PG_HOST, CW_TEST_PG_PORT, CW_TEST_PG_USER, CW_TEST_PG_PASSWORD) and Keycloak with the
 * chainwright realm on http://localhost:8080 (KEYCLOAK_ADMIN_PASSWORD), and ports 3000 and 3001 free: the realm
 * sends sign-ins back to http://localhost:3001. Set CW_E2E_SCREENSHOTS to a folder to keep screenshots of each stage.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startStandIns } from './stand-ins.mjs';

const repo = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(repo, 'packages/engine/package.json'));
const { chromium } = require('playwright-core');
const pg = createRequire(join(repo, 'apps/api/package.json'))('pg');

const STUDIO = 'http://localhost:3001';
const API = 'http://127.0.0.1:3000';
const KEYCLOAK = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const BOOT = randomBytes(24).toString('hex');
const GATEWAY_TOKEN = randomBytes(16).toString('hex');
const H = { authorization: `Bearer ${BOOT}`, 'content-type': 'application/json' };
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
let standIns;
let browser;
let users;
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

/** Creates (or resets) the Keycloak test users and returns their passwords by role. */
function keycloakUsers() {
  return new Promise((done, fail) => {
    execFile(process.execPath, [join(repo, 'scripts/keycloak-dev-users.mjs'), 'author', 'viewer'], { cwd: repo, env: { ...process.env, KEYCLOAK_URL: KEYCLOAK } }, (error, stdout, stderr) => {
      if (error) return fail(new Error(`Could not create the Keycloak test users: ${stderr || error.message}`));
      const rows = stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p[0]?.startsWith('dev-'));
      done(Object.fromEntries(rows.map(([username, password, role]) => [role, { username, password }])));
    });
  });
}

async function signIn(role, viewport = { width: 1366, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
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

describe('studio end to end: a cash-out test without YAML (M4 done-when)', { timeout: 600_000 }, () => {
  before(async () => {
    users = await keycloakUsers();
    const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();

    standIns = await startStandIns({ gatewayToken: GATEWAY_TOKEN });
    root = mkdtempSync(join(tmpdir(), 'cw-e2e-'));
    mkdirSync(join(root, 'flows'));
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
        CW_FLOWS_ROOT: root,
        CW_BOOTSTRAP_TOKEN: BOOT,
        CW_OIDC_ISSUER: `${KEYCLOAK}/realms/chainwright`,
        CW_GATEWAY_URL: standIns.url,
        CW_GATEWAY_TOKEN: GATEWAY_TOKEN,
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

    // An admin's setup: the project and its staging environment (the tester does everything after this).
    const call = async (method, path, body) => {
      const res = await fetch(`${API}${path}`, { method, headers: H, body: JSON.stringify(body) });
      assert.ok(res.ok, `${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    };
    await call('POST', '/v1/projects', { slug: 'payments', name: 'Payments', flowsPath: 'flows' });
    await call('PUT', '/v1/projects/payments/environments/staging', { env: { coreApi: standIns.url }, web: { baseUrl: standIns.url } });
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    for (const child of children) child.kill();
    await standIns?.close();
    if (root) rmSync(root, { recursive: true, force: true });
    try {
      const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
      await admin.connect();
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
    } catch {
      // The database is throwaway; a CI machine is thrown away too.
    }
  });

  it('creates, runs and reads a cash-out test in plain English, then finds it on the dashboard', async () => {
    const { ctx, page: t } = await signIn('author');

    // Create the test in plain English.
    await t.goto(`${STUDIO}/projects/payments/tests`);
    await t.click('a.btn:has-text("New test")');
    await t.waitForURL(/\/editor$/);
    await t.fill('#flow-name', 'Agent cash-out');
    await t.fill('#flow-tags', 'payments, smoke');
    const sentence = (n) => t.locator('textarea.sentence').nth(n);
    await sentence(0).fill('Withdraw 500 KES for customer 254700000001 at agent 40211 through the core API and note the transaction id');
    await t.click('button:text-is("Add a step")');
    await sentence(1).fill('Check in the core API that the transaction is Completed for 500');
    await t.click('button:text-is("Add a step")');
    await sentence(2).fill('In the agent portal, check the transaction shows as Completed');
    await t.locator('select[id^="ch-"]').nth(2).selectOption('web');

    // The Author writes the steps and asks which portal page; the tester answers in the studio.
    await t.click('button:has-text("Ask the Author to write the steps")');
    await t.waitForSelector('.question');
    await t.waitForSelector('.busy', { state: 'detached', timeout: 60_000 });
    assert.match(await t.textContent('.question'), /Which page of the agent portal/);
    await t.locator('.question input').fill('The transaction page');
    await t.click('.question button');
    await t.waitForSelector('.question', { state: 'detached', timeout: 60_000 });
    await t.waitForSelector('.busy', { state: 'detached', timeout: 60_000 });
    const pills = await t.locator('.sentmeta .pill').allTextContents();
    assert.equal(pills.length, 3);
    assert.ok(pills.every((p) => p.startsWith('Written')), pills.join(' | '));
    assert.match(await sentence(2).inputValue(), /The transaction page/, 'the answer is added to the sentence');

    await shot(t, '1-written');
    await t.click('button:has-text("Save test")');
    await t.waitForSelector('.notice:has-text("Saved")', { timeout: 30_000 });
    const saved = readFileSync(join(root, 'flows', 'agent-cash-out.flow.yaml'), 'utf8');
    assert.match(saved, /intent: Withdraw 500 KES/);
    assert.match(saved, /channel: web/);
    const source = await (await fetch(`${API}/v1/projects/payments/flows/source?file=agent-cash-out.flow.yaml`, { headers: H })).json();
    assert.deepEqual(source.issues ?? [], [], 'the saved file is a valid flow');

    // Run it in staging and read the result.
    await t.click('a:has-text("View the test")');
    await t.waitForSelector('.outline');
    await t.selectOption('#run-env', 'staging');
    await t.click('.runform button:has-text("Run this test")');
    await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await t.waitForSelector('.summary .pill:has-text("Passed"), .summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 90_000 });
    const runUrl = t.url();
    const result = await t.locator('.summary .pill').first().textContent();
    assert.equal(result, 'Passed', await t.textContent('main'));
    assert.equal(await t.locator('.tl li').count(), 3);
    await t.locator('.tl li button').nth(1).click();
    await t.waitForSelector('figure.evidence');
    await shot(t, '2-run');
    assert.match(await t.textContent('section[aria-label="Evidence"]'), /Completed/, 'the response is shown as evidence');

    // Something breaks: the next cash-out stays Pending. A scheduled or CI run finds it.
    standIns.state.failNext = true;
    const failed = await (await fetch(`${API}/v1/projects/payments/runs`, { method: 'POST', headers: H, body: JSON.stringify({ paths: ['agent-cash-out.flow.yaml'], environment: 'staging', wait: true }) })).json();
    assert.equal(failed.status, 'failed');

    // The dashboard: recent runs, pass rate by business process, failing flows.
    await t.click('nav a:text-is("Dashboard")');
    await t.waitForSelector('h1:text-is("Dashboard")');
    await shot(t, '3-dashboard');
    const stats = await t.textContent('.stats');
    assert.match(stats, /Runs\s*2/);
    assert.match(stats, /Failing now\s*1/);
    const failing = t.locator('ul.failing li');
    assert.equal(await failing.count(), 1);
    assert.match(await failing.textContent(), /Agent cash-out/);
    assert.match(await failing.textContent(), /body\.status/, 'the failed check is named');
    const row = t.locator('table[aria-label="Pass rate by business process"] tr', { hasText: 'Agent cash-out' });
    assert.match(await row.textContent(), /50%\s*1 of 2/);
    assert.equal(await row.locator('.strip a').count(), 2);
    assert.equal(await t.locator('table[aria-label="Recent runs"] tbody tr').count(), 2);
    await t.locator('table[aria-label="Recent runs"] tbody tr').nth(1).locator('a').first().click();
    await t.waitForURL(runUrl);
    await ctx.close();

    // A viewer reads the same dashboard on a phone.
    const { ctx: vctx, page: v } = await signIn('viewer', { width: 390, height: 844 });
    await v.goto(`${STUDIO}/projects/payments`);
    await v.waitForSelector('ul.failing li');
    await shot(v, '4-dashboard-phone');
    assert.ok(!(await v.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'no sideways scrolling on a phone');
    await vctx.close();

    assert.ok(standIns.state.authorCalls >= 4, 'every step went through the gateway');
    assert.deepEqual(pageErrors, []);
  });
});
