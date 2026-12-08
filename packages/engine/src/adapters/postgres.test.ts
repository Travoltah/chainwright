/**
 * Integration tests against a real Postgres. They run when CW_TEST_PG_HOST is set
 * (CI starts a Postgres service; locally see docs/development/testing.md) and are skipped otherwise.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { runFlowForRows } from '../dataset-runner.js';
import { loadQueryRows } from '../query-dataset.js';
import { createDefaultAdapters } from './registry.js';
import { parseDatabases } from './db.js';

const env = process.env;
const enabled = Boolean(env['CW_TEST_PG_HOST']);

const base = {
  host: env['CW_TEST_PG_HOST'] ?? 'localhost',
  port: Number(env['CW_TEST_PG_PORT'] ?? 5432),
  database: env['CW_TEST_PG_DATABASE'] ?? 'postgres',
  user: env['CW_TEST_PG_USER'] ?? 'postgres',
  passwordSecret: 'pg_password',
};
const secrets = { pg_password: env['CW_TEST_PG_PASSWORD'] ?? '' };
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

describe('Postgres driver (integration)', { skip: enabled ? false : 'set CW_TEST_PG_HOST to run' }, () => {
  it('runs a cross-step flow: writable setup, read-only checks, cleanup', async () => {
    const flow = flowFrom(`
flow: Wallet debit
id: test.pg.wallet
context: { msisdn: "254700000001", amount: 500, fee: 10 }
setup:
  - id: create
    channel: db
    connection: writer
    query: CREATE TABLE IF NOT EXISTS cw_test_wallets (msisdn text PRIMARY KEY, balance numeric(12,2), updated timestamptz)
  - id: seed
    channel: db
    connection: writer
    query: >
      INSERT INTO cw_test_wallets VALUES (:msisdn, 12450.00, '2026-01-02T03:04:05Z')
      ON CONFLICT (msisdn) DO UPDATE SET balance = EXCLUDED.balance
    params: { msisdn: "\${msisdn}" }
steps:
  - id: before
    channel: db
    query: SELECT balance, updated FROM cw_test_wallets WHERE msisdn = :msisdn
    params: { msisdn: "\${msisdn}" }
    extract: { balance: "rows[0].balance" }
    assert:
      rowCount: 1
      rows[0].updated: "2026-01-02T03:04:05.000Z"
  - id: debit
    channel: db
    connection: writer
    query: UPDATE cw_test_wallets SET balance = balance - :total WHERE msisdn = :msisdn
    params: { msisdn: "\${msisdn}", total: "\${amount + fee}" }
    assert: { rowCount: 1 }
  - id: after
    channel: db
    query: SELECT balance FROM cw_test_wallets WHERE msisdn = :msisdn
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

  it('blocks writes on a read-only connection with a helpful message', async () => {
    const flow = flowFrom(`
flow: Read-only
id: test.pg.readonly
steps:
  - id: write
    channel: db
    query: CREATE TABLE cw_should_not_exist (id int)
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /read-only.*set readOnly: false/);
  });

  it('cancels slow queries on the server when the step times out', async () => {
    const flow = flowFrom(`
flow: Slow
id: test.pg.slow
steps:
  - id: sleep
    channel: db
    query: SELECT pg_sleep(3)
    timeout: 300ms
`);
    const t0 = Date.now();
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /took too long|Timed out/);
    assert.ok(Date.now() - t0 < 2_000);
  });

  it('keeps casts and repeated parameters working', async () => {
    const flow = flowFrom(`
flow: Params
id: test.pg.params
context: { a: 20, b: 22 }
steps:
  - id: maths
    channel: db
    query: "SELECT :a::int + :b::int AS total, :a::int * 2 AS twice, ':a' AS literal"
    params: { a: "\${a}", b: "\${b}" }
    assert:
      rows[0].total: 42
      rows[0].twice: 40
      rows[0].literal: ":a"
`);
    const result = await runFlow(flow, { adapters, secrets });
    assert.equal(result.status, 'passed', result.steps[0]?.message);
  });

  it('reads a dataset from a query and runs the flow once per row', async () => {
    const setup = flowFrom(`
flow: Seed
id: test.pg.seed
steps:
  - { id: create, channel: db, connection: writer, query: "CREATE TABLE IF NOT EXISTS cw_test_people (name text, tier text, born date)" }
  - { id: seed, channel: db, connection: writer, query: "INSERT INTO cw_test_people VALUES ('Ann', 'gold', '1990-01-02'), ('Ben', 'gold', '1985-06-07'), ('Cy', 'basic', '2000-03-04')" }
`);
    assert.equal((await runFlow(setup, { adapters, secrets })).status, 'passed');
    try {
      const flow = flowFrom(`
flow: Per person
id: test.pg.query-rows
data:
  query: SELECT name AS _label, born FROM cw_test_people WHERE tier = :tier ORDER BY name
  params: { tier: "\${env.tier}" }
steps:
  - id: check
    channel: db
    query: SELECT count(*)::int AS n FROM cw_test_people WHERE name = :name AND born = :born::date
    params: { name: "\${data._label}", born: "\${data.born}" }
    assert: { "rows[0].n": 1 }
`);
      const rows = await loadQueryRows(flow, { adapters, env: { tier: 'gold' }, secrets });
      assert.deepEqual(rows.map((r) => r['_label']), ['Ann', 'Ben']);
      const result = await runFlowForRows(flow, rows, { adapters, secrets });
      assert.equal(result.status, 'passed', JSON.stringify(result.rows.map((r) => r.result.steps.map((s) => s.message))));
      assert.deepEqual(result.rows.map((r) => r.label), ['Ann', 'Ben']);
    } finally {
      await runFlow(flowFrom('flow: Drop\nid: test.pg.drop\nsteps:\n  - { id: drop, channel: db, connection: writer, query: "DROP TABLE IF EXISTS cw_test_people" }\n'), { adapters, secrets });
    }
  });

  it('explains connection failures', async () => {
    const broken = createDefaultAdapters({
      databases: parseDatabases({ default: { ...base, port: 1 } }),
      secrets,
    });
    const flow = flowFrom('flow: Down\nid: test.pg.down\nsteps:\n  - { id: a, channel: db, query: SELECT 1 }\n');
    const result = await runFlow(flow, { adapters: broken, secrets });
    await broken.close();
    assert.match(result.steps[0]?.message ?? '', /Could not connect to the database at .*:1\//);
  });
});
