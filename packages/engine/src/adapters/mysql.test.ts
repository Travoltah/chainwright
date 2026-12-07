/**
 * Integration tests against a real MySQL. They run when CW_TEST_MYSQL_HOST is set (CI starts a MySQL service;
 * locally see docs/development/testing.md) and are skipped otherwise.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { createDefaultAdapters } from './registry.js';
import { parseDatabases } from './db.js';

const env = process.env;
const enabled = Boolean(env['CW_TEST_MYSQL_HOST']);

const base = {
  driver: 'mysql',
  host: env['CW_TEST_MYSQL_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_MYSQL_PORT'] ?? 3306),
  database: env['CW_TEST_MYSQL_DATABASE'] ?? 'chainwright_test',
  user: env['CW_TEST_MYSQL_USER'] ?? 'root',
  passwordSecret: 'mysql_password',
};
const secrets = { mysql_password: env['CW_TEST_MYSQL_PASSWORD'] ?? '' };
const adapters = createDefaultAdapters({
  databases: parseDatabases({ default: base, writer: { ...base, readOnly: false } }),
  secrets,
});

after(() => adapters.close());

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

describe('MySQL driver (integration)', { skip: enabled ? false : 'set CW_TEST_MYSQL_HOST to run' }, () => {
  it('runs a cross-step flow: writable setup, read-only checks, cleanup', async () => {
    const flow = flowFrom(`
flow: Wallet debit
id: test.mysql.wallet
context: { msisdn: "254700000001", amount: 500, fee: 10 }
setup:
  - id: create
    channel: db
    connection: writer
    query: CREATE TABLE IF NOT EXISTS cw_test_wallets (msisdn varchar(20) PRIMARY KEY, balance decimal(12,2), updated datetime(3), visits bigint)
  - id: seed
    channel: db
    connection: writer
    query: >
      INSERT INTO cw_test_wallets VALUES (:msisdn, 12450.00, '2026-01-02 03:04:05', 9007199254740993)
      ON DUPLICATE KEY UPDATE balance = VALUES(balance)
    params: { msisdn: "\${msisdn}" }
steps:
  - id: before
    channel: db
    query: SELECT balance, updated, visits FROM \`cw_test_wallets\` WHERE msisdn = :msisdn
    params: { msisdn: "\${msisdn}" }
    extract: { balance: "rows[0].balance" }
    assert:
      rowCount: 1
      rows[0].updated: "2026-01-02T03:04:05.000Z"
      rows[0].visits: "9007199254740993"
  - id: debit
    channel: db
    connection: writer
    query: UPDATE cw_test_wallets SET balance = balance - :total WHERE msisdn = :msisdn
    params: { msisdn: "\${msisdn}", total: "\${amount + fee}" }
    assert: { rowCount: 1 }
  - id: after
    channel: db
    query: SELECT balance FROM cw_test_wallets WHERE msisdn = :msisdn AND msisdn <> ':msisdn'
    params: { msisdn: "\${msisdn}" }
    assert:
      rows[0].balance: "\${before.balance - amount - fee}"
teardown:
  - id: drop
    channel: db
    connection: writer
    query: DROP TABLE IF EXISTS cw_test_wallets
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.status, 'passed', JSON.stringify(result.steps.map((s) => [s.id, s.message])));
    assert.equal(result.steps.find((s) => s.id === 'before')?.extracted['balance'], '12450.00');
    assert.match(result.steps.find((s) => s.id === 'after')?.evidence[0]?.content ?? '', /Parameters:\n {2}msisdn = "254700000001"$/);
  });

  it('blocks writes on a read-only connection with a helpful message', async () => {
    const flow = flowFrom(`
flow: Read-only
id: test.mysql.readonly
setup:
  - { id: create, channel: db, connection: writer, query: "CREATE TABLE IF NOT EXISTS cw_test_ro (id int)" }
steps:
  - id: write
    channel: db
    query: INSERT INTO cw_test_ro VALUES (1)
teardown:
  - { id: drop, channel: db, connection: writer, query: "DROP TABLE IF EXISTS cw_test_ro" }
`);
    const result = await runFlow(flow, { adapters, secrets });
    const write = result.steps.find((s) => s.id === 'write');
    assert.equal(write?.status, 'error');
    assert.match(write?.message ?? '', /read-only.*set readOnly: false/);
  });

  it('cancels slow queries on the server when the step times out', async () => {
    const flow = flowFrom(`
flow: Slow
id: test.mysql.slow
steps:
  - id: sleep
    channel: db
    query: SELECT SLEEP(3) AS slept
    timeout: 300ms
`);
    const t0 = Date.now();
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /took too long|Timed out/);
    assert.ok(Date.now() - t0 < 2_500);
    // The connection pool still works afterwards.
    const next = await runFlow(flowFrom('flow: Next\nid: test.mysql.next\nsteps:\n  - { id: one, channel: db, query: "SELECT 1 AS one", assert: { "rows[0].one": 1 } }\n'), { adapters, secrets });
    assert.equal(next.status, 'passed', next.steps[0]?.message);
  });

  it('repeats a parameter used twice, and refuses a second statement', async () => {
    const flow = flowFrom(`
flow: Params
id: test.mysql.params
context: { a: 20, b: 22 }
steps:
  - id: maths
    channel: db
    query: "SELECT :a + :b AS total, :a * 2 AS twice, ':a' AS literal"
    params: { a: "\${a}", b: "\${b}" }
    assert:
      rows[0].total: 42
      rows[0].twice: 40
      rows[0].literal: ":a"
  - id: two
    channel: db
    query: "SELECT 1; SELECT 2"
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'passed', result.steps[0]?.message);
    assert.equal(result.steps[1]?.status, 'error');
  });

  it('explains connection failures and a wrong password', async () => {
    const broken = createDefaultAdapters({
      databases: parseDatabases({ default: { ...base, port: 1 }, wrong: base }),
      secrets: { mysql_password: 'not-the-password' },
    });
    const down = await runFlow(flowFrom('flow: Down\nid: test.mysql.down\nsteps:\n  - { id: a, channel: db, query: SELECT 1 }\n'), { adapters: broken, secrets });
    const login = await runFlow(flowFrom('flow: Login\nid: test.mysql.login\nsteps:\n  - { id: b, channel: db, connection: wrong, query: SELECT 1 }\n'), { adapters: broken, secrets });
    await broken.close();
    assert.match(down.steps[0]?.message ?? '', /Could not connect to the database at .*:1\//);
    assert.match(login.steps[0]?.message ?? '', /refused the login for user/);
  });
});
