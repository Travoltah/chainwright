/**
 * Chainwright's payment templates against Demo Money (build plan 13.2b): `cw new` makes the cash-out, P2P transfer
 * and airtime top-up flows with the defaults, and each passes on Postgres with the receipt SMS through an
 * in-process Telco Sim, then cleans up. The environment is examples/demo/env/templates.yaml, pointed at this test's
 * services. Needs Postgres (CW_TEST_PG_HOST) and Playwright's Chromium (the cash-out checks the agent portal).
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import {
  chromiumInstalled,
  createDefaultAdapters,
  parseDatabases,
  parseSmsConfig,
  parseUssdConfig,
  parseWebConfig,
  runFlow,
  WebAdapter,
  type RunResult,
} from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import { TelcoSim } from '@chainwright/telco-sim';
import { parse } from 'yaml';
import { DemoMoney } from './app.js';
import { PgStore } from './pg-store.js';
import { smppSender } from './sms.js';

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
const CW = join(REPO, 'apps/cli/dist/bin.js');
const DATABASE = 'demo_money_templates_test';
const SECRETS = {
  pin: '1357',
  core_api_token: 'template-test-token',
  agent_password: 'template-test-portal',
  // Balances are read as the test server's own user (set below): the read-only login belongs to the whole server,
  // and demo-flow's test, which may run at the same time, sets it up and checks it.
  demo_money_reader_password: pg?.password ?? '',
  telco_sim_token: 'template-test-inbox',
};
const SMPP = { systemId: 'esme', password: 'tmpltest' };
const AMINA = '254700000001';
const BRIAN = '254700000002';

describe('the payment templates against Demo Money (integration)', { skip }, () => {
  let store: PgStore;
  let server: Server;
  let dir = '';
  const sim = new TelcoSim({ token: SECRETS.telco_sim_token, smpp: SMPP });
  let environment: {
    env: Record<string, unknown>;
    web: unknown;
    ussd: Record<string, unknown>;
    sms: Record<string, unknown>;
    databases: Record<string, Record<string, unknown>>;
  };

  before(async () => {
    if (!pg) return;
    dir = await mkdtemp(join(tmpdir(), 'cw-templates-'));
    store = new PgStore({ ...pg, database: DATABASE });
    await store.init();
    await store.reset();
    const ports = await sim.listen({ host: '127.0.0.1', httpPort: 0, smppPort: 0 });
    const sms = smppSender({ host: '127.0.0.1', port: ports.smppPort, ...SMPP, from: 'DemoMoney' });
    server = new DemoMoney({ store, apiToken: SECRETS.core_api_token, agentPassword: SECRETS.agent_password, sms }).server();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const demoUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    environment = parse(await readFile(`${REPO}examples/demo/env/templates.yaml`, 'utf8'));
    environment.env.coreApi = demoUrl;
    environment.web = { baseUrl: demoUrl, actionTimeout: '10s' };
    environment.ussd = { ...environment.ussd, url: `${demoUrl}/ussd` };
    environment.sms = { ...environment.sms, inbox: `http://127.0.0.1:${ports.httpPort}` };
    environment.databases.core = { ...environment.databases.core, host: pg.host, port: pg.port, database: DATABASE, user: pg.user };
  });

  after(async () => {
    server?.closeAllConnections();
    server?.close();
    await store?.close();
    await sim.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** Runs `cw new` as a tester would, then reads the flow it wrote. */
  async function cwNew(template: string, values: Record<string, string>, out = `${template}.flow.yaml`): Promise<string> {
    const args = [CW, 'new', '--template', template, '--out', out, ...Object.entries(values).flatMap(([k, v]) => ['--set', `${k}=${v}`])];
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: dir, env: { ...process.env, NO_COLOR: '1' } });
    assert.match(stdout, new RegExp(`✓ Wrote ${out} from the ${template} template\\.`));
    return readFile(join(dir, out), 'utf8');
  }

  async function run(source: string): Promise<RunResult> {
    const parsed = parseFlow(source);
    assert.ok(parsed.flow, JSON.stringify(parsed.issues));
    const adapters = createDefaultAdapters({
      databases: parseDatabases(environment.databases),
      secrets: SECRETS,
      ussd: parseUssdConfig(environment.ussd),
      sms: parseSmsConfig(environment.sms),
    }).register(new WebAdapter(parseWebConfig(environment.web)));
    try {
      return await runFlow(parsed.flow, { env: environment.env, secrets: SECRETS, adapters });
    } finally {
      await adapters.close();
    }
  }

  const statuses = (r: RunResult): string[] => r.steps.map((s) => `${s.id}:${s.status}`);
  const why = (r: RunResult): string => JSON.stringify(r.steps.map((s) => [s.id, s.status, s.message]));

  it('cash-out: USSD, API, database, SMS and the agent portal, then the reversal', async () => {
    const result = await run(await cwNew('cash-out', { msisdn: AMINA, agent: '40211' }));
    assert.equal(result.status, 'passed', why(result));
    assert.deepEqual(statuses(result), ['before:passed', 'dial:passed', 'verify_api:passed', 'verify_db:passed', 'receipt:passed', 'portal:passed', 'reverse:passed']);
    assert.equal((await store.wallet(AMINA))?.balance, 5000, 'the cleanup reversed the withdrawal');
  });

  it('p2p-transfer: both balances and both SMS, then the reversal', async () => {
    const result = await run(await cwNew('p2p-transfer', { msisdn: AMINA, recipient: BRIAN }));
    assert.equal(result.status, 'passed', why(result));
    assert.deepEqual(statuses(result), [
      'sender_before:passed',
      'recipient_before:passed',
      'dial:passed',
      'verify_api:passed',
      'sender_after:passed',
      'recipient_after:passed',
      'sender_sms:passed',
      'recipient_sms:passed',
      'reverse:passed',
    ]);
    assert.deepEqual([(await store.wallet(AMINA))?.balance, (await store.wallet(BRIAN))?.balance], [5000, 2500], 'the cleanup moved the money back');
  });

  it('airtime-top-up: for another number, then the reversal', async () => {
    const result = await run(await cwNew('airtime-top-up', { msisdn: AMINA, phone: '254711222333', amount: '150' }));
    assert.equal(result.status, 'passed', why(result));
    assert.deepEqual(statuses(result), ['before:passed', 'dial:passed', 'verify_api:passed', 'verify_db:passed', 'receipt:passed', 'reverse:passed']);
    assert.equal((await store.wallet(AMINA))?.balance, 5000);
  });

  it('fails where the system differs from the template: a wrong fee fails the balance check, and it still cleans up', async () => {
    const result = await run(await cwNew('p2p-transfer', { msisdn: AMINA, recipient: BRIAN, fee: '7' }, 'wrong-fee.flow.yaml'));
    assert.equal(result.status, 'failed');
    const sender = result.steps.find((s) => s.id === 'sender_after');
    assert.equal(sender?.status, 'failed', why(result));
    assert.equal(result.steps.find((s) => s.id === 'reverse')?.status, 'passed');
    assert.equal((await store.wallet(AMINA))?.balance, 5000);
  });
});
