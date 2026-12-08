import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_QUERY_ROWS, parseFlow, type Flow } from '@chainwright/flow-schema';
import { createDefaultAdapters } from './adapters/registry.js';
import { parseDatabases, type SqlDriver, type SqlQueryOptions } from './adapters/db.js';
import { runFlowForRows } from './dataset-runner.js';
import { loadQueryRows } from './query-dataset.js';

const databases = parseDatabases({
  default: { host: 'db.local', database: 'core', user: 'qa', passwordSecret: 'core_pw' },
  reporting: { host: 'db.local', database: 'reports', user: 'qa' },
});

interface Call {
  database: string;
  text: string;
  values: unknown[];
  options: SqlQueryOptions;
}

function fake(answer: (text: string) => Record<string, unknown>[] | Error | 'hang') {
  const calls: Call[] = [];
  const factory = (config: { database: string }): SqlDriver => ({
    async query(text, values, options) {
      calls.push({ database: config.database, text, values, options });
      const a = answer(text);
      if (a === 'hang') return await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('cancelled'))));
      if (a instanceof Error) throw a;
      return { rows: a, columns: Object.keys(a[0] ?? {}), rowCount: a.length };
    },
    async close() {},
  });
  return { calls, adapters: createDefaultAdapters({ databases, secrets: { core_pw: 'pw-123456' }, sqlDriverFactory: factory }) };
}

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const FLOW = `
flow: Wallets from the database
id: test.query-rows
context: { tier: gold }
data:
  connection: reporting
  query: SELECT msisdn, balance AS _label FROM wallets WHERE tier = :tier AND region = :region AND pin <> :pin
  params: { tier: "\${tier}", region: "\${env.region}", pin: "\${secrets.core_pw}" }
steps:
  - id: show
    channel: db
    query: SELECT :msisdn AS msisdn
    params: { msisdn: "\${data.msisdn}" }
    assert: { "rows[0].msisdn": "\${data.msisdn}" }
`;

describe('loadQueryRows', () => {
  it('runs the query on the named connection, with values from env, secrets and context, then runs a row per result', async () => {
    const { calls, adapters } = fake((text) =>
      text.startsWith('SELECT msisdn,') ? [{ msisdn: '254700000001', _label: 'Ann' }, { msisdn: '254700000002', _label: 'Ben' }] : [{ msisdn: 'x' }],
    );
    const flow = flowFrom(FLOW);
    const rows = await loadQueryRows(flow, { adapters, env: { region: 'nairobi' }, secrets: { core_pw: 'pw-123456' } });
    assert.deepEqual(rows, [{ msisdn: '254700000001', _label: 'Ann' }, { msisdn: '254700000002', _label: 'Ben' }]);
    assert.deepEqual(calls[0]?.values, ['gold', 'nairobi', 'pw-123456']);
    assert.equal(calls[0]?.database, 'reports');
    assert.equal(calls[0]?.options.readOnly, true);

    const result = await runFlowForRows(flow, rows, { adapters });
    assert.deepEqual(result.rows.map((r) => r.label), ['Ann', 'Ben']);
    assert.deepEqual(calls.slice(1).map((c) => c.values), [['254700000001'], ['254700000002']]);
    await adapters.close();
  });

  it('explains a query that fails, returns nothing, returns too much or takes too long, without secret values', async () => {
    const flow = flowFrom(FLOW);
    const opts = { env: { region: 'r' }, secrets: { core_pw: 'pw-123456' } };
    const failing = fake(() => new Error('permission denied for pw-123456'));
    await assert.rejects(loadQueryRows(flow, { adapters: failing.adapters, ...opts }), /^EngineError: The data query failed: permission denied for ••••/);
    await assert.rejects(loadQueryRows(flow, { adapters: fake(() => []).adapters, ...opts }), /returned no rows, so there is nothing to run/);
    const many = Array.from({ length: MAX_QUERY_ROWS + 1 }, (_, i) => ({ n: i }));
    await assert.rejects(loadQueryRows(flow, { adapters: fake(() => many).adapters, ...opts }), /returned 501 rows; a dataset can have at most 500. Narrow it with WHERE or LIMIT/);
    await assert.rejects(loadQueryRows(flow, { adapters: fake(() => 'hang').adapters, ...opts, timeoutMs: 50 }), /The data query failed: it took longer than 0.05 s/);
    await assert.rejects(loadQueryRows(flow, { adapters: fake(() => []).adapters, env: { region: 'r' } }), /Secret "core_pw" is not set/);
  });

  it('explains an unknown connection, and refuses anything but a SELECT', async () => {
    const other = flowFrom(FLOW.replace('connection: reporting', 'connection: warehouse'));
    await assert.rejects(
      loadQueryRows(other, { adapters: fake(() => []).adapters, env: { region: 'r' }, secrets: { core_pw: 'x' } }),
      /The data query failed: No database connection named "warehouse".*known: default, reporting/,
    );
    const write = { ...flowFrom(FLOW), data: { query: 'DELETE FROM wallets' } };
    await assert.rejects(loadQueryRows(write, { adapters: fake(() => []).adapters }), /start it with SELECT/);
  });
});
