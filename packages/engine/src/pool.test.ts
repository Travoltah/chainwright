/** Pools (ADR 0047): leasing rows within one process, and runs that lease them. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlowForRows } from './dataset-runner.js';
import { listingOf, loadFlowFile } from './flow-source.js';
import { LocalPoolLeaser, PoolWaitError, poolUseOf, poolWaitMessage, type PoolLease } from './pool.js';
import { toJUnitXml } from './report/junit.js';
import { runSuite } from './suite-runner.js';

let dir = '';
let server: Server;
let base = '';
/** Requests being answered now per agent, and every time two overlapped on one agent. */
const busy = new Map<string, number>();
let clashes: string[] = [];
let mostAtOnce = 0;
let atOnce = 0;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cw-pools-'));
  await mkdir(join(dir, 'data-sets'));
  // /agent/<key>/<ms> answers after a delay, noting when two requests used the same agent at the same time.
  server = createServer((req, res) => {
    const [, key = '', ms = '0'] = /^\/agent\/([^/]+)\/(\d+)/.exec(req.url ?? '') ?? [];
    const now = (busy.get(key) ?? 0) + 1;
    busy.set(key, now);
    if (now > 1) clashes.push(key);
    atOnce++;
    mostAtOnce = Math.max(mostAtOnce, atOnce);
    setTimeout(() => {
      busy.set(key, (busy.get(key) ?? 1) - 1);
      atOnce--;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ key }));
    }, Number(ms));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

function poolFlow(id: string, data: string, ms = 80, extra = ''): Flow {
  const { flow, issues } = parseFlow(
    `flow: Flow ${id}\nid: ${id}\ndata: ${data}\n${extra}steps:\n  - id: call\n    channel: api\n    request: { url: "\${env.api}/agent/\${data._key}/${ms}" }\n    assert: { status: 200 }\n`,
  );
  assert.ok(flow, JSON.stringify(issues));
  return flow;
}

const agents = [{ _key: 'a1', _label: 'Agent 1' }, { _key: 'a2', _label: 'Agent 2' }];

describe('LocalPoolLeaser', () => {
  it('leases free rows, then hands a released row to the run that waited longest', async () => {
    const leaser = new LocalPoolLeaser();
    const first = await leaser.lease({ pool: 'agents', rows: agents, waitMs: 1000, holder: 'a.flow.yaml' });
    const second = await leaser.lease({ pool: 'agents', rows: agents, waitMs: 1000, holder: 'b.flow.yaml' });
    assert.deepEqual([first.key, first.row, first.label, second.key], ['a1', 1, 'Agent 1', 'a2']);

    const order: string[] = [];
    const waiting = [
      leaser.lease({ pool: 'agents', rows: agents, waitMs: 1000, holder: 'c' }).then((l) => (order.push(`c:${l.key}`), l)),
      leaser.lease({ pool: 'agents', rows: agents, waitMs: 1000, holder: 'd' }).then((l) => (order.push(`d:${l.key}`), l)),
    ];
    await second.release();
    await second.release(); // releasing twice frees the row once
    await first.release();
    const [c, d] = (await Promise.all(waiting)) as [PoolLease, PoolLease];
    assert.deepEqual(order, ['c:a2', 'd:a1']);
    // Other pools are separate.
    const other = await leaser.lease({ pool: 'tills', rows: agents, waitMs: 10, holder: 'e' });
    assert.equal(other.key, 'a1');
    await Promise.all([c.release(), d.release(), other.release()]);
  });

  it('gives up after wait with a message naming the pool and who holds its rows', async () => {
    const leaser = new LocalPoolLeaser();
    const held = await leaser.lease({ pool: 'agents', rows: [agents[0] ?? {}], waitMs: 10, holder: 'flows/a.flow.yaml' });
    await assert.rejects(
      leaser.lease({ pool: 'agents', rows: [agents[0] ?? {}], waitMs: 30, holder: 'flows/b.flow.yaml' }),
      (e: Error) => e instanceof PoolWaitError && e.message === poolWaitMessage('agents', 30, ['flows/a.flow.yaml']),
    );
    assert.equal(
      poolWaitMessage('agents', 600_000, ['x', 'x', 'y']),
      'No row of the pool "agents" came free within 10m. Its rows are held by x, y. Add rows to the pool, raise wait, or run fewer flows or rows at the same time.',
    );
    // A cancelled run stops waiting.
    const controller = new AbortController();
    const waiting = leaser.lease({ pool: 'agents', rows: [agents[0] ?? {}], waitMs: 5000, holder: 'c', signal: controller.signal });
    controller.abort();
    await assert.rejects(waiting, /cancelled while it waited for a row of the pool "agents"/);
    await held.release();
  });
});

describe('runs on a pool', () => {
  it('runs two parallel flows on a one-row pool one after the other, never together', async () => {
    clashes = [];
    mostAtOnce = 0;
    const one = [{ _key: 'only' }];
    const pool = poolUseOf(poolFlow('x', '{ pool: agents }'));
    assert.deepEqual(pool, { name: 'agents', take: 1, waitMs: 600_000 });
    const suite = await runSuite(
      [
        { file: 'a.flow.yaml', flow: poolFlow('a', '{ pool: agents }', 150), rows: one, pool },
        { file: 'b.flow.yaml', flow: poolFlow('b', '{ pool: agents }', 150), rows: one, pool },
      ],
      { env: { api: base }, parallelFlows: 2 },
    );
    assert.equal(suite.status, 'passed', JSON.stringify(suite.flows.map((f) => f.result), null, 1));
    assert.deepEqual(clashes, []);
    assert.equal(mostAtOnce, 1);
    const leased = suite.flows.map((f) => ('rows' in f.result ? f.result.rows.map((r) => r.lease) : []));
    assert.deepEqual(leased, [[{ pool: 'agents', key: 'only' }], [{ pool: 'agents', key: 'only' }]]);
  });

  it('runs take times, parallel runs on different rows, each reading its own row', async () => {
    clashes = [];
    mostAtOnce = 0;
    const flow = poolFlow('p', '{ pool: agents, take: 2 }', 120, 'parallelRows: 2\n');
    const pool = poolUseOf(flow);
    assert.ok(pool);
    const result = await runFlowForRows(flow, agents, { env: { api: base }, pool, concurrency: 2 });
    assert.equal(result.status, 'passed');
    assert.equal(mostAtOnce, 2);
    assert.deepEqual(clashes, []);
    assert.deepEqual(result.rows.map((r) => [r.row, r.label, r.lease?.key]).sort(), [
      [1, 'Agent 1', 'a1'],
      [2, 'Agent 2', 'a2'],
    ]);
  });

  it('fails a run that waits too long for a row, without running a step, and reports why', async () => {
    const flow = poolFlow('w', '{ pool: agents, take: 2, wait: 50ms }', 200, 'parallelRows: 2\n');
    const pool = poolUseOf(flow);
    assert.ok(pool);
    const result = await runFlowForRows(flow, [{ _key: 'only' }], { env: { api: base }, pool, concurrency: 2, holder: 'flows/w.flow.yaml' });
    assert.equal(result.status, 'failed');
    const waited = result.rows.find((r) => r.row === 0);
    assert.ok(waited, JSON.stringify(result.rows));
    assert.equal(waited.label, 'Run 2 of 2: no free row in the pool "agents"');
    assert.deepEqual(waited.result.steps, []);
    assert.match(waited.result.error ?? '', /No row of the pool "agents" came free within 50ms\. Its rows are held by flows\/w\.flow\.yaml\./);
    assert.equal(result.rows.find((r) => r.row === 1)?.result.status, 'passed');
    const xml = toJUnitXml(result);
    assert.match(xml, /<testcase classname="w\.row0\.start" name="Start the run"[^>]*>\n\s*<error message="No row of the pool &quot;agents&quot;/);
  });
});

describe('pools in flow files', () => {
  it('reads the pool from the data sets folder, checks its keys and lists take as the number of runs', async () => {
    await writeFile(join(dir, 'data-sets', 'agents.csv'), '_key,_label,msisdn\na1,Agent 1,254700000001\na2,Agent 2,254700000002\n');
    await writeFile(join(dir, 'data-sets', 'clash.csv'), '_key,msisdn\na1,254700000001\na1,254700000002\n');
    const write = async (name: string, data: string): Promise<string> => {
      const file = join(dir, `${name}.flow.yaml`);
      await writeFile(file, `flow: ${name}\nid: test.${name}\ndata: ${data}\nsteps:\n  - { id: s, channel: api, request: { url: "http://x/\${data.msisdn}" } }\n`);
      return file;
    };
    const options = { dataSets: join(dir, 'data-sets'), dataSetsLabel: 'data-sets' };

    const ok = await loadFlowFile(await write('ok', '{ pool: agents, take: 2 }'), dir, options);
    assert.deepEqual(ok.issues, []);
    assert.equal(ok.rows?.length, 2);
    const listing = listingOf(ok);
    assert.equal('rows' in listing ? listing.rows : undefined, 2);

    const many = await loadFlowFile(await write('many', '{ pool: agents, take: 3 }'), dir, options);
    assert.ok(many.flow);
    assert.match(many.issues.map((i) => i.message).join('\n'), /take is 3 but the pool "agents" has 2 row\(s\), so some runs of this flow wait/);

    const clash = await loadFlowFile(await write('clash', '{ pool: clash }'), dir, options);
    assert.equal(clash.flow, undefined);
    assert.match(clash.issues.map((i) => i.message).join('\n'), /Pool clash: rows 1 and 2 have the same _key "a1"/);

    const missing = await loadFlowFile(await write('missing', '{ pool: nobody }'), dir, options);
    assert.ok(missing.flow);
    assert.equal(missing.rows, undefined);
    assert.match(missing.issues.map((i) => i.message).join('\n'), /Pool "nobody" is not in data-sets: add nobody\.csv/);
  });
});
