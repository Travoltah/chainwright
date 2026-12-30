import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseFlow, type Flow } from '@chainwright/flow-schema';
import { runFlow } from '../runner.js';
import { fakeK6, k6Installed } from '../testing.js';
import { hostAllowed, judge, k6Script, measure, parsePerfConfig, percentile, PERF_RESULTS_TYPE, PerfAdapter, type K6Command, type LoadTestResults, type PerfConfig } from './perf.js';
import { HttpAdapter } from './http.js';
import { AdapterRegistry } from './registry.js';

function flowFrom(text: string): Flow {
  const parsed = parseFlow(text);
  assert.ok(parsed.flow, JSON.stringify(parsed.issues));
  return parsed.flow;
}

describe('load tests: the parts (ADR 0063)', () => {
  it('allows only the hosts the environment lists', () => {
    const hosts = ['api.staging.example.com', '*.test.example.com', '127.0.0.1:8080'];
    assert.equal(hostAllowed(new URL('https://api.staging.example.com/x'), hosts), true);
    assert.equal(hostAllowed(new URL('https://pay.test.example.com/x'), hosts), true);
    assert.equal(hostAllowed(new URL('http://127.0.0.1:8080/'), hosts), true);
    assert.equal(hostAllowed(new URL('http://127.0.0.1:9090/'), hosts), false);
    assert.equal(hostAllowed(new URL('https://example.com/'), hosts), false);
    assert.equal(hostAllowed(new URL('https://evil-test.example.com.attacker.net/'), hosts), false);
  });

  it('reads the perf: section and explains mistakes', () => {
    assert.deepEqual(parsePerfConfig({ hosts: ['api.example.com'] }), { hosts: ['api.example.com'], maxUsers: 100, maxDuration: '10m', k6: 'k6' });
    assert.equal(parsePerfConfig(undefined), undefined);
    assert.throws(() => parsePerfConfig({ hosts: [] }), /perf\.hosts: List at least one host/);
    assert.throws(() => parsePerfConfig({ hosts: ['https://api.example.com'] }), /without http:\/\//);
  });

  it('writes a k6 script with the profile and thresholds, and nothing from the request', () => {
    const script = k6Script({ users: 20, rampUp: '10s', duration: '1m', thinkTime: '500ms', thresholds: { p95: '800ms', p50: '200ms', errors: '0.5%', throughput: '15/s' } }, [200, 202]);
    assert.match(script, /"executor": "ramping-vus"/);
    assert.match(script, /"duration": "10000ms",\s*"target": 20/);
    assert.match(script, /"duration": "60000ms",\s*"target": 20/);
    assert.match(script, /"med<=200",\s*"p\(95\)<=800"/);
    assert.match(script, /"rate<=0\.005"/);
    assert.match(script, /"rate>=15"/);
    assert.match(script, /http\.expectedStatuses\(200, 202\)/);
    assert.match(script, /sleep\(0\.5\)/);
    assert.match(script, /JSON\.parse\(__ENV\.CW_REQUEST\)/);
    const steady = k6Script({ users: 3, duration: '5s' }, undefined);
    assert.match(steady, /"executor": "constant-vus"/);
    assert.match(steady, /"http_req_failed": \[\s*"rate<=0\.01"\s*\]/, 'errors: 1% when no thresholds are given');
    assert.match(steady, /expectedStatuses\(\{ min: 100, max: 399 \}\)/);
  });

  it('works out percentiles and buckets from k6 output, and names missed thresholds in words', async () => {
    assert.equal(percentile([10, 20, 30, 40], 50), 25);
    assert.equal(percentile(new Float64Array([5]), 95), 5);
    const dir = await mkdtemp(join(tmpdir(), 'cw-perf-test-'));
    try {
      const file = join(dir, 'out.json');
      const t0 = Date.parse('2026-12-30T10:00:00.000Z');
      const lines: string[] = ['{"type":"Metric","metric":"http_req_duration","data":{"type":"trend"}}'];
      for (let i = 0; i < 100; i++) {
        const time = new Date(t0 + i * 100).toISOString();
        lines.push(JSON.stringify({ type: 'Point', metric: 'http_req_duration', data: { time, value: i + 1, tags: {} } }));
        lines.push(JSON.stringify({ type: 'Point', metric: 'http_req_failed', data: { time, value: i % 10 === 0 ? 1 : 0, tags: {} } }));
        lines.push(JSON.stringify({ type: 'Point', metric: 'http_reqs', data: { time, value: 1, tags: {} } }));
      }
      await writeFile(file, `${lines.join('\n')}\n`);
      const m = await measure(file);
      assert.equal(m.requests, 100);
      assert.equal(m.failed, 10);
      assert.equal(m.durationMs, 9_900);
      assert.deepEqual(m.latency, { avg: 50.5, p50: 50.5, p90: 90.1, p95: 95.1, p99: 99, max: 100 });
      // The last slice ran for 4.9 seconds (to the last point), so its rate is over 4.9 seconds, not 5.
      assert.deepEqual(m.series.map((b) => [b.at, b.requests, b.failed, b.throughput]), [[0, 50, 5, 10], [5, 50, 5, 10.2]]);
      const { results, missed } = judge({ p95: '50ms', errors: '1%', throughput: '20/s', max: '1s' }, m, 10.1);
      assert.deepEqual(results.map((r) => [r.name, r.passed]), [['p95', false], ['max', true], ['errors', false], ['throughput', false]]);
      assert.deepEqual(missed, [
        '95% of responses took up to 95 ms; the limit is 50 ms',
        '10% of requests failed (10 of 100); the limit is 1%',
        'the test made 10.1 requests a second; at least 20/s was asked for',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** Runs flows with a perf step against a stand-in server, through `k6` (the fake, or the real one). */
function loadTests(name: string, k6: K6Command | undefined, options: { skip?: string | false } = {}): void {
  describe(name, { skip: options.skip ?? false }, () => {
    let server: Server;
    let base = '';
    const tokens = new Set<string>();
    before(async () => {
      server = createServer((req, res) => {
        tokens.add(req.headers.authorization ?? '');
        const url = new URL(req.url ?? '/', 'http://x');
        const wait = Number(url.searchParams.get('wait') ?? 0);
        setTimeout(() => {
          res.writeHead(url.pathname === '/broken' ? 500 : 200, { 'content-type': 'application/json' });
          res.end('{"balance":100}');
        }, wait);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => new Promise<void>((r) => server.close(() => r())));

    const config: PerfConfig = { hosts: ['127.0.0.1'], maxUsers: 20, maxDuration: '1m', k6: 'k6' };
    const adapters = (perf: PerfConfig | undefined): AdapterRegistry => new AdapterRegistry().register(new HttpAdapter()).register(new PerfAdapter(perf, k6));
    const flow = (path: string, perf: string): Flow =>
      flowFrom(`
flow: Balance under load
id: test.perf
steps:
  - id: balance
    channel: api
    request:
      url: "\${env.base}${path}"
      headers: { authorization: "Bearer \${secrets.token}" }
  - id: load
    channel: perf
    request: { from: balance }
${perf}
`);

    it('passes when the thresholds are met, with the request copied from the API step and the secret kept out of the script', async () => {
      const result = await runFlow(flow('/balance', '    profile: { users: 3, duration: 2s, thresholds: { p95: 2s, errors: 1% } }'), {
        env: { base },
        secrets: { token: 's3cret-load-token' },
        adapters: adapters(config),
      });
      const load = result.steps[1];
      assert.equal(load?.status, 'passed', load?.message);
      assert.ok(tokens.has('Bearer s3cret-load-token'), 'the load test sent the secret in the header');
      const script = load?.evidence.find((e) => e.label === 'k6 script')?.content ?? '';
      assert.doesNotMatch(script, /s3cret|balance|127\.0\.0\.1/, 'the script holds nothing from the flow');
      assert.match(load?.evidence.find((e) => e.label === 'Load test summary')?.content ?? '', /requests from 3 users in .*\n.*\n✓ p95 2s\n✓ errors 1%/);
      const { result: numbers, series } = JSON.parse(load?.evidence.find((e) => e.contentType === PERF_RESULTS_TYPE)?.content ?? '{}') as LoadTestResults;
      assert.ok(series.length >= 1 && series.reduce((n, b) => n + b.requests, 0) === numbers.requests, 'the buckets hold every request');
      assert.equal(numbers.users, 3);
      assert.deepEqual(numbers.thresholds.map((t) => [t.name, t.limit, t.passed]), [['p95', '2s', true], ['errors', '1%', true]]);
    });

    it('fails when a threshold is missed, saying which in plain words', async () => {
      const slow = await runFlow(flow('/balance?wait=150', '    profile: { users: 2, duration: 2s, thresholds: { p95: 50ms } }'), { env: { base }, secrets: { token: 't' }, adapters: adapters(config) });
      assert.equal(slow.steps[1]?.status, 'failed');
      assert.match(slow.steps[1]?.message ?? '', /The load test missed a threshold: 95% of responses took up to \d+ ms; the limit is 50 ms/);
      const broken = await runFlow(flow('/broken', '    profile: { users: 2, duration: 2s }'), { env: { base }, secrets: { token: 't' }, adapters: adapters(config) });
      assert.equal(broken.steps[0]?.status, 'passed', 'the API step has no checks of its own');
      assert.equal(broken.steps[1]?.status, 'failed');
      assert.match(broken.steps[1]?.message ?? '', /100% of requests failed \(\d+ of \d+\); the limit is 1%/);
      const expected = await runFlow(flow('/broken', '    profile: { users: 1, duration: 2s }\n    expect: { status: 500 }'), { env: { base }, secrets: { token: 't' }, adapters: adapters(config) });
      assert.equal(expected.steps[1]?.status, 'passed', expected.steps[1]?.message);
    });

    it('sends no load to hosts the environment does not allow, or beyond its limits', async () => {
      const none = await runFlow(flow('/balance', '    profile: { users: 1, duration: 2s }'), { env: { base }, secrets: { token: 't' }, adapters: adapters(undefined) });
      assert.equal(none.steps[1]?.status, 'error');
      assert.match(none.steps[1]?.message ?? '', /Add a perf: section to the environment/);
      const other = await runFlow(flow('/balance', '    profile: { users: 1, duration: 2s }'), { env: { base }, secrets: { token: 't' }, adapters: adapters({ ...config, hosts: ['api.example.com'] }) });
      assert.match(other.steps[1]?.message ?? '', /Load tests may not call 127\.0\.0\.1:\d+: it is not in perf\.hosts \(api\.example\.com\)/);
      const many = await runFlow(flow('/balance', '    profile: { users: 50, duration: 2s }'), { env: { base }, secrets: { token: 't' }, adapters: adapters(config) });
      assert.match(many.steps[1]?.message ?? '', /asks for 50 users; perf\.maxUsers allows 20/);
      const long = await runFlow(flow('/balance', '    profile: { users: 1, rampUp: 30s, duration: 45s }'), { env: { base }, secrets: { token: 't' }, adapters: adapters(config) });
      assert.match(long.steps[1]?.message ?? '', /lasts 75 s \(rampUp and duration\); perf\.maxDuration allows 1m/);
    });
  });
}

loadTests('load tests with a stand-in k6', fakeK6);
loadTests('load tests with k6 (ADR 0063)', undefined, { skip: k6Installed() ? false : 'k6 is not installed (CI installs it)' });

describe('load tests when k6 cannot run', () => {
  it('says how to install k6, and what k6 said when it stopped', async () => {
    const flow = flowFrom('flow: X\nid: x\nsteps:\n  - id: load\n    channel: perf\n    request: { url: "http://127.0.0.1:9/" }\n    profile: { users: 1, duration: 1s }\n');
    const config: PerfConfig = { hosts: ['127.0.0.1'], maxUsers: 5, maxDuration: '1m', k6: 'k6' };
    const missing = await runFlow(flow, { adapters: new AdapterRegistry().register(new PerfAdapter({ ...config, k6: 'cw-no-such-k6' })) });
    assert.equal(missing.steps[0]?.status, 'error');
    assert.match(missing.steps[0]?.message ?? '', /k6 is not installed here \(looked for "cw-no-such-k6"\)\. Install it/);
    process.env['FAKE_K6_EXIT'] = '107';
    try {
      const stopped = await runFlow(flow, { adapters: new AdapterRegistry().register(new PerfAdapter(config, fakeK6)) });
      assert.match(stopped.steps[0]?.message ?? '', /k6 stopped with exit code 107 before the test finished:\nfake k6: asked to fail/);
    } finally {
      delete process.env['FAKE_K6_EXIT'];
    }
  });
});
