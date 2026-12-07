/**
 * SQL Server driver: statement checks (always), and integration tests against a real SQL Server that run when
 * CW_TEST_MSSQL_HOST is set (CI starts a SQL Server service; locally see docs/development/testing.md).
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { createDefaultAdapters } from './registry.js';
import { parseDatabases } from './db.js';
import { isReadStatement } from './sqlserver.js';

const env = process.env;
const enabled = Boolean(env['CW_TEST_MSSQL_HOST']);

const base = {
  driver: 'sqlserver',
  host: env['CW_TEST_MSSQL_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_MSSQL_PORT'] ?? 1433),
  database: env['CW_TEST_MSSQL_DATABASE'] ?? 'master',
  user: env['CW_TEST_MSSQL_USER'] ?? 'sa',
  passwordSecret: 'mssql_password',
  // The test server uses its own certificate.
  ssl: 'require',
};
const secrets = { mssql_password: env['CW_TEST_MSSQL_PASSWORD'] ?? '' };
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

describe('SQL Server read-only statements', () => {
  it('accepts SELECT and WITH after comments, and nothing else', () => {
    for (const ok of ['SELECT 1', '  select * from t', '-- note\nSELECT 1', '/* a */ /* b */ WITH x AS (SELECT 1 AS a) SELECT a FROM x', '(SELECT 1)']) assert.equal(isReadStatement(ok), true, ok);
    for (const no of ['UPDATE t SET a = 1', 'EXEC sp_who', 'DELETE FROM t', '-- SELECT\nDROP TABLE t', 'selectx 1']) assert.equal(isReadStatement(no), false, no);
  });
});

describe('SQL Server driver (integration)', { skip: enabled ? false : 'set CW_TEST_MSSQL_HOST to run' }, () => {
  it('runs a cross-step flow: writable setup, read-only checks, cleanup', async () => {
    const flow = flowFrom(`
flow: Wallet debit
id: test.mssql.wallet
context: { msisdn: "254700000001", amount: 500, fee: 10 }
setup:
  - id: create
    channel: db
    connection: writer
    query: "IF OBJECT_ID('cw_test_wallets') IS NULL CREATE TABLE cw_test_wallets (msisdn varchar(20) PRIMARY KEY, balance decimal(12,2), updated datetime2(3), visits bigint)"
  - id: seed
    channel: db
    connection: writer
    query: "INSERT INTO cw_test_wallets VALUES (:msisdn, 12450.00, '2026-01-02T03:04:05', 9007199254740993)"
    params: { msisdn: "\${msisdn}" }
steps:
  - id: before
    channel: db
    query: SELECT balance, updated, visits FROM [cw_test_wallets] WHERE msisdn = :msisdn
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
  });

  it('refuses writes on a read-only connection, and undoes a write hidden in a SELECT', async () => {
    const flow = flowFrom(`
flow: Read-only
id: test.mssql.readonly
setup:
  - { id: create, channel: db, connection: writer, query: "IF OBJECT_ID('cw_test_ro') IS NULL CREATE TABLE cw_test_ro (id int)" }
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

    const sneaky = flowFrom(`
flow: Sneaky
id: test.mssql.sneaky
steps:
  - id: into
    channel: db
    query: SELECT 1 AS a INTO cw_test_sneaky
  - id: gone
    channel: db
    query: "SELECT OBJECT_ID('cw_test_sneaky') AS id"
    assert: { "rows[0].id": null }
`);
    const undone = await runFlow(sneaky, { adapters, secrets });
    assert.equal(undone.status, 'passed', JSON.stringify(undone.steps.map((s) => [s.id, s.message])));
  });

  it('cancels slow queries on the server when the step times out', async () => {
    const flow = flowFrom(`
flow: Slow
id: test.mssql.slow
steps:
  - id: sleep
    channel: db
    connection: writer
    query: "WAITFOR DELAY '00:00:03'"
    timeout: 300ms
`);
    const t0 = Date.now();
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /took too long|Timed out/);
    assert.ok(Date.now() - t0 < 2_500);
    const next = await runFlow(flowFrom('flow: Next\nid: test.mssql.next\nsteps:\n  - { id: one, channel: db, query: "SELECT 1 AS one", assert: { "rows[0].one": 1 } }\n'), { adapters, secrets });
    assert.equal(next.status, 'passed', next.steps[0]?.message);
  });

  it('reuses a parameter used twice, and refuses a second statement', async () => {
    const flow = flowFrom(`
flow: Params
id: test.mssql.params
context: { a: 20, b: 22 }
steps:
  - id: maths
    channel: db
    query: "SELECT CAST(:a AS int) + CAST(:b AS int) AS total, CAST(:a AS int) * 2 AS twice, ':a' AS literal"
    params: { a: "\${a}", b: "\${b}" }
    assert:
      rows[0].total: 42
      rows[0].twice: 40
      rows[0].literal: ":a"
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.status, 'passed', result.steps[0]?.message);
    const two = await runFlow(flowFrom('flow: Two\nid: test.mssql.two\nsteps:\n  - { id: two, channel: db, query: "SELECT 1; SELECT 2" }\n'), { adapters, secrets });
    assert.match(two.steps[0]?.message ?? '', /runs one statement/);
  });

  it('explains connection failures and a wrong password', async () => {
    const broken = createDefaultAdapters({
      databases: parseDatabases({ default: { ...base, port: 1 }, wrong: base }),
      secrets: { mssql_password: 'not-the-password' },
    });
    const down = await runFlow(flowFrom('flow: Down\nid: test.mssql.down\nsteps:\n  - { id: a, channel: db, query: SELECT 1 }\n'), { adapters: broken, secrets });
    const login = await runFlow(flowFrom('flow: Login\nid: test.mssql.login\nsteps:\n  - { id: b, channel: db, connection: wrong, query: SELECT 1 }\n'), { adapters: broken, secrets });
    await broken.close();
    assert.match(down.steps[0]?.message ?? '', /Could not connect to the database at .*:1\//);
    assert.match(login.steps[0]?.message ?? '', /refused the login for user "sa"/);
  });
});
