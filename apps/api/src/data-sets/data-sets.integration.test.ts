/**
 * Data sets stored in the project (build plan 11.3b, ADR 0047): the routes, and runs that copy a data set's rows
 * when they start, in-process and through Temporal. Skipped unless CW_TEST_PG_HOST is set; the Temporal mode also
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
import type { RunDetail, RunView } from '../runs/runs.controller.js';
import type { DataSetSummary, DataSetView } from './data-sets.controller.js';

const OWNER = 'bootstrap-for-tests-only-0123456789abcdef';
const PIN_7 = 'pin-of-agent-7-from-the-vault-5501';
const PIN_8 = 'pin-of-agent-8-from-the-vault-5502';

const FLOW = `flow: Agent login
id: test.agents
data: { set: agents }
steps:
  - id: login
    channel: api
    request: { method: POST, url: "\${env.baseUrl}/login", body: { agent: "\${data.agent}", pin: "\${data.pin}" } }
    assert: { status: 200, body.pin: "\${data.pin}" }
`;

for (const mode of RUN_MODES) describe(`data sets (integration, ${mode})`, { skip: pgSkip }, () => {
  let api: TestApi;
  let server: Server;
  let root: string;
  let pins: string[] = [];

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { pin?: string };
        pins.push(parsed.pin ?? '');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ pin: parsed.pin }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    root = await mkdtemp(join(tmpdir(), 'cw-api-data-sets-'));
    await mkdir(join(root, 'team'));
    await mkdir(join(root, 'secrets'));
    await writeFile(join(root, 'secrets', 'agent_07_pin'), `${PIN_7}\n`);
    await writeFile(join(root, 'secrets', 'agent_08_pin'), `${PIN_8}\n`);
    await writeFile(join(root, 'team', 'agents.flow.yaml'), FLOW);
    api = await startTestApi({ executor: mode, bootstrapToken: OWNER, flowsRoot: root, secretsDir: join(root, 'secrets') });
    await api.call('POST', '/v1/projects', { token: OWNER, body: { slug: 'team', name: 'Team', flowsPath: 'team' } });
    await api.call('PUT', '/v1/projects/team/environments/local', { token: OWNER, body: { env: { baseUrl } } });
  });

  after(async () => {
    await api?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function finished(id: string): Promise<RunDetail> {
    let run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    for (let i = 0; i < 400 && ['queued', 'running'].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = (await api.call('GET', `/v1/runs/${id}`, { token: OWNER })).body as RunDetail;
    }
    return run;
  }

  it('stores, lists, reads, replaces and deletes data sets, with audit entries and roles', async () => {
    const csv = '_label,agent,pin\nAgent 7,40211,secret:agent_07_pin\nAgent 8,40212,secret:agent_08_pin\n';
    const created = await api.call('PUT', '/v1/projects/team/data-sets/agents', { token: OWNER, body: { content: csv, format: 'csv' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const view = created.body as DataSetView;
    assert.deepEqual([view.name, view.rowCount, view.columns, view.secrets], ['agents', 2, ['_label', 'agent', 'pin'], ['agent_07_pin', 'agent_08_pin']]);
    assert.match(view.hash, /^[0-9a-f]{64}$/);

    const other = await api.call('PUT', '/v1/projects/team/data-sets/tiers', { token: OWNER, body: { rows: [{ tier: 'gold' }] } });
    assert.equal(other.status, 201);
    const replaced = await api.call('PUT', '/v1/projects/team/data-sets/tiers', { token: OWNER, body: { content: '- { tier: gold }\n- { tier: basic }\n', format: 'yaml' } });
    assert.equal(replaced.status, 200);
    assert.equal((replaced.body as DataSetView).rowCount, 2);

    const viewer = (await api.call('POST', '/v1/tokens', { token: OWNER, body: { name: 'data-reader', role: 'viewer' } })).body as { token: string };
    const list = await api.call('GET', '/v1/projects/team/data-sets', { token: viewer.token });
    assert.deepEqual((list.body as { dataSets: DataSetSummary[] }).dataSets.map((d) => [d.name, d.rowCount]), [['agents', 2], ['tiers', 2]]);
    assert.ok(!('rows' in ((list.body as { dataSets: object[] }).dataSets[0] ?? {})), 'the list leaves the rows out');
    const read = await api.call('GET', '/v1/projects/team/data-sets/agents', { token: viewer.token });
    assert.equal((read.body as DataSetView).rows[1]?.['pin'], 'secret:agent_08_pin');
    assert.equal((await api.call('PUT', '/v1/projects/team/data-sets/tiers', { token: viewer.token, body: { rows: [{ tier: 'x' }] } })).status, 403);

    const deleted = await api.call('DELETE', '/v1/projects/team/data-sets/tiers', { token: OWNER });
    assert.equal(deleted.status, 204);
    const gone = await api.call('GET', '/v1/projects/team/data-sets/tiers', { token: OWNER });
    assert.equal(gone.status, 404);
    assert.match((gone.body as { error: { message: string } }).error.message, /No data set "tiers" in project "team"/);

    const audit = await api.db.selectFrom('audit_log').select('action').where('target_type', '=', 'data_set').orderBy('at').execute();
    assert.deepEqual(audit.map((a) => a.action), ['data_set.create', 'data_set.create', 'data_set.update', 'data_set.delete']);
  });

  it('refuses secret values, bad names and rows that are not plain values, saying how to fix them', async () => {
    const secret = await api.call('PUT', '/v1/projects/team/data-sets/plain', { token: OWNER, body: { rows: [{ agent: '1', pin: '1234' }] } });
    assert.equal(secret.status, 400);
    assert.equal((secret.body as { error: { code: string } }).error.code, 'secret_value');
    assert.match((secret.body as { error: { message: string } }).error.message, /Data set plain row 1: "pin" looks like a secret value\. .*secret:pin/);

    const name = await api.call('PUT', '/v1/projects/team/data-sets/Bad%20Name', { token: OWNER, body: { rows: [{ a: 1 }] } });
    assert.equal(name.status, 400);
    assert.match((name.body as { error: { message: string } }).error.message, /is not a valid data set name/);

    const nested = await api.call('PUT', '/v1/projects/team/data-sets/nested', { token: OWNER, body: { content: '[{"a": {"b": 1}}]', format: 'json' } });
    assert.equal(nested.status, 400);
    assert.match((nested.body as { error: { message: string } }).error.message, /Row 1: "a" must be text, a number, true, false or empty/);

    const both = await api.call('PUT', '/v1/projects/team/data-sets/both', { token: OWNER, body: { rows: [{ a: 1 }], content: 'a\n1\n', format: 'csv' } });
    assert.equal(both.status, 400);
    const csv = await api.call('PUT', '/v1/projects/team/data-sets/broken', { token: OWNER, body: { content: 'a,b\n1\n', format: 'csv' } });
    assert.equal(csv.status, 400);
    assert.match((csv.body as { error: { message: string } }).error.message, /CSV line 2 has 1 value\(s\) but the header has 2 column\(s\)/);
  });

  it('runs a flow once per row of a stored data set, with secret cells masked, and keeps the rows it started with', async () => {
    pins = [];
    const hash = ((await api.call('GET', '/v1/projects/team/data-sets/agents', { token: OWNER })).body as DataSetView).hash;
    const started = await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local' } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const run = await finished((started.body as RunView).id);
    assert.equal(run.status, 'passed', JSON.stringify([run.message, run.summary, run.steps.map((s) => [s.row, s.message])]));
    assert.deepEqual([...pins].sort(), [PIN_7, PIN_8]);
    assert.deepEqual(run.selection['dataSets'], { agents: hash });
    assert.deepEqual(run.steps.map((s) => s.rowLabel).sort(), ['Agent 7', 'Agent 8']);
    const stored = JSON.stringify(run);
    assert.ok(!stored.includes(PIN_7) && !stored.includes(PIN_8), 'secret values appear nowhere in the run');

    // One row, like cw run --row.
    pins = [];
    const one = await finished(((await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local', paths: ['agents.flow.yaml'], row: 2 } })).body as RunView).id);
    assert.equal(one.status, 'passed');
    assert.deepEqual(pins, [PIN_8]);

    // Without the data set, the flow cannot run and says why.
    await api.call('DELETE', '/v1/projects/team/data-sets/agents', { token: OWNER });
    const missing = await finished(((await api.call('POST', '/v1/projects/team/runs', { token: OWNER, body: { environment: 'local' } })).body as RunView).id);
    assert.equal(missing.status, 'failed');
    assert.match(JSON.stringify(missing.summary), /the data set \\"agents\\" does not exist in project \\"team\\"/);
  });
});
