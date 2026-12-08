import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { combineStatus, runFlowForRows, type RowEvent } from './dataset-runner.js';
import { toJUnitXml } from './report/junit.js';

let server: Server;
let baseUrl = '';
const wallets: Record<string, { balance: number; tier: string }> = {
  '254700000001': { balance: 1000, tier: 'gold' },
  '254700000002': { balance: 50, tier: 'basic' },
  '254700000003': { balance: 700, tier: 'gold' },
};

/** Requests to /slow/<ms> being answered right now, and the most at once. */
let inFlight = 0;
let mostInFlight = 0;

before(async () => {
  server = createServer((req, res) => {
    const slow = /^\/slow\/(\d+)$/.exec(req.url ?? '');
    if (slow) {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }, Number(slow[1]));
      return;
    }
    const m = /^\/wallets\/(\d+)\/cashout\?amount=(\d+)$/.exec(req.url ?? '');
    const wallet = m ? wallets[m[1] ?? ''] : undefined;
    res.writeHead(wallet ? 200 : 404, { 'content-type': 'application/json' });
    if (!wallet || !m) return res.end('{}');
    const amount = Number(m[2]);
    const ok = wallet.balance >= amount;
    res.end(JSON.stringify({ ref: `TX${m[1]?.slice(-1)}`, state: ok ? 'COMPLETED' : 'DECLINED', tier: wallet.tier }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

function flowFrom(yaml: string): Flow {
  const { flow, issues } = parseFlow(yaml);
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const FLOW = `
flow: Cash-out per customer
id: test.rows
steps:
  - id: cashout
    channel: api
    request: { url: "\${env.api}/wallets/\${data.msisdn}/cashout?amount=\${data.amount}" }
    extract: { ref: body.ref }
    assert:
      status: 200
      body.state: "\${data.expected}"
      body.tier: "\${data.tier}"
`;

describe('runFlowForRows', () => {
  it('runs every row in isolation and combines the result', async () => {
    const events: string[] = [];
    const result = await runFlowForRows(
      flowFrom(FLOW),
      [
        { _label: 'Gold, enough funds', msisdn: '254700000001', amount: 500, expected: 'COMPLETED' },
        { _label: 'Basic, short of funds', msisdn: '254700000002', amount: 500, expected: 'DECLINED', tier: 'basic' },
        { msisdn: '254700000003', amount: 500, expected: 'DECLINED' },
      ],
      {
        env: { api: baseUrl },
        data: { tier: 'gold' },
        onRow: (e: RowEvent) => events.push(e.type === 'row:start' ? `start ${e.row}/${e.total} ${e.label}` : `end ${e.run.row} ${e.run.result.status}`),
      },
    );

    assert.equal(result.status, 'failed');
    assert.deepEqual(
      result.rows.map((r) => [r.row, r.label, r.result.status]),
      [
        [1, 'Gold, enough funds', 'passed'],
        [2, 'Basic, short of funds', 'passed'],
        [3, 'row 3', 'failed'],
      ],
    );
    assert.deepEqual(
      result.rows.map((r) => r.result.steps[0]?.extracted['ref']),
      ['TX1', 'TX2', 'TX3'],
    );
    assert.match(result.rows[2]?.result.steps[0]?.message ?? '', /expected to be "DECLINED", got "COMPLETED"/);
    assert.deepEqual(events, [
      'start 1/3 Gold, enough funds',
      'end 1 passed',
      'start 2/3 Basic, short of funds',
      'end 2 passed',
      'start 3/3 row 3',
      'end 3 failed',
    ]);
  });

  it('keeps original row numbers when running a subset', async () => {
    const result = await runFlowForRows(
      flowFrom(FLOW),
      [{ msisdn: '254700000001', amount: 1, expected: 'COMPLETED', tier: 'gold' }],
      { env: { api: baseUrl }, rowNumbers: [7] },
    );
    assert.equal(result.rows[0]?.row, 7);
    assert.equal(result.rows[0]?.label, 'row 7');
    assert.equal(result.status, 'passed');
  });

  it('writes one JUnit suite per row', async () => {
    const result = await runFlowForRows(
      flowFrom(FLOW),
      [
        { _label: 'ok', msisdn: '254700000001', amount: 1, expected: 'COMPLETED', tier: 'gold' },
        { _label: 'bad <row>', msisdn: '254700000001', amount: 1, expected: 'DECLINED', tier: 'gold' },
      ],
      { env: { api: baseUrl } },
    );
    const xml = toJUnitXml(result);
    assert.match(xml, /<testsuites name="chainwright" tests="2" failures="1"/);
    assert.match(xml, /<testsuite name="Cash-out per customer \[ok\]" tests="1" failures="0"/);
    assert.match(xml, /<testsuite name="Cash-out per customer \[bad &lt;row&gt;\]" tests="1" failures="1"/);
    assert.match(xml, /classname="test\.rows\.row2\.steps"/);
  });

  const SLOW = `
flow: Slow rows
id: test.slow-rows
steps:
  - id: wait
    channel: api
    request: { url: "\${env.api}/slow/\${data.ms}" }
    assert: { status: 200 }
`;

  it('runs rows one at a time by default', async () => {
    mostInFlight = 0;
    const result = await runFlowForRows(flowFrom(SLOW), [{ ms: 30 }, { ms: 30 }, { ms: 30 }], { env: { api: baseUrl } });
    assert.equal(result.status, 'passed');
    assert.equal(mostInFlight, 1);
  });

  it('runs up to `concurrency` rows at once, keeping results in dataset order and events tagged by row', async () => {
    mostInFlight = 0;
    const order: number[] = [];
    const tagged = new Map<number, number>();
    // Row 1 is slow, so row 2, which starts with it, finishes first.
    const rows = [{ ms: 400 }, { ms: 20 }, { ms: 20 }, { ms: 20 }, { ms: 20 }];
    const result = await runFlowForRows(flowFrom(SLOW), rows, {
      env: { api: baseUrl },
      concurrency: 2,
      onRow: (e) => {
        if (e.type === 'row:end') order.push(e.run.row);
      },
      onEvent: (e, row) => {
        if (e.type === 'step:end' && row) tagged.set(row.row, (tagged.get(row.row) ?? 0) + 1);
      },
    });
    assert.equal(result.status, 'passed');
    assert.equal(mostInFlight, 2);
    assert.deepEqual(result.rows.map((r) => r.row), [1, 2, 3, 4, 5]);
    assert.ok(order.indexOf(1) > order.indexOf(2), `row 1 started with row 2 but should finish after it, got ${order.join(',')}`);
    assert.deepEqual([...tagged.entries()].sort((a, b) => a[0] - b[0]), [[1, 1], [2, 1], [3, 1], [4, 1], [5, 1]]);
  });

  it('starts no more rows once cancelled, and keeps the rows that ran', async () => {
    const controller = new AbortController();
    const result = await runFlowForRows(flowFrom(SLOW), [{ ms: 50 }, { ms: 50 }, { ms: 50 }, { ms: 50 }, { ms: 50 }], {
      env: { api: baseUrl },
      concurrency: 2,
      signal: controller.signal,
      onRow: (e) => {
        if (e.type === 'row:end') controller.abort();
      },
    });
    assert.deepEqual(result.rows.map((r) => r.row), [1, 2]);
  });

  it('refuses an empty dataset', async () => {
    await assert.rejects(runFlowForRows(flowFrom(FLOW), []), /no rows/);
  });

  it('combines statuses', () => {
    assert.equal(combineStatus(['passed', 'incomplete']), 'incomplete');
    assert.equal(combineStatus(['incomplete', 'failed']), 'failed');
    assert.equal(combineStatus(['passed']), 'passed');
  });
});
