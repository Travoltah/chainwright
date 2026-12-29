/**
 * The studio's GitHub end-to-end test (build plan 5.2b, 5.3b and 5.4b): an admin links a project to a GitHub
 * repository in the studio, sees its tests and where they come from, pulls a new commit with "Pull now", runs a test
 * from it, changes it in the editor (a pull request, then a second commit to it), writes a new test with the AI
 * Author (a pull request labelled ai-authored), chooses the tests for pull request checks, sees the pull request's
 * check run and report on GitHub (through a signed webhook), links Jira, and sees the AI-written test's pull request
 * fail its check and file exactly one Jira issue (the M5 done-when), then unlinks the repository. GitHub is the stand-in from @chainwright/github/testing
 * the gateway the one in stand-ins.mjs and Jira the stand-in from @chainwright/jira/testing, so CI needs no GitHub
 * account, no model key and no Jira site.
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
const { startFakeGitHub } = await import(pathToFileURL(join(repo, 'connectors/github/dist/testing.js')).href);
const { startFakeJira, adfText } = await import(pathToFileURL(join(repo, 'connectors/jira/dist/testing.js')).href);
const { startFakeSlack, blocksText } = await import(pathToFileURL(join(repo, 'connectors/slack/dist/testing.js')).href);
const { GITHUB_WEBHOOK, signWebhook } = await import(pathToFileURL(join(repo, 'packages/connector-sdk/dist/index.js')).href);

const STUDIO = 'http://localhost:3001';
const API = 'http://127.0.0.1:3000';
const KEYCLOAK = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const BOOT = randomBytes(24).toString('hex');
const GATEWAY_TOKEN = randomBytes(16).toString('hex');
const WEBHOOK_SECRET = randomBytes(16).toString('hex');
const H = { authorization: `Bearer ${BOOT}`, 'content-type': 'application/json' };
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
let gh;
let jira;
let slack;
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

describe('studio end to end: tests from GitHub and defects in Jira (5.2b to 5.5b)', { timeout: 600_000 }, () => {
  before(async () => {
    users = await keycloakUsers();
    const admin = new pg.Client({ ...pgSettings, database: process.env.CW_TEST_PG_DATABASE ?? 'postgres' });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();

    gh = await startFakeGitHub();
    jira = await startFakeJira();
    slack = await startFakeSlack();
    standIns = await startStandIns({ gatewayToken: GATEWAY_TOKEN });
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
    mkdirSync(join(root, 'secrets'));
    writeFileSync(join(root, 'secrets', 'jira_api_token'), jira.token);
    writeFileSync(join(root, 'secrets', 'slack_webhook_url'), slack.webhookUrl);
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
        CW_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
        CW_STUDIO_URL: STUDIO,
        CW_SECRETS_DIR: join(root, 'secrets'),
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
    await gh?.close();
    await jira?.close();
    await slack?.close();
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

    // The tests page lists the repository's tests and says where they come from.
    await a.goto(`${STUDIO}/projects/payments/tests`);
    assert.match(await a.textContent('.pagehead p:not(.eyebrow)'), /The flows in acme\/payments-tests\/flows on GitHub, branch main, commit [0-9a-f]{7}/);
    assert.equal(await a.locator('a:text-is("Ping")').count(), 1);
    assert.equal(await a.locator('a:text-is("Local folder test")').count(), 0);
    assert.equal(await a.locator('a.btn:has-text("New test")').count(), 1, 'tests can be added, as pull requests');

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
    assert.match(await a.textContent('main'), /Saving a change opens a pull request/);
    const testPage = a.url();
    await a.selectOption('#run-env', 'staging');
    await a.click('.runform button:has-text("Run this test")');
    await a.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await a.waitForSelector('.summary .pill:has-text("Passed"), .summary .pill:has-text("Failed"), .summary .pill:has-text("Could not finish")', { timeout: 90_000 });
    assert.equal(await a.locator('.summary .pill').first().textContent(), 'Passed', await a.textContent('main'));

    // Change the test in the editor: the save opens a pull request into main; main is untouched.
    await a.goto(testPage);
    await a.click('a.btn:has-text("Edit in plain English")');
    await a.waitForSelector('#flow-name');
    assert.match(await a.textContent('.editorbar'), /opens a pull request into main/);
    await a.fill('#flow-name', 'Status page check');
    await a.click('button:has-text("Save changes")');
    await a.waitForSelector('.editor > .notice, .editor > .problem', { timeout: 60_000 });
    assert.match(await a.textContent('.editor > div[role]'), /Opened pull request #1/, `stand-in GitHub calls: ${gh.calls.slice(-12).join(', ')}`);
    assert.equal(await a.locator('.notice a:has-text("Open pull request #1 on GitHub")').count(), 1);
    const [first] = gh.pulls('acme/payments-tests');
    assert.deepEqual(first.labels, ['chainwright']);
    assert.match(gh.fileAt('acme/payments-tests', first.head, 'flows/smoke/status.flow.yaml'), /^flow: Status page check$/m);
    assert.match(gh.fileAt('acme/payments-tests', 'main', 'flows/smoke/status.flow.yaml'), /^flow: Status page$/m);
    await shot(a, 'gh-3-pull-request');

    // Reopening continues from the open pull request; the next save adds a commit to it.
    await a.reload();
    await a.waitForSelector('#flow-name');
    assert.equal(await a.inputValue('#flow-name'), 'Status page check');
    assert.match(await a.textContent('.editorbar'), /open pull request #1/);
    await a.fill('#flow-name', 'Status page answers');
    await a.click('button:has-text("Save changes")');
    await a.waitForSelector('.notice:has-text("to pull request #1")', { timeout: 60_000 });
    assert.equal(gh.pulls('acme/payments-tests').length, 1);
    assert.match(gh.fileAt('acme/payments-tests', first.head, 'flows/smoke/status.flow.yaml'), /^flow: Status page answers$/m);

    // A new test written by the AI Author: its pull request is labelled for review.
    await a.goto(`${STUDIO}/projects/payments/tests`);
    await a.click('a.btn:has-text("New test")');
    await a.waitForSelector('#flow-name');
    await a.fill('#flow-name', 'Agent cash-out');
    await a.locator('textarea.sentence').first().fill('Withdraw 500 KES for customer 254700000001 at agent 40211 through the core API and note the transaction id');
    await a.click('button:has-text("Ask the Author to write the steps")');
    await a.waitForSelector('.sentmeta .pill:has-text("Written")', { timeout: 60_000 });
    await a.click('button:has-text("Save test")');
    await a.waitForSelector('.notice:has-text("Opened pull request #2")', { timeout: 60_000 });
    const authored = gh.pulls('acme/payments-tests')[1];
    assert.deepEqual(authored.labels, ['chainwright', 'ai-authored']);
    assert.match(authored.body, /AI Author \(stand-in-author\) wrote these steps/);
    assert.equal(authored.title, 'Add test: Agent cash-out');

    // Pull request checks: a choice that matches nothing is refused next to its field; then smoke with staging.
    await a.goto(settings);
    assert.match(await a.textContent('section[aria-labelledby="checks-h"]'), /Off: pull requests into main run no tests/);
    await a.fill('#checks-paths', 'missing');
    await a.selectOption('#checks-env', 'staging');
    await a.click('button:has-text("Run these tests on pull requests into main")');
    await a.waitForSelector('#checks-paths-err');
    assert.match(await a.textContent('#checks-paths-err'), /missing/);
    assert.equal(await a.inputValue('#checks-paths'), 'missing', 'what was typed is kept');
    await a.fill('#checks-paths', 'smoke');
    await a.click('button:has-text("Run these tests on pull requests into main")');
    await a.waitForSelector('.notice:has-text("Saved the pull request checks")', { timeout: 60_000 });
    assert.match(await a.textContent('section[aria-labelledby="checks-h"]'), /Pull requests into main run the tests in smoke with staging/);
    await shot(a, 'gh-4-checks');

    // GitHub sends the webhook for pull request #1: the check runs from its commit and reports on the pull request.
    const sha = gh.head('acme/payments-tests', first.head);
    const raw = JSON.stringify(gh.pullRequestEvent('acme/payments-tests', 1, 'synchronize'));
    const hook = await fetch(`${API}/v1/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'e2e-1', 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, WEBHOOK_SECRET, raw) },
      body: raw,
    });
    assert.equal(hook.status, 202, await hook.text());
    let statuses = [];
    for (const until = Date.now() + 90_000; Date.now() < until; await new Promise((r) => setTimeout(r, 250))) {
      statuses = gh.statuses('acme/payments-tests', sha);
      if (statuses.length >= 2) break;
    }
    assert.deepEqual(statuses.map((s) => s.state), ['pending', 'success'], JSON.stringify(statuses));
    assert.equal(statuses[1].context, 'chainwright/payments');
    assert.equal(statuses[1].description, 'All 2 tests passed.', 'smoke holds Ping and Status page');
    assert.match(statuses[1].target_url, new RegExp(`^${STUDIO}/projects/payments/runs/[0-9a-f-]{36}$`));

    // The status links to the run, which shows the pull request that started it.
    await a.goto(statuses[1].target_url);
    await a.waitForSelector('.summary .pill:has-text("Passed")', { timeout: 60_000 });
    assert.match(await a.textContent('main'), /Pull request #1 by octo-tester/);
    assert.equal(await a.locator('a[href="https://github.example/acme/payments-tests/pull/1"]').count(), 1, 'the run links to the pull request');
    assert.match(await a.textContent('main'), new RegExp(`commit ${sha.slice(0, 7)}`));
    await shot(a, 'gh-5-pull-request-run');
    await a.goto(`${STUDIO}/projects/payments/runs`);
    assert.match(await a.textContent('main'), /Pull request #1 by octo-tester/);

    // Link Jira in the studio: a wrong project key is refused next to its field.
    await a.goto(settings);
    assert.match(await a.textContent('section[aria-labelledby="jira-h"]'), /Off: failed runs file no Jira issues/);
    await a.fill('#jira-site', jira.site);
    await a.fill('#jira-key', 'nope');
    await a.fill('#jira-email', jira.email);
    await a.click('button:has-text("Link Jira")');
    await a.waitForSelector('#jira-key-err', { timeout: 30_000 });
    assert.match(await a.textContent('#jira-key-err'), /no project with the key NOPE/);
    await a.fill('#jira-key', 'pay');
    await a.click('button:has-text("Link Jira")');
    await a.waitForSelector('.notice:has-text("Linked Jira")', { timeout: 30_000 });
    assert.match(await a.textContent('section[aria-labelledby="jira-h"]'), /filed in PAY on 127\.0\.0\.1:\d+ as a Bug/);

    // Pull request checks now run every test.
    await a.click('summary:has-text("Change the tests or environment")');
    await a.fill('#checks-paths', '');
    await a.click('button:has-text("Save the checks")');
    await a.waitForSelector('.notice:has-text("Saved the pull request checks")', { timeout: 60_000 });
    assert.match(await a.textContent('section[aria-labelledby="checks-h"]'), /run every test with staging/);
    await shot(a, 'gh-6-jira');

    // The M5 loop: the AI-written test's pull request (#2, from the studio) runs its check, which fails because staging
    // has no coreApi, and the failure files exactly one Jira issue, also when GitHub delivers the webhook twice.
    const aiSha = gh.head('acme/payments-tests', authored.head);
    const aiRaw = JSON.stringify(gh.pullRequestEvent('acme/payments-tests', 2, 'opened'));
    const sendAi = (id) =>
      fetch(`${API}/v1/webhooks/github`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': id, 'x-hub-signature-256': signWebhook(GITHUB_WEBHOOK, WEBHOOK_SECRET, aiRaw) },
        body: aiRaw,
      });
    assert.equal((await sendAi('e2e-2')).status, 202);
    let aiStatuses = [];
    for (const until = Date.now() + 90_000; Date.now() < until; await new Promise((r) => setTimeout(r, 250))) {
      aiStatuses = gh.statuses('acme/payments-tests', aiSha);
      if (aiStatuses.length >= 2) break;
    }
    assert.deepEqual(aiStatuses.map((s) => s.state), ['pending', 'failure'], JSON.stringify(aiStatuses));
    for (const until = Date.now() + 30_000; jira.issues().length === 0 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 250));
    assert.equal((await sendAi('e2e-2-again')).status, 202);
    await new Promise((r) => setTimeout(r, 3_000));
    const issues = jira.issues();
    assert.equal(issues.length, 1, `exactly one Jira issue: ${JSON.stringify(issues.map((i) => i.summary))}`);
    assert.match(issues[0].summary, /^Agent cash-out fails at /);
    assert.equal(issues[0].comments.length, 0);
    assert.match(adfText(issues[0].description), /Started by: Pull request #2 by octo-tester/);

    // The run links to its Jira issue.
    await a.goto(aiStatuses[1].target_url);
    await a.waitForSelector('.defects a:has-text("PAY-1")', { timeout: 30_000 });
    assert.match(await a.textContent('.defects'), /filed for flows\/agent-cash-out\.flow\.yaml|filed for agent-cash-out\.flow\.yaml/);
    await shot(a, 'gh-7-jira-issue');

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

  it('sets a notification rule and sends a test message (build plan 14.3)', async () => {
    const { ctx, page: a } = await signIn('admin');
    const settings = `${STUDIO}/projects/payments/settings`;
    await a.goto(settings);
    const section = 'section[aria-labelledby="notifications-h"]';
    assert.match(await a.textContent(section), /Off: finished runs post no messages/);

    // A channel whose secret is not on the server is refused next to the secret field.
    await a.fill('#nc-name', 'alerts');
    await a.fill('#nc-secret', 'not_on_the_server');
    await a.click('button:has-text("Add the channel")');
    await a.waitForSelector('#nc-secret-err', { timeout: 30_000 });
    assert.match(await a.textContent('#nc-secret-err'), /The secret "not_on_the_server" is not set/);
    await a.fill('#nc-secret', '');
    await a.click('button:has-text("Add the channel")');
    await a.waitForSelector('.notice:has-text("Added the channel")', { timeout: 30_000 });
    assert.match(await a.textContent(`${section} li[data-channel="alerts"]`), /Slack, through an incoming webhook \(secret slack_webhook_url\)/);

    // A rule: failed runs in staging post to the channel.
    await a.selectOption('#nr-when', 'failure');
    await a.fill('#nr-envs', 'staging');
    await a.click('button:has-text("Add the rule")');
    await a.waitForSelector('.notice:has-text("Added the rule")', { timeout: 30_000 });
    assert.match(await a.textContent(`${section} ul.rules`), /When a run fails, in staging: post to alerts/);

    // The test message reaches the Slack stand-in, once.
    await a.click(`${section} li[data-channel="alerts"] button:has-text("Send a test message")`);
    await a.waitForSelector('.notice:has-text("Sent a test message to alerts")', { timeout: 30_000 });
    const messages = slack.messages();
    assert.equal(messages.length, 1, JSON.stringify(messages.map((m) => m.text)));
    assert.equal(messages[0].text, "Payments: a test message from Chainwright. Finished runs will post here by the project's rules");
    assert.match(blocksText(messages[0].blocks), /Sent by .+ from Project settings/);
    await shot(a, 'gh-8-notifications');

    // When Slack refuses, the reason shows next to the button.
    slack.failPosts(503);
    await a.click(`${section} li[data-channel="alerts"] button:has-text("Send a test message")`);
    await a.waitForSelector(`${section} li[data-channel="alerts"] .problem`, { timeout: 30_000 });
    assert.match(await a.textContent(`${section} li[data-channel="alerts"] .problem`), /Slack did not take the message .*Try again in a minute/);
    await ctx.close();
    assert.deepEqual(pageErrors, []);
  });
});
