import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { AdapterRegistry, createDefaultAdapters } from './registry.js';
import { parseDatabases, type DatabaseConfig, type SqlDriver, type SqlQueryOptions } from './db.js';

interface Call {
  text: string;
  values: unknown[];
  options: SqlQueryOptions;
  connection: string;
}

/** A fake SQL driver that records queries and answers from a script. */
function fakeDrivers(answer: (text: string, values: unknown[]) => { rows: Record<string, unknown>[] } | Error) {
  const calls: Call[] = [];
  const opened: { config: DatabaseConfig; password: string | undefined }[] = [];
  let closed = 0;
  const factory = (config: DatabaseConfig, password: string | undefined): SqlDriver => {
    opened.push({ config, password });
    return {
      async query(text, values, options) {
        calls.push({ text, values, options, connection: config.database });
        const a = answer(text, values);
        if (a instanceof Error) throw a;
        const columns = a.rows[0] ? Object.keys(a.rows[0]) : [];
        return { rows: a.rows, columns, rowCount: a.rows.length };
      },
      async close() {
        closed++;
      },
    };
  };
  return { factory, calls, opened, closedCount: () => closed };
}

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const databases = parseDatabases({
  default: { host: 'db.local', database: 'core', user: 'qa_reader', passwordSecret: 'core_db_password' },
  reporting: { host: 'db.local', database: 'reports', user: 'qa', readOnly: false },
});

describe('parseDatabases', () => {
  it('applies safe defaults', () => {
    assert.deepEqual(databases['default'], {
      driver: 'postgres',
      host: 'db.local',
      port: 5432,
      database: 'core',
      user: 'qa_reader',
      passwordSecret: 'core_db_password',
      readOnly: true,
      ssl: 'disable',
      maxConnections: 4,
    });
    assert.equal(databases['reporting']?.readOnly, false);
  });

  it('takes MySQL with its own default port, and names the drivers it knows', () => {
    const parsed = parseDatabases({ shop: { driver: 'mysql', host: 'h', database: 'd', user: 'u' }, other: { driver: 'mysql', host: 'h', port: 3307, database: 'd', user: 'u' } });
    assert.equal(parsed['shop']?.driver, 'mysql');
    assert.equal(parsed['shop']?.port, 3306);
    assert.equal(parsed['other']?.port, 3307);
    assert.equal(parseDatabases({ s: { driver: 'sqlserver', host: 'h', database: 'd', user: 'u' } })['s']?.port, 1433);
    assert.equal(parseDatabases({ o: { driver: 'oracle', host: 'h', database: 'FREEPDB1', user: 'u' } })['o']?.port, 1521);
    assert.throws(() => parseDatabases({ main: { driver: 'db2', host: 'h', database: 'd', user: 'u' } }), /databases\.main\.driver: driver is one of postgres, mysql, sqlserver, oracle/);
  });

  it('refuses passwords in the file and explains what to do', () => {
    assert.throws(
      () => parseDatabases({ default: { host: 'h', database: 'd', user: 'u', password: 'x' } }),
      /do not put the password in the file.*passwordSecret/,
    );
  });

  it('reports the first problem with its location', () => {
    assert.throws(() => parseDatabases({ main: { host: 'h', database: 'd' } }), /databases\.main\.user:/);
    assert.throws(() => parseDatabases({ main: { host: 'h', database: 'd', user: 'u', ssl: 'maybe' } }), /databases\.main\.ssl:/);
    assert.throws(() => parseDatabases(['x']), /must be a map/);
  });
});

describe('Database channel', () => {
  it('sends named parameters as positional values on a read-only connection', async () => {
    const fake = fakeDrivers((text) =>
      text.includes('balance') ? { rows: [{ balance: '12450.00', currency: 'KES' }] } : { rows: [] },
    );
    const adapters = createDefaultAdapters({
      databases,
      secrets: { core_db_password: 's3cret-pw' },
      sqlDriverFactory: fake.factory,
    });
    const flow = flowFrom(`
flow: DB
id: test.db
context: { msisdn: "254700000001" }
steps:
  - id: before
    channel: db
    query: SELECT balance, currency FROM wallets WHERE msisdn = :msisdn OR alt = :msisdn AND kind = :kind
    params: { msisdn: "\${msisdn}", kind: wallet }
    extract: { balance: "rows[0].balance" }
    assert:
      rowCount: 1
      rows[0].balance: 12450
      rows[0].currency: KES
    timeout: 5s
`);
    const result = await runFlow(flow, { adapters });
    await adapters.close();

    assert.equal(result.status, 'passed', JSON.stringify(result.steps[0]?.message));
    assert.equal(fake.calls.length, 1);
    const call = fake.calls[0];
    assert.equal(call?.text, 'SELECT balance, currency FROM wallets WHERE msisdn = $1 OR alt = $1 AND kind = $2');
    assert.deepEqual(call?.values, ['254700000001', 'wallet']);
    assert.equal(call?.options.readOnly, true);
    assert.equal(call?.options.timeoutMs, 5000);
    assert.equal(fake.opened[0]?.password, 's3cret-pw');
    assert.equal(result.steps[0]?.extracted['balance'], '12450.00');

    const [query, table] = result.steps[0]?.evidence ?? [];
    assert.equal(query?.kind, 'query');
    assert.match(query?.label ?? '', /default \(read-only\)/);
    assert.match(query?.content ?? '', /msisdn = "254700000001"/);
    assert.equal(table?.content, 'balance | currency\n12450.00 | KES');
    assert.equal(fake.closedCount(), 1);
  });

  it('reuses one driver per connection and uses the named connection', async () => {
    const fake = fakeDrivers(() => ({ rows: [{ n: 1 }] }));
    const adapters = createDefaultAdapters({ databases, secrets: { core_db_password: 'x' }, sqlDriverFactory: fake.factory });
    const flow = flowFrom(`
flow: DB
id: test.db2
steps:
  - { id: a, channel: db, query: SELECT 1 AS n }
  - { id: b, channel: db, query: SELECT 1 AS n }
  - { id: c, channel: db, connection: reporting, query: SELECT 1 AS n }
`);
    const result = await runFlow(flow, { adapters });
    await adapters.close();
    assert.equal(result.status, 'passed');
    assert.equal(fake.opened.length, 2);
    assert.deepEqual(
      fake.calls.map((c) => [c.connection, c.options.readOnly]),
      [
        ['core', true],
        ['core', true],
        ['reports', false],
      ],
    );
  });

  it('explains a missing connection or password secret', async () => {
    const fake = fakeDrivers(() => ({ rows: [] }));
    const adapters = new AdapterRegistry().register(
      createDefaultAdapters({ databases, secrets: {}, sqlDriverFactory: fake.factory }).get('db')!,
    );
    const flow = flowFrom(`
flow: DB
id: test.db3
steps:
  - { id: a, channel: db, connection: warehouse, query: SELECT 1 }
teardown:
  - { id: b, channel: db, query: SELECT 1 }
`);
    const result = await runFlow(flow, { adapters });
    await adapters.close();
    assert.match(result.steps[0]?.message ?? '', /No database connection named "warehouse".*known: default, reporting/);
    assert.match(result.steps[1]?.message ?? '', /needs the secret "core_db_password". Set CW_SECRET_CORE_DB_PASSWORD/);
    assert.equal(fake.opened.length, 0);
  });

  it('reports driver errors as step errors', async () => {
    const fake = fakeDrivers(() => new Error('relation "wallets" does not exist'));
    const adapters = createDefaultAdapters({ databases, secrets: { core_db_password: 'x' }, sqlDriverFactory: fake.factory });
    const flow = flowFrom('flow: DB\nid: test.db4\nsteps:\n  - { id: a, channel: db, query: SELECT * FROM wallets }\n');
    const result = await runFlow(flow, { adapters });
    await adapters.close();
    assert.equal(result.steps[0]?.status, 'error');
    assert.equal(result.steps[0]?.message, 'relation "wallets" does not exist');
  });
});
