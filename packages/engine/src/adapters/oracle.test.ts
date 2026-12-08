/**
 * Oracle driver: number and statement handling (always), and integration tests against a real Oracle Database that
 * run when CW_TEST_ORACLE_HOST is set (CI starts Oracle Database Free; locally see docs/development/testing.md).
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { createDefaultAdapters } from './registry.js';
import { parseDatabases } from './db.js';
import { oracleNumber, oracleStatement } from './oracle.js';

const env = process.env;
const enabled = Boolean(env['CW_TEST_ORACLE_HOST']);

const base = {
  driver: 'oracle',
  host: env['CW_TEST_ORACLE_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_ORACLE_PORT'] ?? 1521),
  database: env['CW_TEST_ORACLE_SERVICE'] ?? 'FREEPDB1',
  user: env['CW_TEST_ORACLE_USER'] ?? 'chainwright',
  passwordSecret: 'oracle_password',
};
const secrets = { oracle_password: env['CW_TEST_ORACLE_PASSWORD'] ?? '' };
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

describe('Oracle values and statements', () => {
  it('reads NUMBER with decimal places as text with its scale, and safe whole numbers as numbers', () => {
    assert.equal(oracleNumber('12450', 2), '12450.00');
    assert.equal(oracleNumber('.5', 2), '0.50');
    assert.equal(oracleNumber('-.5', 1), '-0.5');
    assert.equal(oracleNumber('42', 0), 42);
    assert.equal(oracleNumber('9007199254740993', 0), '9007199254740993');
    assert.equal(oracleNumber('3.25', -127), '3.25');
    assert.equal(oracleNumber(null, 2), null);
  });

  it('drops the trailing semicolon of a statement, not of a PL/SQL block', () => {
    assert.equal(oracleStatement('SELECT 1 FROM dual;'), 'SELECT 1 FROM dual');
    assert.equal(oracleStatement('BEGIN NULL; END;'), 'BEGIN NULL; END;');
  });
});

describe('Oracle driver (integration)', { skip: enabled ? false : 'set CW_TEST_ORACLE_HOST to run' }, () => {
  it('runs a cross-step flow: writable setup, read-only checks, cleanup', async () => {
    const flow = flowFrom(`
flow: Wallet debit
id: test.oracle.wallet
context: { msisdn: "254700000001", amount: 500, fee: 10 }
setup:
  - id: create
    channel: db
    connection: writer
    query: CREATE TABLE cw_test_wallets (msisdn varchar2(20) PRIMARY KEY, balance number(12,2), updated timestamp(3), visits number(19))
  - id: seed
    channel: db
    connection: writer
    query: "INSERT INTO cw_test_wallets VALUES (:msisdn, 12450.00, TIMESTAMP '2026-01-02 03:04:05', 9007199254740993)"
    params: { msisdn: "\${msisdn}" }
steps:
  - id: before
    channel: db
    query: SELECT balance AS "balance", updated, visits FROM cw_test_wallets WHERE msisdn = :msisdn
    params: { msisdn: "\${msisdn}" }
    extract: { balance: "rows[0].balance" }
    assert:
      rowCount: 1
      rows[0].UPDATED: "2026-01-02T03:04:05.000Z"
      rows[0].VISITS: "9007199254740993"
  - id: debit
    channel: db
    connection: writer
    query: UPDATE cw_test_wallets SET balance = balance - :total WHERE msisdn = :msisdn
    params: { msisdn: "\${msisdn}", total: "\${amount + fee}" }
    assert: { rowCount: 1 }
  - id: after
    channel: db
    query: SELECT balance, COUNT(*) OVER () AS n FROM cw_test_wallets WHERE msisdn = :msisdn AND msisdn <> ':msisdn';
    params: { msisdn: "\${msisdn}" }
    assert:
      rows[0].BALANCE: "\${before.balance - amount - fee}"
      rows[0].N: 1
teardown:
  - id: drop
    channel: db
    connection: writer
    query: DROP TABLE cw_test_wallets PURGE
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.status, 'passed', JSON.stringify(result.steps.map((s) => [s.id, s.message])));
    assert.equal(result.steps.find((s) => s.id === 'before')?.extracted['balance'], '12450.00');
  });

  it('refuses writes on a read-only connection', async () => {
    const flow = flowFrom(`
flow: Read-only
id: test.oracle.readonly
steps:
  - id: write
    channel: db
    query: CREATE TABLE cw_should_not_exist (id number)
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /read-only.*set readOnly: false/);
  });

  it('cancels slow queries on the server when the step times out', async () => {
    const flow = flowFrom(`
flow: Slow
id: test.oracle.slow
steps:
  - id: sleep
    channel: db
    connection: writer
    query: BEGIN DBMS_SESSION.SLEEP(3); END;
    timeout: 500ms
`);
    const t0 = Date.now();
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /took too long|Timed out/);
    assert.ok(Date.now() - t0 < 2_800);
    const next = await runFlow(flowFrom('flow: Next\nid: test.oracle.next\nsteps:\n  - { id: one, channel: db, query: "SELECT 1 AS \\"one\\" FROM dual", assert: { "rows[0].one": 1 } }\n'), { adapters, secrets });
    assert.equal(next.status, 'passed', next.steps[0]?.message);
  });

  it('reuses a parameter used twice', async () => {
    const flow = flowFrom(`
flow: Params
id: test.oracle.params
context: { a: 20, b: 22 }
steps:
  - id: maths
    channel: db
    query: "SELECT :a + :b AS \\"total\\", :a * 2 AS \\"twice\\", ':a' AS \\"literal\\" FROM dual"
    params: { a: "\${a}", b: "\${b}" }
    assert:
      rows[0].total: 42
      rows[0].twice: 40
      rows[0].literal: ":a"
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.status, 'passed', result.steps[0]?.message);
  });

  it('explains connection failures, a wrong password and an unknown service', async () => {
    const broken = createDefaultAdapters({
      databases: parseDatabases({ default: { ...base, port: 1 }, wrong: base, service: { ...base, database: 'NOPE' } }),
      secrets: { oracle_password: 'not-the-password' },
    });
    const down = await runFlow(flowFrom('flow: Down\nid: test.oracle.down\nsteps:\n  - { id: a, channel: db, query: SELECT 1 FROM dual }\n'), { adapters: broken, secrets });
    const login = await runFlow(flowFrom('flow: Login\nid: test.oracle.login\nsteps:\n  - { id: b, channel: db, connection: wrong, query: SELECT 1 FROM dual }\n'), { adapters: broken, secrets });
    const service = await runFlow(flowFrom('flow: Service\nid: test.oracle.service\nsteps:\n  - { id: c, channel: db, connection: service, query: SELECT 1 FROM dual }\n'), { adapters: broken, secrets });
    await broken.close();
    assert.match(down.steps[0]?.message ?? '', /Could not connect to the database at .*:1\//);
    assert.match(login.steps[0]?.message ?? '', /refused the login for user "chainwright"/);
    assert.match(service.steps[0]?.message ?? '', /service "NOPE" is not known/);
  });
});
