/**
 * Generated values (ADR 0047) through the API, in-process and through Temporal: every run has a seed, and starting a
 * run with an earlier run's seed sends the same values. Skipped unless CW_TEST_PG_HOST is set; the Temporal mode also
 * needs CW_TEST_TEMPORAL=1.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pgSkip, RUN_MODES, startTestApi, type TestApi } from '../test-support.js';
import type { RunDetail, RunView } from './runs.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';

const FLOW = `flow: Register
id: test.register
context:
  msisdn: "\${gen.msisdn}"
data: [ { _label: Ann }, { _label: Ben } ]
steps:
  - id: register
    channel: api
    request: { method: POST, url: "\${env.baseUrl}/customers", body: { msisdn: "\${msisdn}", ref: "\${gen.digits(10)}" } }
    assert: { status: 200 }
  - id: lookup
    channel: api
    request: { url: "\${env.baseUrl}/customers/\${msisdn}" }
    assert: { status: 200 }
`;

for (const mode of RUN_MODES) describe(`generated values (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let seen: string[] = [];

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${body}`);
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-generated-'));
    await mkdir(join(root, 'team'));
    await writeFile(join(root, 'team', 'register.flow.yaml'), FLOW);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function run(body: Record<string, unknown>): Promise<{ run: RunDetail; requests: string[] }> {
    seen = [];
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', ...body } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = (started.body as RunView).id;
    let detail = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    for (let i = 0; i < 400 && ['queued', 'running'].includes(detail.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      detail = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    }
    assert.equal(detail.status, 'passed', JSON.stringify(detail.steps.map((s) => [s.row, s.stepId, s.message])));
    return { run: detail, requests: [...seen].sort() };
  }

  it('gives every run a seed, and repeats the same values when a run starts with it', async () => {
    const first = await run({});
    const seed = first.run.selection['seed'];
    assert.match(String(seed), /^[0-9a-f]{16}$/);
    assert.equal(first.run.summary?.['seed'], seed);
    assert.equal(first.requests.length, 4);
    // Each row has its own generated number, used in both of its steps.
    const posts = first.requests.filter((r) => r.startsWith('POST'));
    const numbers = posts.map((p) => (JSON.parse(p.slice(p.indexOf('{'))) as { msisdn: string }).msisdn);
    assert.equal(new Set(numbers).size, 2);
    for (const n of numbers) assert.ok(first.requests.includes(`GET /customers/${n} `), n);

    const again = await run({ seed });
    assert.equal(again.run.selection['seed'], seed);
    assert.deepEqual(again.requests, first.requests);

    const fresh = await run({});
    assert.notEqual(fresh.run.selection['seed'], seed);
    assert.notDeepEqual(fresh.requests, first.requests);
  });

  it('refuses a seed that is not letters, digits, "-" and "_"', async () => {
    const res = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', seed: 'has space' } });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(res.body), /seed is 1 to 64 letters/);
  });
});
