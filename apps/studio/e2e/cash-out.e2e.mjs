/**
 * The studio's end-to-end test (build plan 4.7, the M4 done-when): a business tester signs in with Keycloak,
 * creates an agent cash-out test in plain English, has the AI Author write its steps (answering its question),
 * runs it, reads the run and its evidence, and finds it on the dashboard, all without touching YAML. Then (build plan
 * 11.5) an Author creates a pool of agent accounts and sees the lease a running test holds, and (11.5b) runs a test
 * with generated values again with the same seed, and (12.3e) runs a test whose button was renamed with "Use the
 * likely element", seeing the step marked healed, and (12.4c) accepts the fix a run proposed from the review queue,
 * after (12.5c) the run page says the test needs updating, and (13.3) makes a test from a template and runs it, and
 * (19.4b) runs a mobile test against a stand-in Appium server and sees its actions and screenshots on the run page, and
 * (20.3b) runs a load test with k6 and reads its numbers, thresholds and charts on the run page, and (21.3) finds a
 * test whose results keep changing back among the flaky tests on the Trends page, and opens one of its runs.
 *
 * It starts the API and the studio itself, against Postgres, Keycloak and the stand-ins in stand-ins.mjs.
 * Run it after `npm run build` and `npm run build -w @chainwright/studio` with:
 *
 *   npm run test:e2e
 *
 * The load test needs k6 on the PATH (CI installs it); without it, and outside CI, that test is skipped. The trends
 * test needs ClickHouse (CW_TEST_CH_HOST, _PORT, _USER, _PASSWORD); without it, and outside CI, it is skipped too.
 * Needs Postgres (CW_TEST_PG_HOST, CW_TEST_PG_PORT, CW_TEST_PG_USER, CW_TEST_PG_PASSWORD) and Keycloak with the
 * chainwright realm on http://localhost:8080 (KEYCLOAK_ADMIN_PASSWORD), and ports 3000 and 3001 free: the realm
 * sends sign-ins back to http://localhost:3001. Set CW_E2E_SCREENSHOTS to a folder to keep screenshots of each stage.
 * With CW_TEST_S3_ENDPOINT, CW_TEST_S3_ACCESS_KEY and CW_TEST_S3_SECRET_KEY (CI sets them), the API keeps evidence
 * files there, so run pages show screenshots.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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
/** ClickHouse for trends (21.3), when CW_TEST_CH_HOST is set (CI sets it): a database of its own, dropped after. */
const clickhouse = process.env.CW_TEST_CH_HOST
  ? {
      host: process.env.CW_TEST_CH_HOST,
      port: process.env.CW_TEST_CH_PORT ?? '8123',
      user: process.env.CW_TEST_CH_USER ?? 'default',
      password: process.env.CW_TEST_CH_PASSWORD ?? '',
      database: `cw_e2e_trends_${randomBytes(4).toString('hex')}`,
    }
  : undefined;
/** Runs a ClickHouse statement in its default database. */
const clickhouseCommand = async (statement) => {
  const res = await fetch(`http://${clickhouse.host}:${clickhouse.port}/`, { method: 'POST', headers: { 'X-ClickHouse-User': clickhouse.user, 'X-ClickHouse-Key': clickhouse.password }, body: statement });
  assert.ok(res.ok, `ClickHouse: ${statement}: HTTP ${res.status} ${await res.text()}`);
};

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
    execFile(process.execPath, [join(repo, 'scripts/keycloak-dev-users.mjs'), 'author', 'viewer', 'admin'], { cwd: repo, env: { ...process.env, KEYCLOAK_URL: KEYCLOAK } }, (error, stdout, stderr) => {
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
    if (clickhouse) await clickhouseCommand(`CREATE DATABASE ${clickhouse.database}`);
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
        ...(clickhouse
          ? {
              CW_CLICKHOUSE_HOST: clickhouse.host,
              CW_CLICKHOUSE_PORT: clickhouse.port,
              CW_CLICKHOUSE_USER: clickhouse.user,
              CW_CLICKHOUSE_PASSWORD: clickhouse.password,
              CW_CLICKHOUSE_DATABASE: clickhouse.database,
            }
          : {}),
        ...(process.env.CW_TEST_S3_ENDPOINT
          ? {
              CW_ARTIFACTS_ENDPOINT: process.env.CW_TEST_S3_ENDPOINT,
              CW_ARTIFACTS_ACCESS_KEY: process.env.CW_TEST_S3_ACCESS_KEY ?? '',
              CW_ARTIFACTS_SECRET_KEY: process.env.CW_TEST_S3_SECRET_KEY ?? '',
              CW_ARTIFACTS_BUCKET: 'chainwright-e2e-evidence',
            }
          : {}),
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
    if (clickhouse) await clickhouseCommand(`DROP DATABASE IF EXISTS ${clickhouse.database}`).catch(() => undefined);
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

  it('creates a pool and sees the lease a running test holds (build plan 11.5)', async () => {
    const { ctx, page: t } = await signIn('author');
    await t.goto(`${STUDIO}/projects/payments`);
    await t.click('nav a:text-is("Test data")');
    await t.waitForSelector('h1:text-is("Test data")');
    await t.click('a.btn:has-text("New data set")');
    await t.waitForURL(/\/data\/new$/);
    await t.fill('#ds-name', 'agents');
    await t.fill('#ds-content', '_key,_label,till\nA7,Agent 7,40211');
    await t.click('button:has-text("Create data set")');
    await t.waitForURL(/\/data\/agents\?saved=created$/);
    assert.match(await t.textContent('table[aria-label="Rows"]'), /Agent 7\s*40211/);
    assert.match(await t.textContent('section[aria-labelledby="leases-h"]'), /No run holds a row of agents now/);

    // A test that signs in as whichever agent of the pool is free; the stand-in holds the sign-in until we let it go.
    writeFileSync(
      join(root, 'flows', 'agent-login.flow.yaml'),
      [
        'flow: Agent login',
        'id: payments.agent-login',
        'data: { pool: agents }',
        'steps:',
        '  - id: login',
        '    channel: api',
        '    timeout: 2m',
        '    request: { url: "${env.coreApi}/agent-login/${data._key}" }',
        '    assert: { status: 200, body.signedIn: true }',
        '',
      ].join('\n'),
    );
    const res = await fetch(`${API}/v1/projects/payments/runs`, { method: 'POST', headers: H, body: JSON.stringify({ paths: ['agent-login.flow.yaml'], environment: 'staging' }) });
    assert.equal(res.status, 202, await res.clone().text());
    const run = await res.json();
    await waitFor('The agent sign-in', async () => standIns.state.held.length > 0, 60);

    await t.reload();
    const lease = t.locator('table[aria-label="Leases"] tbody tr');
    assert.equal(await lease.count(), 1);
    const held = await lease.textContent();
    assert.match(held, /Agent 7\s*A7/);
    assert.match(held, new RegExp(`run ${run.id.slice(0, 8)}`));
    assert.match(held, /agent-login\.flow\.yaml/);
    assert.match(held, /Held/);
    await shot(t, '5-pool-lease');
    await lease.locator('a:has-text("run ")').click();
    await t.waitForURL(new RegExp(`/runs/${run.id}$`));
    await t.goBack();

    // The run is stuck (as far as the tester knows): release its row by hand.
    await t.locator('table[aria-label="Leases"] summary:has-text("Release")').click();
    await t.click('button:has-text("Yes, release Agent 7")');
    await t.waitForSelector('.notice:has-text("Released Agent 7")');
    assert.equal(await t.locator('table[aria-label="Leases"]').count(), 0);
    await t.click('nav a:text-is("Test data")');
    assert.match(await t.textContent('table[aria-label="Data sets"]'), /agents\s*1\s*_key, _label, till\s*–/);

    // The run itself goes on and passes on the row it leased.
    standIns.state.letGo();
    let done;
    for (let i = 0; i < 120 && !['passed', 'failed', 'error', 'cancelled'].includes(done?.status); i++) {
      await new Promise((r) => setTimeout(r, 500));
      done = await (await fetch(`${API}/v1/runs/${run.id}`, { headers: H })).json();
    }
    assert.equal(done.status, 'passed', JSON.stringify(done.summary));
    assert.deepEqual(done.summary.flows[0].rows, [{ row: 1, label: 'Agent 7', status: 'passed', lease: { pool: 'agents', key: 'A7' } }]);
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it('runs a test with generated values again with the same values (build plan 11.5b)', async () => {
    writeFileSync(
      join(root, 'flows', 'new-customer.flow.yaml'),
      ['flow: New customer', 'id: payments.new-customer', 'steps:', '  - id: register', '    channel: api', '    request: { url: "${env.coreApi}/echo/${gen.digits(6)}" }', '    assert: { status: 200 }', ''].join('\n'),
    );
    const { ctx, page: t } = await signIn('author');
    await t.goto(`${STUDIO}/projects/payments/tests/new-customer.flow.yaml`);
    await t.waitForSelector('.outline');
    await t.selectOption('#run-env', 'staging');
    await t.click('.runform button:has-text("Run this test")');
    await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    const first = t.url();
    await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });
    const seed = (await t.textContent('[data-testid="seed"]')).trim();
    assert.match(seed, /^[A-Za-z0-9_-]+$/);

    await t.click('button:has-text("Run again with the same values")');
    await t.waitForURL(/\/runs\/[0-9a-f-]{36}\?rerunOf=/);
    assert.notEqual(t.url().split('?')[0], first, 'a new run');
    assert.match(await t.textContent('.notice'), /Started again with the same tests, environment and seed/);
    await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });
    assert.equal((await t.textContent('[data-testid="seed"]')).trim(), seed, 'both runs show the same seed');
    await shot(t, '6-run-again');
    assert.equal(standIns.state.echoed.length, 2);
    assert.match(standIns.state.echoed[0], /^\d{6}$/);
    assert.equal(standIns.state.echoed[1], standIns.state.echoed[0], 'the rerun sent the same generated value');
    await t.locator('.notice a').click();
    await t.waitForURL(first);
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it('runs a test whose button was renamed with "Use the likely element" and sees the step healed (build plan 12.3e)', async () => {
    writeFileSync(
      join(root, 'flows', 'agent-sign-in.flow.yaml'),
      [
        'flow: Agent sign-in',
        'id: payments.agent-sign-in',
        'steps:',
        '  - id: sign_in',
        '    channel: web',
        '    actions:',
        '      - goto: /sign-in',
        '      - fill: { target: { label: Agent ID }, value: "40211" }',
        '      - click: { role: button, name: Log in }',
        '      - expect: { target: { text: Signed in }, visible: true }',
        '',
      ].join('\n'),
    );
    const { ctx, page: t } = await signIn('author');
    const runIt = async (heal) => {
      await t.goto(`${STUDIO}/projects/payments/tests/agent-sign-in.flow.yaml`);
      await t.waitForSelector('.outline');
      await t.selectOption('#run-env', 'staging');
      await t.selectOption('#run-heal', heal);
      await t.click('.runform button:has-text("Run this test")');
      await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    };
    // A passing run remembers the button.
    await runIt('');
    await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });

    standIns.state.signInButton = 'Sign in';
    try {
      await runIt('use');
      await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });
      assert.match(await t.textContent('.summary'), /1 passed \(1 healed\)/);
      assert.match(await t.textContent('.summary'), /Missing elements: use the likely element/);
      await t.waitForSelector('.tl .pill:has-text("Healed")');
      await t.click('.tl button:has-text("sign_in")');
      const healed = await t.textContent('[data-testid="healed"]');
      assert.match(healed, /Action 3: button "Log in" was missing, so the run used button "Sign in" instead \(match 0\.\d+\)/);
      await shot(t, '7-healed-step');
    } finally {
      standIns.state.signInButton = 'Log in';
    }
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it('accepts a proposed fix from the review queue, and the next run passes (build plan 12.4c)', async () => {
    const file = join(root, 'flows', 'agent-sign-in.flow.yaml');
    const original = readFileSync(file, 'utf8');
    const { ctx, page: t } = await signIn('author');
    const runIt = async () => {
      await t.goto(`${STUDIO}/projects/payments/tests/agent-sign-in.flow.yaml`);
      await t.waitForSelector('.outline');
      await t.selectOption('#run-env', 'staging');
      await t.click('.runform button:has-text("Run this test")');
      await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    };
    standIns.state.signInButton = 'Sign in';
    try {
      // Without heal: use, the run fails and suggests the fix; the step links to it in the queue.
      await runIt();
      await t.waitForSelector('.summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 90_000 });
      await t.click('.tl button:has-text("sign_in")');
      assert.match(await t.textContent('[data-testid="likely-fix"]'), /Action 3: button "Log in" was missing; it is most likely button "Sign in" now \(match \d+%\)/);
      // Triage comes a few seconds later, and the page shows it without a reload (12.5c).
      const triage = t.locator('.stack.wide [data-testid="triage"]');
      await triage.waitFor({ timeout: 30_000 });
      assert.match(await triage.textContent(), /Test needs updating\s*90% sure, by a rule/);
      assert.match(await triage.textContent(), /Next step: Review the proposed fix/);
      await shot(t, '8a-triage');
      await t.click('[data-testid="likely-fix"] a:has-text("Review the proposed fix")');
      await t.waitForURL(/\/projects\/payments\/fixes\?status=all#fix-[0-9a-f-]{36}$/);
      const card = t.locator('[data-testid="proposal"]', { hasText: 'Action 3 of sign_in: button "Log in" becomes button "Sign in".' });
      await card.waitFor();
      assert.match(await card.textContent(), /Waiting for review/);
      assert.match(await card.textContent(), /Before/);
      await shot(t, '8-proposed-fix');

      await card.locator('button:has-text("Accept fix")').click();
      await t.waitForURL(/\/fixes\?accepted=/);
      assert.match(await t.textContent('.notice[role="status"]'), /Accepted: agent-sign-in\.flow\.yaml now uses button "Sign in"\. The next run uses it\./);
      assert.equal(readFileSync(file, 'utf8'), original.replace('{ role: button, name: Log in }', '{ role: button, name: Sign in }'), 'only that target changed');

      await runIt();
      await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });
      assert.doesNotMatch(await t.textContent('.summary'), /healed/);
    } finally {
      standIns.state.signInButton = 'Log in';
      writeFileSync(file, original);
    }
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it('approves a changed screenshot from the Screenshots page, and the run view links to its review (build plan 16.1c)', async () => {
    writeFileSync(
      join(root, 'flows', 'sign-in-look.flow.yaml'),
      [
        'flow: Sign-in page look',
        'id: payments.sign-in-look',
        'steps:',
        '  - id: look',
        '    channel: web',
        '    actions:',
        '      - goto: /sign-in',
        '      - expect: { screenshot: sign-in, target: { role: form, name: Agent login } }',
        '',
      ].join('\n'),
    );
    const { ctx, page: t } = await signIn('author');
    const runIt = async () => {
      await t.goto(`${STUDIO}/projects/payments/tests/sign-in-look.flow.yaml`);
      await t.waitForSelector('.outline');
      await t.selectOption('#run-env', 'staging');
      await t.click('.runform button:has-text("Run this test")');
      await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    };
    const failed = '.summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")';
    const approveFromStep = async (line) => {
      await t.click('.tl button:has-text("look")');
      assert.match(await t.textContent('[data-testid="visual-check"]'), line);
      await t.click('[data-testid="visual-check"] a:has-text("Review the screenshot")');
      await t.waitForURL(/\/projects\/payments\/screenshots\?status=all#review-[0-9a-f-]{36}$/);
      const card = t.locator('[data-testid="screenshot-review"]', { hasText: 'sign-in-look.flow.yaml' });
      await card.waitFor();
      assert.match(await card.textContent(), /Waiting for review/);
      return card;
    };

    // The first run has no baseline: it fails, and approving its screenshot makes the baseline.
    await runIt();
    await t.waitForSelector(failed, { timeout: 90_000 });
    let card = await approveFromStep(/Screenshot "sign-in" has no baseline yet\./);
    await card.locator('button:has-text("Approve as the baseline")').click();
    await t.waitForURL(/\/screenshots\?approved=/);
    await runIt();
    await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });

    // The page changes: the run fails with the three pictures waiting, and the reviewer approves the new look.
    standIns.state.signInButton = 'Sign in now';
    try {
      await runIt();
      await t.waitForSelector(failed, { timeout: 90_000 });
      card = await approveFromStep(/Screenshot "sign-in" changed: [\d.]+% of pixels differ\./);
      assert.match(await card.textContent(), /Baseline.*Now.*Difference/s);
      assert.equal(await card.locator('img').count(), 3);
      await shot(t, '9-screenshot-review');
      await card.locator('button:has-text("Approve as the baseline")').click();
      await t.waitForURL(/\/screenshots\?approved=/);
      assert.match(await t.textContent('.notice[role="status"]'), /Approved: the screenshot "sign-in" of sign-in-look\.flow\.yaml is the baseline now\./);
      await runIt();
      await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });
    } finally {
      standIns.state.signInButton = 'Log in';
    }
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it('records two actions in the API browser and saves them as a new test (build plan 17.2b)', async () => {
    const { ctx, page: t } = await signIn('author');
    await t.goto(`${STUDIO}/projects/payments/tests`);
    await t.click('a:has-text("Record a test")');
    await t.waitForURL(/\/projects\/payments\/record$/);
    await t.selectOption('#record-env', 'staging');
    await t.fill('#record-url', '/record-me');
    await t.click('button:has-text("Start recording")');
    await t.waitForURL(/\/projects\/payments\/record\/[0-9a-f-]{36}$/);
    const picture = t.locator('[data-testid="recording-screen"] img');
    await picture.waitFor({ timeout: 60_000 });
    await t.waitForSelector('[data-testid="recording-status"]:has-text("Recording")');

    // The picture is scaled to fit; a click at a page point lands at that point scaled down.
    const at = async (x, y) => {
      const box = await picture.boundingBox();
      await picture.click({ position: { x: (x * box.width) / 1280, y: (y * box.height) / 800 } });
    };
    await at(200, 32);
    await t.keyboard.type('Call the bank');
    await t.waitForFunction(() => document.querySelector('[data-testid="recorded-lines"]')?.textContent?.includes('value: Call the bank'), undefined, { timeout: 30_000 });
    await at(100, 90);
    await t.waitForFunction(() => document.querySelector('[data-testid="recorded-lines"]')?.textContent?.includes('name: Save note'), undefined, { timeout: 30_000 });
    assert.equal(
      await t.textContent('[data-testid="recorded-lines"]'),
      ['- goto: /record-me', '- fill: { target: { label: Note }, value: Call the bank }', '- click: { role: button, name: Save note }'].join('\n'),
    );
    await shot(t, '10-recording');

    await t.fill('#record-file', 'recorded-note');
    await t.click('button:has-text("Finish and save")');
    await t.waitForURL(/\/projects\/payments\/tests\/recorded-note\.flow\.yaml\?recorded=1$/);
    assert.match(await t.textContent('.notice[role="status"]'), /Recorded and saved\./);
    const saved = readFileSync(join(root, 'flows', 'recorded-note.flow.yaml'), 'utf8');
    assert.match(saved, /- fill: \{ target: \{ label: Note \}, value: Call the bank \}\n\s+- click: \{ role: button, name: Save note \}/);
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it('runs a mobile test and sees its actions and screenshots on the run page (build plan 19.4b)', async () => {
    const { agentApp, startAppiumStandIn } = await import(pathToFileURL(join(repo, 'packages/engine/dist/testing.js')).href);
    const appium = await startAppiumStandIn(agentApp());
    try {
      const res = await fetch(`${API}/v1/projects/payments/environments/devices`, {
        method: 'PUT',
        headers: H,
        body: JSON.stringify({ mobile: { server: appium.url, appPackage: 'com.demo.agent', appActivity: '.MainActivity', actionTimeout: '5s' } }),
      });
      assert.ok(res.ok, `PUT environments/devices: HTTP ${res.status} ${await res.text()}`);
      writeFileSync(
        join(root, 'flows', 'agent-app.flow.yaml'),
        [
          'flow: Agent app balance',
          'id: payments.agent-app',
          'steps:',
          '  - id: sign_in',
          '    channel: mobile',
          '    actions:',
          '      - launch',
          '      - fill: { target: { placeholder: Agent ID }, value: A-204 }',
          '      - fill: { target: { testId: pin }, value: "4321" }',
          '      - tap: { role: button, name: Log in }',
          '  - id: balance',
          '    channel: mobile',
          '    actions:',
          '      - expect: { target: { label: Balance }, contains: "12,500" }',
          '',
        ].join('\n'),
      );
      const { ctx, page: t } = await signIn('author');
      await t.goto(`${STUDIO}/projects/payments/tests/agent-app.flow.yaml`);
      await t.waitForSelector('.outline');
      await t.selectOption('#run-env', 'devices');
      await t.click('.runform button:has-text("Run this test")');
      await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
      await t.waitForSelector('.summary .pill:has-text("Passed"), .summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 90_000 });
      assert.equal(await t.locator('.summary .pill').first().textContent(), 'Passed', await t.textContent('main'));
      assert.equal(appium.open(), 0, 'the Appium session ended with the run');

      await t.click('.tl button:has-text("sign_in")');
      const actions = t.locator('ol.actions[aria-label="Mobile actions"]');
      await actions.waitFor();
      assert.equal(await actions.locator('li.action-passed').count(), 4);
      assert.match(await actions.textContent(), /tap button "Log in"/);
      const screenshot = t.locator('section[aria-label="Evidence"] img[alt="Screenshot: After the step"]');
      if (process.env.CW_TEST_S3_ENDPOINT) {
        await screenshot.waitFor();
        await t.waitForFunction((img) => img.complete && img.naturalWidth > 0, await screenshot.elementHandle());
      } else {
        assert.match(await t.textContent('section[aria-label="Evidence"]'), /Screenshots are kept only when evidence storage is set up/);
      }
      await shot(t, '10-mobile-run');
      await ctx.close();
      assert.deepEqual(pageErrors, []);
    } finally {
      await appium.close();
    }
  });

  const hasK6 = (() => {
    try {
      execFileSync(process.env.CW_K6 ?? 'k6', ['version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it('runs a load test and reads its numbers, thresholds and charts on the run page (build plan 20.3b)', { skip: !hasK6 && !process.env.CI ? 'k6 is not installed' : false }, async () => {
    const target = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"balance":12500}');
    });
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`${API}/v1/projects/payments/environments/load`, {
        method: 'PUT',
        headers: H,
        body: JSON.stringify({ env: { target: `http://127.0.0.1:${target.address().port}` }, perf: { hosts: ['127.0.0.1'], maxUsers: 5 } }),
      });
      assert.ok(res.ok, `PUT environments/load: HTTP ${res.status} ${await res.text()}`);
      writeFileSync(
        join(root, 'flows', 'balance-load.flow.yaml'),
        [
          'flow: Balance under load',
          'id: payments.balance-load',
          'steps:',
          '  - id: load',
          '    channel: perf',
          '    request: { method: GET, url: "${env.target}/balance" }',
          '    profile:',
          '      users: 3',
          '      duration: 7s',
          '      thresholds: { p95: 2s, errors: 1% }',
          '',
        ].join('\n'),
      );
      const { ctx, page: t } = await signIn('author');
      await t.goto(`${STUDIO}/projects/payments/tests/balance-load.flow.yaml`);
      await t.waitForSelector('.outline');
      await t.selectOption('#run-env', 'load');
      await t.click('.runform button:has-text("Run this test")');
      await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
      await t.waitForSelector('.summary .pill:has-text("Passed"), .summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 120_000 });
      assert.equal(await t.locator('.summary .pill').first().textContent(), 'Passed', await t.textContent('main'));

      const results = t.locator('section[aria-label="Load test results"]');
      await results.waitFor();
      assert.match(await results.locator('p').first().textContent(), /^[\d,]+ requests from 3 users in /);
      assert.match(await results.locator('.stat:has-text("95% within (p95)") b').textContent(), /^[\d.]+ (ms|s)$/);
      const thresholds = results.locator('ol[aria-label="Thresholds"] li');
      assert.deepEqual(await thresholds.evaluateAll((items) => items.map((li) => li.className)), ['action-passed', 'action-passed']);
      assert.match(await thresholds.first().textContent(), /p95 2s: measured [\d.]+ (ms|s)/);
      const latency = results.locator('figure.chart:has-text("Response times") svg');
      assert.match(await latency.getAttribute('aria-label'), /^Response times over \d+ s: p50 from .* to .*; p95 from /);
      assert.ok((await results.locator('table tbody tr').count()) >= 2, 'at least two 5-second slices');
      // hover() scrolls the chart into view first; the charts sit below the fold.
      const box = await latency.boundingBox();
      await latency.hover({ position: { x: box.width * 0.4, y: box.height / 2 } });
      assert.match(await results.locator('.chart-tip').first().textContent(), /\d+ s to \d+ s.*p50.*p95/s);
      await shot(t, '11-load-test-run');
      await ctx.close();
      assert.deepEqual(pageErrors, []);
    } finally {
      await new Promise((r) => target.close(r));
    }
  });

  it('finds a flaky test on the Trends page and opens one of its runs (build plan 21.3)', { skip: !clickhouse && !process.env.CI ? 'set CW_TEST_CH_HOST to run' : false }, async () => {
    assert.ok(clickhouse, 'CI sets CW_TEST_CH_HOST, so the API copies runs to ClickHouse');
    // A balance check that answers 200, 500, 200, 500, 200: its results keep changing back.
    let calls = 0;
    const target = createServer((_req, res) => {
      res.writeHead(calls++ % 2 === 0 ? 200 : 500, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    try {
      const put = await fetch(`${API}/v1/projects/payments/environments/flaky`, { method: 'PUT', headers: H, body: JSON.stringify({ env: { core: `http://127.0.0.1:${target.address().port}` } }) });
      assert.ok(put.ok, `PUT environments/flaky: HTTP ${put.status} ${await put.text()}`);
      writeFileSync(
        join(root, 'flows', 'shaky-balance.flow.yaml'),
        ['flow: Shaky balance', 'id: payments.shaky-balance', 'steps:', '  - id: balance', '    channel: api', '    request: { url: "${env.core}/balance" }', '    assert: { status: 200 }', ''].join('\n'),
      );
      const runs = [];
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${API}/v1/projects/payments/runs`, { method: 'POST', headers: H, body: JSON.stringify({ environment: 'flaky', paths: ['shaky-balance.flow.yaml'], wait: true }) });
        const run = await res.json();
        assert.equal(run.status, i % 2 === 0 ? 'passed' : 'failed', JSON.stringify(run));
        runs.push(run.id);
      }

      const { ctx, page: t } = await signIn('author');
      await t.goto(`${STUDIO}/projects/payments`);
      await t.click('.pagehead a:has-text("Trends")');
      await t.waitForURL(/\/projects\/payments\/trends/);
      // Runs reach ClickHouse a few seconds after they finish, one sweep at a time: look again until the test is
      // listed with all five results (four already make it flaky).
      const flaky = t.locator('ul.flaky li:has-text("shaky-balance.flow.yaml")');
      for (let i = 0; !(await flaky.count()) || !/ of 5 results/.test(await flaky.textContent()); i++) {
        if (i === 30) assert.fail(`the flaky test was not listed with five results: ${await t.textContent('main')}`);
        await new Promise((r) => setTimeout(r, 1_000));
        await t.reload();
      }
      assert.match(await flaky.textContent(), /Changed result and changed back 3 times/);
      assert.match(await flaky.textContent(), /60% of 5 results passed/);
      const marks = flaky.locator('ol.recent a');
      assert.deepEqual(await marks.evaluateAll((links) => links.map((a) => a.textContent)), ['✓', '✗', '✓', '✗', '✓'], 'oldest first');
      assert.match(await t.locator('figure.chart svg').getAttribute('aria-label'), /^Pass rate by day over the last 30 days/);
      await t.click('.filters a:has-text("flaky")');
      await t.waitForURL(/environment=flaky/);
      assert.equal(await t.locator('table[aria-label="Every test"] tbody tr').count(), 1, 'only the flaky environment');
      await shot(t, '12-trends');

      await t.locator('ul.flaky li:has-text("shaky-balance.flow.yaml") ol.recent a').nth(1).click();
      await t.waitForURL(new RegExp(`/runs/${runs[1]}$`));
      await t.waitForSelector('.summary .pill:has-text("Failed")');
      await ctx.close();
      assert.deepEqual(pageErrors, []);
    } finally {
      await new Promise((r) => target.close(r));
    }
  });

  it('makes a test from a template with a form, and runs it (build plan 13.3)', async () => {
    // The team's own template, in the templates folder of the project's flows folder.
    mkdirSync(join(root, 'flows', 'templates'), { recursive: true });
    writeFileSync(
      join(root, 'flows', 'templates', 'echo-check.template.yaml'),
      [
        'template:',
        '  name: echo-check',
        '  title: Echo check',
        '  description: The core API echoes a code back.',
        '  parameters:',
        '    - name: code',
        '      description: The code to send',
        '      example: "1234"',
        '    - name: status',
        '      description: The status the core API answers with',
        '      type: number',
        '      default: 200',
        '',
        'flow: Echo {{code}}',
        'id: payments.echo-check',
        'tags: [smoke]',
        'steps:',
        '  - id: echo',
        '    name: Send {{code}} and get it back',
        '    channel: api',
        '    request: { url: "${env.coreApi}/echo/{{code}}" }',
        '    assert: { status: "{{status}}", body.value: "{{code}}" }',
        '',
      ].join('\n'),
    );
    const { ctx, page: t } = await signIn('author');
    await t.goto(`${STUDIO}/projects/payments/tests`);
    await t.click('a.btn:has-text("New from a template")');
    await t.waitForURL(/\/templates$/);
    const list = t.locator('ul.templates');
    assert.match(await list.textContent(), /Echo check\s*This project/);
    assert.match(await list.textContent(), /Agent cash-out/, "Chainwright's own templates are there too");
    await shot(t, '9a-templates');
    await t.click('ul.templates a:text-is("Echo check")');
    await t.waitForURL(/\/templates\/echo-check$/);
    assert.equal(await t.inputValue('#tp-status'), '200', 'a default is filled in');
    assert.equal(await t.inputValue('#tp-file'), 'echo-check.flow.yaml');

    // Without the needed value, the form says what to give, next to the field.
    await t.click('button:has-text("Make the test")');
    await t.waitForSelector('#tp-code-err');
    assert.match(await t.textContent('#tp-code-err'), /Give code: The code to send \(for example 1234\)/);
    await t.fill('#tp-code', '4821');
    await shot(t, '9b-template-form');
    await t.click('button:has-text("Make the test")');
    await t.waitForURL(/\/tests\/echo-check\.flow\.yaml\?made=echo-check$/);
    assert.match(await t.textContent('.notice[role="status"]'), /Made from the echo-check template/);
    const saved = readFileSync(join(root, 'flows', 'echo-check.flow.yaml'), 'utf8');
    assert.match(saved, /^# Made from the echo-check template with the studio\./);
    assert.match(saved, /url: "\$\{env\.coreApi\}\/echo\/4821"/);

    // It runs like any other test.
    await t.selectOption('#run-env', 'staging');
    await t.click('.runform button:has-text("Run this test")');
    await t.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await t.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 90_000 });
    await shot(t, '9c-template-run');
    assert.ok(standIns.state.echoed.includes('4821'), 'the run called the core API with the value given');
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });

  it("shows each person what their role in the project allows, and lets an admin give roles (build plan 23.2b)", async () => {
    // A second project, and the same test in both.
    mkdirSync(join(root, 'lending'));
    const call = async (method, path, body) => {
      const res = await fetch(`${API}${path}`, { method, headers: H, body: JSON.stringify(body) });
      assert.ok(res.ok, `${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    };
    await call('POST', '/v1/projects', { slug: 'lending', name: 'Lending', flowsPath: 'lending' });
    const content = ['flow: Roles check', 'id: e2e.roles-check', 'steps:', '  - id: ping', '    channel: api', '    request: { url: "${env.coreApi}/transactions/none" }', ''].join('\n');
    for (const project of ['payments', 'lending']) await call('PUT', `/v1/projects/${project}/flows/source`, { file: 'roles-check.flow.yaml', content, hash: null });

    // An admin gives the viewer the Author role in lending, from its settings; they cannot offer the Owner role.
    const { ctx: actx, page: a } = await signIn('admin');
    await a.goto(`${STUDIO}/projects/lending/settings`);
    await a.waitForSelector('#pp-username');
    assert.deepEqual(await a.$$eval('#pp-role option', (options) => options.map((o) => o.value)), ['viewer', 'runner', 'author', 'admin']);
    await a.fill('#pp-username', users.viewer.username);
    await a.selectOption('#pp-role', 'author');
    await shot(a, '10a-people');
    await a.click('button:has-text("Give the role")');
    await a.waitForURL(/\/settings\?people=given/);
    assert.equal(await a.textContent('#people-h ~ .notice[role="status"]'), `${users.viewer.username} now has the Author role in this project.`);
    assert.match(await a.textContent(`ul.people li[data-person="${users.viewer.username}"]`), /Author/);
    await actx.close();

    // The viewer may edit the test in lending, and only look at it in payments.
    const { ctx: vctx, page: v } = await signIn('viewer');
    const editLinks = async (project) => {
      await v.goto(`${STUDIO}/projects/${project}/tests/roles-check.flow.yaml`);
      await v.waitForSelector('p.actions');
      return { edit: await v.locator('p.actions a:has-text("Edit in plain English")').count(), role: (await v.textContent('.who .pill'))?.trim() };
    };
    assert.deepEqual(await editLinks('lending'), { edit: 1, role: 'Author' });
    await shot(v, '10b-author-here');
    assert.deepEqual(await editLinks('payments'), { edit: 0, role: 'Viewer' });
    // People without people.manage see the list but cannot change it.
    await v.goto(`${STUDIO}/projects/lending/settings`);
    await v.waitForSelector(`ul.people li[data-person="${users.viewer.username}"]`);
    assert.equal(await v.locator('#pp-username').count(), 0);
    await vctx.close();
    assert.deepEqual(pageErrors, []);
  });
});
