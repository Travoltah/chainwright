/** Generated values (ADR 0047): formats, and the same value for the same seed and place. */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { isValidSeed, newSeed, ValueGenerator } from './generate.js';
import { runFlowForRows } from './dataset-runner.js';
import { toJUnitXml } from './report/junit.js';
import { runFlow, runNextStep, startRun } from './runner.js';
import { createDefaultAdapters } from './adapters/registry.js';

describe('ValueGenerator', () => {
  const gen = new ValueGenerator({ seed: 'seed-1', flowId: 'f', row: null });

  it('makes each kind of value in its format', () => {
    assert.match(String(gen.value('uuid', [], 'a')), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(String(gen.value('digits', [6], 'a')), /^\d{6}$/);
    assert.match(String(gen.value('alnum', [10], 'a')), /^[a-z0-9]{10}$/);
    assert.match(String(gen.value('msisdn', [], 'a')), /^2547\d{8}$/);
    assert.match(String(gen.value('msisdn', ['25670'], 'a')), /^25670\d{7}$/);
    assert.match(String(gen.value('email', [], 'a')), /^cw-[a-z0-9]{10}@example\.test$/);
    assert.match(String(gen.value('email', ['qa.example.com'], 'a')), /@qa\.example\.com$/);
    for (let i = 0; i < 200; i++) {
      const n = gen.value('int', [-3, 3], `int-${i}`) as number;
      assert.ok(Number.isInteger(n) && n >= -3 && n <= 3, String(n));
      assert.ok(['gold', 'basic'].includes(String(gen.value('pick', ['gold', 'basic'], `pick-${i}`))));
    }
  });

  it('spreads values across the whole range', () => {
    const seen = new Set(Array.from({ length: 300 }, (_, i) => gen.value('int', [1, 6], `spread-${i}`)));
    assert.deepEqual([...seen].sort(), [1, 2, 3, 4, 5, 6]);
  });

  it('gives the same value for the same seed, flow, row and place, and a different one when any changes', () => {
    const v = gen.value('digits', [16], 'step:a.url#0.0');
    assert.equal(new ValueGenerator({ seed: 'seed-1', flowId: 'f', row: null }).value('digits', [16], 'step:a.url#0.0'), v);
    assert.notEqual(new ValueGenerator({ seed: 'seed-2', flowId: 'f', row: null }).value('digits', [16], 'step:a.url#0.0'), v);
    assert.notEqual(new ValueGenerator({ seed: 'seed-1', flowId: 'g', row: null }).value('digits', [16], 'step:a.url#0.0'), v);
    assert.notEqual(new ValueGenerator({ seed: 'seed-1', flowId: 'f', row: 2 }).value('digits', [16], 'step:a.url#0.0'), v);
    assert.notEqual(gen.value('digits', [16], 'step:a.url#0.1'), v);
  });

  it('makes and checks seeds', () => {
    assert.match(newSeed(), /^[0-9a-f]{16}$/);
    assert.notEqual(newSeed(), newSeed());
    assert.ok(isValidSeed('3f9a1c0b7e2d4a65') && isValidSeed('nightly_run-7'));
    assert.ok(!isValidSeed('') && !isValidSeed('has space') && !isValidSeed('x'.repeat(65)));
  });
});

describe('generated values in runs', () => {
  let server: Server;
  let base = '';
  let hits: { url: string; body: string }[] = [];
  let failOnce = true;

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        hits.push({ url: req.url ?? '', body });
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/flaky') && failOnce) {
          failOnce = false;
          res.statusCode = 503;
          return res.end('{}');
        }
        res.end(JSON.stringify({ echo: body ? (JSON.parse(body) as unknown) : null }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const flowOf = (yaml: string): Flow => {
    const { flow, issues } = parseFlow(yaml);
    assert.ok(flow, JSON.stringify(issues));
    return flow;
  };
  const register = (): Flow =>
    flowOf(`flow: Register a customer
id: test.register
context:
  msisdn: "\${gen.msisdn}"
steps:
  - id: register
    channel: api
    request: { method: POST, url: "\${env.base}/customers", body: { msisdn: "\${msisdn}", ref: "REF-\${gen.digits(8)}", id: "\${gen.uuid}" } }
    extract: { msisdn: body.echo.msisdn, ref: body.echo.ref }
    assert: { status: 200, body.echo.msisdn: "\${msisdn}" }
  - id: lookup
    channel: api
    request: { url: "\${env.base}/flaky/\${msisdn}?again=\${gen.digits(8)}" }
    retry: { attempts: 2, delay: 10ms }
    assert: { status: 200 }
`);

  it('passes, reads one context value in every step, keeps values across retries, and repeats them with the seed', async () => {
    hits = [];
    failOnce = true;
    const first = await runFlow(register(), { env: { base } });
    assert.equal(first.status, 'passed', JSON.stringify(first.steps.map((s) => s.message)));
    assert.match(first.seed ?? '', /^[0-9a-f]{16}$/);
    const msisdn = first.steps[0]?.extracted['msisdn'];
    assert.match(String(msisdn), /^2547\d{8}$/);
    assert.equal(hits[1]?.url, hits[2]?.url, 'the retry sends the same generated values');
    assert.ok(hits[1]?.url.startsWith(`/flaky/${String(msisdn)}?again=`), 'context value is the same in the second step');
    const firstHits = hits.map((h) => h.url + h.body);

    hits = [];
    failOnce = true;
    const again = await runFlow(register(), { env: { base }, seed: first.seed ?? '' });
    assert.equal(again.seed, first.seed);
    assert.deepEqual(hits.map((h) => h.url + h.body), firstHits, 'the same seed sends exactly the same requests');

    hits = [];
    failOnce = false;
    await runFlow(register(), { env: { base }, seed: 'another-seed' });
    assert.notEqual(hits[0]?.body, firstHits[0]?.slice('/customers'.length));
  });

  it('gives each data row its own values from one seed, and puts the seed in the result and JUnit', async () => {
    hits = [];
    failOnce = false;
    const result = await runFlowForRows(register(), [{ _label: 'a' }, { _label: 'b' }], { env: { base }, seed: 'rows-seed' });
    assert.equal(result.seed, 'rows-seed');
    const bodies = hits.filter((h) => h.url === '/customers').map((h) => h.body);
    assert.equal(bodies.length, 2);
    assert.notEqual(bodies[0], bodies[1]);
    assert.match(toJUnitXml(result), /<property name="chainwright\.seed" value="rows-seed"\/>/);
  });

  it('works step by step from a stored state, as orchestrated runs do', async () => {
    hits = [];
    failOnce = false;
    const flow = register();
    const adapters = createDefaultAdapters();
    try {
      let state = startRun(flow, { seed: 'state-seed', row: 3 });
      for (;;) {
        // A fresh copy each time, as if the state went through Postgres between activities.
        const next = await runNextStep(flow, JSON.parse(JSON.stringify(state)), { adapters, env: { base } });
        if (!next) break;
        state = next.state;
      }
    } finally {
      await adapters.close();
    }
    const stepwise = hits.map((h) => h.url + h.body);
    hits = [];
    await runFlowForRows(flow, [{}], { env: { base }, seed: 'state-seed', rowNumbers: [3] });
    assert.deepEqual(hits.map((h) => h.url + h.body), stepwise);
  });
});
