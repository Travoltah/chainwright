/**
 * The end-to-end demo's flows against Demo Money on Postgres: the cash-out through the API and the web portal
 * (cash-out.flow.yaml, build plan slice 7.1a) and the cash-out over USSD (cash-out-ussd.flow.yaml, slice 8.3). Both
 * pass, and with the double-fee fault on, both fail at the balance check while the cleanup still reverses the
 * withdrawal. Needs Postgres (CW_TEST_PG_HOST) and Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { chromiumInstalled, createDefaultAdapters, parseDatabases, parseUssdConfig, parseWebConfig, runFlow, WebAdapter, type RunResult } from '@chainwright/engine';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { parse } from 'yaml';
import { DemoMoney } from './app.js';
import { PgStore, READER_ROLE } from './pg-store.js';

const pg = process.env.CW_TEST_PG_HOST
  ? {
      host: process.env.CW_TEST_PG_HOST,
      port: Number(process.env.CW_TEST_PG_PORT ?? 5432),
      user: process.env.CW_TEST_PG_USER ?? 'postgres',
      password: process.env.CW_TEST_PG_PASSWORD ?? '',
    }
  : undefined;
const skip = !pg ? 'set CW_TEST_PG_HOST to run' : !(await chromiumInstalled()) ? 'Chromium is not installed' : false;

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SECRETS = {
  demo_money_token: 'flow-test-token',
  demo_agent_password: 'flow-test-portal',
  demo_pin: '1357',
  demo_money_reader_password: 'flow-test-reader',
};

describe('the demo cash-out flow against Demo Money (integration)', { skip }, () => {
  let store: PgStore;
  let server: Server;
  let flow: Flow;
  let ussdFlow: Flow;
  let environment: { env: Record<string, unknown>; web: unknown; ussd: Record<string, unknown>; databases: Record<string, Record<string, unknown>> };
  let demoUrl = '';

  before(async () => {
    if (!pg) return;
    store = new PgStore({ ...pg, database: 'demo_money_test', readerPassword: SECRETS.demo_money_reader_password });
    await store.init();
    await store.reset();
    server = new DemoMoney({ store, apiToken: SECRETS.demo_money_token, agentPassword: SECRETS.demo_agent_password }).server();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    demoUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const parsed = parseFlow(await readFile(`${REPO}examples/demo/flows/payments/cash-out.flow.yaml`, 'utf8'));
    assert.ok(parsed.flow, JSON.stringify(parsed.issues));
    flow = parsed.flow;
    const ussdParsed = parseFlow(await readFile(`${REPO}examples/demo/flows/payments/cash-out-ussd.flow.yaml`, 'utf8'));
    assert.ok(ussdParsed.flow, JSON.stringify(ussdParsed.issues));
    ussdFlow = ussdParsed.flow;
    // The example environment, pointed at this test's service and database.
    environment = parse(await readFile(`${REPO}examples/demo/env/local.yaml`, 'utf8'));
    environment.env.demoMoney = demoUrl;
    environment.web = { baseUrl: demoUrl, actionTimeout: '10s' };
    environment.ussd = { ...environment.ussd, url: `${demoUrl}/ussd` };
    environment.databases.demo_money = { ...environment.databases.demo_money, host: pg.host, port: pg.port, database: 'demo_money_test' };
  });

  after(async () => {
    server?.closeAllConnections();
    server?.close();
    await store?.close();
  });

  async function run(which: Flow = flow): Promise<RunResult> {
    const adapters = createDefaultAdapters({
      databases: parseDatabases(environment.databases),
      secrets: SECRETS,
      ussd: parseUssdConfig(environment.ussd),
    }).register(new WebAdapter(parseWebConfig(environment.web)));
    try {
      return await runFlow(which, { env: environment.env, secrets: SECRETS, adapters });
    } finally {
      await adapters.close();
    }
  }

  const statuses = (r: RunResult): string[] => r.steps.map((s) => `${s.id}:${s.status}`);

  it('passes, checking the balance through the read-only login, and leaves the wallet as it was', async () => {
    const result = await run();
    assert.equal(result.status, 'passed', JSON.stringify(result.steps.map((s) => s.message)));
    assert.deepEqual(statuses(result), ['before:passed', 'cash_out:passed', 'verify_api:passed', 'verify_db:passed', 'portal:passed', 'reverse:passed']);
    assert.equal((await store.wallet('254700000001'))?.balance, 5000, 'the cleanup reversed the withdrawal');
    assert.equal(environment.databases.demo_money?.user, READER_ROLE);
  });

  async function setFault(fault: string): Promise<void> {
    const res = await fetch(`${demoUrl}/api/admin/fault`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${SECRETS.demo_money_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fault }),
    });
    assert.equal(res.status, 200);
  }

  it('passes over USSD too: the screens, the API and the balance, then the cleanup', async () => {
    const result = await run(ussdFlow);
    assert.equal(result.status, 'passed', JSON.stringify(result.steps.map((s) => s.message)));
    assert.deepEqual(statuses(result), ['before:passed', 'dial:passed', 'verify_api:passed', 'verify_db:passed', 'reverse:passed']);
    assert.match(result.steps[1]?.extracted.txnRef as string, /^TX\w+$/);
    assert.ok(!JSON.stringify(result).includes(`*${SECRETS.demo_pin}`), 'the PIN is masked in the screens');
    assert.equal((await store.wallet('254700000001'))?.balance, 5000);
  });

  it('fails at the balance check over USSD when the fee is taken twice', async () => {
    await setFault('double-fee');
    try {
      const result = await run(ussdFlow);
      assert.equal(result.status, 'failed');
      const byId = new Map(result.steps.map((s) => [s.id, s]));
      assert.equal(byId.get('dial')?.status, 'passed', 'the customer still sees the normal fee');
      assert.equal(byId.get('verify_db')?.status, 'failed');
      assert.match(byId.get('verify_db')?.message ?? '', /4490/);
      assert.equal(byId.get('reverse')?.status, 'passed');
      assert.equal((await store.wallet('254700000001'))?.balance, 5000);
    } finally {
      await setFault('none');
    }
  });

  it('fails at the balance check when the fee is taken twice, and still cleans up', async () => {
    await setFault('double-fee');
    const result = await run();
    assert.equal(result.status, 'failed');
    const byId = new Map(result.steps.map((s) => [s.id, s]));
    assert.equal(byId.get('verify_db')?.status, 'failed');
    assert.match(byId.get('verify_db')?.message ?? '', /4490/, 'the message names the balance it expected');
    assert.equal(byId.get('portal')?.status, 'skipped');
    assert.equal(byId.get('reverse')?.status, 'passed');
    assert.equal((await store.wallet('254700000001'))?.balance, 5000);
  });
});
