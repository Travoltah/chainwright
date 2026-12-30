import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow, type RunEvent } from './runner.js';
import { toJUnitXml } from './report/junit.js';
import { MASK } from './mask.js';
import { AdapterRegistry } from './adapters/registry.js';

/** A tiny fake core-banking API used by the tests. */
let server: Server;
let baseUrl = '';
let flakyHits = 0;
const received: { url: string; auth?: string; body: string }[] = [];

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      received.push({ url: req.url ?? '', auth: req.headers.authorization, body });
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/cashout' && req.method === 'POST') return json(201, { ref: 'TX9F2K', amount: 500, fee: 10 });
      if (req.url === '/transactions/TX9F2K') return json(200, { ref: 'TX9F2K', state: 'COMPLETED', amount: 500 });
      if (req.url === '/wallets/2547004410') return json(200, { balance: '11,940.00' });
      if (req.url === '/reversals' && req.method === 'POST') return json(202, { accepted: true });
      if (req.url === '/flaky') {
        flakyHits++;
        return flakyHits < 2 ? json(503, { error: 'busy' }) : json(200, { ok: true });
      }
      if (req.url === '/slow') {
        setTimeout(() => json(200, { ok: true }), 2_000);
        return;
      }
      if (req.url === '/receipt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('Transaction successful. Ref TX9F2K. New balance 11,940.00');
        return;
      }
      json(404, { error: 'not found' });
    });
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
  assert.ok(flow, `flow should be valid: ${JSON.stringify(issues)}`);
  return flow;
}

describe('runFlow', () => {
  it('chains values between steps and passes checks', async () => {
    const flow = flowFrom(`
flow: Cash-out over API
id: payments.cash-out-api
context: { amount: 500, fee: 10, starting: 12450 }
steps:
  - id: cashout
    channel: api
    request: { method: POST, url: "\${env.api}/cashout", body: { amount: "\${amount}" } }
    extract: { txnRef: body.ref }
    assert: { status: 201 }
  - id: verify
    channel: api
    request: { url: "\${env.api}/transactions/\${cashout.txnRef}" }
    assert:
      status: 200
      body.state: COMPLETED
      body.amount: "\${amount}"
  - id: balance
    channel: api
    request: { url: "\${env.api}/wallets/2547004410" }
    assert:
      body.balance: "\${starting - amount - fee}"
  - id: receipt
    channel: api
    request: { url: "\${env.api}/receipt" }
    extract: { ref: "regex:Ref (\\\\w+)" }
    assert: { body: "contains:\${cashout.txnRef}" }
`);
    const events: RunEvent['type'][] = [];
    const result = await runFlow(flow, { env: { api: baseUrl }, onEvent: (e) => events.push(e.type) });
    assert.equal(result.status, 'passed', JSON.stringify(result.steps.map((s) => s.message)));
    assert.deepEqual(
      result.steps.map((s) => s.status),
      ['passed', 'passed', 'passed', 'passed'],
    );
    assert.equal(result.steps[0]?.extracted['txnRef'], 'TX9F2K');
    assert.equal(result.steps[3]?.extracted['ref'], 'TX9F2K');
    assert.equal(JSON.parse(received.find((r) => r.url === '/cashout')?.body ?? '{}').amount, 500);
    assert.equal(events.at(-1), 'run:end');
    assert.equal(events.filter((e) => e === 'step:start').length, 4);
  });

  it('stops after a failed check, skips the rest and still cleans up', async () => {
    const flow = flowFrom(`
flow: Failing flow
id: test.failing
steps:
  - id: verify
    channel: api
    request: { url: "\${env.api}/transactions/TX9F2K" }
    assert: { body.state: REVERSED, status: "lt:300" }
  - id: later
    channel: api
    request: { url: "\${env.api}/receipt" }
teardown:
  - id: cleanup
    channel: api
    request: { method: POST, url: "\${env.api}/reversals" }
    assert: { status: 202 }
`);
    const result = await runFlow(flow, { env: { api: baseUrl } });
    assert.equal(result.status, 'failed');
    assert.deepEqual(
      result.steps.map((s) => [s.id, s.status]),
      [
        ['verify', 'failed'],
        ['later', 'skipped'],
        ['cleanup', 'passed'],
      ],
    );
    assert.match(result.steps[0]?.message ?? '', /body\.state: expected to be "REVERSED", got "COMPLETED"/);
    assert.equal(result.steps[0]?.assertions.filter((a) => a.pass).length, 1);
  });

  it('masks secrets in messages and evidence', async () => {
    const flow = flowFrom(`
flow: Secret flow
id: test.secret
steps:
  - id: call
    channel: api
    request:
      url: "\${env.api}/transactions/TX9F2K"
      headers: { X-Pin: "\${secrets.pin}" }
    assert: { body.state: "eq:\${secrets.pin}" }
`);
    const result = await runFlow(flow, { env: { api: baseUrl }, secrets: { pin: '4321' } });
    const shown = JSON.stringify(result);
    assert.ok(!shown.includes('4321'), 'secret must not appear anywhere in the result');
    assert.ok(shown.includes(MASK));
    assert.equal(result.steps[0]?.status, 'failed');
  });

  it('marks plain-English steps as not compiled and the run as incomplete', async () => {
    const flow = flowFrom(`
flow: Intent only
id: test.intent
steps:
  - id: portal
    channel: web
    intent: Open the agent portal
  - id: after
    channel: api
    request: { url: "\${env.api}/receipt" }
`);
    const result = await runFlow(flow, { env: { api: baseUrl } });
    assert.equal(result.status, 'incomplete');
    assert.deepEqual(
      result.steps.map((s) => s.status),
      ['not_compiled', 'skipped'],
    );
    assert.equal(result.steps[0]?.label, 'Open the agent portal');
    assert.match(result.steps[0]?.message ?? '', /Add the Web details to run it, or have the AI Author write them: cw author, or "Ask the Author to write the steps"/);
  });

  it('reports channels that have no runner as errors', async () => {
    const flow = flowFrom(`
flow: Load
id: test.perf
steps:
  - id: load
    channel: perf
    profile: { users: 10, duration: 1m }
    request: { url: "http://127.0.0.1:9/" }
`);
    const result = await runFlow(flow, { adapters: new AdapterRegistry() });
    assert.equal(result.status, 'failed');
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /No runner is available for the Performance channel/);
    // With the default runners, a load test without a perf: section sends nothing and says what to add.
    const unconfigured = await runFlow(flow);
    assert.match(unconfigured.steps[0]?.message ?? '', /Load tests run only against hosts the environment allows\. Add a perf: section/);
  });

  it('retries until the step passes', async () => {
    flakyHits = 0;
    const flow = flowFrom(`
flow: Retry
id: test.retry
steps:
  - id: flaky
    channel: api
    request: { url: "\${env.api}/flaky" }
    assert: { status: 200 }
    retry: { attempts: 3, delay: 10ms }
`);
    const result = await runFlow(flow, { env: { api: baseUrl } });
    assert.equal(result.steps[0]?.status, 'passed');
    assert.equal(result.steps[0]?.attempts, 2);
  });

  it('times out slow steps', async () => {
    const flow = flowFrom(`
flow: Slow
id: test.slow
steps:
  - id: slow
    channel: api
    request: { url: "\${env.api}/slow" }
    timeout: 150ms
`);
    const t0 = Date.now();
    const result = await runFlow(flow, { env: { api: baseUrl } });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /Timed out after 150 ms/);
    assert.ok(Date.now() - t0 < 1_500, 'should not wait for the slow response');
  });

  it('skips cleanup steps that need values from steps that never ran', async () => {
    const flow = flowFrom(`
flow: Cleanup dependency
id: test.cleanup
steps:
  - id: broken
    channel: api
    request: { url: "\${env.api}/transactions/NOPE" }
    assert: { status: 200 }
  - id: create
    channel: api
    request: { method: POST, url: "\${env.api}/cashout" }
    extract: { txnRef: body.ref }
teardown:
  - id: reverse
    channel: api
    request: { method: POST, url: "\${env.api}/reversals", body: { ref: "\${create.txnRef}" } }
  - id: always
    channel: api
    request: { method: POST, url: "\${env.api}/reversals" }
`);
    const result = await runFlow(flow, { env: { api: baseUrl } });
    assert.deepEqual(
      result.steps.map((s) => [s.id, s.status]),
      [
        ['broken', 'failed'],
        ['create', 'skipped'],
        ['reverse', 'skipped'],
        ['always', 'passed'],
      ],
    );
    assert.match(result.steps[2]?.message ?? '', /needs values from steps that did not run: create/);
  });

  it('reports a missing value as an error before calling the channel', async () => {
    const flow = flowFrom(`
flow: Missing env
id: test.missing
steps:
  - id: call
    channel: api
    request: { url: "\${env.nowhere}/x" }
`);
    const result = await runFlow(flow, { env: {} });
    assert.equal(result.steps[0]?.status, 'error');
    assert.match(result.steps[0]?.message ?? '', /"env\.nowhere" has no value/);
  });

  it('writes JUnit XML with failures and skips', async () => {
    const flow = flowFrom(`
flow: Junit <flow> & co
id: test.junit
steps:
  - id: verify
    channel: api
    name: Check the transaction state
    request: { url: "\${env.api}/transactions/TX9F2K" }
    assert: { body.state: REVERSED }
  - id: later
    channel: web
    intent: Open the portal
`);
    const xmlText = toJUnitXml(await runFlow(flow, { env: { api: baseUrl } }));
    assert.match(xmlText, /<testsuite name="Junit &lt;flow&gt; &amp; co" tests="2" failures="1" errors="0" skipped="1"/);
    assert.match(xmlText, /name="verify: Check the transaction state"/);
    assert.match(xmlText, /<failure message="body\.state: expected to be &quot;REVERSED&quot;/);
  });
});
